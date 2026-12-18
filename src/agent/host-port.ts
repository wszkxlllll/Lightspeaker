import { appendFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { buildProviderRequest } from "./context.js";
import { stableDigest } from "../shared/ids.js";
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
  readonly proposalSignature: string;
  noProgressSignature?: string;
  noProgressCount: number;
  blocked: boolean;
}

interface ProgressState {
  readonly signature: string;
  readonly count: number;
  readonly blocked: boolean;
  readonly blockedProposal?: string;
  readonly blockedCount?: number;
}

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

  public constructor(
    private readonly provider: ModelProvider,
    private readonly browser: HostBrowserPort,
    private readonly traceFile?: string,
  ) {}

  public async next(input: { readonly task: HostTaskView; readonly signal: AbortSignal }): Promise<{ requestId: string; proposal: HostProposal }> {
    const task = input.task;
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
    const observation = await this.browser.observeForAgent(task, input.signal);
    const taskInput: AgentTaskInput = {
      taskId: task.taskId,
      revision: task.revision,
      controlGeneration: task.controlGeneration,
      userRequest: task.userRequest ?? "",
      facts: (task.facts ?? []).map((fact) => ({ key: fact.key, value: toJson(fact.value), ...(fact.source ? { source: fact.source } : {}) })),
      observations: [observation],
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
      tools: request.tools.map((tool) => tool.name),
      observation: { id: observation.id, summary: observation.summary, complete: observation.complete, fieldKeys: Object.keys(observation.fields ?? {}), textLength: observationTextLength(observation) },
    });
    const response = await this.provider.decide(request, { signal: input.signal });
    // The Host currently authorizes only the first act step.  Compare the
    // executable step's stable target identity, rather than model prose or a
    // later batch step, so a repeated blocked click with a rewritten
    // description cannot consume the whole turn budget.
    const proposalSignature = stableJson(decisionSignature(response.decision));
    this.pending.set(task.taskId, { response, proposalSignature, noProgressCount: 0, blocked: false });
    await this.trace({ type: "model.response", taskId: task.taskId, revision: task.revision, requestId, responseId: response.responseId, usage: response.usage ?? null, decision: decisionSummary(response.decision) });
    return { requestId, proposal: toHostProposal(task.taskId, task.revision, task.controlGeneration, response.decision) };
  }

  public record(taskId: string, output: unknown): void {
    const turn = this.pending.get(taskId);
    if (turn === undefined) return;
    const result = toJson(output);
    const signature = stableJson({ proposal: turn.proposalSignature, result: normalizeProgress(result) });
    const previous = this.progress.get(taskId);
    const resultRecord = result && typeof result === "object" && !Array.isArray(result) ? result as JsonObject : undefined;
    const reviewNeedsEvidence = resultRecord?.kind === "review" && resultRecord.status === "needs_evidence";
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
    history.push({ role: "tool", content: [{ type: "tool_result", result: { callId: call.id, output: result } }] });
    this.histories.set(taskId, history.slice(-32));
  }

  public cancel(taskId: string): void {
    this.histories.delete(taskId);
    this.pending.delete(taskId);
    this.progress.delete(taskId);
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

function toHostProposal(taskId: string, revision: number, generation: number, decision: ProviderResponse["decision"]): HostProposal {
  if (decision.kind === "observe") return { kind: "observe", taskId, revision, generation, request: decision.request };
  if (decision.kind === "clarify") return { kind: "clarify", taskId, revision, generation, question: decision.question };
  if (decision.kind === "finish") return { kind: "finish", taskId, revision, generation, result: { status: decision.status, summary: decision.summary } };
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
