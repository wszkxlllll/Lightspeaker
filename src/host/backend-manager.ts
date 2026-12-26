import type { AgentHandoff, AgentObservation } from "../agent/contracts.js";
import type { ConfirmationImage } from "../desktop/screenshot-crop.js";
import type { GuiActionCapability, GuiBackendCapabilities } from "../provider/contracts.js";
import type { CloudDocumentArtifact, ExecutionContext, ExecutionPort, ExecutionResult, HostStartBackend, ReviewContext, ReviewDecision, ReviewPort, TaskView, VerifierPort } from "./contracts.js";
import type { HostBackendDescriptor, HostBackendFactoryContext, HostBackendRegistry, HostBackendSession } from "./backend-contracts.js";

export const BACKEND_SWITCH_ACTION = "switch_app";
const CLOUD_DOCUMENT_TTL_MS = 30 * 60 * 1_000;

interface SwitchRequest {
  readonly backend?: string;
  /** Compatibility intent only. Host never matches or launches this name. */
  readonly app?: string;
}

interface SwitchTransition {
  readonly from: string;
  readonly to: string;
  readonly routeChanged: boolean;
  readonly applicationRequested?: string;
  readonly foregroundChanged: boolean | "unknown" | "not-requested";
  readonly managedWindow?: { readonly action: "minimized" | "restored" | "unchanged"; readonly changed: boolean; readonly activated?: boolean; readonly visible?: boolean; readonly foreground?: boolean; readonly reason?: string };
  readonly recoveryRequired?: boolean;
}

interface CloudTaskRequest {
  readonly startBackend: HostStartBackend;
  readonly cloudDocument: boolean;
}

type SwitchReceipt = {
  readonly kind: "backend-switch";
  readonly from: string;
  readonly to: string;
  readonly environmentChanged: boolean;
  readonly routeChanged: boolean;
  readonly foregroundChanged: boolean | "unknown" | "not-requested";
  readonly applicationRequested?: string;
  readonly applicationActivation?: "not-requested" | "visual-required";
  readonly environmentId: string;
  readonly epoch: number;
  readonly managedWindow?: { readonly action: "minimized" | "restored" | "unchanged"; readonly changed: boolean; readonly activated?: boolean; readonly visible?: boolean; readonly foreground?: boolean; readonly reason?: string };
};

export class HostBackendManager {
  private readonly sessions = new Map<string, HostBackendSession>();
  /** E2B sessions are task-owned; they must never be shared across tasks. */
  private readonly taskSessions = new Map<string, HostBackendSession>();
  private readonly taskRequests = new Map<string, CloudTaskRequest>();
  private readonly cloudArtifacts = new Map<string, CloudDocumentArtifact>();
  private readonly cloudArtifactExpiresAt = new Map<string, number>();
  private readonly cloudArtifactTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly operationSessions = new Map<string, { taskId: string; id: string; epoch: number; environmentId?: string }>();
  private edgeDispatches = 0;
  private readonly taskBindings = new Map<string, { id?: string; epoch: number }>();
  private readonly initialId: string;
  private readonly lazy: boolean;
  /** Serialize shared desktop handoff/session startup across concurrent tasks. */
  private routeTail: Promise<void> = Promise.resolve();
  private activeId: string | undefined;
  private epoch = 0;

  public constructor(
    private readonly registry: HostBackendRegistry,
    private readonly context: HostBackendFactoryContext,
    initialId: string,
    initial?: HostBackendSession,
    options: { readonly lazy?: boolean } = {},
  ) {
    this.lazy = options.lazy === true || initial === undefined;
    this.activeId = initial === undefined ? undefined : initialId;
    this.initialId = initialId;
    if (initial !== undefined) this.sessions.set(initialId, initial);
  }

  public descriptor(taskId?: string): HostBackendDescriptor {
    if (taskId !== undefined) {
      const binding = this.binding(taskId);
      const session = this.sessionFor(taskId, binding);
      if (session !== undefined) return session.descriptor;
    }
    return this.active()?.descriptor ?? routeDescriptor();
  }
  public epochId(taskId?: string): string {
    const binding = taskId === undefined ? { id: this.activeId, epoch: this.epoch } : this.binding(taskId);
    const session = taskId === undefined ? (binding.id === undefined ? undefined : this.sessions.get(binding.id)) : this.sessionFor(taskId, binding);
    return (session?.descriptor.environmentId ?? routeDescriptor().environmentId) + ":" + binding.epoch;
  }
  public capabilities(taskId?: string): GuiBackendCapabilities {
    const binding = taskId === undefined ? { id: this.activeId, epoch: this.epoch } : this.binding(taskId);
    const session = taskId === undefined ? (binding.id === undefined ? undefined : this.sessions.get(binding.id)) : this.sessionFor(taskId, binding);
    if (session === undefined) return routeCapabilities(this.switchableBackendIds(undefined));
    return addSwitch(session.capabilities, this.availableIds(binding.id), binding.id === undefined);
  }

  public async observeForAgent(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration" | "userRequest" | "facts" | "scope" | "continuation">, signal: AbortSignal): Promise<AgentObservation> {
    const binding = this.binding(task.taskId);
    const session = this.sessionFor(task.taskId, binding);
    if (session === undefined) return this.pendingRouteObservation(task, binding.epoch);
    if (!session.needsReconnect) {
      try {
        const observation = await session.agentBrowser.observeForAgent(task, signal);
        if (this.sessionFor(task.taskId, binding) === session) return addContext(observation, session.descriptor, binding.epoch);
      } catch (error) {
        if (!session.needsReconnect || binding.id !== "edge" || signal.aborted) throw error;
      }
    }
    // Only repeat the read. A disconnected renderer may already have
    // delivered the previous action, so never replay a stored operation.
    if (binding.id !== "edge") throw new Error("HOST_BACKEND_UNAVAILABLE");
    const fresh = await this.serializeRoute(async () => {
      if (this.binding(task.taskId).id !== "edge") throw new Error("HOST_BACKEND_CHANGED");
      return this.reconnectEdge(session, signal);
    });
    signal.throwIfAborted();
    const observation = await fresh.agentBrowser.observeForAgent(task, signal);
    const live = this.binding(task.taskId);
    if (this.sessionFor(task.taskId, live) !== fresh) throw new Error("HOST_BACKEND_CHANGED");
    return addContext(observation, fresh.descriptor, live.epoch);
  }
  public cacheEpoch(taskId?: string): string { return this.epochId(taskId); }
  public rememberObservationForTaskId(taskId: string, observation: unknown): void {
    const binding = this.binding(taskId);
    const session = this.sessionFor(taskId, binding);
    if (session === undefined) return;
    if (isAgentObservation(observation) && !agentObservationMatchesBinding(observation, session.descriptor, binding.epoch)) return;
    session.agentBrowser.rememberObservationForTaskId?.(taskId, observation);
  }
  public projectObservation(observation: unknown, taskId?: string): AgentObservation | undefined {
    const binding = taskId === undefined ? undefined : this.binding(taskId);
    const session = taskId === undefined
      ? this.active()
      : binding?.id === undefined
        ? undefined
        : this.sessionFor(taskId, binding);
    if (session === undefined) return undefined;
    if (isAgentObservation(observation)) return binding === undefined || agentObservationMatchesBinding(observation, session.descriptor, binding.epoch) ? observation : undefined;
    const projected = session.agentBrowser.projectObservation?.(observation, taskId);
    if (projected === undefined) return undefined;
    const epoch = binding?.epoch ?? this.epoch;
    if (!agentObservationMatchesBinding(projected, session.descriptor, epoch)) return undefined;
    // Raw desktop/browser observations can enter this path through the
    // one-shot cache before observeForAgent has added Host identity.  Never
    // expose an unbound observation to Agent: backend identity and epoch are
    // required to distinguish retained task context from stale GUI targets.
    const fields = projected.fields ?? {};
    return fieldScalar(fields["backend.id"]) === session.descriptor.id
      && fieldScalar(fields["backend.environmentId"]) === session.descriptor.environmentId
      && fieldScalar(fields["backend.epoch"]) === epoch
      ? projected
      : addContext(projected, session.descriptor, epoch);
  }
  public handoffObservation(observation: AgentObservation): AgentHandoff | undefined {
    const backendId = fieldScalar(observation.fields?.["backend.id"]);
    const session = typeof backendId === "string"
      ? [...this.sessions.values()].find((candidate) => candidate.descriptor.id === backendId)
      : this.active();
    return session?.agentBrowser.handoffObservation?.(observation);
  }

  public async review(context: ReviewContext): Promise<ReviewDecision> {
    if (firstAction(context.proposal.action) === BACKEND_SWITCH_ACTION) {
      const request = switchRequest(context.proposal.action);
      if (request === undefined) return { kind: "stop", reason: "switch_app requires a backend or application target" };
      const target = this.resolveSwitchTarget(context.task.taskId, request);
      if (!target.ok) return { kind: "stop", reason: target.reason };
      return { kind: "allow", effect: "read", permit: { kind: BACKEND_SWITCH_ACTION, epoch: this.epochId(context.task.taskId), target: request } };
    }
    const session = this.sessionFor(context.task.taskId, this.binding(context.task.taskId));
    if (session === undefined) return { kind: "stop", effect: "read", reason: "请先选择一个已授权的操作环境。" };
    return session.review.evaluate(context);
  }
  public async evaluate(context: ReviewContext): Promise<ReviewDecision> { return this.review(context); }
  public async decide(input: Parameters<NonNullable<ReviewPort["decide"]>>[0]): Promise<Awaited<ReturnType<NonNullable<ReviewPort["decide"]>>>> {
    const review = this.sessionFor(input.task.taskId, this.binding(input.task.taskId))?.review;
    if (review === undefined) return { accepted: false, reason: "backend review is not ready" };
    return review.decide ? review.decide.call(review, input) : { accepted: false, reason: "backend review does not support decisions" };
  }
  public async authorize(input: Parameters<NonNullable<ReviewPort["authorize"]>>[0]): Promise<Awaited<ReturnType<NonNullable<ReviewPort["authorize"]>>>> {
    const review = this.sessionFor(input.task.taskId, this.binding(input.task.taskId))?.review;
    if (review === undefined) return { authorized: false, reason: "backend review is not ready" };
    return review.authorize ? review.authorize.call(review, input) : { authorized: false, reason: "backend review does not support live authorization" };
  }
  public async confirmationImage(input: { readonly taskId: string; readonly approvalId: string; readonly revision: number; readonly controlGeneration: number }, signal?: AbortSignal): Promise<ConfirmationImage | undefined> {
    const review = this.sessionFor(input.taskId, this.binding(input.taskId))?.review as ReviewPort & {
      confirmationImage?: (value: typeof input, signal?: AbortSignal) => Promise<ConfirmationImage | undefined>;
    } | undefined;
    return review?.confirmationImage?.call(review, input, signal);
  }

  public async execute(context: ExecutionContext): Promise<ExecutionResult> {
    const first = firstStep(context.proposal.action);
    if (first?.action !== BACKEND_SWITCH_ACTION) {
      const binding = this.binding(context.task.taskId);
      if (binding.id === undefined) return { status: "blocked", reason: "请先选择一个已授权的操作环境。" };
      const boundId = binding.id;
      const session = this.sessionFor(context.task.taskId, binding);
      if (session === undefined) return { status: "blocked", reason: "当前操作环境尚未准备好，请重新选择。" };
      const execution = session.execution;
      if (session.needsReconnect) return { status: "blocked", reason: "The browser disconnected. Observe the new page before acting." };
      if (boundId === "edge") this.edgeDispatches++;
      let result: ExecutionResult;
      try { result = await execution.execute.call(execution, context); }
      finally { if (boundId === "edge") this.edgeDispatches--; }
      for (const operationId of operationIds(context.proposal.action)) this.operationSessions.set(operationId, { taskId: context.task.taskId, id: boundId, epoch: binding.epoch, environmentId: session.descriptor.environmentId });
      return {
        ...result,
        receipt: result.receipt && typeof result.receipt === "object" && !Array.isArray(result.receipt)
          ? { ...(result.receipt as Record<string, unknown>), backendId: session.descriptor.id, environmentId: session.descriptor.environmentId, backendEpoch: binding.epoch }
          : result.receipt,
      };
    }
    const steps = actionSteps(context.proposal.action);
    if (steps.length !== 1) return { status: "blocked", reason: "switch_app must be the last step in a batch" };
    const request = switchRequest(context.proposal.action);
    if (request === undefined) return { status: "blocked", reason: "switch_app requires a backend or application target" };
    try {
      const transition = await this.switchTo(context.task.taskId, request, context.signal);
      // The normal Agent turn obtains exactly one fresh observation after this
      // execution result. Do not prefetch a second frame here: Runtime records
      // the receipt and HostAgentPort observes once on the next model turn.
      const receipt = switchReceipt(transition, this.descriptor(context.task.taskId), this.binding(context.task.taskId).epoch);
      if (transition.recoveryRequired) {
        return {
          status: "uncertain",
          receipt,
          reason: "managed Edge could not be restored and activated; route remains on the current backend; re-observe before choosing the next route",
        };
      }
      return {
        status: "executed",
        receipt,
        ...(transition.applicationRequested === undefined
          ? {}
          : {
              reason: transition.foregroundChanged === false
                ? "Current CUA remains selected; use the next fresh full-desktop observation and normal visual act steps."
                : "Host did not activate the named application; use the next fresh full-desktop observation and normal visual act steps.",
            }),
      };
    } catch (error) {
      return { status: "blocked", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  public async observe(input: Parameters<NonNullable<ExecutionPort["observe"]>>[0]): Promise<ExecutionResult> {
    const session = this.sessionFor(input.task.taskId, this.binding(input.task.taskId));
    if (session === undefined) return { status: "blocked", reason: "请先选择一个已授权的操作环境。" };
    const observe = session.execution.observe;
    return observe ? observe.call(session.execution, input) : { status: "blocked", reason: "active backend cannot observe" };
  }
  public async prepareRead(input: Parameters<NonNullable<ExecutionPort["prepareRead"]>>[0]): Promise<ExecutionResult> {
    const session = this.sessionFor(input.taskId, this.binding(input.taskId));
    if (session === undefined) return { status: "blocked", reason: "请先选择一个已授权的操作环境。" };
    const prepareRead = session.execution.prepareRead;
    return prepareRead ? prepareRead.call(session.execution, input) : { status: "blocked", reason: "active backend cannot prepare a read" };
  }
  public async verify(input: Parameters<VerifierPort["verify"]>[0]): Promise<Awaited<ReturnType<VerifierPort["verify"]>>> {
    const first = firstStep(input.proposal.action);
    if (first?.action === BACKEND_SWITCH_ACTION) {
      const receipt = switchReceiptFrom(input.execution.receipt);
      if (receipt === undefined) return { status: "unconfirmed", missing: ["backend switch receipt is unavailable"] };
      if (receipt.applicationRequested !== undefined) {
        if (!receipt.routeChanged && receipt.foregroundChanged === false) {
          return {
            status: "confirmed",
            result: { kind: "backend-switch", noOp: true, routeChanged: false, foregroundChanged: false, applicationIntent: receipt.applicationRequested },
          };
        }
        if (receipt.routeChanged) {
          return {
            status: "confirmed",
            result: {
              kind: "backend-switch",
              routeChanged: true,
              foregroundChanged: receipt.foregroundChanged,
              backendId: receipt.to,
              epoch: receipt.epoch,
              applicationIntent: receipt.applicationRequested,
            },
          };
        }
        return { status: "unconfirmed", result: { kind: "backend-switch", routeChanged: receipt.routeChanged, application: receipt.applicationRequested }, missing: ["application foreground must be located and changed through visual observe/act"] };
      }
      if (!receipt.routeChanged) return { status: "unconfirmed", missing: ["backend target did not change"] };
      return { status: "confirmed", result: { kind: "backend-switch", routeChanged: receipt.routeChanged, foregroundChanged: receipt.foregroundChanged, backendId: receipt.to, epoch: receipt.epoch } };
    }
    const binding = operationIds(input.proposal.action).map((id) => this.operationSessions.get(id)).find((value) => value !== undefined);
    if (binding === undefined) {
      // A single currently-created session is not enough evidence after a
      // restart: another configured backend may own the old operation. Keep
      // the historical fallback only when the enabled switch set has exactly
      // one possible environment (the Edge-only recovery case).
      const active = this.active();
      if (this.switchableBackendIds().length === 1 && active !== undefined) return active.verifier.verify(input);
      return { status: "unconfirmed", missing: ["backend session for operation is unavailable"] };
    }
    const session = this.sessionFor(binding.taskId, { id: binding.id, epoch: binding.epoch });
    if (session === undefined || session.descriptor.environmentId !== binding.environmentId) return { status: "unconfirmed", missing: ["backend session for operation is unavailable"] };
    return session.verifier.verify(input);
  }
  public async stop(taskId: string, generation: number): Promise<{ confirmed: boolean; reason?: string }> {
    const binding = this.binding(taskId);
    const session = this.sessionFor(taskId, binding);
    if (session === undefined) return { confirmed: true };
    return session.execution.stop(taskId, generation).catch((error) => ({ confirmed: false, reason: error instanceof Error ? error.message : String(error) }));
  }
  public resume(generation: number, taskId?: string): void {
    const binding = taskId === undefined ? undefined : this.binding(taskId);
    const session = taskId === undefined
      ? this.active()
      : binding === undefined
        ? undefined
        : this.sessionFor(taskId, binding);
    session?.execution.resume?.(generation);
  }
  public async health(): Promise<Record<string, unknown>> {
    const active = this.active();
    if (active === undefined) return { backendId: routeDescriptor().id, environmentId: routeDescriptor().environmentId, epoch: this.epoch, availableBackends: this.switchableBackendIds(undefined), routePending: true };
    const health = await active.execution.health();
    return { ...health, backendId: this.descriptor().id, environmentId: this.descriptor().environmentId, epoch: this.epoch, availableBackends: this.switchableBackendIds() };
  }
  public async close(): Promise<void> {
    await this.routeTail.catch(() => undefined);
    const sessions = [...new Set([...this.sessions.values(), ...this.taskSessions.values()])];
    this.sessions.clear();
    this.taskSessions.clear();
    this.taskBindings.clear();
    this.taskRequests.clear();
    this.cloudArtifacts.clear();
    this.cloudArtifactExpiresAt.clear();
    for (const timer of this.cloudArtifactTimers.values()) clearTimeout(timer);
    this.cloudArtifactTimers.clear();
    await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
  }

  /** Select the first environment without adding a model decision. */
  public availableStartBackends(): readonly HostStartBackend[] {
    if (this.context.config.autoStartBackend !== true) return [];
    const ids = this.startableBackendIds();
    if (ids.length === 0) return [];
    return ["auto", ...(ids.includes("edge") ? ["edge" as const] : []), ...(ids.includes("cua") ? ["cua" as const] : []), ...(ids.includes("e2b") ? ["e2b" as const] : [])];
  }

  public async prepareTask(taskId: string, startBackend: HostStartBackend = "auto", cloudDocument = false): Promise<{ accepted: boolean; reason?: string }> {
    if (cloudDocument && startBackend !== "e2b") return { accepted: false, reason: "CLOUD_DOCUMENT_REQUIRES_E2B" };
    const current = this.binding(taskId);
    this.taskRequests.set(taskId, { startBackend, cloudDocument });
    if (startBackend === "auto") {
      if (current.id === "e2b") {
        try {
          await this.ensureTaskCloudSession(taskId);
          return { accepted: true };
        } catch (error) {
          return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
        }
      }
      if (current.id !== undefined || !this.lazy) return { accepted: true };
      this.taskBindings.set(taskId, { id: undefined, epoch: current.epoch });
      return { accepted: true };
    }
    if (startBackend !== "edge" && startBackend !== "cua" && startBackend !== "e2b") return { accepted: false, reason: "HOST_START_BACKEND_INVALID" };
    if (!this.startableBackendIds().includes(startBackend)) return { accepted: false, reason: `HOST_BACKEND_SWITCH_NOT_ENABLED:${startBackend}` };
    if (current.id === startBackend) {
      if (startBackend === "e2b" && cloudDocument) {
        try {
          await this.prepareCloudDocument(taskId, await this.ensureTaskCloudSession(taskId));
        } catch (error) {
          return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
        }
      } else if (startBackend === "e2b") {
        try { await this.ensureTaskCloudSession(taskId); }
        catch (error) { return { accepted: false, reason: error instanceof Error ? error.message : String(error) }; }
      }
      return { accepted: true };
    }
    try {
      const transition = await this.switchTo(taskId, { backend: startBackend }, new AbortController().signal, true);
      if (transition.recoveryRequired) throw new Error("HOST_MANAGED_WINDOW_UNAVAILABLE");
      if (startBackend === "e2b" && cloudDocument) await this.prepareCloudDocument(taskId, this.sessionFor(taskId, this.binding(taskId)));
      return { accepted: true };
    } catch (error) {
      await this.releaseTask(taskId).catch(() => undefined);
      return { accepted: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  public getCloudDocument(taskId: string): CloudDocumentArtifact | undefined {
    const artifact = this.cloudArtifacts.get(taskId);
    const expiresAt = this.cloudArtifactExpiresAt.get(taskId);
    if (artifact !== undefined && expiresAt !== undefined && expiresAt <= Date.now()) {
      this.cloudArtifacts.delete(taskId);
      this.cloudArtifactExpiresAt.delete(taskId);
      const timer = this.cloudArtifactTimers.get(taskId);
      if (timer !== undefined) clearTimeout(timer);
      this.cloudArtifactTimers.delete(taskId);
      return undefined;
    }
    return artifact === undefined ? undefined : { filename: artifact.filename, bytes: new Uint8Array(artifact.bytes) };
  }

  public async finalizeTask(taskId: string, status: "completed" | "failed" | "cancelled" = "completed"): Promise<{ released: boolean; document?: CloudDocumentArtifact; reason?: string }> {
    const request = this.taskRequests.get(taskId);
    const session = this.taskSessions.get(taskId);
    if (session === undefined) return { released: true, ...(this.getCloudDocument(taskId) === undefined ? {} : { document: this.getCloudDocument(taskId) }) };
    let document: CloudDocumentArtifact | undefined;
    let reason: string | undefined;
    try {
      if (status === "completed" && request?.cloudDocument === true) {
        const ownerId = session.descriptor.environmentId;
        const exported = await session.cloudDocument?.exportDocument(taskId, ownerId, new AbortController().signal);
        if (exported !== undefined) {
          document = { filename: exported.filename, bytes: new Uint8Array(exported.bytes) };
          this.cloudArtifacts.set(taskId, document);
          this.armCloudArtifactExpiry(taskId);
        } else {
          reason = "CLOUD_DOCUMENT_EXPORT_UNAVAILABLE";
        }
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    } finally {
      await this.releaseTask(taskId);
    }
    return { released: true, ...(document === undefined ? {} : { document }), ...(reason === undefined ? {} : { reason }) };
  }

  public async releaseTask(taskId: string): Promise<void> {
    const session = this.taskSessions.get(taskId);
    this.taskSessions.delete(taskId);
    this.taskBindings.delete(taskId);
    this.taskRequests.delete(taskId);
    if (session !== undefined) await session.close().catch(() => undefined);
  }

  private armCloudArtifactExpiry(taskId: string): void {
    const oldTimer = this.cloudArtifactTimers.get(taskId);
    if (oldTimer !== undefined) clearTimeout(oldTimer);
    const expiresAt = Date.now() + CLOUD_DOCUMENT_TTL_MS;
    this.cloudArtifactExpiresAt.set(taskId, expiresAt);
    const timer = setTimeout(() => {
      this.cloudArtifacts.delete(taskId);
      this.cloudArtifactExpiresAt.delete(taskId);
      this.cloudArtifactTimers.delete(taskId);
    }, CLOUD_DOCUMENT_TTL_MS);
    timer.unref?.();
    this.cloudArtifactTimers.set(taskId, timer);
  }

  private active(): HostBackendSession | undefined {
    return this.activeId === undefined ? undefined : this.sessions.get(this.activeId);
  }
  private binding(taskId: string): { id?: string; epoch: number } {
    const existing = this.taskBindings.get(taskId);
    if (existing !== undefined) return existing;
    const created = { ...(this.lazy ? {} : { id: this.initialId }), epoch: 0 };
    this.taskBindings.set(taskId, created);
    return created;
  }
  private sessionFor(taskId: string, binding: { id?: string; epoch: number }): HostBackendSession | undefined {
    if (binding.id === "e2b") return this.taskSessions.get(taskId);
    return binding.id === undefined ? undefined : this.sessions.get(binding.id);
  }
  private async prepareCloudDocument(taskId: string, session: HostBackendSession | undefined): Promise<void> {
    if (session === undefined) throw new Error("HOST_E2B_SESSION_NOT_READY");
    if (session.cloudDocument === undefined) throw new Error("HOST_CLOUD_DOCUMENT_UNAVAILABLE");
    await session.cloudDocument.prepare(taskId, session.descriptor.environmentId, new AbortController().signal);
  }
  private async ensureTaskCloudSession(taskId: string): Promise<HostBackendSession> {
    const existing = this.taskSessions.get(taskId);
    if (existing !== undefined) return existing;
    // Dedicated `backend=e2b` mode may have created one compatibility session
    // during Host startup. Claim it for the first task, then create a fresh
    // session for every later task instead of reusing its sandbox.
    let session = this.sessions.get("e2b");
    if (session !== undefined) {
      this.sessions.delete("e2b");
      if (this.activeId === "e2b") this.activeId = undefined;
    } else {
      session = await this.registry.create("e2b", this.context);
    }
    this.taskSessions.set(taskId, session);
    return session;
  }
  private pendingRouteObservation(task: Pick<TaskView, "taskId" | "revision">, epoch: number): AgentObservation {
    const available = this.switchableBackendIds(undefined);
    return addContext({
      id: `route-selection:${task.taskId}:${task.revision}:${epoch}`,
      summary: available.length === 0
        ? "尚未选择操作环境；当前没有已授权的环境可供启动。"
        : "尚未选择操作环境；只可在已授权的 Edge 或本机桌面环境中选择一个。尚未读取网页或桌面。",
      complete: true,
      fields: {
        "backend.selection": { value: "pending" },
        "backend.available": { value: available.join(",") },
      },
    }, routeDescriptor(), epoch);
  }
  private availableIds(currentId = this.activeId): readonly string[] {
    // A cloud task is explicitly selected at creation and owns one sandbox;
    // do not let a later model turn silently hand it to the local desktop.
    if (currentId === "e2b") return [];
    return this.switchableBackendIds(currentId).filter((id) => id !== currentId);
  }
  /** Registry membership is not the same thing as a user-enabled switch target. */
  private switchableBackendIds(currentId = this.activeId): readonly string[] {
    const configured = normalizeTargetId(this.context.config.backend) ?? this.initialId;
    const edgeCuaMode = configured === "edge" || configured === "cua" || currentId === "edge" || currentId === "cua";
    const allowed = edgeCuaMode ? new Set(["edge", "cua"]) : new Set([configured]);
    return this.registry.list().map((factory) => factory.id).filter((id) => allowed.has(id));
  }
  /** Explicit task-start options may include a configured E2B factory, but
   * model-driven switch_app remains local-only so a cloud sandbox is never
   * started by an automatic fallback or an unapproved model choice. */
  private startableBackendIds(): readonly string[] {
    const configured = normalizeTargetId(this.context.config.backend) ?? this.initialId;
    const registered = new Set(this.registry.list().map((factory) => factory.id));
    if (configured === "e2b") return registered.has("e2b") ? ["e2b"] : [];
    return [
      ...(registered.has("edge") ? ["edge"] : []),
      ...(registered.has("cua") && this.switchableBackendIds().includes("cua") ? ["cua"] : []),
      ...(registered.has("e2b") ? ["e2b"] : []),
    ];
  }
  private serializeRoute<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.routeTail.then(operation);
    this.routeTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private switchTo(taskId: string, request: SwitchRequest, signal: AbortSignal, includeCloud = false): Promise<SwitchTransition> {
    return this.serializeRoute(() => this.switchToUnlocked(taskId, request, signal, includeCloud));
  }

  /** Called under routeTail. Rotate the whole owned backend so old element
   * references, permit bindings and verifier results cannot cross sessions. */
  private async reconnectEdge(previous: HostBackendSession, signal: AbortSignal): Promise<HostBackendSession> {
    signal.throwIfAborted();
    const current = this.sessions.get("edge");
    if (current && current !== previous) return current;
    if (this.edgeDispatches !== 0) throw new Error("HOST_BROWSER_ACTION_IN_FLIGHT");
    this.sessions.delete("edge");
    try {
      await current?.close();
      signal.throwIfAborted();
      const fresh = await this.registry.create("edge", this.context);
      if (signal.aborted) {
        await fresh.close();
        signal.throwIfAborted();
      }
      this.sessions.set("edge", fresh);
      return fresh;
    } finally {
      // A failed or cancelled relaunch must leave the route selectable.
      const id = this.sessions.has("edge") ? "edge" : undefined;
      if (this.activeId === "edge") this.activeId = id;
      this.epoch++;
      for (const [key, route] of this.taskBindings) {
        if (route.id === "edge") this.taskBindings.set(key, { id, epoch: route.epoch + 1 });
      }
    }
  }

  private async switchToUnlocked(taskId: string, request: SwitchRequest, signal: AbortSignal, includeCloud = false): Promise<SwitchTransition> {
    if (signal.aborted) throw new Error("backend switch cancelled");
    const current = this.binding(taskId);
    const resolved = this.resolveSwitchTarget(taskId, request, includeCloud);
    if (!resolved.ok) throw new Error(resolved.reason);
    const id = resolved.id;
    const applicationRequested = request.app;
    // A task may be unbound while another task already owns the active route.
    // Use that live route for the managed Edge handoff, but keep the new task's
    // receipt/binding rooted at `unselected` so no old observation is reused.
    const handoffFrom = current.id ?? this.activeId;
    if (id === current.id && applicationRequested === undefined) throw new Error("HOST_BACKEND_ALREADY_ACTIVE");
    let managedWindow: SwitchTransition["managedWindow"];
    try {
      if (handoffFrom === "edge" && id === "cua") {
        managedWindow = await this.edgeWindowHandoff("prepareForDesktopSwitch", signal);
        if (signal.aborted) {
          if (managedWindow?.changed) await this.edgeWindowHandoff("restoreAfterDesktopSwitch");
          else await this.edgeWindowCancel();
          throw new Error("backend switch cancelled");
        }
      }
      const cloud = id === "e2b";
      let session = cloud ? this.taskSessions.get(taskId) : this.sessions.get(id);
      if (session === undefined) {
        session = await this.registry.create(id, this.context);
        if (signal.aborted) {
          await session.close().catch(() => undefined);
          if (managedWindow?.changed) await this.edgeWindowHandoff("restoreAfterDesktopSwitch");
          else if (managedWindow !== undefined) await this.edgeWindowCancel();
          throw new Error("backend switch cancelled");
        }
        if (cloud) this.taskSessions.set(taskId, session);
        else this.sessions.set(id, session);
      }
      // The last desktop route is not proof that the window still exists.
      // Every new task entering Edge has to restore its owned target, even
      // when the preceding task also finished in Edge.
      if (current.id !== "edge" && id === "edge") {
        const wasDisconnected = session.needsReconnect === true;
        if (wasDisconnected) session = await this.reconnectEdge(session, signal);
        managedWindow = await this.edgeWindowHandoff("restoreAfterDesktopSwitch", signal);
        if (!wasDisconnected && session.needsReconnect) {
          await this.reconnectEdge(session, signal);
          managedWindow = await this.edgeWindowHandoff("restoreAfterDesktopSwitch", signal);
        }
        if (signal.aborted) throw new Error("backend switch cancelled");
        // A visible but non-foreground Edge window remains a usable CDP
        // session. Only an unverified or absent window keeps the route on the
        // current backend for a retry.
        if (managedWindow.activated === false && managedWindow.visible !== true) {
          return {
            from: current.id ?? "unselected",
            to: current.id ?? "unselected",
            routeChanged: false,
            foregroundChanged: "not-requested",
            managedWindow,
            recoveryRequired: true,
          };
        }
      }
      const routeChanged = id !== current.id;
      if (routeChanged) {
        if (id !== "e2b") this.activeId = id;
        this.epoch += 1;
        this.taskBindings.set(taskId, { id, epoch: current.epoch + 1 });
      } else if (applicationRequested !== undefined) {
        // Re-observation is a new target-binding generation, but does not imply
        // that Windows foreground changed. This only invalidates old image/point
        // references before the model uses the returned frame.
        this.epoch += 1;
        this.taskBindings.set(taskId, { id, epoch: current.epoch + 1 });
      }
      const foregroundChanged = applicationRequested === undefined
        ? "not-requested"
        : routeChanged
          ? "unknown"
          : id === "cua"
            ? false
            : "unknown";
      return {
        from: current.id ?? "unselected",
        to: id,
        routeChanged,
        ...(applicationRequested === undefined ? {} : { applicationRequested }),
        foregroundChanged,
        ...(managedWindow === undefined ? {} : { managedWindow }),
      };
    } catch (error) {
      if (managedWindow?.changed && handoffFrom === "edge" && id === "cua") await this.edgeWindowHandoff("restoreAfterDesktopSwitch");
      else if (managedWindow !== undefined && handoffFrom === "edge" && id === "cua") await this.edgeWindowCancel();
      throw error;
    }
  }

  private async edgeWindowHandoff(method: "prepareForDesktopSwitch" | "restoreAfterDesktopSwitch", signal?: AbortSignal): Promise<NonNullable<SwitchTransition["managedWindow"]>> {
    const execution = this.sessions.get("edge")?.execution;
    const handoff = execution?.[method];
    if (handoff === undefined) return { action: "unchanged", changed: false, reason: "managed visible Edge handoff is unavailable" };
    try { return await handoff.call(execution, signal); }
    catch (error) {
      return {
        action: "unchanged",
        changed: false,
        ...(method === "restoreAfterDesktopSwitch" ? { activated: false } : {}),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  private async edgeWindowCancel(): Promise<void> {
    const execution = this.sessions.get("edge")?.execution;
    try { await execution?.cancelForDesktopSwitch?.(); }
    catch { /* cancellation cleanup is best effort and must not block routing */ }
  }
  private resolveSwitchTarget(taskId: string, request: SwitchRequest, includeCloud = false): { ok: true; id: string } | { ok: false; reason: string } {
    const current = this.binding(taskId);
    const enabled = includeCloud ? this.startableBackendIds() : this.switchableBackendIds(current.id);
    let backend: string | undefined;
    try {
      backend = request.backend === undefined ? applicationBackendAlias(request.app) : normalizeTarget(request.backend, this.registry, enabled);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (request.backend === undefined && request.app !== undefined && backend === undefined && current.id === undefined) {
      return { ok: false, reason: "HOST_BACKEND_SELECTION_REQUIRED" };
    }
    const id = backend ?? (current.id === "cua" ? current.id : enabled.includes("cua") ? "cua" : undefined);
    if (id === undefined) return { ok: false, reason: "HOST_APPLICATION_SWITCH_NOT_AVAILABLE" };
    if (!enabled.includes(id) && id !== current.id) return { ok: false, reason: `HOST_BACKEND_SWITCH_NOT_ENABLED:${id}` };
    if (id === current.id && request.app === undefined) return { ok: false, reason: "HOST_BACKEND_ALREADY_ACTIVE" };
    return { ok: true, id };
  }
}

const ROUTE_DESCRIPTOR: HostBackendDescriptor = {
  id: "backend-selection",
  version: "route-v1",
  kind: "browser",
  environmentId: "unselected",
};

function routeDescriptor(): HostBackendDescriptor { return ROUTE_DESCRIPTOR; }

function routeCapabilities(available: readonly string[]): GuiBackendCapabilities {
  const capabilities: GuiBackendCapabilities = {
    backendId: ROUTE_DESCRIPTOR.id,
    version: ROUTE_DESCRIPTOR.version,
    observe: {
      scopes: ["page"],
      supportsText: true,
      supportsStructured: true,
      supportsScreenshot: false,
      description: "操作环境尚未选择；先选择一个已授权环境，不会读取网页或桌面。",
    },
    actions: [],
  };
  return { ...capabilities, actions: available.length === 0 ? [] : [backendSelectionAction(available)] };
}

function backendSelectionAction(available: readonly string[]): GuiActionCapability {
  return {
    name: BACKEND_SWITCH_ACTION,
    description: "选择一个已授权的 GUI 操作环境。选择后下一轮才会读取该环境；不要在未选择环境时结束任务。",
    effects: ["read"],
    target: "none",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { backend: { type: "string", enum: available } },
      required: ["backend"],
    },
  };
}

export function backendManagerAction(capabilities: GuiBackendCapabilities, available: readonly string[] = []): GuiActionCapability {
  return {
    name: BACKEND_SWITCH_ACTION,
    description: "Route to an available GUI environment; the next model turn receives one fresh observation. `app` is an intent hint only; the Host never matches a window name or launches a command. The receipt separates route change from foreground evidence. Available backends: " + (available.join(", ") || "none") + ".",
    effects: ["read"], target: "none",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...(available.length ? { backend: { type: "string", enum: available } } : {}),
        app: { type: "string", minLength: 1, maxLength: 256 },
      },
      anyOf: [
        ...(available.length ? [{ required: ["backend"] }] : []),
        { required: ["app"] },
      ],
    },
  };
}
function addSwitch(capabilities: GuiBackendCapabilities, available: readonly string[], selectionOnly = false): GuiBackendCapabilities {
  const actions = capabilities.actions.filter((action) => action.name !== BACKEND_SWITCH_ACTION);
  // No alternative environment means no manager-level switch action. A CUA
  // backend may still expose its own visual `switch` action.
  if (available.length === 0) return actions.length === capabilities.actions.length ? capabilities : { ...capabilities, actions };
  return { ...capabilities, actions: [...actions, selectionOnly ? backendSelectionAction(available) : backendManagerAction(capabilities, available)] };
}
function actionSteps(action: unknown): readonly { action?: unknown; operationId?: unknown; arguments?: unknown }[] {
  if (!action || typeof action !== "object" || Array.isArray(action)) return [];
  const steps = (action as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  return steps.filter((step): step is { action?: unknown; operationId?: unknown; arguments?: unknown } => Boolean(step && typeof step === "object" && !Array.isArray(step)));
}
function firstStep(action: unknown): { action?: unknown; operationId?: unknown; arguments?: unknown } | undefined { return actionSteps(action)[0]; }
function firstAction(action: unknown): unknown { return firstStep(action)?.action; }
function operationIds(action: unknown): readonly string[] { return actionSteps(action).map((step) => step.operationId).filter((value): value is string => typeof value === "string"); }
function switchRequest(action: unknown): SwitchRequest | undefined {
  const args = firstStep(action)?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const backend = stringTarget((args as { backend?: unknown }).backend);
  const app = stringTarget((args as { app?: unknown }).app);
  return backend === undefined && app === undefined ? undefined : { ...(backend === undefined ? {} : { backend }), ...(app === undefined ? {} : { app }) };
}
function stringTarget(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length === 0 ? undefined : normalized;
}
function applicationBackendAlias(app: string | undefined): string | undefined {
  const normalized = app?.toLowerCase();
  if (normalized === "edge" || normalized === "browser" || normalized === "web") return "edge";
  if (normalized === "cua" || normalized === "desktop" || normalized === "windows") return "cua";
  return undefined;
}
function normalizeTarget(target: string, registry: HostBackendRegistry, enabled: readonly string[]): string {
  const aliases: Record<string, string> = { browser: "edge", web: "edge", desktop: "cua", windows: "cua" };
  const id = aliases[target.toLowerCase()] ?? target.toLowerCase();
  // An unknown backend is never reinterpreted as an application. The caller
  // must use the `app` field, which is handled by the visual desktop route.
  registry.resolve(id);
  if (enabled.includes(id)) return id;
  throw new Error(`HOST_BACKEND_SWITCH_NOT_ENABLED:${id}`);
}
function normalizeTargetId(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized.length === 0 ? undefined : normalized;
}
function switchReceipt(transition: SwitchTransition, descriptor: HostBackendDescriptor, epoch: number): SwitchReceipt {
  return {
    kind: "backend-switch",
    from: transition.from,
    to: transition.to,
    environmentChanged: transition.routeChanged,
    routeChanged: transition.routeChanged,
    foregroundChanged: transition.foregroundChanged,
    ...(transition.applicationRequested === undefined ? {} : { applicationRequested: transition.applicationRequested, applicationActivation: "visual-required" as const }),
    environmentId: descriptor.environmentId,
    epoch,
    ...(transition.managedWindow === undefined ? {} : { managedWindow: transition.managedWindow }),
  };
}
function switchReceiptFrom(value: unknown): SwitchReceipt | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const receipt = value as Record<string, unknown>;
  if (receipt.kind !== "backend-switch" || typeof receipt.from !== "string" || typeof receipt.to !== "string" || typeof receipt.routeChanged !== "boolean" || typeof receipt.environmentChanged !== "boolean" || (typeof receipt.foregroundChanged !== "boolean" && receipt.foregroundChanged !== "unknown" && receipt.foregroundChanged !== "not-requested") || typeof receipt.environmentId !== "string" || !Number.isSafeInteger(receipt.epoch)) return undefined;
  const applicationRequested = stringTarget(receipt.applicationRequested);
  const managedWindowRecord = receipt.managedWindow && typeof receipt.managedWindow === "object" && !Array.isArray(receipt.managedWindow)
    ? receipt.managedWindow as Record<string, unknown>
    : undefined;
  const managedWindow = managedWindowRecord !== undefined
    && (managedWindowRecord.action === "minimized" || managedWindowRecord.action === "restored" || managedWindowRecord.action === "unchanged")
    && typeof managedWindowRecord.changed === "boolean"
    ? {
        action: managedWindowRecord.action,
        changed: managedWindowRecord.changed,
        ...(typeof managedWindowRecord.activated === "boolean" ? { activated: managedWindowRecord.activated } : {}),
        ...(typeof managedWindowRecord.visible === "boolean" ? { visible: managedWindowRecord.visible } : {}),
        ...(typeof managedWindowRecord.foreground === "boolean" ? { foreground: managedWindowRecord.foreground } : {}),
        ...(typeof managedWindowRecord.reason === "string" ? { reason: managedWindowRecord.reason } : {}),
      } as SwitchReceipt["managedWindow"]
    : undefined;
  return {
    kind: "backend-switch",
    from: receipt.from,
    to: receipt.to,
    environmentChanged: receipt.environmentChanged,
    routeChanged: receipt.routeChanged,
    foregroundChanged: receipt.foregroundChanged,
    ...(applicationRequested === undefined ? {} : { applicationRequested, applicationActivation: "visual-required" as const }),
    environmentId: receipt.environmentId,
    epoch: receipt.epoch as number,
    ...(managedWindow === undefined ? {} : { managedWindow }),
  };
}
function addContext(observation: AgentObservation, descriptor: HostBackendDescriptor, epoch: number): AgentObservation {
  return {
    ...observation,
    summary: observation.summary + " [backend=" + descriptor.id + "; epoch=" + epoch + "]",
    fields: { ...(observation.fields ?? {}), "backend.id": { value: descriptor.id }, "backend.environmentId": { value: descriptor.environmentId }, "backend.epoch": { value: epoch } },
  };
}
function isAgentObservation(value: unknown): value is AgentObservation {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof (value as { id?: unknown }).id === "string" && typeof (value as { summary?: unknown }).summary === "string" && typeof (value as { complete?: unknown }).complete === "boolean");
}

function agentObservationMatchesBinding(observation: AgentObservation, descriptor: HostBackendDescriptor, epoch: number): boolean {
  const fields = observation.fields;
  if (fields === undefined) return true;
  const backendId = fieldScalar(fields["backend.id"]);
  const environmentId = fieldScalar(fields["backend.environmentId"]);
  const backendEpoch = fieldScalar(fields["backend.epoch"]);
  if (backendId !== undefined && backendId !== descriptor.id) return false;
  if (environmentId !== undefined && environmentId !== descriptor.environmentId) return false;
  if (backendEpoch !== undefined && Number(backendEpoch) !== epoch) return false;
  return true;
}

function fieldScalar(value: unknown): string | number | undefined {
  if (typeof value === "string" || typeof value === "number") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const nested = (value as { value?: unknown }).value;
  return typeof nested === "string" || typeof nested === "number" ? nested : undefined;
}
