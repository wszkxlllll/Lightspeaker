import type { ActProposal, ActStepProposal, JsonObject, JsonValue } from "../provider/contracts.js";
import type { HostBackendDescriptor, HostLearningHooks } from "../host/backend-contracts.js";
import type { ExecutionContext, ExecutionPort, ExecutionResult, ReviewPort, TaskPort, TaskView } from "../host/contracts.js";
import { DesktopHostFacade } from "./facade.js";
import type { DesktopActionResult, DesktopInspection } from "./contracts.js";

/** Execution adapter used by the existing Host Runtime; it is not a second loop. */
export class DesktopExecutionPort implements ExecutionPort {
  private readonly active = new Map<string, Set<AbortController>>();
  private closed = false;
  private readonly generations = new Map<string, number>();

  public constructor(
    private readonly facade: DesktopHostFacade,
    private readonly task: TaskPort,
    private readonly descriptor: HostBackendDescriptor,
    private readonly review: ReviewPort,
    private readonly learning?: HostLearningHooks,
  ) {}

  public async observe(input: {
    readonly task: TaskView;
    readonly proposal: Extract<import("../host/contracts.js").AgentProposal, { kind: "observe" }>;
    readonly signal: AbortSignal;
  }): Promise<ExecutionResult> {
    if (this.closed) return { status: "blocked", reason: "desktop execution is closed" };
    this.generations.set(input.task.taskId, input.task.controlGeneration);
    try {
      const observation = await this.run(input.task.taskId, input.signal, (signal) => this.facade.observeRaw(input.task, input.proposal.request, signal));
      const receipt: JsonObject = {
        kind: "desktop-observation",
        backend: this.descriptor.id,
        observationId: observation.observationId,
        scope: observation.scope,
        mode: observation.mode,
        complete: observation.complete,
        ...(observation.viewport === undefined ? {} : { coordinateSpace: observation.viewport.coordinateSpace }),
      };
      await this.recordReceipt(input.task.taskId, receipt);
      return { status: "executed", observation, receipt };
    } catch (error) {
      return { status: isAbortLike(error) ? "blocked" : "failed", reason: errorMessage(error) };
    }
  }

  public async execute(context: ExecutionContext): Promise<ExecutionResult> {
    if (this.closed) return { status: "blocked", reason: "desktop execution is closed" };
    if (context.proposal.kind !== "act") return { status: "blocked", reason: "desktop execution requires an act proposal" };
    const steps = extractSteps(context.proposal.action);
    if (steps.length !== 1) return { status: "blocked", reason: "desktop execution requires exactly one Host-bound step" };
    const step = steps[0]!;
    const current = await this.task.view(context.task.taskId);
    if (current === undefined || current.revision !== context.task.revision || current.controlGeneration !== context.task.controlGeneration) {
      return { status: "blocked", reason: "desktop task revision or control generation is stale" };
    }
    const capability = this.facade.capabilities().actions.find((item) => item.name === step.action);
    if (capability === undefined) return { status: "blocked", reason: `desktop action is not offered: ${step.action}` };
    if (step.effect !== "unknown" && !capability.effects.includes(step.effect)) return { status: "blocked", reason: `desktop effect is not offered: ${step.effect}` };
    const targetFailure = this.facade.validateTarget(context.task, step, capability);
    if (targetFailure !== undefined) return { status: "blocked", reason: targetFailure };
    try {
      const protectedStep = step.effect === "commit" || step.effect === "unknown";
      const inspection = await this.run(context.task.taskId, context.signal, (signal) => this.facade.inspect(current, step, signal, { forceFresh: protectedStep }));
      if (!inspection.live || inspection.evidence === undefined) {
        return { status: "blocked", receipt: inspectionReceipt(this.descriptor, inspection), reason: inspection.reason ?? "desktop target is not live" };
      }
      if (protectedStep) {
        if (context.permit === undefined || this.review.authorize === undefined) {
          return { status: "blocked", receipt: inspectionReceipt(this.descriptor, inspection), reason: "desktop protected action lacks current review authorization" };
        }
        const authorized = await this.review.authorize({ task: current, step, permit: context.permit, evidence: inspection.evidence });
        if (!authorized.authorized) return { status: "blocked", receipt: inspectionReceipt(this.descriptor, inspection), reason: authorized.reason ?? "desktop review authorization rejected live evidence" };
        if (this.task.recordIntent === undefined) return { status: "blocked", receipt: inspectionReceipt(this.descriptor, inspection), reason: "desktop protected action has no durable intent recorder" };
        try {
          const intentResult = await this.task.recordIntent(context.task.taskId, {
            operationId: operationIdFor(context.task, step),
            approvalId: approvalIdFromPermit(context.permit),
            effect: step.effect,
            taskId: context.task.taskId,
            revision: context.task.revision,
            controlGeneration: context.task.controlGeneration,
            action: step.action,
            target: step.target,
          });
          if (intentResult !== undefined && intentResult.accepted === false) {
            return { status: "blocked", receipt: inspectionReceipt(this.descriptor, inspection), reason: intentResult.reason ?? "desktop durable intent was rejected" };
          }
        } catch (error) {
          return { status: "blocked", receipt: inspectionReceipt(this.descriptor, inspection), reason: `desktop intent registration failed: ${errorMessage(error)}` };
        }
      }
      let result: DesktopActionResult;
      try {
        result = await this.run(context.task.taskId, context.signal, (signal) => this.facade.execute(current, step, inspection, context.permit, signal));
      } catch (error) {
        // Once the driver call has been admitted, an exception does not prove
        // that no input reached the desktop. Preserve the Host operation key
        // and return an uncertain envelope so recovery can verify before any
        // future proposal; never turn this into an automatic replay.
        const operationId = operationIdFor(context.task, step);
        let receipt = unknownActionReceipt(this.descriptor, operationId, inspection.observationId, errorMessage(error));
        try {
          await this.recordReceipt(context.task.taskId, receipt);
        } catch (receiptError) {
          receipt = receiptPersistenceFailure(receipt, errorMessage(receiptError));
        }
        return { status: "uncertain", receipt, reason: `desktop dispatch outcome is unknown: ${errorMessage(error)}` };
      }
      const refreshed = await this.refreshAfterAction(current, result, context.signal, step);
      result = refreshed.result;
      const receipt = actionReceipt(this.descriptor, result, refreshed.reason);
      try {
        await this.recordReceipt(context.task.taskId, receipt);
      } catch (error) {
        // The action result is already known in memory, and may already have
        // crossed the driver boundary. A persistence failure must not erase
        // that evidence or downgrade an unknown dispatch to `failed`.
        const persistenceReason = `desktop receipt persistence failed after dispatch result: ${errorMessage(error)}`;
        const persistedReceipt = receiptPersistenceFailure(receipt, errorMessage(error));
        if (definitelyNotDispatched(result)) {
          return { status: "blocked", ...freshObservation(result), receipt: persistedReceipt, reason: persistenceReason };
        }
        return { status: "uncertain", ...freshObservation(result), receipt: persistedReceipt, reason: persistenceReason };
      }
      if (result.status === "performed") return { status: "executed", ...freshObservation(result), receipt };
      if (result.status === "possibly-dispatched") {
        // A normal visual read click may legitimately move the desktop to a
        // different foreground window. Keep the native receipt as
        // possibly-dispatched, but let the fresh post-action frame continue
        // the read-only model turn. Commit/unknown/draft and missing frames
        // remain uncertain and cannot take this path.
        if (canContinueAfterReadClick(step, result)) return { status: "executed", ...freshObservation(result), receipt };
        return { status: "uncertain", ...freshObservation(result), receipt, reason: result.reason ?? refreshed.reason ?? "desktop action may have been dispatched" };
      }
      if (result.status === "failed") return { status: "uncertain", ...freshObservation(result), receipt, reason: result.reason ?? "desktop action outcome is unknown" };
      return { status: "blocked", ...freshObservation(result), receipt, reason: result.reason ?? "desktop action was not dispatched" };
    } catch (error) {
      return { status: isAbortLike(error) ? "blocked" : "failed", reason: errorMessage(error) };
    }
  }

  private async refreshAfterAction(
    task: TaskView,
    result: DesktopActionResult,
    signal: AbortSignal,
    step?: ActStepProposal,
  ): Promise<{ readonly result: DesktopActionResult; readonly reason?: string }> {
    if (result.status === "not-dispatched" || result.after !== undefined) return { result };
    if (!requiresPostActionObservation(step)) return { result };
    const includeScreenshot = result.before?.screenshot !== undefined;
    try {
      const after = await this.run(task.taskId, signal, (operationSignal) => this.facade.refreshObservation(task, includeScreenshot, operationSignal));
      return { result: { ...result, after } };
    } catch (error) {
      const reason = `desktop post-action observation unavailable: ${errorMessage(error)}`;
      return {
        result: {
          ...result,
          ...(result.status === "failed" || result.status === "performed" ? { status: "possibly-dispatched" as const } : {}),
          reason: result.reason === undefined ? reason : `${result.reason}; ${reason}`,
        },
        reason,
      };
    }
  }

  public async stop(taskId: string, generation: number): Promise<{ confirmed: boolean; reason?: string }> {
    const current = this.generations.get(taskId);
    if (current !== undefined && current !== generation) return { confirmed: false, reason: "stale desktop stop generation" };
    for (const controller of this.active.get(taskId) ?? []) controller.abort(new Error("desktop execution stopped"));
    const stopped = await this.facade.stop(taskId, generation);
    // The durable Task may advance its generation only after the driver has
    // confirmed that no old operation can still cross the input boundary.  A
    // read-only screenshot/inspection can report that confirmation immediately;
    // an in-flight desktop action must leave the local generation unchanged so
    // a later pause/cancel can retry with the same durable generation instead
    // of being rejected as a stale control.
    if (stopped.confirmed) this.generations.set(taskId, generation + 1);
    return stopped;
  }

  public resume(generation: number): void {
    // Runtime owns the durable task state. Desktop drivers only receive the
    // current generation on their next observe/execute request.
    void generation;
  }

  public async health(): Promise<Record<string, unknown>> {
    return this.facade.health();
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const set of this.active.values()) for (const controller of set) controller.abort(new Error("desktop execution closed"));
    this.active.clear();
    await this.facade.close();
  }

  private async run<T>(taskId: string, parent: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const abort = (): void => controller.abort(parent.reason);
    if (parent.aborted) abort(); else parent.addEventListener("abort", abort, { once: true });
    const set = this.active.get(taskId) ?? new Set<AbortController>();
    set.add(controller);
    this.active.set(taskId, set);
    try {
      return await operation(controller.signal);
    } finally {
      parent.removeEventListener("abort", abort);
      set.delete(controller);
      if (set.size === 0) this.active.delete(taskId);
    }
  }

  private async recordReceipt(taskId: string, receipt: unknown): Promise<void> {
    if (this.task.recordReceipt !== undefined) await this.task.recordReceipt(taskId, receipt);
    void Promise.resolve(this.learning?.onReceipt?.({ backend: this.descriptor, taskId, receipt })).catch(() => undefined);
  }
}

export function desktopActionFromReceipt(receipt: unknown): DesktopActionResult | undefined {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
  const value = (receipt as Record<string, unknown>).desktopAction;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = value as Partial<DesktopActionResult>;
  if (result.status !== "performed" && result.status !== "not-dispatched" && result.status !== "possibly-dispatched" && result.status !== "failed") return undefined;
  if (typeof result.observationId !== "string" || !result.receipt || typeof result.receipt !== "object" || Array.isArray(result.receipt)) return undefined;
  return result as DesktopActionResult;
}

function extractSteps(action: unknown): readonly ActStepProposal[] {
  if (!action || typeof action !== "object" || Array.isArray(action)) return [];
  const steps = (action as { readonly steps?: unknown }).steps;
  return Array.isArray(steps) ? steps.filter(isStep) : [];
}

function isStep(value: unknown): value is ActStepProposal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const step = value as Partial<ActStepProposal>;
  return typeof step.id === "string" && typeof step.action === "string" && !!step.arguments && typeof step.arguments === "object" && !Array.isArray(step.arguments) && !!step.target && typeof step.target === "object" && !Array.isArray(step.target) && (step.effect === "read" || step.effect === "draft" || step.effect === "commit" || step.effect === "unknown");
}

function requiresPostActionObservation(step: ActStepProposal | undefined): boolean {
  if (step === undefined) return true;
  if (step.effect === "commit" || step.effect === "unknown") return true;
  if (step.action === "switch" || step.action === "click" || step.action === "scroll" || step.action === "drag") return true;
  if (step.action === "press") {
    const key = typeof step.arguments.key === "string" ? step.arguments.key.toLocaleLowerCase() : undefined;
    const modifiers = Array.isArray(step.arguments.modifiers) ? step.arguments.modifiers.filter((value): value is string => typeof value === "string").map((value) => value.toLocaleLowerCase()) : [];
    const chord = [...modifiers, ...(key === undefined ? [] : [key])].join("+");
    return ["tab", "enter", "return", "escape", "esc", "left", "right", "up", "down", "home", "end", "pageup", "pagedown", "alt+tab", "alt+shift+tab"].includes(chord);
  }
  return ["expectedText", "expectText", "expectedValue", "expectValue", "readback"].some((key) => typeof step.arguments[key] === "string" && String(step.arguments[key]).length > 0);
}

function operationIdFor(task: TaskView, step: ActStepProposal): string {
  const candidate = (step as ActStepProposal & { readonly operationId?: unknown }).operationId;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : `${task.taskId}:${step.id}`;
}

function approvalIdFromPermit(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const approvalId = (value as { readonly approvalId?: unknown }).approvalId;
  return typeof approvalId === "string" && approvalId.trim() ? approvalId : undefined;
}

function inspectionReceipt(descriptor: HostBackendDescriptor, inspection: DesktopInspection): JsonObject {
  return {
    kind: "desktop-inspection",
    backend: descriptor.id,
    observationId: inspection.observationId,
    live: inspection.live,
    ...(inspection.reason === undefined ? {} : { reason: inspection.reason }),
  };
}

function actionReceipt(descriptor: HostBackendDescriptor, result: DesktopActionResult, refreshReason?: string): JsonObject {
  return {
    kind: "desktop-action",
    backend: descriptor.id,
    status: result.status,
    dispatched: result.status === "performed" || result.status === "possibly-dispatched",
    observationId: result.observationId,
    ...(result.operationId === undefined ? {} : { operationId: result.operationId }),
    driver: result.receipt as unknown as JsonValue,
    desktopAction: result as unknown as JsonValue,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.after === undefined ? { nextObservation: "required" } : { nextObservation: "provided" }),
    ...(refreshReason === undefined ? {} : { postActionObservation: refreshReason }),
  };
}

function freshObservation(result: DesktopActionResult): { readonly observation?: DesktopActionResult["after"] } {
  return result.after === undefined ? {} : { observation: result.after };
}

function unknownActionReceipt(descriptor: HostBackendDescriptor, operationId: string, observationId: string, reason: string): JsonObject {
  const desktopAction: JsonObject = {
    status: "possibly-dispatched",
    operationId,
    observationId,
    receipt: { kind: "desktop-dispatch-unknown", operationId, observationId, dispatched: "unknown", reason },
    reason,
  };
  return {
    kind: "desktop-action",
    backend: descriptor.id,
    status: "possibly-dispatched",
    dispatched: "unknown",
    operationId,
    observationId,
    desktopAction,
    reason,
  };
}

function receiptPersistenceFailure(receipt: JsonObject, reason: string): JsonObject {
  return { ...receipt, receiptPersistence: "failed", receiptPersistenceReason: reason };
}

function definitelyNotDispatched(result: DesktopActionResult): boolean {
  if (result.status === "not-dispatched") return true;
  const status = result.receipt.status;
  return status === "not-dispatched" || status === "not_dispatched";
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /(?:ABORT|STOP|CANCEL)/iu.test(error.message));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canContinueAfterReadClick(step: ActStepProposal, result: DesktopActionResult): boolean {
  if (step.effect !== "read" || step.action !== "click" || result.after === undefined) return false;
  const count = step.arguments.count;
  if (count !== undefined && count !== 1) return false;
  const target = recordValue(result.receipt.target) ?? recordValue(recordValue(result.receipt.driver)?.target);
  if (target?.kind !== "desktop") return false;
  const message = [
    result.reason,
    stringValue(result.receipt.message),
    stringValue(recordValue(result.receipt.driver)?.message),
  ].filter((value): value is string => value !== undefined).join(": ");
  return /foreground_unavailable/iu.test(message)
    && /(?:after\s+(?:the|a)\s+click|post[-\s]?action)/iu.test(message)
    && /foreground|HWND/iu.test(message);
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
