import { newId } from "../shared/ids.js";
import type {
  AgentProposal,
  HostCommand,
  HostEvent,
  HostServices,
  ReviewDecision,
  TaskView,
} from "./contracts.js";
import type { TaskScopeInput } from "../task/types.js";

type Listener = (event: HostEvent) => void;

/**
 * Product-level orchestration.  It does not know a web site, a mail field or a
 * model vendor.  All durable task facts stay in TaskPort; the runtime only
 * connects the current task view to the one Review -> Execution -> Verifier
 * path and drops stale model work.
 */
export class HostRuntime {
  private readonly controllers = new Map<string, AbortController>();
  /** A revision may arrive while the old model turn is still unwinding. */
  private readonly pendingRuns = new Set<string>();
  private readonly listeners = new Set<Listener>();
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly services: HostServices,
    private readonly options: { maxTurns?: number } = {},
  ) {}

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  events(taskId?: string): HostEvent[] {
    // This is deliberately a stream hook, not a second source of task truth.
    // Consumers should subscribe before creating a task and retain only the
    // redacted events they need for the phone view.
    const events = this.eventLog.filter((event) => taskId === undefined || event.taskId === taskId);
    return events.slice();
  }

  private readonly eventLog: HostEvent[] = [];

  async createTask(input: { text: string; pairingId?: string; scope?: TaskScopeInput }): Promise<TaskView> {
    this.ensureOpen();
    const view = await this.services.task.create(input);
    this.emit("task.created", view.taskId, { status: view.status, revision: view.revision });
    await this.publish(view);
    this.requestRun(view.taskId);
    return view;
  }

  async view(taskId: string): Promise<TaskView | undefined> {
    return this.services.task.view(taskId);
  }

  /**
   * Answer the current durable clarification without turning the answer into
   * a replacement user request. Task owns persistence and revision semantics;
   * Host only closes the old model turn, publishes the resulting view, and
   * resumes the same task when the answer was accepted.
   */
  async answerClarification(input: { taskId: string; questionId: string; text: string; pairingId?: string }): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
    this.ensureOpen();
    const current = await this.services.task.view(input.taskId);
    if (current === undefined) throw new Error("TASK_NOT_FOUND");
    if (current.pendingQuestion?.questionId !== input.questionId) return { accepted: false, view: current, reason: "CLARIFICATION_NOT_CURRENT" };
    const text = input.text.trim();
    if (!text) return { accepted: false, view: current, reason: "CLARIFICATION_ANSWER_EMPTY" };
    if (this.services.task.answerClarification === undefined) {
      // Compatibility with a Task adapter that only exposes requirement
      // revisions. Preserve the original business intent in the revised
      // requirement instead of replacing it with the answer alone. New Task
      // adapters should implement answerClarification to retain structured
      // question/answer facts and operation bindings.
      const preservedRequest = [
        `Original task: ${current.userRequest ?? ""}`,
        `Clarification answer: ${text}`,
      ].join("\n");
      return this.command({
        type: "revise",
        taskId: input.taskId,
        commandId: newId("command"),
        text: preservedRequest,
        ...(input.pairingId === undefined ? {} : { pairingId: input.pairingId }),
      });
    }

    const stopped = await this.services.execution.stop(input.taskId, current.controlGeneration);
    this.emit("execution.stop.requested", input.taskId, { kind: "clarification_answer", confirmed: stopped.confirmed, reason: stopped.reason });
    this.services.agent.cancel(input.taskId);
    this.controllers.get(input.taskId)?.abort();
    const result = await this.services.task.answerClarification({ taskId: input.taskId, questionId: input.questionId, text, ...(input.pairingId === undefined ? {} : { pairingId: input.pairingId }) });
    this.emit("task.clarification.answered", input.taskId, { accepted: result.accepted, reason: result.reason });
    await this.publish(result.view);
    if (result.accepted) {
      this.services.execution.resume?.(result.view.controlGeneration);
      this.requestRun(input.taskId);
    }
    return result;
  }

  async health(): Promise<Record<string, unknown>> {
    return this.services.execution.health();
  }

  async command(command: HostCommand): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
    this.ensureOpen();
    const isStop = command.type === "pause" || command.type === "cancel" || command.type === "revise";
    if (isStop) {
      // The execution port owns the last local gate.  It is called before the
      // task command so no old model result can enqueue a new input while the
      // user is asking to stop or change the request.
      const current = await this.services.task.view(command.taskId);
      if (current) {
        const stopped = await this.services.execution.stop(command.taskId, current.controlGeneration);
        this.emit("execution.stop.requested", command.taskId, {
          commandId: command.commandId,
          confirmed: stopped.confirmed,
          reason: stopped.reason,
        });
        if (!stopped.confirmed) {
          this.emit("execution.stop.unconfirmed", command.taskId, { commandId: command.commandId });
        }
      }
      this.services.agent.cancel(command.taskId);
      this.controllers.get(command.taskId)?.abort();
    }

    const result = command.type === "resume" && this.services.task.resume
      ? await this.services.task.resume({
          taskId: command.taskId,
          commandId: command.commandId,
          ...(command.pairingId === undefined ? {} : { pairingId: command.pairingId }),
          ...(command.controlGeneration === undefined ? {} : { controlGeneration: command.controlGeneration }),
        })
      : await this.services.task.command(command);
    this.emit("task.command", command.taskId, {
      commandId: command.commandId,
      type: command.type,
      accepted: result.accepted,
      reason: result.reason,
    });
    await this.publish(result.view);
    if (result.accepted && (command.type === "approve" || command.type === "reject")) {
      const decided = await this.services.review.decide?.({
        task: result.view,
        approvalId: command.approvalId,
        decision: command.type === "approve" ? "approve" : "reject",
        channel: command.decisionChannel,
        readback: command.readback,
      });
      if (decided) this.emit("review.decision", command.taskId, { accepted: decided.accepted, reason: decided.reason });
      if (command.type === "approve" && decided?.accepted) {
        // Approval is bound to the proposal that produced the card. Let the
        // Agent adapter replay that exact proposal once; asking the model for
        // a fresh step here would mint a different operation id and create a
        // second confirmation for the same user decision.
        this.services.agent.resumeApproved?.(command.taskId);
        this.requestRun(command.taskId);
      }
    }
    if (result.accepted && command.type === "revise") {
      this.services.execution.resume?.(result.view.controlGeneration);
      this.requestRun(command.taskId);
    }
    if (result.accepted && command.type === "resume") {
      this.services.execution.resume?.(result.view.controlGeneration);
      this.requestRun(command.taskId);
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.pendingRuns.clear();
    await this.services.execution.close();
    await this.services.interaction?.close();
    await this.services.agent.close?.();
    await this.services.task.close?.();
  }

  private async run(taskId: string): Promise<void> {
    if (this.closed || this.controllers.has(taskId)) return;
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    try {
      const maxTurns = this.options.maxTurns ?? 80;
      for (let turn = 0; turn < maxTurns && !controller.signal.aborted; turn += 1) {
        const task = await this.services.task.view(taskId);
        if (!task || terminalTask(task.status)) return;
        this.emit("agent.turn.started", taskId, { turn, revision: task.revision });
        let response;
        try {
          response = await this.services.agent.next({ task, signal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) return;
          const message = safeError(error);
          this.emit("agent.failed", taskId, { turn, message });
          await this.failTask(taskId, message);
          return;
        }
        if (controller.signal.aborted) return;

        const current = await this.services.task.view(taskId);
        if (!current || stale(response.proposal, current)) {
          this.emit("agent.proposal.stale", taskId, {
            requestId: response.requestId,
            proposalRevision: response.proposal.revision,
            currentRevision: current?.revision,
            proposalGeneration: response.proposal.generation,
            currentGeneration: current?.controlGeneration,
          });
          continue;
        }
        this.emit("agent.proposal", taskId, { requestId: response.requestId, kind: response.proposal.kind });

        if (response.proposal.kind === "clarify") {
          const waiting = this.services.task.requestClarification
            ? await this.services.task.requestClarification(taskId, response.proposal.question)
            : current;
          this.emit("task.waiting_for_user", taskId, { question: response.proposal.question });
          await this.publish(waiting);
          return;
        }
        if (response.proposal.kind === "finish") {
          this.emit("task.finished.proposed", taskId, { result: response.proposal.result });
          await this.services.task.finish?.(taskId, response.proposal.result);
          const finished = await this.services.task.view(taskId);
          if (finished) {
            const report = publicFinishResult(response.proposal.result);
            const terminal = ["succeeded", "completed", "failed", "cancelled", "canceled"].includes(finished.status.toLowerCase());
            await this.publish(report !== undefined && terminal ? { ...finished, lastResult: report } : finished);
          }
          return;
        }

        const execution = response.proposal.kind === "observe"
          ? await this.observe(taskId, current, response.proposal, controller.signal)
          : await this.act(taskId, current, response.proposal, controller.signal);
        if (controller.signal.aborted) return;
        if (execution === "wait") return;
      }
      this.emit("agent.budget.exhausted", taskId);
      await this.failTask(taskId, "MODEL_TURN_BUDGET_EXHAUSTED");
    } finally {
      this.controllers.delete(taskId);
      if (!this.closed && this.pendingRuns.delete(taskId)) this.requestRun(taskId);
    }
  }

  private requestRun(taskId: string): void {
    if (this.closed) return;
    if (this.controllers.has(taskId)) {
      this.pendingRuns.add(taskId);
      return;
    }
    void this.run(taskId);
  }

  private async observe(
    taskId: string,
    task: TaskView,
    proposal: Extract<AgentProposal, { kind: "observe" }>,
    signal: AbortSignal,
  ): Promise<"continue" | "wait"> {
    const result = this.services.execution.observe
      ? await this.services.execution.observe({ task, proposal, signal })
      : await this.services.execution.execute({
          task,
          proposal: { ...proposal, kind: "act", action: { effect: "read", request: proposal.request } },
          signal,
        });
    this.emit("execution.observed", taskId, { status: result.status, receipt: result.receipt });
    await this.services.task.recordFact?.(taskId, {
      kind: "read.observation",
      source: "browser",
      payload: readFact(result, taskId),
    });
    this.services.agent.record?.(taskId, { kind: "observe", status: result.status, observation: result.observation, receipt: result.receipt });
    if (result.status === "failed" || result.status === "blocked" || result.status === "uncertain") return "wait";
    return "continue";
  }

  private async act(
    taskId: string,
    task: TaskView,
    proposal: Extract<AgentProposal, { kind: "act" }>,
    signal: AbortSignal,
  ): Promise<"continue" | "wait"> {
    // Review and Execution authorize one business operation at a time. A
    // model may return an ordered batch, but Host advances only its first step
    // and asks the model for the next step after the live receipt is recorded.
    const single = singleStepProposal(proposal);
    const decision = await this.services.review.evaluate({ task, proposal: single, signal });
    this.emit("review.finished", taskId, { kind: decision.kind });
    if (decision.kind === "stop") return "wait";
    if (decision.kind === "observe") {
      this.services.agent.record?.(taskId, { kind: "review", status: "needs_evidence", reason: decision.reason });
      return "continue";
    }
    if (decision.kind === "approval") {
      await this.services.task.requestApproval?.(taskId, decision.approval);
      const waiting = await this.services.task.view(taskId);
      if (waiting) await this.publish(waiting);
      this.emit("approval.requested", taskId, {
        approvalId: decision.approval.approvalId,
        summary: decision.approval.summary,
      });
      return "wait";
    }

    const result = await this.services.execution.execute({ task, proposal: single, permit: decision.permit, signal });
    this.emit("execution.finished", taskId, { status: result.status, receipt: result.receipt });
    await this.services.task.recordReceipt?.(taskId, { proposal: single, result });
    const postObservation = postActionObservation(result);
    if (postObservation !== undefined) {
      await this.services.task.recordFact?.(taskId, {
        kind: "read.post_action",
        source: "browser",
        payload: readFact({ ...result, observation: postObservation }, taskId),
      });
    }
    const verification = await this.services.verifier.verify({ task, proposal: single, execution: result });
    this.emit("verification.finished", taskId, verification);
    await this.services.task.recordVerification?.(taskId, { proposal: single, verification });
    this.services.agent.record?.(taskId, { kind: "act", execution: result, verification });
    await this.services.task.recordExecution?.(taskId, { proposal: single, result, verification });
    const updated = await this.services.task.view(taskId);
    if (updated) await this.publish(updated);
    return result.status === "executed" && verification.status === "confirmed" ? "continue" : "wait";
  }

  private async publish(view: TaskView): Promise<void> {
    await this.services.interaction?.publish(view);
  }

  private async failTask(taskId: string, reason: string): Promise<void> {
    await this.services.task.fail?.(taskId, reason);
    const view = await this.services.task.view(taskId);
    if (view) await this.publish(view);
  }

  private emit(type: string, taskId?: string, data?: unknown): void {
    const event: HostEvent = { sequence: ++this.sequence, at: this.services.clock?.now() ?? Date.now(), type, taskId, data };
    this.eventLog.push(event);
    for (const listener of this.listeners) listener(event);
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("HOST_CLOSED");
  }
}
function singleStepProposal(proposal: Extract<AgentProposal, { kind: "act" }>): Extract<AgentProposal, { kind: "act" }> {
  const action = proposal.action as { steps?: readonly unknown[] };
  if (!Array.isArray(action.steps) || action.steps.length <= 1) return proposal;
  return { ...proposal, action: { ...action, steps: [action.steps[0]] } };
}

function stale(proposal: AgentProposal, task: TaskView): boolean {
  return proposal.taskId !== task.taskId || proposal.revision !== task.revision || proposal.generation !== task.controlGeneration;
}

function terminalTask(status: string): boolean {
  return ["finished", "succeeded", "failed", "cancelled", "canceled"].includes(status.toLowerCase());
}

function publicFinishResult(value: unknown): { outcome: "succeeded" | "partial" | "unknown"; text: string; checkedAt: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.summary !== "string" || !record.summary.trim()) return undefined;
  const outcome = record.status === "success" ? "succeeded" : record.status === "partial" ? "partial" : record.status === "blocked" ? "unknown" : undefined;
  return outcome === undefined ? undefined : { outcome, text: record.summary, checkedAt: Date.now() };
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readFact(result: { observation?: unknown; receipt?: unknown; status: string }, taskId?: string): unknown {
  const observation = result.observation;
  if (!observation || typeof observation !== "object") return { ...(taskId === undefined ? {} : { taskId }), status: result.status, receipt: redactReadValue(result.receipt) };
  const record = observation as Record<string, unknown>;
  return {
    ...(taskId === undefined ? {} : { taskId }),
    status: result.status,
    observationId: typeof record.observationId === "string" ? record.observationId : undefined,
    pageId: typeof record.pageId === "string" ? record.pageId : undefined,
    url: typeof record.url === "string" ? record.url : undefined,
    title: typeof record.title === "string" ? record.title.slice(0, 300) : undefined,
    complete: record.complete === true,
    text: typeof record.text === "string" ? record.text.slice(0, 16_000) : undefined,
    fields: observationFields(record.elements),
    receipt: redactReadValue(result.receipt),
  };
}

function observationFields(value: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields: Record<string, unknown> = {};
  for (const item of value.slice(0, 160)) {
    if (!item || typeof item !== "object") continue;
    const element = item as Record<string, unknown>;
    const index = typeof element.index === "number" ? element.index : undefined;
    const fieldValue = typeof element.value === "string" ? element.value.slice(0, 1_000) : undefined;
    if (index === undefined || fieldValue === undefined || /password|secret|token|cookie|authorization/iu.test(String(element.type ?? ""))) continue;
    fields[`control:${index}`] = {
      value: fieldValue,
      ...(typeof element.role === "string" ? { role: element.role } : {}),
      ...(typeof element.name === "string" ? { name: element.name } : {}),
    };
  }
  return Object.keys(fields).length ? fields : undefined;
}

function redactReadValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, 20).map(redactReadValue);
  if (!value || typeof value !== "object") return typeof value === "string" ? value.slice(0, 500) : value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/token|password|secret|cookie|authorization|body|raw|image|audio/iu.test(key)).map(([key, entry]) => [key, redactReadValue(entry)]));
}

function postActionObservation(result: { receipt?: unknown }): Record<string, unknown> | undefined {
  const receipt = result.receipt;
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
