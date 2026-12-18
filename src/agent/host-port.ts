import { appendFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { buildProviderRequest, projectObservationForModel } from "./context.js";
import { checkStatusClaims } from "./evidence.js";
import { validateActProposal } from "./tool-schema.js";
import { stableDigest } from "../shared/ids.js";
import { isJsonObject } from "../provider/contracts.js";
import type { AgentObservation, AgentTaskInput } from "./contracts.js";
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
}

interface HostBrowserPort {
  observeForAgent(task: HostTaskView, signal: AbortSignal): Promise<AgentObservation>;
  capabilities(): GuiBackendCapabilities;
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
}

interface ProgressState {
  readonly signature: string;
  readonly count: number;
  readonly blocked: boolean;
  readonly blockedProposal?: string;
  readonly blockedCount?: number;
}

interface CachedObservation {
  readonly revision: number;
  readonly generation: number;
  readonly observation: AgentObservation;
}

interface SentObservation {
  readonly revision: number;
  readonly generation: number;
  readonly observationId: string;
}

interface DeferredFinish {
  readonly decision: Extract<ProviderResponse["decision"], { kind: "finish" }>;
  readonly revision: number;
  readonly generation: number;
  readonly observation: AgentObservation;
}

const MAX_HISTORY_ITEMS = 12;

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
  private readonly reuseObservation = new Map<string, CachedObservation>();
  private readonly deferredFinishes = new Map<string, DeferredFinish>();
  private readonly lastObservations = new Map<string, AgentObservation>();
  private readonly sentObservations = new Map<string, SentObservation>();

  public constructor(
    private readonly provider: ModelProvider,
    private readonly browser: HostBrowserPort,
    private readonly traceFile?: string,
  ) {}

  public async next(input: { readonly task: HostTaskView; readonly signal: AbortSignal }): Promise<{ requestId: string; proposal: HostProposal }> {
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
    const deferred = this.deferredFinishes.get(task.taskId);
    if (deferred !== undefined) {
      if (deferred.revision !== task.revision || deferred.generation !== task.controlGeneration) {
        this.deferredFinishes.delete(task.taskId);
      } else {
        this.deferredFinishes.delete(task.taskId);
        const observation = this.lastObservations.get(task.taskId) ?? deferred.observation;
        await this.trace({ type: "model.finish.ready", taskId: task.taskId, revision: task.revision, observationId: observation.id });
        return { requestId: `finish-${randomUUID()}`, proposal: toHostProposal(task.taskId, task.revision, task.controlGeneration, deferred.decision, observation, task) };
      }
    }
    const previous = this.progress.get(task.taskId);
    if (previous?.blocked) {
      this.pending.delete(task.taskId);
      this.progress.delete(task.taskId);
      await this.trace({ type: "no_progress.blocked", taskId: task.taskId, revision: task.revision });
      return {
        requestId: `guard-${randomUUID()}`,
        proposal: { kind: "clarify", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, question: "当前页面在重复操作后没有提供新的证据；是否要换一个查找范围或由你接管？" },
      };
    }
    const cached = this.reuseObservation.get(task.taskId);
    const observation = cached?.revision === task.revision && cached.generation === task.controlGeneration
      ? cached.observation
      : await this.browser.observeForAgent(task, input.signal);
    if (cached !== undefined) this.reuseObservation.delete(task.taskId);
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
      capabilities: this.browser.capabilities(),
      history: this.histories.get(task.taskId) ?? [],
    };
    const requestId = `model-${randomUUID()}`;
    const request = buildProviderRequest(taskInput, taskInput.history ?? [], requestId);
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
      observation: { id: observation.id, summary: observation.summary, complete: observation.complete, fieldKeys: Object.keys(observation.fields ?? {}), textLength: observationTextLength(observation), imageAttached: modelObservation.image !== undefined, repeated: repeatedObservation },
    });
    const response = await this.provider.decide(request, { signal: input.signal });
    this.sentObservations.set(task.taskId, { revision: task.revision, generation: task.controlGeneration, observationId: observation.id });
    if (response.decision.kind === "finish") {
      const finishProposal = toHostProposal(task.taskId, task.revision, task.controlGeneration, response.decision, observation, task);
      if (finishProposal.kind === "finish" && response.decision.status !== "blocked") {
        this.deferredFinishes.set(task.taskId, { decision: response.decision, revision: task.revision, generation: task.controlGeneration, observation });
        await this.trace({ type: "model.finish.prepare_read", taskId: task.taskId, revision: task.revision, observationId: observation.id });
        return { requestId, proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page" } } };
      }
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
    }
    // The Host currently authorizes only the first act step.  Compare the
    // executable step's stable target identity, rather than model prose or a
    // later batch step, so a repeated blocked click with a rewritten
    // description cannot consume the whole turn budget.
    const proposalSignature = stableJson(decisionSignature(response.decision));
    this.pending.set(task.taskId, { response, observation, revision: task.revision, generation: task.controlGeneration, proposalSignature, noProgressCount: 0, blocked: false });
    await this.trace({ type: "model.response", taskId: task.taskId, revision: task.revision, requestId, responseId: response.responseId, usage: response.usage ?? null, decision: decisionSummary(response.decision) });
    return { requestId, proposal: toHostProposal(task.taskId, task.revision, task.controlGeneration, response.decision, observation, task) };
  }

  public record(taskId: string, output: unknown): void {
    const turn = this.pending.get(taskId);
    if (turn === undefined) return;
    const result = toJson(output);
    const resultRecordForObservation = result && typeof result === "object" && !Array.isArray(result) ? result as JsonObject : undefined;
    if (resultRecordForObservation?.kind === "observe") {
      const observed = agentObservationFromRaw(resultRecordForObservation.observation);
      if (observed !== undefined) this.lastObservations.set(taskId, observed);
    }
    const signature = stableJson({ proposal: turn.proposalSignature, result: normalizeProgress(result) });
    const previous = this.progress.get(taskId);
    const resultRecord = result && typeof result === "object" && !Array.isArray(result) ? result as JsonObject : undefined;
    const reviewNeedsEvidence = resultRecord?.kind === "review" && resultRecord.status === "needs_evidence";
    if (reviewNeedsEvidence) {
      this.reuseObservation.set(taskId, { revision: turn.revision, generation: turn.generation, observation: turn.observation });
    } else {
      this.reuseObservation.delete(taskId);
    }
    const blockedCount = reviewNeedsEvidence && previous?.blockedProposal === turn.proposalSignature
      ? (previous.blockedCount ?? 0) + 1
      : reviewNeedsEvidence
        ? 1
        : previous?.blockedCount ?? 0;
    const sameResult = previous?.signature === signature;
    const progress: ProgressState = reviewNeedsEvidence
      ? {
          signature,
          count: sameResult ? previous!.count + 1 : 0,
          blocked: blockedCount >= 2,
          blockedProposal: turn.proposalSignature,
          blockedCount,
        }
      : resultRecord?.kind === "observe" && previous?.blockedProposal !== undefined
        ? {
            signature,
            count: previous.count,
            blocked: previous.blocked,
            blockedProposal: previous.blockedProposal,
            blockedCount: previous.blockedCount,
          }
        : sameResult
          ? { signature, count: previous!.count + 1, blocked: true }
          : { signature, count: 0, blocked: false };
    this.progress.set(taskId, progress);
    void this.trace({ type: "execution.feedback", taskId, noProgress: progress.blocked, result: normalizeProgress(result) });
    const call = turn.response.toolCall;
    if (call === undefined) return;
    const history = this.histories.get(taskId) ?? [];
    history.push({ role: "assistant", ...(turn.response.continuation?.length ? { continuation: turn.response.continuation } : { calls: [call] }) });
    history.push({ role: "tool", content: [{ type: "tool_result", result: { callId: call.id, output: compactHistoryOutput(result) } }] });
    this.histories.set(taskId, history.slice(-MAX_HISTORY_ITEMS));
  }

  public cancel(taskId: string): void {
    this.histories.delete(taskId);
    this.pending.delete(taskId);
    this.progress.delete(taskId);
    this.reuseObservation.delete(taskId);
    this.deferredFinishes.delete(taskId);
    this.lastObservations.delete(taskId);
    this.sentObservations.delete(taskId);
  }

  public resumeApproved(taskId: string): void {
    const turn = this.pending.get(taskId);
    if (turn !== undefined) turn.resumeApproved = true;
  }

  public async close(): Promise<void> {
    await this.provider.close?.();
  }

  private async trace(entry: Record<string, unknown>): Promise<void> {
    if (!this.traceFile) return;
    try { await appendFile(this.traceFile, `${JSON.stringify({ recordedAt: new Date().toISOString(), ...entry })}\n`, { encoding: "utf8" }); } catch { /* diagnostic only */ }
  }
}

type HostProposal =
  | { readonly kind: "observe"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly request: unknown }
  | { readonly kind: "act"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly action: unknown }
  | { readonly kind: "clarify"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly question: string }
  | { readonly kind: "finish"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly result: unknown };

function isHostAgentContext(value: unknown): value is HostAgentContext {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Boolean(record.provider && typeof (record.provider as ModelProvider).decide === "function" && record.browser && typeof (record.browser as HostBrowserPort).observeForAgent === "function" && typeof (record.browser as HostBrowserPort).capabilities === "function");
}

function toHostProposal(taskId: string, revision: number, generation: number, decision: ProviderResponse["decision"], observation?: AgentObservation, task?: HostTaskView): HostProposal {
  if (decision.kind === "observe") return { kind: "observe", taskId, revision, generation, request: decision.request };
  if (decision.kind === "clarify") {
    const question = isApprovalRequest(decision.question)
      ? "当前模型没有提出可审查的提交动作；系统未生成审批单，也不会将普通回答视为授权。请补充缺失的业务字段，或让模型提出 effect=commit 的动作。"
      : decision.question;
    return { kind: "clarify", taskId, revision, generation, question };
  }
  if (decision.kind === "finish") {
    const evidence = observation === undefined ? undefined : observationEvidence(observation, decision.summary, taskId, revision, generation);
    const result = {
      status: decision.status,
      summary: decision.summary,
      ...(evidence === undefined ? {} : { evidence }),
      ...(verifiedOperationId(task) === undefined ? {} : { operationId: verifiedOperationId(task) }),
    };
    if (decision.status === "partial" || decision.status === "blocked") {
      return { kind: "finish", taskId, revision, generation, result };
    }
    if (isCommitTask(task) && verifiedOperationId(task) === undefined) {
      return {
        kind: "clarify",
        taskId,
        revision,
        generation,
        question: "业务写入尚未有独立验证的成功事实；未生成可核验结案依据。请先形成 effect=commit 的提交动作，或明确缺少的业务字段。",
      };
    }
    if (evidence === undefined || evidence.relevant !== true) {
      return {
        kind: "clarify",
        taskId,
        revision,
        generation,
        question: "当前观察没有与这段回答直接对应的官网原文或可核对字段；我不会把它作为可信结果结案。是否要继续查找？",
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
    },
  };
}

function isApprovalRequest(question: string): boolean {
  const text = question.trim();
  if (!text) return false;
  if (/(?:\bapprove(?:d|al)?\b|\breject(?:ed|ion)?\b|phone\s+approval|批准|审批|拒绝|授权)/iu.test(text)) return true;
  return /(?:\b(?:should|shall|can|may)\b|是否|要不要|可以不可以).{0,40}(?:\bsend\b|\bsubmit\b|\bsave\b|发送|提交|保存)/iu.test(text);
}

function isCommitTask(task: HostTaskView | undefined): boolean {
  return task?.scope?.maxEffect === "commit" || task?.scope?.allowCommit === true;
}

function verifiedOperationId(task: HostTaskView | undefined): string | undefined {
  if (!isCommitTask(task)) return undefined;
  for (const fact of task?.facts ?? []) {
    if (fact.key !== "execution" || !fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const value = fact.value as Record<string, unknown>;
    const verification = value.verification;
    if (!verification || typeof verification !== "object" || Array.isArray(verification)) continue;
    const verificationRecord = verification as Record<string, unknown>;
    const status = verificationRecord.status;
    const verificationResult = verificationRecord.result;
    const resultRecord = verificationResult && typeof verificationResult === "object" && !Array.isArray(verificationResult)
      ? verificationResult as Record<string, unknown>
      : undefined;
    const businessVerified = value.businessVerified === true || resultRecord?.businessVerified === true || resultRecord?.status === "verified";
    if (!businessVerified) continue;
    const proposal = value.proposal;
    const proposalOperationId = proposal && typeof proposal === "object" && !Array.isArray(proposal)
      ? (proposal as Record<string, unknown>).operationId
      : undefined;
    const operationId = value.operationId ?? verificationRecord.operationId ?? proposalOperationId;
    if ((status === "confirmed" || status === "verified") && typeof operationId === "string" && operationId.trim()) return operationId;
  }
  return undefined;
}

/** Keep the completion proof compact; the full page remains at the browser/model boundary. */
function observationEvidence(observation: AgentObservation, answer: string, taskId: string, revision: number, generation: number): JsonObject {
  const page = observation.fields?.["page:text"];
  const pageRecord = page && typeof page === "object" && !Array.isArray(page) ? page as JsonObject : undefined;
  const text = typeof pageRecord?.value === "string" ? pageRecord.value : undefined;
  const sourceUrl = extractUrl(observation.summary);
  const sourceExcerpts = text === undefined ? [] : extractRelevantExcerpts(text, answer);
  const relatedFields = extractRelatedFields(observation.fields, answer);
  const claims = text === undefined ? { supported: false, checks: [] as readonly JsonObject[] } : objectiveClaimChecks(text, answer, sourceUrl);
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
    relevant: sourceUrl !== undefined && claims.supported && (sourceExcerpts.length > 0 || relatedFields.length > 0),
  };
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
  const tokens = answerTokens(answer);
  if (!fields || tokens.length === 0) return [];
  const result: JsonObject[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (key === "page:text" || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as JsonObject;
    const searchable = Object.values(record).filter((item): item is string => typeof item === "string").join(" ").toLocaleLowerCase();
    if (!tokens.some((token) => searchable.includes(token.toLocaleLowerCase()))) continue;
    result.push({ key, ...record });
    if (result.length >= 8) break;
  }
  return result;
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

function agentObservationFromRaw(value: JsonValue | undefined): AgentObservation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as JsonObject;
  if (typeof record.id === "string" && isJsonObject(record.fields)) {
    return { id: record.id, summary: typeof record.summary === "string" ? record.summary : "browser observation", complete: record.complete === true, fields: record.fields };
  }
  if (typeof record.observationId !== "string" || !Array.isArray(record.elements)) return undefined;
  const fields: JsonObject = {};
  if (typeof record.text === "string") fields["page:text"] = { value: record.text, visible: true, source: "body.innerText" };
  for (const element of record.elements.slice(0, 160)) {
    if (!element || typeof element !== "object" || Array.isArray(element)) continue;
    const item = element as JsonObject;
    if (typeof item.index !== "number") continue;
    const role = typeof item.role === "string" ? item.role : undefined;
    const name = typeof item.name === "string" ? item.name : undefined;
    const reference = role && name ? `role:${role}|${name}` : typeof item.id === "string" ? `css:#${item.id}` : `control:${item.index}`;
    fields[`control:${item.index}`] = {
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
  const url = typeof record.url === "string" ? record.url : "";
  const title = typeof record.title === "string" ? record.title : "browser observation";
  return { id: record.observationId, summary: `${title}${url ? ` · ${url}` : ""}`, complete: record.complete === true, fields };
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
  if (Array.isArray(value)) return value.map(normalizeProgress);
  if (value && typeof value === "object") {
    const result: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
      if (/^(?:observationId|pageGeneration|intentId|requestId|eventId|createdAt|updatedAt|recordedAt|capturedAt|checkedAt)$/iu.test(key)) continue;
      result[key] = normalizeProgress(entry);
    }
    return result;
  }
  return value;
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
