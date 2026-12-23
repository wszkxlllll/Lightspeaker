import { applyModelState, buildProviderRequest, compactModelCallForHistory, compactModelContinuationForHistory } from "./context.js";
import {
  type AgentEvent,
  type AgentLoopOptions,
  type AgentRunResult,
  type AgentTaskInput,
  type ProposalExecutionResult,
  type ProposalExecutor,
} from "./contracts.js";
import { validateActProposal } from "./tool-schema.js";
import {
  ProviderError,
  isJsonObject,
  isJsonValue,
  type GuiProposal,
  type JsonValue,
  type ProviderInputItem,
  type ProviderRequest,
  type ProviderResponse,
  type ProviderToolResult,
} from "../provider/contracts.js";

/**
 * Agent owns only model turns and proposal sequencing. The executor callback
 * is an opaque Execution boundary; this class never receives or stores a
 * browser/desktop driver.
 */
export class AgentLoop {
  private readonly provider: AgentLoopOptions["provider"];
  private readonly executor: ProposalExecutor;
  private readonly onEvent: (event: AgentEvent) => void;
  private readonly maxTurns: number | undefined;
  private currentRun: ActiveRun | undefined;
  private currentState: AgentLoopResultState = "idle";

  public constructor(options: AgentLoopOptions) {
    this.provider = options.provider;
    this.executor = options.executor;
    this.onEvent = options.onEvent ?? (() => undefined);
    this.maxTurns = options.maxTurns;
    if (this.maxTurns !== undefined && (!Number.isSafeInteger(this.maxTurns) || this.maxTurns < 1)) {
      throw new Error("maxTurns must be a positive integer when supplied");
    }
  }

  public get state(): AgentLoopResultState {
    return this.currentState;
  }

  /** Start one run. A run is never duplicated while its control path is active. */
  public run(input: AgentTaskInput): Promise<AgentRunResult> {
    if (this.currentRun) return this.currentRun.promise;
    if (!input.taskId.trim()) throw new Error("Agent taskId is required");
    if (!input.userRequest.trim()) throw new Error("Agent userRequest is required");
    const run: ActiveRun = {
      input,
      history: [...(input.history ?? [])],
      requestId: nextId("agent"),
      controller: new AbortController(),
      invalidated: false,
      cancelled: false,
      turns: 0,
      lastNoProgressSignature: undefined,
      promise: Promise.resolve({ status: "failed" as const, taskId: input.taskId, turns: 0, reason: "not started" }),
    };
    this.currentRun = run;
    this.currentState = "running";
    this.emit({ type: "started", taskId: input.taskId, requestId: run.requestId });
    run.promise = this.runInternal(run).finally(() => {
      if (this.currentRun === run) this.currentRun = undefined;
    });
    return run.promise;
  }

  /**
   * Invalidate the current model turn immediately. This method is synchronous
   * and does not wait for an HTTP or driver promise to settle.
   */
  public pause(reason = "user requested pause"): boolean {
    return this.interrupt(reason, false);
  }

  public cancel(reason = "user cancelled the task"): boolean {
    return this.interrupt(reason, true);
  }

  /**
   * Convenience for a user correction: invalidate the old turn first, then
   * start the supplied newer revision. The caller owns the durable revision,
   * facts, and approvals; this method never carries an old permit forward.
   */
  public revise(input: AgentTaskInput, reason = "user revised the request"): Promise<AgentRunResult> {
    this.pause(reason);
    return this.run(input);
  }

  private interrupt(reason: string, cancelled: boolean): boolean {
    const run = this.currentRun;
    if (!run) return false;
    run.invalidated = true;
    run.cancelled = cancelled;
    this.currentRun = undefined;
    this.currentState = cancelled ? "cancelled" : "paused";
    run.controller.abort(new AgentInterruptedError(reason));
    this.emit({ type: "paused", taskId: run.input.taskId, reason });
    return true;
  }

  private async runInternal(run: ActiveRun): Promise<AgentRunResult> {
    let input = run.input;
    while (true) {
      if (run.invalidated || run.controller.signal.aborted) return interruptedResult(run);
      run.turns += 1;
      if (this.maxTurns !== undefined && run.turns > this.maxTurns) {
        const reason = `model turn budget exhausted at ${this.maxTurns}`;
        this.currentState = "blocked";
        this.emit({ type: "blocked", taskId: input.taskId, reason });
        return { status: "blocked", taskId: input.taskId, turns: run.turns - 1, reason };
      }
      const requestId = `${run.requestId}/turn-${run.turns}`;
      this.emit({ type: "model.requested", taskId: input.taskId, requestId, turn: run.turns });
      let request: ProviderRequest;
      try {
        request = buildProviderRequest(input, run.history, requestId);
      } catch (error) {
        const details = providerFailure(error);
        this.currentState = "failed";
        this.emit({ type: "error", taskId: input.taskId, code: "INVALID_CAPABILITY_CATALOG", message: details.message, retryable: false });
        return { status: "failed", taskId: input.taskId, turns: run.turns, reason: details.message };
      }
      let response: ProviderResponse;
      try {
        response = await this.provider.decide(request, { signal: run.controller.signal });
      } catch (error) {
        if (run.invalidated || run.controller.signal.aborted) return interruptedResult(run);
        const details = providerFailure(error);
        this.currentState = "failed";
        this.emit({ type: "error", taskId: input.taskId, code: details.code, message: details.message, retryable: details.retryable });
        return { status: "failed", taskId: input.taskId, turns: run.turns, reason: details.message };
      }
      if (run.invalidated || run.controller.signal.aborted) {
        this.emit({ type: "stale.response", taskId: input.taskId, requestId });
        return interruptedResult(run);
      }
      const decision = response.decision;
      this.emit({ type: "proposal.received", taskId: input.taskId, requestId, proposal: decision, ...(response.responseId ? { responseId: response.responseId } : {}) });
      if (decision.kind === "clarify") {
        this.currentState = "waiting_user";
        this.emit({ type: "waiting_user", taskId: input.taskId, question: decision.question });
        return { status: "waiting_user", taskId: input.taskId, turns: run.turns, question: decision.question, response };
      }
      if (decision.kind === "finish") {
        this.currentState = "reported";
        this.emit({ type: "reported", taskId: input.taskId, report: decision });
        return { status: "reported", taskId: input.taskId, turns: run.turns, report: decision, response };
      }
      let validation: ReturnType<typeof validateProposal>;
      try {
        validation = validateProposal(decision, input);
      } catch (error) {
        const details = providerFailure(error);
        this.currentState = "failed";
        this.emit({ type: "error", taskId: input.taskId, code: "INVALID_CAPABILITY_CATALOG", message: details.message, retryable: false });
        return { status: "failed", taskId: input.taskId, turns: run.turns, proposal: decision, reason: details.message };
      }
      if (!validation.ok) {
        const output: JsonValue = { ok: false, code: "INVALID_PROPOSAL", reason: validation.reason };
        if (this.isRepeatedNoProgress(run, decision, output)) return this.blocked(input, run, validation.reason);
        run.lastNoProgressSignature = progressSignature(decision, output);
        appendModelTurn(run.history, response, output);
        continue;
      }
      // Model-owned Plan/Memory writes travel with the ordinary GUI call. They
      // become available on the next turn, but never enter the executor or
      // alter its permission/evidence boundary.
      const modelMemory = applyModelState(input.memory, decision.plan, decision.memory);
      if (modelMemory !== input.memory) input = { ...input, ...(modelMemory === undefined ? {} : { memory: modelMemory }) };
      let execution: ProposalExecutionResult;
      try {
        execution = await this.executor.execute(decision, {
          taskId: input.taskId,
          revision: input.revision,
          controlGeneration: input.controlGeneration,
          requestId,
          signal: run.controller.signal,
        });
      } catch (error) {
        if (run.invalidated || run.controller.signal.aborted) return interruptedResult(run);
        const details = executionFailure(error);
        this.currentState = "failed";
        this.emit({ type: "error", taskId: input.taskId, code: details.code, message: details.message, retryable: details.retryable });
        return { status: "failed", taskId: input.taskId, turns: run.turns, proposal: decision, reason: details.message };
      }
      if (run.invalidated || run.controller.signal.aborted) {
        this.emit({ type: "stale.response", taskId: input.taskId, requestId });
        return interruptedResult(run);
      }
      if (!isJsonValue(execution.output)) {
        const reason = "executor returned a non-JSON model result";
        this.currentState = "failed";
        this.emit({ type: "error", taskId: input.taskId, code: "INVALID_EXECUTION_RESULT", message: reason, retryable: false });
        return { status: "failed", taskId: input.taskId, turns: run.turns, proposal: decision, reason };
      }
      this.emit({ type: "proposal.executed", taskId: input.taskId, requestId, proposal: decision, output: execution.output });
      if (execution.progressed === false && this.isRepeatedNoProgress(run, decision, execution.output, execution.progressKey)) {
        return this.blocked(input, run, "the same proposal produced no new evidence twice");
      }
      if (execution.progressed === false) run.lastNoProgressSignature = progressSignature(decision, execution.output, execution.progressKey);
      else run.lastNoProgressSignature = undefined;
      appendModelTurn(run.history, response, execution.output);
      input = mergeInput(input, execution.nextInput);
    }
  }

  private isRepeatedNoProgress(run: ActiveRun, proposal: GuiProposal, output: JsonValue, progressKey?: string): boolean {
    const signature = progressSignature(proposal, output, progressKey);
    return run.lastNoProgressSignature === signature;
  }

  private blocked(input: AgentTaskInput, run: ActiveRun, reason: string): AgentRunResult {
    this.currentState = "blocked";
    this.emit({ type: "blocked", taskId: input.taskId, reason });
    return { status: "blocked", taskId: input.taskId, turns: run.turns, reason };
  }

  private emit(event: AgentEvent): void {
    try {
      this.onEvent(event);
    } catch {
      // Observability must not change proposal execution or pause semantics.
    }
  }
}
export type AgentLoopResultState = AgentRunResult["status"] | "idle" | "running";

interface ActiveRun {
  readonly input: AgentTaskInput;
  readonly history: ProviderInputItem[];
  readonly requestId: string;
  readonly controller: AbortController;
  invalidated: boolean;
  cancelled: boolean;
  turns: number;
  lastNoProgressSignature: string | undefined;
  promise: Promise<AgentRunResult>;
}

class AgentInterruptedError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "AgentInterruptedError";
  }
}

function interruptedResult(run: ActiveRun): AgentRunResult {
  return {
    status: run.cancelled ? "cancelled" : "paused",
    taskId: run.input.taskId,
    turns: run.turns,
    reason: run.controller.signal.reason instanceof Error ? run.controller.signal.reason.message : "control interrupted",
  };
}

function validateProposal(proposal: GuiProposal, input: AgentTaskInput): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (proposal.kind === "observe") {
    const scope = proposal.request.scope;
    if (scope && !input.capabilities.observe.scopes.includes(scope)) return { ok: false, reason: `observe scope is unavailable: ${scope}` };
    if (proposal.request.offset !== undefined && (!Number.isSafeInteger(proposal.request.offset) || proposal.request.offset < 0)) return { ok: false, reason: "observe offset must be a non-negative integer" };
    if (proposal.request.includeScreenshot && !input.capabilities.observe.supportsScreenshot) return { ok: false, reason: "screenshots are unavailable" };
    if (proposal.request.includeScreenshot && !proposal.request.screenshotReason?.trim()) return { ok: false, reason: "a screenshot request needs a reason" };
    return { ok: true };
  }
  return validateActProposal(proposal, input.capabilities);
}

function appendModelTurn(history: ProviderInputItem[], response: ProviderResponse, output: JsonValue): void {
  const call = response.toolCall;
  history.push({
    role: "assistant",
    ...(response.continuation?.length ? { continuation: compactModelContinuationForHistory(response.continuation) } : call ? { calls: [compactModelCallForHistory(call)] } : {}),
  });
  const result: ProviderToolResult = { callId: call?.id ?? `decision-${history.length}`, output };
  history.push({ role: "tool", content: [{ type: "tool_result", result }] });
}

function mergeInput(input: AgentTaskInput, update: Partial<AgentTaskInput> | undefined): AgentTaskInput {
  if (!update) return input;
  return {
    ...input,
    ...update,
    facts: update.facts ?? input.facts,
    observations: update.observations ?? input.observations,
    capabilities: update.capabilities ?? input.capabilities,
    history: update.history ?? input.history,
  };
}

function progressSignature(proposal: GuiProposal, output: JsonValue, progressKey?: string): string {
  return stableJson({ proposal, output, ...(progressKey ? { progressKey } : {}) });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isJsonObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function providerFailure(error: unknown): { readonly code: string; readonly message: string; readonly retryable: boolean } {
  if (error instanceof ProviderError) return { code: error.code, message: error.message, retryable: error.retryable };
  if (error instanceof Error) return { code: "MODEL_REQUEST_FAILED", message: error.message, retryable: true };
  return { code: "MODEL_REQUEST_FAILED", message: "Model request failed.", retryable: true };
}

function executionFailure(error: unknown): { readonly code: string; readonly message: string; readonly retryable: boolean } {
  if (error instanceof ProviderError) return { code: error.code, message: error.message, retryable: error.retryable };
  if (error instanceof Error) return { code: "EXECUTION_FAILED", message: error.message, retryable: false };
  return { code: "EXECUTION_FAILED", message: "Proposal execution failed.", retryable: false };
}

function nextId(prefix: string): string {
  const random = globalThis.crypto?.randomUUID?.();
  return `${prefix}-${random ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
}

