import { buildProviderRequest } from "../agent/context.js";
import type { AgentObservation, AgentTaskInput } from "../agent/contracts.js";
import { AgentLoop } from "../agent/loop.js";
import type { ModelProvider, ProviderInputItem, ProviderResponse } from "../provider/contracts.js";
import { newId } from "../shared/ids.js";
import type { HostBrowserFacade } from "./browser-port.js";
import type { AgentPort, AgentProposal, AgentTurn, AgentTurnInput } from "./contracts.js";

/** One-turn model boundary used by HostRuntime. It keeps continuation history private. */
export class ProviderAgentPort implements AgentPort {
  private readonly histories = new Map<string, ProviderInputItem[]>();
  private readonly responses = new Map<string, ProviderResponse>();

  public constructor(private readonly provider: ModelProvider, private readonly browser: HostBrowserFacade) {}

  public async next(input: AgentTurnInput): Promise<AgentTurn> {
    const observation = await this.browser.observeForAgent(input.task, input.signal);
    const taskInput: AgentTaskInput = {
      taskId: input.task.taskId,
      revision: input.task.revision,
      controlGeneration: input.task.controlGeneration,
      userRequest: input.task.userRequest ?? "",
      facts: (input.task.facts ?? []).map((fact) => ({ key: fact.key, value: toJson(fact.value), ...(fact.source ? { source: fact.source } : {}) })),
      observations: [observation],
      capabilities: this.browser.capabilities(),
      history: this.histories.get(input.task.taskId) ?? [],
    };
    const requestId = newId("model");
    const baseRequest = buildProviderRequest(taskInput, taskInput.history ?? [], requestId);
    const request = {
      ...baseRequest,
      instructions: `${baseRequest.instructions}\nWhen you do not call observe or act, return exactly one JSON object with kind=clarify and question, or kind=finish with status and summary. Never return prose without one of those keys.`,
    };
    let response: ProviderResponse;
    try {
      response = await this.provider.decide(request, { signal: input.signal });
    } catch (error) {
      // A malformed non-tool report has not crossed a GUI boundary. One
      // explicit schema retry repairs transient model formatting without
      // replaying any accepted action.
      if (!/decision JSON needs a kind|structured decision|finish\.status is invalid|clarify\.question/iu.test(error instanceof Error ? error.message : String(error))) throw error;
      response = await this.provider.decide({ ...request, requestId: `${requestId}/format-retry`, instructions: `${request.instructions}\nFormatting retry: output only valid JSON. For clarify use {"kind":"clarify","question":"..."}; for finish use {"kind":"finish","status":"success"|"partial"|"blocked","summary":"..."}.` }, { signal: input.signal });
    }
    this.responses.set(input.task.taskId, response);
    return { requestId, proposal: toHostProposal(input.task.taskId, input.task.revision, input.task.controlGeneration, response.decision) };
  }

  public record(taskId: string, output: unknown): void {
    const response = this.responses.get(taskId);
    if (!response) return;
    const history = this.histories.get(taskId) ?? [];
    const toolCall = response.toolCall;
    if (toolCall) {
      history.push({
        role: "assistant",
        ...(response.continuation?.length ? { continuation: response.continuation } : { calls: [toolCall] }),
      });
      history.push({ role: "tool", content: [{ type: "tool_result", result: { callId: toolCall.id, output: toJson(output) } }] });
    } else {
      history.push({ role: "assistant", content: [{ type: "text", text: JSON.stringify(toJson(output)) }] });
    }
    this.histories.set(taskId, history.slice(-32));
  }

  public cancel(taskId: string): void {
    this.histories.delete(taskId);
    this.responses.delete(taskId);
  }

  public async close(): Promise<void> {
    await this.provider.close?.();
  }
}
/** Configuration failure is reported through the product path, not startup crash. */
export class UnconfiguredAgentPort implements AgentPort {
  public async next(_input: AgentTurnInput): Promise<AgentTurn> {
    throw new Error("MODEL_NOT_CONFIGURED: set OPENAI_API_KEY with --env-file, then restart Host");
  }

  public cancel(_taskId: string): void {}
}

/** Formal Host adapter that gives the model owner one AgentLoop boundary. */
export class FormalAgentPort implements AgentPort {
  private readonly histories = new Map<string, ProviderInputItem[]>();
  private readonly responses = new Map<string, ProviderResponse>();
  private readonly loops = new Map<string, AgentLoop>();
  private readonly observations = new Map<string, AgentObservation>();

  public constructor(private readonly provider: ModelProvider, private readonly browser: HostBrowserFacade) {}

  public async next(input: AgentTurnInput): Promise<AgentTurn> {
    const observation = this.observations.get(input.task.taskId) ?? await this.browser.observeForAgent(input.task, input.signal);
    this.observations.delete(input.task.taskId);
    const taskInput: AgentTaskInput = {
      taskId: input.task.taskId,
      revision: input.task.revision,
      controlGeneration: input.task.controlGeneration,
      userRequest: input.task.userRequest ?? "",
      facts: (input.task.facts ?? []).map((fact) => ({ key: fact.key, value: toJson(fact.value), ...(fact.source ? { source: fact.source } : {}) })),
      observations: [observation],
      capabilities: this.browser.capabilities(),
      history: this.histories.get(input.task.taskId) ?? [],
    };
    let captured: ProviderResponse["decision"] | undefined;
    let latestResponse: ProviderResponse | undefined;
    // AgentLoop intentionally treats the executor as an opaque boundary. The
    // Host captures the transport response at the provider seam so a proposal
    // that is returned to Runtime (without being executed inside AgentLoop)
    // still carries its continuation/tool-call history into the next turn.
    const provider: ModelProvider = {
      id: this.provider.id,
      decide: async (request, options) => {
        const response = await this.provider.decide(request, options);
        latestResponse = response;
        return response;
      },
    };
    const loop = new AgentLoop({
      provider,
      maxTurns: 1,
      executor: {
        execute: async (proposal, _context) => {
          captured = proposal;
          throw new ProposalCaptured();
        },
      },
    });
    this.loops.set(input.task.taskId, loop);
    try {
      const result = await loop.run(taskInput);
      if (latestResponse !== undefined) this.responses.set(input.task.taskId, latestResponse);
      if (captured !== undefined) return { requestId: latestResponse?.responseId, proposal: toHostProposal(input.task.taskId, input.task.revision, input.task.controlGeneration, captured) };
      if (result.question !== undefined) return { proposal: { kind: "clarify", taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, question: result.question } };
      if (result.report !== undefined) return { proposal: { kind: "finish", taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: result.report.status, summary: result.report.summary } } };
      throw new Error(result.reason ?? "AGENT_LOOP_NO_DECISION");
    } finally {
      this.loops.delete(input.task.taskId);
    }
  }

  public record(taskId: string, output: unknown): void {
    if (output && typeof output === "object" && (output as Record<string, unknown>).kind === "observe") {
      const raw = (output as Record<string, unknown>).observation;
      if (raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).elements)) {
        this.observations.set(taskId, this.browser.projectObservation(raw as any));
      }
    }
    if (output && typeof output === "object" && (output as Record<string, unknown>).kind === "act") {
      const raw = postActionObservation((output as Record<string, unknown>).execution);
      if (raw !== undefined) this.observations.set(taskId, this.browser.projectObservation(raw as any));
    }
    const response = this.responses.get(taskId);
    if (!response) return;
    const history = this.histories.get(taskId) ?? [];
    const toolCall = response.toolCall;
    if (toolCall) {
      history.push({ role: "assistant", ...(response.continuation?.length ? { continuation: response.continuation } : { calls: [toolCall] }) });
      history.push({ role: "tool", content: [{ type: "tool_result", result: { callId: toolCall.id, output: toJson(output) } }] });
    }
    this.histories.set(taskId, history.slice(-32));
  }

  public cancel(taskId: string): void {
    this.loops.get(taskId)?.cancel("Host control command");
    this.histories.delete(taskId);
    this.responses.delete(taskId);
    this.observations.delete(taskId);
  }

  public async close(): Promise<void> {
    for (const loop of this.loops.values()) loop.cancel("Host closing");
    await this.provider.close?.();
  }
}

export function createHostAgentPort(context: { provider: ModelProvider; browser: HostBrowserFacade }): AgentPort {
  return new FormalAgentPort(context.provider, context.browser);
}

class ProposalCaptured extends Error {
  public constructor() {
    super("proposal captured by Host boundary");
    this.name = "ProposalCaptured";
  }
}

function toHostProposal(taskId: string, revision: number, generation: number, decision: ProviderResponse["decision"]): AgentProposal {
  if (decision.kind === "observe") return { kind: "observe", taskId, revision, generation, request: decision.request };
  if (decision.kind === "clarify") return { kind: "clarify", taskId, revision, generation, question: decision.question };
  if (decision.kind === "finish") return { kind: "finish", taskId, revision, generation, result: { status: decision.status, summary: decision.summary } };
  return { kind: "act", taskId, revision, generation, action: { steps: decision.steps.map((step, index) => ({ ...step, id: step.id || `step-${index + 1}`, operationId: `${taskId}:${step.id || `step-${index + 1}`}` })) } };
}

function toJson(value: unknown): any {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(toJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toJson(entry)]));
  return String(value);
}

/** The executor receipt carries the live after-image captured after input. */
function postActionObservation(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const execution = value as { receipt?: unknown };
  const receipt = execution.receipt;
  if (!receipt || typeof receipt !== "object") return undefined;
  const receipts = (receipt as { receipts?: unknown }).receipts;
  if (!Array.isArray(receipts)) return undefined;
  const last = receipts.at(-1);
  if (!last || typeof last !== "object") return undefined;
  const browser = (last as { browser?: unknown }).browser;
  if (!browser || typeof browser !== "object") return undefined;
  const after = (browser as { after?: unknown }).after;
  return after && typeof after === "object" && Array.isArray((after as { elements?: unknown }).elements) ? after as Record<string, unknown> : undefined;
}
