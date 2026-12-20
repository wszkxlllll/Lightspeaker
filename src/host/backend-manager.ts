import type { AgentObservation } from "../agent/contracts.js";
import type { GuiActionCapability, GuiBackendCapabilities } from "../provider/contracts.js";
import type { ExecutionContext, ExecutionPort, ExecutionResult, ReviewContext, ReviewDecision, ReviewPort, TaskView, VerifierPort } from "./contracts.js";
import type { HostBackendDescriptor, HostBackendFactoryContext, HostBackendRegistry, HostBackendSession } from "./backend-contracts.js";

export const BACKEND_SWITCH_ACTION = "switch_app";

export class HostBackendManager {
  private readonly sessions = new Map<string, HostBackendSession>();
  private readonly operationSessions = new Map<string, { taskId: string; id: string; epoch: number }>();
  private readonly taskBindings = new Map<string, { id: string; epoch: number }>();
  private readonly initialId: string;
  private activeId: string;
  private epoch = 0;

  public constructor(
    private readonly registry: HostBackendRegistry,
    private readonly context: HostBackendFactoryContext,
    initialId: string,
    initial: HostBackendSession,
  ) {
    this.activeId = initialId;
    this.initialId = initialId;
    this.sessions.set(initialId, initial);
  }

  public descriptor(): HostBackendDescriptor { return this.active().descriptor; }
  public epochId(taskId?: string): string {
    const binding = taskId === undefined ? { id: this.activeId, epoch: this.epoch } : this.binding(taskId);
    return this.sessions.get(binding.id)!.descriptor.environmentId + ":" + binding.epoch;
  }
  public capabilities(taskId?: string): GuiBackendCapabilities {
    const binding = taskId === undefined ? { id: this.activeId } : this.binding(taskId);
    return addSwitch(this.sessions.get(binding.id)!.capabilities, this.availableIds(binding.id));
  }

  public async observeForAgent(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration" | "userRequest" | "facts" | "scope" | "continuation">, signal: AbortSignal): Promise<AgentObservation> {
    const binding = this.binding(task.taskId);
    return addContext(await this.sessions.get(binding.id)!.agentBrowser.observeForAgent(task, signal), this.sessions.get(binding.id)!.descriptor, binding.epoch);
  }
  public cacheEpoch(taskId?: string): string { return this.epochId(taskId); }
  public rememberObservationForTaskId(taskId: string, observation: unknown): void { const binding = this.binding(taskId); this.sessions.get(binding.id)!.agentBrowser.rememberObservationForTaskId?.(taskId, observation); }
  public projectObservation(observation: unknown, taskId?: string): AgentObservation | undefined {
    if (isAgentObservation(observation)) return observation;
    const session = taskId === undefined ? this.active() : this.sessions.get(this.binding(taskId).id)!;
    return session.agentBrowser.projectObservation?.(observation);
  }

  public async review(context: ReviewContext): Promise<ReviewDecision> {
    if (firstAction(context.proposal.action) === BACKEND_SWITCH_ACTION) return { kind: "allow", permit: { kind: BACKEND_SWITCH_ACTION, epoch: this.epochId(context.task.taskId) } };
    return this.sessions.get(this.binding(context.task.taskId).id)!.review.evaluate(context);
  }
  public async evaluate(context: ReviewContext): Promise<ReviewDecision> { return this.review(context); }
  public async decide(input: Parameters<NonNullable<ReviewPort["decide"]>>[0]): Promise<Awaited<ReturnType<NonNullable<ReviewPort["decide"]>>>> {
    const review = this.sessions.get(this.binding(input.task.taskId).id)!.review;
    return review.decide ? review.decide.call(review, input) : { accepted: false, reason: "backend review does not support decisions" };
  }
  public async authorize(input: Parameters<NonNullable<ReviewPort["authorize"]>>[0]): Promise<Awaited<ReturnType<NonNullable<ReviewPort["authorize"]>>>> {
    const review = this.sessions.get(this.binding(input.task.taskId).id)!.review;
    return review.authorize ? review.authorize.call(review, input) : { authorized: false, reason: "backend review does not support live authorization" };
  }

  public async execute(context: ExecutionContext): Promise<ExecutionResult> {
    const first = firstStep(context.proposal.action);
    if (first?.action !== BACKEND_SWITCH_ACTION) {
      const binding = this.binding(context.task.taskId);
      const execution = this.sessions.get(binding.id)!.execution;
      const result = await execution.execute.call(execution, context);
      for (const operationId of operationIds(context.proposal.action)) this.operationSessions.set(operationId, { taskId: context.task.taskId, id: binding.id, epoch: binding.epoch });
      return {
        ...result,
        receipt: result.receipt && typeof result.receipt === "object" && !Array.isArray(result.receipt)
          ? { ...(result.receipt as Record<string, unknown>), backendId: this.sessions.get(binding.id)!.descriptor.id, environmentId: this.sessions.get(binding.id)!.descriptor.environmentId, backendEpoch: binding.epoch }
          : result.receipt,
      };
    }
    const steps = actionSteps(context.proposal.action);
    if (steps.length !== 1) return { status: "blocked", reason: "switch_app must be the last step in a batch" };
    const target = switchTarget(context.proposal.action);
    if (target === undefined) return { status: "blocked", reason: "switch_app requires a backend or application target" };
    try {
      await this.switchTo(context.task.taskId, target, context.signal);
      return {
        status: "executed",
        observation: await this.observeForAgent(context.task, context.signal),
        receipt: { kind: "backend-switch", environmentChanged: true, to: this.descriptor().id, environmentId: this.descriptor().environmentId, epoch: this.binding(context.task.taskId).epoch },
      };
    } catch (error) {
      return { status: "blocked", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  public async observe(input: Parameters<NonNullable<ExecutionPort["observe"]>>[0]): Promise<ExecutionResult> {
    const observe = this.sessions.get(this.binding(input.task.taskId).id)!.execution.observe;
    return observe ? observe.call(this.sessions.get(this.binding(input.task.taskId).id)!.execution, input) : { status: "blocked", reason: "active backend cannot observe" };
  }
  public async prepareRead(input: Parameters<NonNullable<ExecutionPort["prepareRead"]>>[0]): Promise<ExecutionResult> {
    const prepareRead = this.sessions.get(this.binding(input.taskId).id)!.execution.prepareRead;
    return prepareRead ? prepareRead.call(this.sessions.get(this.binding(input.taskId).id)!.execution, input) : { status: "blocked", reason: "active backend cannot prepare a read" };
  }
  public async verify(input: Parameters<VerifierPort["verify"]>[0]): Promise<Awaited<ReturnType<VerifierPort["verify"]>>> {
    const first = firstStep(input.proposal.action);
    if (first?.action === BACKEND_SWITCH_ACTION) return { status: "confirmed", result: { kind: "backend-switch", backendId: this.descriptor().id, epoch: this.epoch } };
    const binding = operationIds(input.proposal.action).map((id) => this.operationSessions.get(id)).find((value): value is { taskId: string; id: string; epoch: number } => value !== undefined);
    if (binding === undefined) {
      // A single currently-created session is not enough evidence after a
      // restart: another configured backend may own the old operation. Keep
      // the historical fallback only when the enabled switch set has exactly
      // one possible environment (the Edge-only recovery case); factories
      // merely registered for explicit single-backend modes do not count.
      if (this.switchableBackendIds().length === 1) return this.active().verifier.verify(input);
      return { status: "unconfirmed", missing: ["backend session for operation is unavailable"] };
    }
    const session = this.sessions.get(binding.id);
    if (session === undefined) return { status: "unconfirmed", missing: ["backend session for operation is unavailable"] };
    return session.verifier.verify(input);
  }
  public async stop(taskId: string, generation: number): Promise<{ confirmed: boolean; reason?: string }> {
    const session = this.sessions.get(this.binding(taskId).id)!;
    return session.execution.stop(taskId, generation).catch((error) => ({ confirmed: false, reason: error instanceof Error ? error.message : String(error) }));
  }
  public resume(generation: number, taskId?: string): void {
    const session = taskId === undefined ? this.active() : this.sessions.get(this.binding(taskId).id);
    session?.execution.resume?.(generation);
  }
  public async health(): Promise<Record<string, unknown>> {
    const health = await this.active().execution.health();
    return { ...health, backendId: this.descriptor().id, environmentId: this.descriptor().environmentId, epoch: this.epoch, availableBackends: this.switchableBackendIds() };
  }
  public async close(): Promise<void> { const sessions = [...this.sessions.values()]; this.sessions.clear(); await Promise.all(sessions.map((session) => session.close().catch(() => undefined))); }

  private active(): HostBackendSession {
    const session = this.sessions.get(this.activeId);
    if (session === undefined) throw new Error("HOST_BACKEND_SESSION_NOT_FOUND:" + this.activeId);
    return session;
  }
  private binding(taskId: string): { id: string; epoch: number } {
    const existing = this.taskBindings.get(taskId);
    if (existing !== undefined) return existing;
    const created = { id: this.initialId, epoch: 0 };
    this.taskBindings.set(taskId, created);
    return created;
  }
  private availableIds(currentId = this.activeId): readonly string[] { return this.switchableBackendIds(currentId).filter((id) => id !== currentId); }
  /**
   * Registry membership is not the same thing as a user-enabled switch target.
   * The default registry contains the remote-CDP factory for explicit
   * single-backend use, but it must not appear as an automatic Edge target.
   * Edge/CUA are the only pair that may be switched when CUA is registered;
   * native, remote-CDP and E2B remain single-backend modes unless an explicit
   * future policy enables a different pair.
   */
  private switchableBackendIds(currentId = this.activeId): readonly string[] {
    const configured = normalizeTargetId(this.context.config.backend) ?? this.initialId;
    const edgeCuaMode = configured === "edge" || configured === "cua" || currentId === "edge" || currentId === "cua";
    const allowed = edgeCuaMode ? new Set(["edge", "cua"]) : new Set([configured]);
    return this.registry.list().map((factory) => factory.id).filter((id) => allowed.has(id));
  }
  private async switchTo(taskId: string, target: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error("backend switch cancelled");
    const current = this.binding(taskId);
    const enabled = this.switchableBackendIds(current.id);
    const id = normalizeTarget(target, this.registry, enabled);
    if (id === current.id) return;
    let session = this.sessions.get(id);
    if (session === undefined) {
      session = await this.registry.create(id, this.context);
      if (signal.aborted) {
        await session.close().catch(() => undefined);
        throw new Error("backend switch cancelled");
      }
      this.sessions.set(id, session);
    }
    this.activeId = id;
    this.epoch += 1;
    this.taskBindings.set(taskId, { id, epoch: current.epoch + 1 });
  }
}

export function backendManagerAction(capabilities: GuiBackendCapabilities, available: readonly string[] = []): GuiActionCapability {
  return {
    name: BACKEND_SWITCH_ACTION,
    description: "Switch to a registered GUI backend and return a fresh observation. Available backends: " + (available.join(", ") || capabilities.backendId || "current") + ".",
    effects: ["read"], target: "none",
    inputSchema: { type: "object", additionalProperties: false, properties: { backend: { type: "string", ...(available.length ? { enum: available } : {}) }, app: { type: "string" } } },
  };
}

function addSwitch(capabilities: GuiBackendCapabilities, available: readonly string[]): GuiBackendCapabilities {
  return capabilities.actions.some((action) => action.name === BACKEND_SWITCH_ACTION) ? capabilities : { ...capabilities, actions: [...capabilities.actions, backendManagerAction(capabilities, available)] };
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
function switchTarget(action: unknown): string | undefined {
  const args = firstStep(action)?.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const value = (args as { backend?: unknown; app?: unknown }).backend ?? (args as { app?: unknown }).app;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function normalizeTarget(target: string, registry: HostBackendRegistry, enabled: readonly string[]): string {
  const aliases: Record<string, string> = { browser: "edge", web: "edge", desktop: "cua", windows: "cua" };
  const id = aliases[target.toLowerCase()] ?? target.toLowerCase();
  try {
    registry.resolve(id);
  } catch (error) {
    if (enabled.includes("cua")) return "cua";
    throw error;
  }
  if (enabled.includes(id)) return id;
  throw new Error(`HOST_BACKEND_SWITCH_NOT_ENABLED:${id}`);
}
function normalizeTargetId(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized.length === 0 ? undefined : normalized;
}
function addContext(observation: AgentObservation, descriptor: HostBackendDescriptor, epoch: number): AgentObservation {
  return { ...observation, summary: observation.summary + " [backend=" + descriptor.id + "; epoch=" + epoch + "]", fields: { ...(observation.fields ?? {}), "backend.id": { value: descriptor.id }, "backend.environmentId": { value: descriptor.environmentId }, "backend.epoch": { value: epoch } } };
}
function isAgentObservation(value: unknown): value is AgentObservation {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof (value as { id?: unknown }).id === "string" && typeof (value as { summary?: unknown }).summary === "string" && typeof (value as { complete?: unknown }).complete === "boolean");
}
