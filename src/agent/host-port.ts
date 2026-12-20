import { appendFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { buildProviderRequest, projectExperienceHints, projectObservationForModel } from "./context.js";
import { checkStatusClaims } from "./evidence.js";
import { validateActProposal } from "./tool-schema.js";
import { stableDigest } from "../shared/ids.js";
import { isJsonObject } from "../provider/contracts.js";
import type { AgentHandoff, AgentObservation, AgentProgressItem, AgentTaskInput, AgentTaskMemory, AgentTaskProgress, AgentExperienceHint } from "./contracts.js";
import type {
  GuiBackendCapabilities,
  GuiProposal,
  JsonObject,
  JsonValue,
  ModelProvider,
  ProviderInputItem,
  ProviderResponse,
} from "../provider/contracts.js";

interface HostTaskView {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly scope?: { readonly maxEffect?: string; readonly allowCommit?: boolean };
  readonly userRequest?: string;
  readonly facts?: readonly { readonly key: string; readonly value: unknown; readonly source?: string }[];
  /** Optional Host-selected public context when a follow-up gets a new task id. */
  readonly continuation?: AgentTaskMemory;
}

interface HostBrowserPort {
  observeForAgent(task: HostTaskView, signal: AbortSignal): Promise<AgentObservation>;
  capabilities(taskId?: string): GuiBackendCapabilities;
  /** Backend-owned authorization check for short public context handoff. */
  handoffObservation?(observation: AgentObservation): AgentHandoff | undefined;
}

interface HostAgentContext {
  readonly provider: ModelProvider;
  readonly browser: HostBrowserPort;
  readonly config?: { readonly agentTraceFile?: string };
}

interface PendingTurn {
  readonly response: ProviderResponse;
  readonly observation: AgentObservation;
  readonly revision: number;
  readonly generation: number;
  readonly proposalSignature: string;
  noProgressSignature?: string;
  noProgressCount: number;
  blocked: boolean;
  resumeApproved?: boolean;
  /** Several real Host steps can be reported for one model tool call. */
  readonly recordedStepKeys: Set<string>;
  readonly feedbackOutputs: JsonValue[];
  historyRecorded: boolean;
}

interface ProgressState {
  readonly signature: string;
  readonly count: number;
  readonly blocked: boolean;
  readonly blockedProposal?: string;
  readonly blockedCount?: number;
  /** One fresh-observation recovery turn is allowed before a bounded partial result. */
  readonly recoveryIssued?: boolean;
  readonly blockedReason?: string;
}

interface SentObservation {
  readonly revision: number;
  readonly generation: number;
  readonly observationId: string;
}

interface ObservationState {
  readonly revision: number;
  readonly generation: number;
  readonly fingerprint: string;
  readonly unchangedCount: number;
  readonly imageBytes?: number;
  readonly imageDigest?: string;
}

interface TaskMemoryState {
  originalRequest?: string;
  lastRequest?: string;
  previousRequests: string[];
  latestAnswer?: NonNullable<AgentTaskMemory["latestAnswer"]>;
  latestProgress?: string;
  observationNotice?: string;
  remainingGoals?: readonly string[];
  handoff?: AgentHandoff;
  progress?: AgentTaskProgress;
  revision: number;
  controlGeneration?: number;
}

const MAX_HISTORY_ITEMS = 12;
const SUBMISSION_NOT_SENT_MESSAGE = "我还不能确认提交结果。可以先核对当前状态，后续需要提交时会单独请你确认。";

/**
 * Thin Host adapter for the Agent contracts. It keeps the existing Host
 * one-turn port while adding the Agent-owned stale/no-progress guard. No
 * browser or execution implementation crosses this module's boundary.
 */
export function createHostAgentPort(context: unknown): HostAgentPort {
  if (!isHostAgentContext(context)) throw new Error("AGENT_HOST_CONTEXT_INVALID");
  return new HostAgentPort(context.provider, context.browser, context.config?.agentTraceFile ?? process.env.LIGHTSPEAKER_AGENT_TRACE_FILE);
}

export class HostAgentPort {
  private readonly histories = new Map<string, ProviderInputItem[]>();
  private readonly pending = new Map<string, PendingTurn>();
  private readonly progress = new Map<string, ProgressState>();
  private readonly sentObservations = new Map<string, SentObservation>();
  private readonly observationStates = new Map<string, ObservationState>();
  /** Serialize diagnostic writes so a large observation cannot interleave with the next JSONL record. */
  private traceTail: Promise<void> = Promise.resolve();
  /** Compact continuation context; unlike pending proposals it survives a revise. */
  private readonly memories = new Map<string, TaskMemoryState>();

  public constructor(
    private readonly provider: ModelProvider,
    private readonly browser: HostBrowserPort,
    private readonly traceFile?: string,
  ) {}

  public async next(input: { readonly task: HostTaskView; readonly signal: AbortSignal; readonly experienceHints?: readonly AgentExperienceHint[] }): Promise<{ requestId: string; proposal: HostProposal }> {
    const task = input.task;
    const approved = this.pending.get(task.taskId);
    if (approved?.resumeApproved === true) {
      approved.resumeApproved = false;
      if (approved.revision === task.revision && approved.generation === task.controlGeneration) {
        await this.trace({ type: "model.approved_proposal.replay", taskId: task.taskId, revision: task.revision, observationId: approved.observation.id });
        return {
          requestId: `approved-${randomUUID()}`,
          proposal: toHostProposal(task.taskId, task.revision, task.controlGeneration, approved.response.decision, approved.observation, task),
        };
      }
      this.pending.delete(task.taskId);
    }
    const previous = this.progress.get(task.taskId);
    if (previous?.blocked && previous.recoveryIssued === true) {
      this.pending.delete(task.taskId);
      this.progress.delete(task.taskId);
      const reason = previous.blockedReason ?? "当前动作连续未得到可用证据";
      await this.trace({ type: "no_progress.partial", taskId: task.taskId, revision: task.revision, reason });
      return {
        requestId: `guard-partial-${randomUUID()}`,
        proposal: {
          kind: "finish",
          taskId: task.taskId,
          revision: task.revision,
          generation: task.controlGeneration,
          result: {
            status: "partial",
            delivery: "answer",
            summary: `当前动作未派发或无法核对（${reason}）。已停止重复操作；已完成的事实保留，未完成步骤和业务结果均未被假定为成功。`,
          },
        },
      };
    }
    if (previous?.blocked) {
      // Do not replay the previous observation or turn this ordinary failure
      // into a user clarification. One fresh model turn gets the current
      // observation plus the bounded progress projection and may choose a
      // different action/target.
      this.progress.set(task.taskId, {
        ...previous,
        blocked: false,
        count: 0,
        recoveryIssued: true,
      });
      const memory = this.memories.get(task.taskId);
      if (memory?.progress !== undefined) {
        memory.progress = { ...memory.progress, next: "continue" };
        memory.latestProgress = "上一动作未派发或证据不足；已刷新当前观察，保留已完成/未完成事实，不重放旧目标。";
      }
      await this.trace({ type: "no_progress.recovery", taskId: task.taskId, revision: task.revision });
    }
    // Every ordinary recovery turn obtains a fresh backend observation. A
    // stale target is never replayed merely because Review requested evidence.
    const observation = await this.browser.observeForAgent(task, input.signal);
    const observationState = this.trackObservation(task, observation);
    this.setObservationNotice(task, observationState);
    this.setHandoffObservation(task, observation);
    const sent = this.sentObservations.get(task.taskId);
    const repeatedObservation = sent?.revision === task.revision && sent.generation === task.controlGeneration && sent.observationId === observation.id;
    const modelObservation = repeatedObservation && observation.image === undefined
      ? observation
      : repeatedObservation
        ? { ...observation, image: undefined }
        : observation;
    const taskInput: AgentTaskInput = {
      taskId: task.taskId,
      revision: task.revision,
      controlGeneration: task.controlGeneration,
      userRequest: task.userRequest ?? "",
      facts: (task.facts ?? []).map((fact) => ({ key: fact.key, value: toJson(fact.value), ...(fact.source ? { source: fact.source } : {}) })),
      observations: [modelObservation],
      capabilities: this.browser.capabilities(task.taskId),
      history: this.histories.get(task.taskId) ?? [],
      memory: this.memoryFor(task),
      ...(input.experienceHints === undefined ? {} : { experienceHints: input.experienceHints }),
    };
    const requestId = `model-${randomUUID()}`;
    const request = buildProviderRequest(taskInput, taskInput.history ?? [], requestId);
    const projectedExperienceHints = projectExperienceHints(input.experienceHints);
    await this.trace({
      type: "model.request",
      taskId: task.taskId,
      revision: task.revision,
      requestId,
      historyItems: request.input.length,
      historyBytes: JSON.stringify(request.input.slice(0, -1)).length,
      currentInputBytes: JSON.stringify(request.input.at(-1) ?? null).length,
      requestBytes: JSON.stringify(request).length,
      tools: request.tools.map((tool) => tool.name),
      experienceHintCount: projectedExperienceHints?.length ?? 0,
      experienceHintShape: projectedExperienceHints === undefined ? "none" : "intent-method-public-origin",
      observation: {
        id: observation.id,
        summary: observation.summary,
        complete: observation.complete,
        fieldKeys: Object.keys(observation.fields ?? {}),
        textLength: observationTextLength(observation),
        imageAttached: modelObservation.image !== undefined,
        ...(observationState.imageBytes === undefined ? {} : { imageBytes: observationState.imageBytes }),
        ...(observationState.imageDigest === undefined ? {} : { imageDigest: observationState.imageDigest }),
        repeated: repeatedObservation,
        unchanged: observationState.unchangedCount > 0,
        unchangedCount: observationState.unchangedCount,
      },
    });
    const response = await this.provider.decide(request, { signal: input.signal });
    this.sentObservations.set(task.taskId, { revision: task.revision, generation: task.controlGeneration, observationId: observation.id });
    if (response.decision.kind === "finish") {
      const finishProposal = toHostProposal(task.taskId, task.revision, task.controlGeneration, response.decision, observation, task);
      if (finishProposal.kind === "finish") this.rememberAnswer(task, finishProposal, observation);
      await this.trace({ type: "model.finish.ready", taskId: task.taskId, revision: task.revision, observationId: observation.id, proposalKind: finishProposal.kind });
      return { requestId, proposal: finishProposal };
    }
    if (response.decision.kind === "act") {
      const validation = validateActProposal(response.decision, taskInput.capabilities);
      if (!validation.ok) {
        await this.trace({ type: "model.proposal.invalid", taskId: task.taskId, revision: task.revision, requestId, reason: validation.reason });
        return {
          requestId,
          proposal: {
            kind: "clarify",
            taskId: task.taskId,
            revision: task.revision,
            generation: task.controlGeneration,
            question: `模型动作未符合当前 GUI 能力参数约束，未执行输入：${validation.reason}`,
          },
        };
      }
      this.rememberDeclaredProgress(task, response.decision);
    }
    // The Host currently authorizes only the first act step.  Compare the
    // executable step's stable target identity, rather than model prose or a
    // later batch step, so a repeated blocked click with a rewritten
    // description cannot consume the whole turn budget.
    const proposalSignature = stableJson(decisionSignature(response.decision));
    this.pending.set(task.taskId, {
      response,
      observation,
      revision: task.revision,
      generation: task.controlGeneration,
      proposalSignature,
      noProgressCount: 0,
      blocked: false,
      recordedStepKeys: new Set<string>(),
      feedbackOutputs: [],
      historyRecorded: false,
    });
    await this.trace({ type: "model.response", taskId: task.taskId, revision: task.revision, requestId, responseId: response.responseId, usage: response.usage ?? null, decision: decisionSummary(response.decision) });
    return { requestId, proposal: toHostProposal(task.taskId, task.revision, task.controlGeneration, response.decision, observation, task) };
  }

  public record(taskId: string, output: unknown): void {
    const turn = this.pending.get(taskId);
    if (turn === undefined) return;
    const result = toJson(output);
    const stepIndex = stepIndexForFeedback(taskId, turn, result);
    const signature = stableJson({ proposal: turn.proposalSignature, stepIndex, result: normalizeProgress(result) });
    const previous = this.progress.get(taskId);
    const resultRecord = result && typeof result === "object" && !Array.isArray(result) ? result as JsonObject : undefined;
    const reviewNeedsEvidence = resultRecord?.kind === "review" && resultRecord.status === "needs_evidence";
    // A Review needs_evidence result means the prior target/evidence is stale
    // or insufficient. The next model turn must obtain a fresh observation;
    // never feed the old observation back as if it were current.
    const blockedCount = reviewNeedsEvidence && previous?.blockedProposal === turn.proposalSignature
      ? (previous.blockedCount ?? 0) + 1
      : reviewNeedsEvidence
        ? 1
        : previous?.blockedCount ?? 0;
    const sameResult = previous?.signature === signature;
    const blockedReason = reviewNeedsEvidence
      ? typeof resultRecord?.reason === "string" ? resultRecord.reason.slice(0, 240) : "需要新的当前界面证据"
      : typeof resultRecord?.reason === "string" ? resultRecord.reason.slice(0, 240) : undefined;
    const progress: ProgressState = reviewNeedsEvidence
      ? {
          signature,
          count: sameResult ? previous!.count + 1 : 0,
          blocked: blockedCount >= 2,
          blockedProposal: turn.proposalSignature,
          blockedCount,
          ...(previous?.recoveryIssued === true ? { recoveryIssued: true } : {}),
          ...(blockedReason === undefined ? {} : { blockedReason }),
        }
      : resultRecord?.kind === "observe" && previous?.blockedProposal !== undefined
        ? {
            signature,
            count: previous.count,
            blocked: previous.blocked,
            blockedProposal: previous.blockedProposal,
            blockedCount: previous.blockedCount,
            ...(previous.recoveryIssued === true ? { recoveryIssued: true } : {}),
            ...(previous.blockedReason === undefined ? {} : { blockedReason: previous.blockedReason }),
          }
        : sameResult
          ? {
              signature,
              count: previous!.count + 1,
              blocked: true,
              ...(previous?.recoveryIssued === true ? { recoveryIssued: true } : {}),
              ...(blockedReason === undefined ? {} : { blockedReason }),
            }
          : { signature, count: 0, blocked: false };
    this.progress.set(taskId, progress);
    this.rememberProgressFromFeedback(taskId, turn, result, stepIndex);
    void this.trace({ type: "execution.feedback", taskId, noProgress: progress.blocked, result: normalizeProgress(result) });
    const call = turn.response.toolCall;
    if (call === undefined) return;
    turn.feedbackOutputs.push(compactHistoryOutput(result));
    const history = this.histories.get(taskId) ?? [];
    const outputValue: JsonValue = turn.feedbackOutputs.length === 1
      ? turn.feedbackOutputs[0]!
      : { kind: "batch", steps: [...turn.feedbackOutputs] };
    if (!turn.historyRecorded) {
      history.push({ role: "assistant", ...(turn.response.continuation?.length ? { continuation: turn.response.continuation } : { calls: [call] }) });
      history.push({ role: "tool", content: [{ type: "tool_result", result: { callId: call.id, output: outputValue } }] });
      turn.historyRecorded = true;
    } else {
      const last = history.at(-1);
      if (last?.role === "tool") history[history.length - 1] = { role: "tool", content: [{ type: "tool_result", result: { callId: call.id, output: outputValue } }] };
    }
    this.histories.set(taskId, history.slice(-MAX_HISTORY_ITEMS));
  }

  public cancel(taskId: string): void {
    // Cancel the in-flight proposal and all one-shot state.  Do not carry the
    // provider's raw continuation across a revision: compact memory below is
    // the single cross-revision context and avoids sending the same page and
    // old tool receipts twice.  `forget` is available for terminal cleanup.
    this.histories.delete(taskId);
    this.pending.delete(taskId);
    this.progress.delete(taskId);
    this.sentObservations.delete(taskId);
    this.observationStates.delete(taskId);
  }

  /** Drop continuation state once the owning Task is terminal or discarded. */
  public forget(taskId: string): void {
    this.histories.delete(taskId);
    this.memories.delete(taskId);
    this.pending.delete(taskId);
    this.progress.delete(taskId);
    this.sentObservations.delete(taskId);
    this.observationStates.delete(taskId);
  }

  public resumeApproved(taskId: string): void {
    const turn = this.pending.get(taskId);
    if (turn !== undefined) turn.resumeApproved = true;
  }

  public async close(): Promise<void> {
    this.histories.clear();
    this.memories.clear();
    this.pending.clear();
    this.progress.clear();
    this.sentObservations.clear();
    this.observationStates.clear();
    await this.traceTail;
    await this.provider.close?.();
  }

  private memoryFor(task: HostTaskView): AgentTaskMemory | undefined {
    const currentRequest = typeof task.userRequest === "string" ? task.userRequest.trim() : "";
    let state = this.memories.get(task.taskId);
    if (state === undefined) {
      state = {
        ...(task.continuation?.originalRequest === undefined ? {} : { originalRequest: task.continuation.originalRequest }),
        ...(task.continuation?.latestAnswer === undefined ? {} : { latestAnswer: task.continuation.latestAnswer }),
        ...(task.continuation?.latestProgress === undefined ? {} : { latestProgress: task.continuation.latestProgress }),
        ...(task.continuation?.progress === undefined ? {} : { progress: task.continuation.progress }),
        previousRequests: [...(task.continuation?.previousRequests ?? [])].slice(-4),
        revision: task.revision,
      };
      this.memories.set(task.taskId, state);
    }
    if (currentRequest) {
      if (state.originalRequest === undefined) {
        state.originalRequest = currentRequest;
        state.lastRequest = currentRequest;
      } else if (state.revision < task.revision) {
        if (state.lastRequest !== undefined && state.lastRequest !== currentRequest && state.lastRequest !== state.originalRequest) state.previousRequests.push(state.lastRequest);
        if (state.previousRequests.length > 4) state.previousRequests.splice(0, state.previousRequests.length - 4);
        state.lastRequest = currentRequest;
      }
    }
    if (state.revision !== task.revision || state.controlGeneration !== undefined && state.controlGeneration !== task.controlGeneration) {
      state.handoff = undefined;
      state.remainingGoals = undefined;
    }
    state.revision = Math.max(state.revision, task.revision);
    state.controlGeneration = task.controlGeneration;
    const factProgress = deriveTaskProgress(task.facts, task.revision);
    if (factProgress !== undefined) state.progress = mergeTaskProgress(state.progress, factProgress);
    if (state.progress !== undefined && state.progress.revision < task.revision) state.progress = { ...state.progress, revision: task.revision };
    // An unverified hint is useful for the one model turn immediately after a
    // real receipt, but it is not a durable operation status.  Consume it once
    // so an asynchronous verifier update or a later revision cannot resurrect
    // a stale "verify" instruction without a fresh Host callback.
    const progressForModel = state.progress === undefined ? undefined : { ...state.progress, ...(state.progress.executed === undefined ? {} : { executed: [...state.progress.executed] }), ...(state.progress.unverified === undefined ? {} : { unverified: [...state.progress.unverified] }), ...(state.progress.notDone === undefined ? {} : { notDone: [...state.progress.notDone] }) };
    if (state.progress?.unverified?.length) {
      const { unverified: _discarded, ...retained } = state.progress;
      const next = retained.notDone?.length || retained.executed?.length ? "continue" : undefined;
      state.progress = next === undefined && retained.executed === undefined && retained.notDone === undefined
        ? undefined
        : { ...retained, ...(next === undefined ? {} : { next }) };
    }
    const combinedProgress = [state.latestProgress, state.observationNotice]
      .map((value) => compactNoticeText(value, 500))
      .filter((value): value is string => value !== undefined)
      .join(" ") || undefined;
    const hasContinuation = state.previousRequests.length > 0 || state.latestAnswer !== undefined || combinedProgress !== undefined || state.remainingGoals !== undefined || state.handoff !== undefined || state.progress !== undefined || progressForModel !== undefined;
    if (!hasContinuation && state.originalRequest === currentRequest) return undefined;
    return {
      ...(state.originalRequest === undefined ? {} : { originalRequest: state.originalRequest }),
      ...(state.previousRequests.length ? { previousRequests: [...state.previousRequests] } : {}),
      ...(state.latestAnswer === undefined ? {} : { latestAnswer: { ...state.latestAnswer } }),
      ...(combinedProgress === undefined ? {} : { latestProgress: combinedProgress }),
      ...(state.remainingGoals === undefined ? {} : { remainingGoals: [...state.remainingGoals] }),
      ...(state.handoff === undefined ? {} : { handoff: { ...state.handoff } }),
      ...(progressForModel === undefined ? {} : { progress: { ...progressForModel } }),
    };
  }

  private rememberProgressFromFeedback(taskId: string, turn: PendingTurn, result: JsonValue, stepIndex: number): void {
    const progress = progressFromFeedback(taskId, turn, result, stepIndex);
    if (progress === undefined) return;
    const state = this.memories.get(taskId) ?? { previousRequests: [], revision: turn.revision };
    state.progress = mergeTaskProgress(state.progress, progress);
    state.revision = Math.max(state.revision, turn.revision);
    this.memories.set(taskId, state);
  }

  private trackObservation(task: HostTaskView, observation: AgentObservation): ObservationState {
    const current = observationFingerprint(observation);
    const previous = this.observationStates.get(task.taskId);
    const unchangedCount = previous !== undefined
      && previous.revision === task.revision
      && previous.generation === task.controlGeneration
      && previous.fingerprint === current.fingerprint
      ? previous.unchangedCount + 1
      : 0;
    const next: ObservationState = {
      revision: task.revision,
      generation: task.controlGeneration,
      fingerprint: current.fingerprint,
      unchangedCount,
      ...(current.imageBytes === undefined ? {} : { imageBytes: current.imageBytes }),
      ...(current.imageDigest === undefined ? {} : { imageDigest: current.imageDigest }),
    };
    this.observationStates.set(task.taskId, next);
    return next;
  }

  private setObservationNotice(task: HostTaskView, state: ObservationState): void {
    const memory = this.memories.get(task.taskId) ?? {
      ...(task.continuation?.originalRequest === undefined ? {} : { originalRequest: task.continuation.originalRequest }),
      ...(task.continuation?.latestAnswer === undefined ? {} : { latestAnswer: task.continuation.latestAnswer }),
      ...(task.continuation?.latestProgress === undefined ? {} : { latestProgress: task.continuation.latestProgress }),
      ...(task.continuation?.progress === undefined ? {} : { progress: task.continuation.progress }),
      previousRequests: [...(task.continuation?.previousRequests ?? [])].slice(-4),
      revision: task.revision,
    };
    memory.observationNotice = state.unchangedCount > 0
      ? `当前观察与上一轮没有可见变化（连续第 ${state.unchangedCount} 次）。不要重复刚才的动作；请改用其他当前可见策略，或如实说明已知与未知。`
      : undefined;
    this.memories.set(task.taskId, memory);
  }

  private setHandoffObservation(task: HostTaskView, observation: AgentObservation): void {
    const backendId = backendIdFromObservation(observation);
    const candidate = this.browser.handoffObservation?.(observation);
    const memory = this.memories.get(task.taskId) ?? { previousRequests: [], revision: task.revision };
    if (memory.revision !== task.revision || memory.controlGeneration !== undefined && memory.controlGeneration !== task.controlGeneration) {
      memory.handoff = undefined;
      memory.remainingGoals = undefined;
    }
    memory.revision = task.revision;
    memory.controlGeneration = task.controlGeneration;
    if (candidate !== undefined && backendId !== undefined) {
      memory.handoff = { ...candidate, sourceBackend: backendId };
    } else if (memory.handoff !== undefined && backendId !== undefined && memory.handoff.sourceBackend !== backendId) {
      // Keep the approved public summary when entering another backend; only
      // the old controls/references are discarded. The current frame remains
      // the sole source for new actions.
    } else if (memory.handoff !== undefined && backendId === memory.handoff.sourceBackend) {
      // Returning to the source backend does not need a duplicate handoff.
      memory.handoff = undefined;
    }
    this.memories.set(task.taskId, memory);
  }

  private rememberDeclaredProgress(task: HostTaskView, decision: Extract<ProviderResponse["decision"], { kind: "act" }>): void {
    const memory = this.memories.get(task.taskId) ?? { previousRequests: [], revision: task.revision };
    if (memory.revision !== task.revision || memory.controlGeneration !== undefined && memory.controlGeneration !== task.controlGeneration) {
      memory.remainingGoals = undefined;
      memory.handoff = undefined;
    }
    memory.revision = task.revision;
    memory.controlGeneration = task.controlGeneration;
    if (decision.remaining === undefined) {
      this.memories.set(task.taskId, memory);
      return;
    }
    memory.remainingGoals = decision.remaining
      .filter((goal): goal is string => typeof goal === "string" && goal.trim().length > 0)
      .slice(0, 8)
      .map((goal) => goal.trim().slice(0, 240));
    this.memories.set(task.taskId, memory);
  }

  private rememberAnswer(task: HostTaskView, proposal: Extract<HostProposal, { kind: "finish" }>, observation: AgentObservation): void {
    const state = this.memories.get(task.taskId) ?? { previousRequests: [], revision: task.revision };
    const source = observationSource(observation);
    const result = proposal.result && typeof proposal.result === "object" && !Array.isArray(proposal.result) ? proposal.result as JsonObject : {};
    const status = result.status === "partial" || result.status === "blocked" ? result.status : "success";
    const summary = typeof result.summary === "string" ? result.summary : "当前回答已形成。";
    state.latestAnswer = {
      status,
      summary: memorySafeText(summary, 2_000),
      revision: task.revision,
      observationId: observation.id,
      ...(source.url === undefined ? {} : { sourceUrl: source.url }),
      ...(source.kind === undefined ? {} : { sourceKind: source.kind }),
    };
    state.revision = Math.max(state.revision, task.revision);
    this.memories.set(task.taskId, state);
  }

  private async trace(entry: Record<string, unknown>): Promise<void> {
    if (!this.traceFile) return;
    const line = `${JSON.stringify({ recordedAt: new Date().toISOString(), ...entry })}\n`;
    this.traceTail = this.traceTail
      .then(() => appendFile(this.traceFile!, line, { encoding: "utf8" }))
      .catch(() => undefined);
    await this.traceTail;
  }
}

type HostProposal =
  | { readonly kind: "observe"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly request: unknown }
  | { readonly kind: "act"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly action: unknown }
  | { readonly kind: "clarify"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly question: string }
  | { readonly kind: "finish"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly result: unknown };

/**
 * Derive a small progress view from the facts already exposed by Task.  This
 * is intentionally a projection, not a second state machine: missing facts
 * produce no claim, and the projection never carries a target, argument,
 * approval, or write permission.
 */
function deriveTaskProgress(
  facts: readonly { readonly key: string; readonly value: unknown; readonly source?: string }[] | undefined,
  currentRevision: number,
): AgentTaskProgress | undefined {
  let progress: AgentTaskProgress | undefined;
  for (const fact of facts ?? []) {
    const value = asRecord(fact.value);
    let update: AgentTaskProgress | undefined;
    // Only an explicitly revision-bound execution fact is safe to reuse after
    // a Host restart.  `verification.pending` is deliberately not enough:
    // asynchronous verification updates the operation ledger, not that old
    // fact, so treating it as current would resurrect a completed retry hint.
    if (fact.key === "execution" && value !== undefined) update = progressFromFactRecord(value, currentRevision);
    if (update !== undefined) progress = mergeTaskProgress(progress, update);
  }
  return progress;
}

function progressFromFactRecord(record: Record<string, unknown>, currentRevision: number): AgentTaskProgress | undefined {
  const proposal = asRecord(record.proposal);
  const action = asRecord(proposal?.action);
  const firstStep = Array.isArray(action?.steps) ? asRecord(action.steps[0]) : undefined;
  const rawRevision = proposal?.revision ?? record.revision;
  if (!(typeof rawRevision === "number" && Number.isSafeInteger(rawRevision) && rawRevision >= 0)) return undefined;
  const revision = safeRevision(rawRevision, currentRevision);
  const label = progressLabel(firstStep?.action, firstStep?.effect) ?? "GUI step";
  const effect = progressEffect(firstStep?.effect);
  const execution = asRecord(record.result);
  const executionStatus = lowerText(record.executionStatus ?? execution?.status ?? record.status);
  const verificationStatus = lowerText(record.verificationStatus ?? asRecord(record.verification)?.status);
  // A historical fact can document a confirmed execution, but it cannot
  // recreate an unresolved retry/verification state after a revision.
  if (revision < currentRevision && (isUnverifiedStatus(executionStatus) || isUnverifiedStatus(verificationStatus) || isFailedStatus(executionStatus) || isFailedStatus(verificationStatus))) return undefined;
  const operationId = operationIdFromRecord(record);
  const key = operationId === undefined ? undefined : `operation:${operationId}`;
  // Task's persisted execution fact is not a live operation ledger.  Do not
  // resurrect an unverified/failed retry hint from it; the current Host
  // callback below is the only short-lived source for those statuses.
  if (isUnverifiedStatus(executionStatus) || isFailedStatus(executionStatus) || isUnverifiedStatus(verificationStatus) || isFailedStatus(verificationStatus)) return undefined;
  if (isExecutedStatus(executionStatus) && (verificationStatus === "" || isConfirmedStatus(verificationStatus) || effect === "read" || effect === "draft")) {
    return { revision: currentRevision, executed: [{ revision, label, ...(effect === undefined ? {} : { effect }), ...(key === undefined ? {} : { key }) }], next: "continue" };
  }
  if (executionStatus !== "") {
    return { revision: currentRevision, notDone: [{ revision, label, ...(effect === undefined ? {} : { effect }), ...(key === undefined ? {} : { key }) }], next: "clarify" };
  }
  return undefined;
}

/** Pick the operation identity from a real Host/Execution receipt. */
function operationIdFromRecord(record: Record<string, unknown> | undefined): string | undefined {
  if (record === undefined) return undefined;
  const candidates: unknown[] = [record.operationId, asRecord(record.execution)?.operationId, asRecord(record.verification)?.operationId];
  const execution = asRecord(record.execution) ?? record;
  const receipt = asRecord(execution.receipt);
  const receipts = receipt?.receipts;
  if (Array.isArray(receipts)) {
    for (let index = receipts.length - 1; index >= 0; index -= 1) candidates.push(asRecord(receipts[index])?.operationId);
  }
  for (const candidate of candidates) if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  return undefined;
}

function stepIndexForFeedback(taskId: string, turn: PendingTurn, result: JsonValue): number {
  const record = asRecord(result);
  const explicit = record?.stepIndex;
  const steps = turn.response.decision.kind === "act" ? turn.response.decision.steps : [];
  if (typeof explicit === "number" && Number.isSafeInteger(explicit) && explicit >= 0 && explicit < steps.length) return explicit;
  const operationId = operationIdFromRecord(record);
  if (operationId !== undefined && steps.length > 0) {
    for (const [index, step] of steps.entries()) {
      const expected = expectedOperationIds(taskId, turn, index, step);
      if (operationId === expected.rebound || operationId === expected.original) return index;
    }
  }
  const next = turn.recordedStepKeys.size;
  return steps.length === 0 ? 0 : Math.min(next, steps.length - 1);
}

function expectedOperationIds(
  taskId: string,
  turn: PendingTurn,
  index: number,
  step: { readonly id: string; readonly action: string; readonly effect: string; readonly target: unknown; readonly arguments: JsonObject },
): { readonly original: string; readonly rebound: string } {
  const original = `${taskId}:${step.id}:${stableDigest({ action: step.action, effect: step.effect, target: step.target, arguments: step.arguments }).slice(0, 24)}`;
  const rebound = `${taskId}:${turn.revision}:${turn.generation}:${stableDigest({ sourceId: original, action: step.action, effect: step.effect, target: step.target, arguments: step.arguments }).slice(0, 24)}`;
  return { original, rebound };
}

function progressFromFeedback(taskId: string, turn: PendingTurn, result: JsonValue, stepIndex: number): AgentTaskProgress | undefined {
  const decision = turn.response.decision;
  const revision = turn.revision;
  const record = asRecord(result);
  if (decision.kind !== "observe" && decision.kind !== "act") return undefined;
  const execution = asRecord(record?.execution);
  const verification = asRecord(record?.verification);
  const executionStatus = lowerText(execution?.status ?? record?.status);
  const verificationStatus = lowerText(verification?.status);
  const steps = decision.kind === "act" ? decision.steps : [];
  const currentStep = steps[stepIndex] ?? steps[0];
  const operationId = operationIdFromRecord(record);
  const expected = decision.kind === "act" && currentStep === steps[stepIndex]
    ? expectedOperationIds(taskId, turn, stepIndex, currentStep)
    : undefined;
  const canonicalOperationId = operationId === expected?.rebound || operationId === expected?.original
    ? operationId
    : operationId ?? expected?.rebound;
  const feedbackKey = canonicalOperationId === undefined
    ? `${turn.response.toolCall?.id ?? turn.response.responseId ?? "turn"}:${stepIndex}`
    : `operation:${canonicalOperationId}`;
  turn.recordedStepKeys.add(feedbackKey);
  const currentItem = {
    revision,
    label: decision.kind === "observe" ? "page observation" : progressLabel(currentStep?.action, currentStep?.effect) ?? "GUI step",
    ...(decision.kind === "act" && currentStep?.effect !== undefined ? { effect: currentStep.effect } : {}),
    key: feedbackKey,
  } satisfies AgentProgressItem;
  const remaining = steps.slice(stepIndex + 1).map((step, offset) => ({
    revision,
    label: progressLabel(step.action, step.effect) ?? "GUI step",
    effect: step.effect,
    key: `operation:${expectedOperationIds(taskId, turn, stepIndex + offset + 1, step).rebound}`,
  } satisfies AgentProgressItem));
  const failed = isFailedStatus(executionStatus) || isFailedStatus(verificationStatus) || record?.kind === "review" || record?.kind === "blocked";
  const uncertain = isUnverifiedStatus(executionStatus) || isUnverifiedStatus(verificationStatus);
  const executed = !failed && !uncertain && isExecutedStatus(executionStatus)
    && (decision.kind === "observe" || verificationStatus === "" || isConfirmedStatus(verificationStatus) || currentStep?.effect === "read" || currentStep?.effect === "draft");
  const unverified = uncertain || (!failed && !executed && (currentStep?.effect === "commit" || currentStep?.effect === "unknown") && isExecutedStatus(executionStatus));
  const next = unverified ? "verify" : failed ? "clarify" : "continue";
  return {
    revision,
    ...(executed ? { executed: [currentItem] } : {}),
    ...(unverified ? { unverified: [currentItem] } : {}),
    ...(failed || !executed && !unverified ? { notDone: [currentItem] } : {}),
    ...(remaining.length ? { notDone: [...(failed || !executed && !unverified ? [currentItem] : []), ...remaining] } : {}),
    next,
  };
}

function mergeTaskProgress(left: AgentTaskProgress | undefined, right: AgentTaskProgress): AgentTaskProgress {
  if (left === undefined) return right;
  const resolved = new Set((right.executed ?? []).map(progressIdentity));
  const unverified = mergeProgressItems(left.unverified, right.unverified).filter((item) => !resolved.has(progressIdentity(item)));
  const notDone = mergeProgressItems(left.notDone, right.notDone).filter((item) => !resolved.has(progressIdentity(item)));
  return {
    revision: Math.max(left.revision, right.revision),
    ...(mergeProgressItems(left.executed, right.executed).length ? { executed: mergeProgressItems(left.executed, right.executed) } : {}),
    ...(unverified.length ? { unverified } : {}),
    ...(notDone.length ? { notDone } : {}),
    ...(right.next === undefined ? (left.next === undefined ? {} : { next: left.next }) : { next: right.next }),
  };
}

function mergeProgressItems(left: readonly AgentProgressItem[] | undefined, right: readonly AgentProgressItem[] | undefined): AgentProgressItem[] {
  const result: AgentProgressItem[] = [];
  for (const item of [...(left ?? []), ...(right ?? [])]) {
    if (!Number.isSafeInteger(item.revision) || item.revision < 0 || typeof item.label !== "string" || !item.label.trim()) continue;
    const identity = progressIdentity(item);
    const previous = result.findIndex((candidate) => progressIdentity(candidate) === identity);
    if (previous >= 0) result.splice(previous, 1);
    result.push({ revision: item.revision, label: item.label.trim().slice(0, 120), ...(item.effect === undefined ? {} : { effect: item.effect }), ...(item.key === undefined ? {} : { key: item.key }) });
  }
  return result.slice(-8);
}

function progressIdentity(item: AgentProgressItem): string {
  return item.key === undefined ? `${item.revision}\u0000${item.label}\u0000${item.effect ?? ""}` : `key\u0000${item.key}`;
}

function progressLabel(action: unknown, effect: unknown): string | undefined {
  if (typeof action !== "string" || !action.trim()) return undefined;
  const cleanAction = action.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 80);
  return cleanAction ? `${cleanAction} (${progressEffect(effect) ?? "unknown"})` : undefined;
}

function progressEffect(value: unknown): "read" | "draft" | "commit" | "unknown" | undefined {
  return value === "read" || value === "draft" || value === "commit" || value === "unknown" ? value : undefined;
}

function safeRevision(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function lowerText(value: unknown): string {
  return typeof value === "string" ? value.trim().toLocaleLowerCase() : "";
}

function isExecutedStatus(value: string): boolean {
  return ["executed", "performed", "accepted", "confirmed", "verified"].includes(value);
}

function isConfirmedStatus(value: string): boolean {
  return ["confirmed", "verified", "success", "succeeded"].includes(value);
}

function isUnverifiedStatus(value: string): boolean {
  return ["unknown", "uncertain", "unconfirmed", "pending", "possibly-dispatched", "possibly_dispatched", "verification_pending"].includes(value);
}

function isFailedStatus(value: string): boolean {
  return ["failed", "blocked", "not_sent", "not-sent", "rejected", "mismatch", "cancelled", "canceled", "not_dispatched", "not-dispatched"].includes(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isHostAgentContext(value: unknown): value is HostAgentContext {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Boolean(record.provider && typeof (record.provider as ModelProvider).decide === "function" && record.browser && typeof (record.browser as HostBrowserPort).observeForAgent === "function" && typeof (record.browser as HostBrowserPort).capabilities === "function");
}

function toHostProposal(taskId: string, revision: number, generation: number, decision: ProviderResponse["decision"], observation?: AgentObservation, task?: HostTaskView): HostProposal {
  if (decision.kind === "observe") return { kind: "observe", taskId, revision, generation, request: decision.request };
  if (decision.kind === "clarify") {
    const question = isApprovalRequest(decision.question)
      ? SUBMISSION_NOT_SENT_MESSAGE
      : decision.question;
    return { kind: "clarify", taskId, revision, generation, question };
  }
  if (decision.kind === "finish") {
    const evidence = observation === undefined ? undefined : observationEvidence(observation, decision.summary, taskId, revision, generation);
    const performedDraft = hasPerformedDraft(task);
    const result = {
      status: decision.status,
      summary: decision.summary,
      ...(decision.delivery === undefined ? {} : { delivery: decision.delivery }),
      ...(decision.remaining === undefined || decision.remaining.length === 0 ? {} : { remaining: decision.remaining }),
      ...(evidence === undefined ? {} : { evidence }),
      ...(verifiedOperationId(task) === undefined ? {} : { operationId: verifiedOperationId(task) }),
    };
    if (decision.status === "partial" || decision.status === "blocked") {
      return { kind: "finish", taskId, revision, generation, result };
    }
    if (isCommitTask(task) && verifiedOperationId(task) === undefined && (performedDraft || decision.delivery === "external_effect")) {
      const draftReady = performedDraft && decision.delivery === "draft_ready" && (decision.remaining?.length ?? 0) === 0;
      return {
        kind: "finish",
        taskId,
        revision,
        generation,
        result: {
          ...result,
          status: draftReady ? "success" : "partial",
          summary: draftReady ? "草稿内容已经填写，尚未对外提交。" : "草稿内容已经填写，尚未核实对外提交。",
        },
      };
    }
    if (evidence === undefined || evidence.relevant !== true) {
      // A read-only model report cannot become success without a current
      // authorized source.  It also should not strand the user in a new,
      // unrelated question merely because the source is incomplete.  Return
      // an explicit partial result and preserve the exact gap.
      return {
        kind: "finish",
        taskId,
        revision,
        generation,
        result: {
          status: "partial",
          summary: "当前获准页面没有足够的正文、控件或授权画面来核对这段回答；未把模型推测当作已核实结果。",
          ...(evidence === undefined ? {} : { evidence }),
        },
      };
    }
    return {
      kind: "finish",
      taskId,
      revision,
      generation,
      result,
    };
  }
  return {
    kind: "act",
    taskId,
    revision,
    generation,
    action: {
      steps: decision.steps.map((step) => ({
        ...step,
        // Models often restart step numbering after each fresh observation.
        // Bind the durable operation to the action fingerprint as well, so a
        // username draft and a password draft cannot collide while an exact
        // replay remains deduplicated by SerialExecutor.
        operationId: `${taskId}:${step.id}:${stableDigest({ action: step.action, effect: step.effect, target: step.target, arguments: step.arguments }).slice(0, 24)}`,
      })),
      ...(decision.goals === undefined ? {} : { goals: decision.goals }),
      ...(decision.remaining === undefined ? {} : { remaining: decision.remaining }),
    },
  };
}

function isApprovalRequest(question: string): boolean {
  const text = question.trim();
  if (!text) return false;
  if (/(?:\bapprove(?:d|al)?\b|\breject(?:ed|ion)?\b|phone\s+approval|批准|审批|拒绝|授权)/iu.test(text)) return true;
  return /(?:\b(?:should|shall|can|may)\b|是否|要不要|可以不可以).{0,40}(?:\bsend\b|\bsubmit\b|\bsave\b|发送|提交|保存)/iu.test(text);
}

function hasPerformedDraft(task: HostTaskView | undefined): boolean {
  if (task === undefined) return false;
  for (const fact of task?.facts ?? []) {
    if (fact.key !== "execution" || !fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const value = fact.value as Record<string, unknown>;
    if (value.executionStatus !== "executed" || value.revision !== task.revision || value.controlGeneration !== task.controlGeneration) continue;
    if (value.effect === "draft") return true;
    if (Array.isArray(value.effects) && value.effects.includes("draft")) return true;
  }
  return false;
}

function isCommitTask(task: HostTaskView | undefined): boolean {
  return task?.scope?.maxEffect === "commit" || task?.scope?.allowCommit === true;
}

function verifiedOperationId(task: HostTaskView | undefined): string | undefined {
  if (!isCommitTask(task)) return undefined;
  for (const fact of task?.facts ?? []) {
    if (fact.key !== "execution" || !fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const value = fact.value as Record<string, unknown>;
    // Task exposes a deliberately flattened execution fact. Do not depend on
    // the private nested verifier payload being present in the model view.
    const status = value.verificationStatus;
    const businessVerified = value.businessVerified === true;
    if (!businessVerified) continue;
    const proposal = value.proposal;
    const proposalOperationId = proposal && typeof proposal === "object" && !Array.isArray(proposal)
      ? (proposal as Record<string, unknown>).operationId
      : undefined;
    const operationId = value.operationId ?? proposalOperationId;
    if ((status === "confirmed" || status === "verified") && typeof operationId === "string" && operationId.trim()) return operationId;
  }
  return undefined;
}

/** Keep the completion proof compact; the full page remains at the browser/model boundary. */
function observationEvidence(observation: AgentObservation, answer: string, taskId: string, revision: number, generation: number): JsonObject {
  const page = observation.fields?.["page:text"];
  const pageRecord = page && typeof page === "object" && !Array.isArray(page) ? page as JsonObject : undefined;
  const text = typeof pageRecord?.value === "string" ? pageRecord.value : undefined;
  const source = observationSource(observation);
  const sourceUrl = source.url;
  const sourceExcerpts = text === undefined ? [] : sourceExcerptsForRead(text, answer);
  const relatedFields = extractRelatedFields(observation.fields, answer);
  const claims = text === undefined ? { supported: false, checks: [] as readonly JsonObject[] } : objectiveClaimChecks(text, answer, sourceUrl);
  const sourceKinds = [
    ...(text !== undefined && text.trim() ? ["body"] : []),
    ...(relatedFields.length > 0 ? ["controls"] : []),
    ...(observation.image !== undefined ? ["authorized-screen"] : []),
  ];
  return {
    source: "browser-observation",
    taskId,
    revision,
    generation,
    observationId: observation.id,
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
    summary: observation.summary,
    complete: observation.complete,
    fieldCount: Object.keys(observation.fields ?? {}).length,
    sourceExcerpts,
    relatedFields,
    objectiveClaims: claims.checks,
    sourceKinds,
    sourceBasis: sourceKinds.includes("authorized-screen") ? "authorized-screen" : sourceKinds.includes("body") ? "authorized-body" : "authorized-controls",
    // Source location is a property of the bound, current observation, not
    // of lexical overlap between the model's answer and the page text. A
    // translation, paraphrase, or answer in another script can have no exact
    // excerpt while still being grounded in readable authorized material.
    sourceLocated: sourceKinds.length > 0,
    independentVerification: false,
    // Read-only completion is bound to the current authorized observation,
    // not to a home-grown semantic field parser.  The claim checks remain a
    // diagnostic trace for callers that want to explain a conflict, but a
    // body answer is still usable when its wording does not repeat the page.
    // A readable authorized body is enough for a read-only answer even when
    // the page capture is still marked incomplete (for example, a late
    // control/resource mutation). Keep `complete=false` in the evidence; it
    // remains visible to the model and still gates control-only evidence.
    relevant: sourceKinds.includes("body") || observation.complete === true && sourceKinds.length > 0,
  };
}

function observationSource(observation: AgentObservation): { readonly kind?: "body" | "controls" | "authorized-screen"; readonly url?: string } {
  const text = observation.fields?.["page:text"];
  const page = text && typeof text === "object" && !Array.isArray(text) ? text as JsonObject : undefined;
  const body = typeof page?.value === "string" && page.value.trim().length > 0;
  const hasControls = Object.keys(observation.fields ?? {}).some((key) => key !== "page:text");
  const kind = observation.image !== undefined
    ? "authorized-screen"
    : body
      ? "body"
      : hasControls
        ? "controls"
        : undefined;
  const url = safeSourceUrl(extractUrl(observation.summary));
  return { ...(kind === undefined ? {} : { kind }), ...(url === undefined ? {} : { url }) };
}

function safeSourceUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`.slice(0, 500);
  } catch {
    return undefined;
  }
}

function memorySafeText(value: string, max: number): string {
  const clean = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")
    .replace(/-----BEGIN[\s\S]*?-----END[^-]+-----/giu, "[redacted credential]")
    .replace(/((?:password|passwd|passcode|token|secret|api[_ -]?key|authorization|csrf|密码|口令|令牌|密钥)\s*(?:is|是|为|[:=])\s*)(?:Bearer\s+)?[^\s,，;；。.!！?？]+/giu, "$1[redacted]")
    .replace(/((?:password|passwd|passcode|token|secret|api[_ -]?key|口令|令牌|密钥)\s+)(?!(?:is|是|为)(?:\s|$))(?:Bearer\s+)?[^\s,，;；。.!！?？]+/giu, "$1[redacted]")
    .replace(/(Bearer\s+)[^\s,，;；]+/giu, "$1[redacted]")
    .trim();
  return clean.slice(0, max);
}

/** Keep only exact source fragments; never label unrelated page text as a quote. */
function sourceExcerptsForRead(text: string, answer: string): readonly string[] {
  return extractRelevantExcerpts(text, answer);
}

function extractUrl(summary: string): string | undefined {
  const match = /https?:\/\/[^\s·]+/iu.exec(summary);
  return match?.[0];
}

function extractRelevantExcerpts(text: string, answer: string): readonly string[] {
  const tokens = answerTokens(answer);
  const excerpts: string[] = [];
  for (const token of tokens) {
    const index = text.toLocaleLowerCase().indexOf(token.toLocaleLowerCase());
    if (index < 0) continue;
    const start = Math.max(0, index - 180);
    const end = Math.min(text.length, index + token.length + 260);
    const excerpt = text.slice(start, end).trim();
    if (excerpt && !excerpts.includes(excerpt)) excerpts.push(excerpt);
    if (excerpts.length >= 3) break;
  }
  return excerpts;
}

function extractRelatedFields(fields: JsonObject | undefined, answer: string): readonly JsonObject[] {
  if (!fields) return [];
  const tokens = answerTokens(answer);
  const candidates: JsonObject[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (key === "page:text" || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as JsonObject;
    const searchable = Object.values(record).filter((item): item is string => typeof item === "string").join(" ").toLocaleLowerCase();
    if (tokens.length > 0 && !tokens.some((token) => searchable.includes(token.toLocaleLowerCase()))) continue;
    const safe: JsonObject = { key };
    for (const fieldKey of ["reference", "role", "name", "id", "type", "visible", "editable", "disabled"] as const) {
      const item = record[fieldKey];
      if (typeof item === "string" || typeof item === "boolean") safe[fieldKey] = item;
    }
    candidates.push(safe);
    if (candidates.length >= 8) break;
  }
  if (candidates.length === 0 && tokens.length > 0) {
    for (const [key, value] of Object.entries(fields)) {
      if (key === "page:text" || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as JsonObject;
      const safe: JsonObject = { key };
      for (const fieldKey of ["reference", "role", "name", "id", "type", "visible", "editable", "disabled"] as const) {
        const item = record[fieldKey];
        if (typeof item === "string" || typeof item === "boolean") safe[fieldKey] = item;
      }
      candidates.push(safe);
      if (candidates.length >= 8) break;
    }
  }
  return candidates;
}

function answerTokens(answer: string): readonly string[] {
  const tokens = new Set<string>();
  for (const match of answer.matchAll(/https?:\/\/[^\s]+|\d{1,2}(?::\d{2})?|[A-Za-z]{3,}|[\u3400-\u9fff]{2,}/gu)) {
    const token = match[0]?.replace(/[，。；：、,.!?！？)）]+$/u, "");
    if (token && token.length >= 2) tokens.add(token);
  }
  return [...tokens].slice(0, 24);
}

function objectiveClaimChecks(text: string, answer: string, sourceUrl: string | undefined): { supported: boolean; checks: readonly JsonObject[] } {
  const checks: JsonObject[] = [];
  const answerTimes = extractClockMinutes(answer);
  const sourceTimes = extractClockMinutes(text);
  for (const minutes of answerTimes) checks.push({ kind: "time", value: minutes, sourceMatched: sourceTimes.includes(minutes) });
  const answerNumbers = extractObjectiveNumbers(answer);
  const sourceNumbers = extractObjectiveNumbers(text);
  for (const value of answerNumbers) checks.push({ kind: "number", value, sourceMatched: sourceNumbers.includes(value) });
  const answerUrls = [...answer.matchAll(/https?:\/\/[^\s)\]}>]+/giu)].map((match) => match[0]?.replace(/[.,。；;]+$/u, "")).filter((value): value is string => Boolean(value));
  for (const url of answerUrls) checks.push({ kind: "url", value: url, sourceMatched: sourceUrl === url });
  checks.push(...checkStatusClaims(text, answer).claims);
  const location = extractLocationClaim(answer);
  if (location !== undefined) checks.push({ kind: "location", value: location, sourceMatched: text.toLocaleLowerCase().includes(location.toLocaleLowerCase()) });
  return { supported: checks.every((check) => check.sourceMatched === true), checks };
}

function extractClockMinutes(text: string): readonly number[] {
  const minutes: number[] = [];
  const clockMatches = [
    ...text.matchAll(/(?<!\d)(\d{1,2})\s*(?::|：)\s*(\d{2})\s*(a\.?m\.?|p\.?m\.?)?/giu),
    ...text.matchAll(/(?<!\d)(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)\b/giu),
  ];
  for (const match of clockMatches) {
    const hour = Number(match[1]);
    const minute = match[2] === undefined ? 0 : Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59) continue;
    const meridiem = (match[3] ?? match[2])?.replace(/\./gu, "").toLocaleLowerCase();
    const normalizedHour = meridiem === "pm" && hour < 12 ? hour + 12 : meridiem === "am" && hour === 12 ? 0 : hour;
    minutes.push(normalizedHour * 60 + minute);
  }
  return [...new Set(minutes)];
}

/** Numeric claims exclude clock digits and URLs, but retain ordinary counts/prices. */
function extractObjectiveNumbers(text: string): readonly string[] {
  const withoutUrls = text.replace(/https?:\/\/[^\s)\]}>]+/giu, " ");
  const withoutClocks = withoutUrls.replace(/(?<!\d)\d{1,2}\s*(?:(?::|：)\s*\d{2}|a\.?m\.?|p\.?m\.?)\b/giu, " ");
  const values: string[] = [];
  for (const match of withoutClocks.matchAll(/(?<![\w])\d[\d,.]*(?![\w])/gu)) {
    const value = normalizeNumberClaim(match[0] ?? "");
    if (value !== undefined && !values.includes(value)) values.push(value);
  }
  return values;
}

function normalizeNumberClaim(value: string): string | undefined {
  const compact = value.replace(/\.$/u, "");
  if (!/^\d[\d,.]*$/u.test(compact)) return undefined;
  const separators = [...compact.matchAll(/[.,]/gu)].map((match) => match.index ?? -1).filter((index) => index >= 0);
  let normalized = compact;
  if (separators.length > 0) {
    const last = separators.at(-1) ?? -1;
    const fractionalDigits = compact.length - last - 1;
    const decimal = fractionalDigits >= 1 && fractionalDigits <= 2;
    if (decimal) normalized = `${compact.slice(0, last).replace(/[.,]/gu, "")}.${compact.slice(last + 1)}`;
    else normalized = compact.replace(/[.,]/gu, "");
  }
  if (!/^\d+(?:\.\d+)?$/u.test(normalized)) return undefined;
  const number = Number(normalized);
  return Number.isFinite(number) ? String(number) : undefined;
}

function extractLocationClaim(answer: string): string | undefined {
  if (/(?:未核实|未确认|未列出|无法|not verified|not listed|unable|unknown)/iu.test(answer)) return undefined;
  const match = /(?:地址|地点|位置)\s*(?:是|为|在|:|：)|(?:address|location)\s*(?:is|at|in|:)/iu.exec(answer)
    ?? /(?:位于|located\s+(?:at|in))\s*/iu.exec(answer);
  if (!match || match.index === undefined) return undefined;
  const phrase = answer.slice(match.index + match[0].length).split(/[。.!！?？\n;,，；]/u)[0]?.trim() ?? "";
  return phrase.length >= 2 ? phrase : undefined;
}

function decisionSummary(decision: ProviderResponse["decision"]): JsonValue {
  if (decision.kind === "observe") return toJson({ kind: decision.kind, request: decision.request });
  if (decision.kind === "clarify") return toJson({ kind: decision.kind, question: decision.question });
  if (decision.kind === "finish") return toJson({ kind: decision.kind, status: decision.status, summary: decision.summary });
  return toJson({ kind: decision.kind, steps: decision.steps.map((step) => ({ id: step.id, action: step.action, effect: step.effect, target: step.target, argumentKeys: Object.keys(step.arguments).sort() })) });
}

function decisionSignature(decision: ProviderResponse["decision"]): JsonValue {
  if (decision.kind !== "act") return decisionSummary(decision);
  const first = decision.steps[0];
  if (first === undefined) return { kind: decision.kind, step: null };
  return toJson({
    kind: decision.kind,
    step: {
      action: first.action,
      effect: first.effect,
      target: stableTarget(first.target),
      argumentKeys: Object.keys(first.arguments).sort(),
    },
  });
}

function stableTarget(target: { readonly reference?: string; readonly coordinates?: readonly [number, number]; }): JsonValue {
  if (typeof target.reference === "string" && target.reference.trim()) return { reference: target.reference.trim() };
  if (Array.isArray(target.coordinates) && target.coordinates.length === 2 && target.coordinates.every((value) => Number.isFinite(value))) {
    return { coordinates: [target.coordinates[0], target.coordinates[1]] };
  }
  return {};
}

function observationTextLength(observation: AgentObservation): number {
  const page = observation.fields?.["page:text"];
  if (!page || typeof page !== "object" || Array.isArray(page)) return 0;
  const value = (page as JsonObject).value;
  return typeof value === "string" ? value.length : 0;
}

function backendIdFromObservation(observation: AgentObservation): string | undefined {
  const value = observation.fields?.["backend.id"];
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const scalar = (value as JsonObject).value;
  return typeof scalar === "string" && scalar.trim() ? scalar.trim() : undefined;
}

function observationFingerprint(observation: AgentObservation): { readonly fingerprint: string; readonly imageBytes?: number; readonly imageDigest?: string } {
  const projected = projectObservationForModel(observation);
  const imageDigest = observation.image === undefined
    ? undefined
    : createHash("sha256").update(observation.image.dataBase64).digest("hex");
  // Summary may carry backend/epoch decoration that changes on the first
  // routing observation without any visible UI change. Compare the projected
  // page state and image digest, not that diagnostic label or observation id.
  const { id: _observationId, summary: _summary, ...withoutIdentity } = projected;
  const scope = observationScope(observation);
  return {
    fingerprint: stableDigest({ scope, ...withoutIdentity, ...(imageDigest === undefined ? {} : { imageDigest }) }),
    ...(observation.image === undefined ? {} : { imageBytes: observation.image.dataBase64.length, imageDigest }),
  };
}

function observationScope(observation: AgentObservation): JsonObject {
  const fields = observation.fields ?? {};
  const scalar = (key: string): string | number | undefined => {
    const value = fields[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) return typeof value === "string" || typeof value === "number" ? value : undefined;
    const candidate = (value as JsonObject).value;
    return typeof candidate === "string" || typeof candidate === "number" ? candidate : undefined;
  };
  const sourceUrl = scalar("page:url") ?? extractSummaryUrl(observation.summary);
  return {
    ...(scalar("backend.id") === undefined ? {} : { backendId: scalar("backend.id")! }),
    ...(scalar("backend.environmentId") === undefined ? {} : { environmentId: scalar("backend.environmentId")! }),
    ...(scalar("backend.epoch") === undefined ? {} : { backendEpoch: scalar("backend.epoch")! }),
    ...(sourceUrl === undefined ? {} : { sourceUrl: normalizeScopeUrl(String(sourceUrl)) }),
  };
}

function extractSummaryUrl(summary: string): string | undefined {
  const match = /https?:\/\/[^\s·\]]+/iu.exec(summary);
  return match?.[0];
}

function normalizeScopeUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.slice(0, 500);
  } catch {
    return value.slice(0, 500);
  }
}

function compactNoticeText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const clean = value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** Tool history carries a compact model result, never the raw CDP observation. */
function compactHistoryOutput(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(compactHistoryOutput);
  if (!value || typeof value !== "object") return value;
  const record = value as JsonObject;
  if (Array.isArray(record.receipts)) return compactExecutionReceipt(record);
  if (looksLikeObservation(record)) return compactRawObservation(record);
  const result: JsonObject = {};
  for (const [key, entry] of Object.entries(record)) {
    if (/^(?:body|raw|image|screenshot|audio|cookie|authorization|token|password|secret|dataBase64|base64|html|dom|elements|forms)$/iu.test(key)) continue;
    // Verification is exposed through the one-turn progress projection. Do
    // not replay an old unconfirmed envelope from tool history after an
    // asynchronous verifier may have settled the durable operation.
    if (key === "verification") continue;
    if ((key === "observation" || key === "before" || key === "after") && entry && typeof entry === "object" && !Array.isArray(entry)) {
      result[key] = looksLikeObservation(entry as JsonObject) ? compactRawObservation(entry as JsonObject) : compactHistoryOutput(entry);
    } else {
      result[key] = compactHistoryOutput(entry);
    }
  }
  return result;
}

/**
 * Execution receipts are private Host evidence, not a second page transcript.
 * Keep the state needed to explain a failure or bind the next observation, but
 * never replay the full browser before/after DOM in every model turn.
 */
function compactExecutionReceipt(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["status", "reason", "message", "taskId", "revision", "controlGeneration", "generation", "operationId", "actionKind", "dispatched", "uncertain"] as const) {
    if (value[key] !== undefined) result[key] = value[key]!;
  }
  const receipts = value.receipts;
  if (Array.isArray(receipts)) result.receipts = receipts.map((entry) => compactStepReceipt(entry));
  return result;
}

function compactStepReceipt(value: JsonValue): JsonValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as JsonObject;
  const result: JsonObject = {};
  for (const key of ["status", "reason", "message", "taskId", "revision", "controlGeneration", "generation", "operationId", "actionKind", "dispatched", "uncertain"] as const) {
    if (record[key] !== undefined) result[key] = record[key]!;
  }
  if (record.browser && typeof record.browser === "object" && !Array.isArray(record.browser)) result.browser = compactBrowserReceipt(record.browser as JsonObject);
  if (record.inspection && typeof record.inspection === "object" && !Array.isArray(record.inspection)) result.inspection = compactInspection(record.inspection as JsonObject);
  return result;
}

function compactBrowserReceipt(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["status", "pageId", "pageGeneration", "reason"] as const) {
    if (value[key] !== undefined) result[key] = value[key]!;
  }
  for (const key of ["before", "after"] as const) {
    const observation = value[key];
    if (observation && typeof observation === "object" && !Array.isArray(observation)) result[key] = compactObservationReceipt(observation as JsonObject);
  }
  return result;
}

function compactObservationReceipt(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["observationId", "pageId", "url", "title", "complete", "observationMode", "query"] as const) {
    if (value[key] !== undefined) result[key] = value[key]!;
  }
  if (typeof value.text === "string") result.textLength = value.text.length;
  if (Array.isArray(value.elements)) result.elementCount = value.elements.length;
  if (Array.isArray(value.forms)) result.formCount = value.forms.length;
  if (typeof value.fingerprint === "string") result.fingerprint = value.fingerprint;
  return result;
}

function compactInspection(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["pageId", "domMutationVersion", "url", "fingerprint", "focused", "targetIsTopmost", "pageComplete"] as const) {
    if (value[key] !== undefined) result[key] = value[key]!;
  }
  const element = value.element;
  if (element && typeof element === "object" && !Array.isArray(element)) {
    const item = element as JsonObject;
    const compactElement: JsonObject = {};
    for (const key of ["index", "tag", "role", "name", "type", "visible", "obstructed", "disabled", "editable", "fingerprint"] as const) {
      if (item[key] !== undefined) compactElement[key] = item[key]!;
    }
    result.element = compactElement;
  }
  return result;
}

function looksLikeObservation(value: JsonObject): boolean {
  return (typeof value.observationId === "string" || typeof value.id === "string") && (Array.isArray(value.elements) || typeof value.text === "string" || value.fields !== undefined);
}

function compactRawObservation(value: JsonObject): JsonObject {
  if (typeof value.id === "string" && value.fields !== undefined) {
    const projected = projectObservationForModel({
      id: value.id,
      summary: typeof value.summary === "string" ? value.summary : "browser observation",
      complete: value.complete === true,
      fields: isJsonObject(value.fields) ? value.fields : undefined,
    });
    const { text, ...withoutText } = projected;
    return { ...withoutText, ...(typeof text === "string" ? { textLength: text.length } : {}) };
  }
  const elements = Array.isArray(value.elements) ? value.elements : [];
  const fields: JsonObject = {};
  if (typeof value.text === "string") fields["page:text"] = { value: value.text };
  for (const element of elements.slice(0, 128)) {
    if (!element || typeof element !== "object" || Array.isArray(element)) continue;
    const item = element as JsonObject;
    const index = typeof item.index === "number" ? item.index : undefined;
    if (index === undefined) continue;
    const role = typeof item.role === "string" ? item.role : undefined;
    const name = typeof item.name === "string" ? item.name : undefined;
    const reference = role && name ? `role:${role}|${name}` : typeof item.id === "string" ? `css:#${item.id}` : `control:${index}`;
    fields[`control:${index}`] = {
      reference,
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.type === "string" ? { type: item.type } : {}),
      ...(typeof item.editable === "boolean" ? { editable: item.editable } : {}),
      ...(typeof item.visible === "boolean" ? { visible: item.visible } : {}),
      ...(typeof item.obstructed === "boolean" ? { obstructed: item.obstructed } : {}),
    };
  }
  const url = typeof value.url === "string" ? value.url : "";
  const title = typeof value.title === "string" ? value.title : "browser observation";
  const projected = projectObservationForModel({
    id: typeof value.observationId === "string" ? value.observationId : "observation",
    summary: `${title}${url ? ` · ${url}` : ""}`,
    complete: value.complete === true,
    fields,
  });
  const { text, ...withoutText } = projected;
  return { ...withoutText, ...(typeof text === "string" ? { textLength: text.length } : {}) };
}

function normalizeProgress(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.slice(-16).map(normalizeProgress);
  if (value && typeof value === "object") {
    const result: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
      if (/^(?:observation|before|after)$/iu.test(key)) {
        // Feedback is used for bounded progress accounting, not evidence
        // storage. Keep only presence so screenshots, DOM and private
        // post-action state never enter the diagnostic JSONL.
        result[`${key}Present`] = true;
        continue;
      }
      if (/^(?:observationId|pageGeneration|intentId|requestId|eventId|createdAt|updatedAt|recordedAt|capturedAt|checkedAt|image|screenshot|audio|cookie|authorization|token|password|secret|dataBase64|base64|html|dom|elements|forms|rawStructured)$/iu.test(key)) continue;
      result[key] = normalizeProgress(entry);
    }
    return result;
  }
  return typeof value === "string" && value.length > 2_000 ? `${value.slice(0, 2_000)}…` : value;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function toJson(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(toJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toJson(entry)]));
  return String(value);
}
