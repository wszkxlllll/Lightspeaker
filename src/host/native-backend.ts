import { randomUUID } from "node:crypto";
import type { AgentObservation } from "../agent/contracts.js";
import type { ActProposal, GuiBackendCapabilities, JsonObject } from "../provider/contracts.js";
import type { NativeUiaAuthorize, NativeUiaBackend, NativeUiaWorker, NativeWindowTarget, NativeUiaObservation } from "../native/contracts.js";
import { NativeUiaBackendImpl, NativeUiaError } from "../native/uia-backend.js";
import { PowerShellNativeUiaWorker } from "../native/power-shell-uia-worker.js";
import { NativeHostFacade } from "./native-port.js";
import type { HostBackendAgentBrowser, HostBackendFactory, HostBackendFactoryContext, HostBackendSession, HostLearningHooks } from "./backend-contracts.js";
import type { ExecutionContext, ExecutionPort, ExecutionResult, ReviewContext, ReviewDecision, ReviewPort, TaskPort, TaskView, VerifierPort } from "./contracts.js";

export const NATIVE_UIA_BACKEND_ID = "native-uia";
export const NATIVE_UIA_BACKEND_DESCRIPTOR_ID = "lightspeaker-native-uia";

export interface NativeHostBackendFactoryOptions {
  /** Exact target selected by the user's grant UI; this factory never discovers windows. */
  readonly target?: NativeWindowTarget;
  /** Host-owned lookup for one already-granted exact target; it must not enumerate here. */
  readonly getAuthorizedTarget?: (context: HostBackendFactoryContext) => Promise<NativeWindowTarget | undefined> | NativeWindowTarget | undefined;
  readonly workerFactory?: (target: NativeWindowTarget) => NativeUiaWorker;
  readonly authorize?: NativeUiaAuthorize;
  readonly timeoutMs?: number;
  readonly maxElements?: number;
}

/** HostBackendFactory-compatible native session. */
export function createNativeHostBackendFactory(options: NativeHostBackendFactoryOptions = {}): HostBackendFactory {
  return {
    id: NATIVE_UIA_BACKEND_ID,
    descriptor: { id: NATIVE_UIA_BACKEND_DESCRIPTOR_ID, version: "v1", kind: "native" },
    async create(context): Promise<HostBackendSession> {
      const target = options.target ?? await options.getAuthorizedTarget?.(context);
      if (target === undefined) throw new Error("HOST_NATIVE_UIA_TARGET_REQUIRED");
      if (options.authorize === undefined) throw new Error("HOST_NATIVE_UIA_AUTHORIZER_REQUIRED");
      const worker = options.workerFactory?.(target) ?? new PowerShellNativeUiaWorker({ timeoutMs: options.timeoutMs });
      const backend: NativeUiaBackend = new NativeUiaBackendImpl({
        environmentId: `native-uia-session:${randomUUID()}`,
        target,
        worker,
        ...(options.authorize === undefined ? {} : { authorize: options.authorize }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.maxElements === undefined ? {} : { maxElements: options.maxElements }),
      });
      const facade = new NativeHostFacade(backend);
      const descriptor = { id: NATIVE_UIA_BACKEND_DESCRIPTOR_ID, version: "v1", kind: "native" as const, environmentId: backend.environmentId };
      const execution = new NativeExecutionPort(facade, context.task, descriptor, context.learning);
      const capabilities = facade.capabilities();
      let closed = false;
      return {
        descriptor,
        capabilities,
        agentBrowser: createNativeAgentBrowser(facade, capabilities, descriptor, context.learning),
        execution,
        review: new NativeReadOnlyReviewPort(capabilities),
        verifier: new NativeReadOnlyVerifier(),
        async close() {
          if (closed) return;
          closed = true;
          await execution.close();
        },
      };
    },
  };
}

export const createNativeBackendFactory = createNativeHostBackendFactory;

class NativeExecutionPort implements ExecutionPort {
  private readonly active = new Map<string, Set<AbortController>>();
  private closed = false;

  public constructor(
    private readonly facade: NativeHostFacade,
    private readonly task: TaskPort,
    private readonly descriptor: HostBackendSession["descriptor"],
    private readonly learning?: HostLearningHooks,
  ) {}

  public async observe(input: { task: TaskView; proposal: { readonly kind: "observe"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly request?: unknown }; signal: AbortSignal }): Promise<ExecutionResult> {
    if (this.closed) return { status: "blocked", reason: "native backend execution is closed" };
    try {
      const observation = await this.run(input.task.taskId, input.signal, signal => this.facade.observeRaw(input.task, input.proposal.request, signal));
      const receipt: JsonObject = { kind: "native-uia-observation", observationId: observation.observationId, backend: this.descriptor.id, scope: observation.scope, offset: observation.resultOffset, returnedCandidateCount: observation.returnedCandidateCount, hasMore: observation.hasMore };
      await this.recordReceipt(input.task.taskId, receipt);
      return { status: "executed", observation, receipt };
    } catch (error) {
      return { status: isAbortLike(error) || isAuthorizationFailure(error) ? "blocked" : "failed", reason: errorMessage(error) };
    }
  }

  public async execute(context: ExecutionContext): Promise<ExecutionResult> {
    if (this.closed) return { status: "blocked", reason: "native backend execution is closed" };
    if (context.proposal.kind !== "act") return { status: "blocked", reason: "native execution requires an act proposal" };
    try {
      const result = await this.run(context.task.taskId, context.signal, signal => this.facade.execute(context.task, context.proposal.action as unknown as ActProposal, signal));
      await this.recordReceipt(context.task.taskId, result.receipt);
      return { status: result.status === "executed" ? "executed" : result.status === "uncertain" ? "uncertain" : "blocked", ...(result.observation === undefined ? {} : { observation: result.observation }), receipt: result.receipt, ...(result.reason === undefined ? {} : { reason: result.reason }) };
    } catch (error) {
      return { status: isAbortLike(error) || isAuthorizationFailure(error) ? "blocked" : "failed", reason: errorMessage(error) };
    }
  }

  public async stop(taskId: string, _generation: number): Promise<{ confirmed: boolean; reason?: string }> {
    const active = this.active.get(taskId);
    if (active === undefined || active.size === 0) return { confirmed: true };
    for (const controller of active) controller.abort(new Error("native execution stopped"));
    return { confirmed: true, reason: "native UIA read-only operation cancelled" };
  }

  public resume(_generation: number): void {}

  public async health(): Promise<Record<string, unknown>> { return this.facade.health(); }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const set of this.active.values()) for (const controller of set) controller.abort(new Error("native backend closed"));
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
    try { return await operation(controller.signal); }
    finally {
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

class NativeReadOnlyReviewPort implements ReviewPort {
  public constructor(private readonly capabilities: GuiBackendCapabilities) {}

  public async evaluate(context: ReviewContext): Promise<ReviewDecision> {
    if (context.proposal.kind !== "act") return { kind: "stop", reason: "native UIA requires an act proposal" };
    const action = context.proposal.action as unknown as ActProposal;
    if (!Array.isArray(action?.steps) || action.steps.length === 0) return { kind: "stop", reason: "native UIA action list is empty" };
    const allowed = new Set(this.capabilities.actions.map(item => item.name));
    for (const step of action.steps) {
      if (step.effect !== "read") return { kind: "stop", reason: "native UIA is read-only; writes are not offered" };
      if (!allowed.has(step.action)) return { kind: "stop", reason: `native UIA action is not offered: ${step.action}` };
    }
    return { kind: "allow", effect: "read", permit: { backend: NATIVE_UIA_BACKEND_DESCRIPTOR_ID, revision: context.task.revision, controlGeneration: context.task.controlGeneration, readOnly: true } };
  }

  public async authorize(input: { task: TaskView; step: unknown; permit: unknown; evidence: unknown }): Promise<{ authorized: boolean; reason?: string }> {
    return (input.step as { readonly effect?: unknown }).effect === "read"
      ? { authorized: true }
      : { authorized: false, reason: "native UIA read-only authorization rejected a write" };
  }

  public async decide(): Promise<{ accepted: false; reason: string }> {
    return { accepted: false, reason: "native UIA does not create approval cards for unsupported write actions" };
  }
}

class NativeReadOnlyVerifier implements VerifierPort {
  public async verify(input: { task: TaskView; proposal: { readonly kind: "act"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly action: unknown }; execution: ExecutionResult }): Promise<{ status: "confirmed" | "partial" | "unconfirmed"; result?: unknown; missing?: string[] }> {
    if (input.execution.status === "executed") return { status: "confirmed", result: { kind: "native-uia-read-only-receipt", verified: true } };
    if (input.execution.status === "uncertain") return { status: "unconfirmed", result: { verified: false }, missing: ["native UIA action delivery"] };
    return { status: "partial", result: { verified: false }, missing: ["native UIA read-only action"] };
  }
}

function createNativeAgentBrowser(
  facade: NativeHostFacade,
  capabilities: GuiBackendCapabilities,
  descriptor: HostBackendSession["descriptor"],
  learning?: HostLearningHooks,
): HostBackendAgentBrowser {
  return {
    capabilities: () => capabilities,
    rememberObservationForTaskId(taskId, observation) {
      if (isNativeObservation(observation)) facade.rememberObservationForTaskId(taskId, observation);
    },
    projectObservation(observation): AgentObservation | undefined {
      return isNativeObservation(observation) ? facade.projectObservation(observation) : undefined;
    },
    async observeForAgent(task, signal) {
      const observation = await facade.observeRaw(task, {}, signal);
      void Promise.resolve(learning?.onObservation?.({ backend: descriptor, taskId: task.taskId, observation })).catch(() => undefined);
      return facade.projectObservation(observation);
    },
  };
}

function isNativeObservation(value: unknown): value is NativeUiaObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as { observationId?: unknown; environmentId?: unknown; elements?: unknown; target?: unknown };
  return typeof record.observationId === "string" && typeof record.environmentId === "string" && Array.isArray(record.elements) && record.target !== undefined;
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /(?:ABORT|STOP|CANCEL)/iu.test(error.message));
}

function isAuthorizationFailure(error: unknown): boolean {
  return error instanceof Error && /NATIVE_(?:GRANT|UIA_NOT_AUTHORIZED|UIA_AUTHORIZATION|UIA_TARGET)/u.test(error.message);
}

function errorMessage(error: unknown): string {
  if (error instanceof NativeUiaError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
