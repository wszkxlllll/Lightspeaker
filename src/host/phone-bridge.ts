import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { HostConfig } from "./config.js";
import type { HostBackendBinding } from "./backend-contracts.js";
import type { HostCommand, HostServices, HostStartBackend, InteractionPort, TaskView } from "./contracts.js";
import type { HostRuntime } from "./runtime.js";
import { createInteractionPort, type InteractionPort as PhoneInteractionPort } from "../interaction/port.js";
import type { InteractionCallbacks, TaskScopeSelection } from "../interaction/protocol.js";
import type { VoiceProvider } from "../phone/audio.js";
import type { PhoneReferenceMaterial, PhoneStartBackend, SessionExpiryReason } from "../phone/api.js";
import { createQwenRealtimeVoiceProvider, type QwenVoiceEnvironment } from "../phone/qwen.js";
import type { PairingSession } from "../phone/pairing.js";
import type { PublicTaskContinuation, TaskScopeInput } from "../task/types.js";
import type { ConfirmationImage } from "../desktop/screenshot-crop.js";
import { contentTypeForAsset, isHostStaticAssetName } from "./static-assets.js";
import type { CloudDocumentAccess, CloudDocumentBytes } from "../phone/cloud-document.js";

/** Framework-neutral static response for the integration HTTP listener. */
export interface PhoneStaticAsset {
  readonly contentType: "text/html; charset=utf-8" | "text/javascript; charset=utf-8" | "text/css; charset=utf-8";
  readonly body: string;
}

export interface PhoneBridgeOptions {
  readonly runtime: Pick<HostRuntime, "createTask" | "view" | "command"> & {
    readonly answerClarification?: (input: { taskId: string; questionId: string; text: string; pairingId?: string }) => Promise<{ accepted: boolean; view: TaskView; reason?: string }>;
  };
  readonly services: HostServices;
  readonly config: Pick<HostConfig, "phoneOrigin" | "port"> & { readonly envFile?: string; readonly allowCommit?: boolean; readonly autoStartBackend?: boolean; readonly backend?: string; readonly e2bConfigured?: boolean };
  readonly voiceProvider?: VoiceProvider;
  /** Primarily for deterministic Host integration tests; production defaults to 30s. */
  readonly controlLeaseMs?: number;
  /** Injectable clock for deterministic lease integration tests. */
  readonly now?: () => number;
  /** Host/Writer callback returning the already-collected DOCX bytes. */
  readonly getCloudDocument?: (taskId: string) => Promise<CloudDocumentBytes | undefined> | CloudDocumentBytes | undefined;
}

/**
 * Thin Host-to-phone assembly. The bridge is intentionally the only place
 * that translates phone decisions into HostRuntime commands; PhoneApi itself
 * never imports Task, Review or Execution implementations.
 *
 * The integration listener may pass `bridge.interaction` to
 * `startHostServer(..., interaction)` and use `bridge.staticAsset()` for the
 * three files under `/phone/`. `HostRuntime.publish()` is wired to the same
 * interaction port so approval cards and playback events come from one task
 * fact stream.
 */
export class PhoneBridge {
  public readonly interaction: PhoneInteractionPort;
  public readonly phoneApi: PhoneInteractionPort["phoneApi"];
  private readonly runtime: PhoneBridgeOptions["runtime"];
  private readonly services: HostServices;
  private readonly initialTexts = new Map<string, string>();
  private readonly tasksByDevice = new Map<string, Set<string>>();
  private readonly cloudDocumentTasks = new Map<string, { readonly deviceId: string; readonly sessionId: string }>();
  private readonly getCloudDocument?: PhoneBridgeOptions["getCloudDocument"];
  private readonly e2bRouteAvailable: boolean;

  public constructor(options: PhoneBridgeOptions) {
    this.runtime = options.runtime;
    this.services = options.services;
    this.getCloudDocument = options.getCloudDocument ?? cloudDocumentProviderFromServices(options.services) ?? cloudDocumentProviderFromServices(options.runtime);
    this.e2bRouteAvailable = availableStartBackends(options.config.autoStartBackend, options.services.backend, options.config.backend, options.config.e2bConfigured)?.includes("e2b") ?? false;
    let composed: PhoneInteractionPort | undefined;
    composed = createInteractionPort({
      config: { phoneOrigin: options.config.phoneOrigin, port: options.config.port },
      voiceProvider: options.voiceProvider ?? createQwenRealtimeVoiceProvider(readVoiceEnvironment(options.config.envFile)),
      getPublicBootstrap: () => {
        const startBackends = availableStartBackends(options.config.autoStartBackend, options.services.backend, options.config.backend, options.config.e2bConfigured);
        return {
          scope: { maxEffect: options.config.allowCommit === true ? "commit" : "draft", allowCommit: options.config.allowCommit === true, explicit: true },
          ...(startBackends === undefined ? {} : { startBackends }),
          ...(this.isCloudDocumentRouteAvailable() ? { cloudDocument: { available: true, materials: true } } : {}),
        };
      },
      getApprovalImage: async ({ taskId, approvalId, revision, controlGeneration }): Promise<ConfirmationImage | undefined> => {
        const resolver = (this.services.review as HostServices["review"] & {
          confirmationImage?: (input: { taskId: string; approvalId: string; revision: number; controlGeneration: number }) => Promise<ConfirmationImage | undefined>;
        }).confirmationImage;
        return resolver?.call(this.services.review, { taskId, approvalId, revision, controlGeneration });
      },
      controlLeaseMs: options.controlLeaseMs ?? 30_000,
      onSessionConnected: (session) => this.handleSessionConnected(session),
      onSessionExpired: (session, reason) => this.handleSessionExpired(session, reason),
      onTaskClaimed: (taskId, deviceId) => this.recordTaskClaim(taskId, deviceId),
      onTaskCreationAborted: (taskId, deviceId) => this.reclaimAbortedTask(taskId, deviceId),
      now: options.now,
      interactionCallbacks: (taskId) => this.callbacksFor(taskId),
      getTaskContinuation: (session, taskId) => this.getTaskContinuation(session, taskId),
      canStartNewTask: (session, scope) => this.canStartNewTask(session, scope),
      createTaskFromText: async (session, text, scope, continuation, startBackend, cloudDocument?: boolean, referenceMaterial?: PhoneReferenceMaterial) => {
        const view = await this.createTaskFromPhone(session, text, scope, continuation, startBackend, cloudDocument, referenceMaterial);
        return { taskId: view.taskId };
      },
      createTask: async (session) => {
        // A "new task" button only reserves a task id. The first text command
        // creates the real Host task, so no placeholder requirement is stored.
        const taskId = `pending-${randomUUID()}`;
        composed?.phoneApi.claimTask(taskId, session.deviceId);
        return { taskId };
      },
    });
    this.interaction = composed;
    this.phoneApi = composed.phoneApi;
    this.phoneApi.configureCloudDocumentSupport({
      cloudDocuments: undefined,
      resolveCloudDocument: (access) => this.resolveCloudDocument(access),
      isStartBackendAvailable: (backend) => this.isStartBackendAvailable(backend, options),
      isCloudDocumentAvailable: (_session, input) => ({ available: input.startBackend === "e2b" && input.scope.mode !== "read" && this.isCloudDocumentRouteAvailable(), reason: "当前 Host 尚未提供可写的 E2B 云文档交付。" }),
      onTaskReleased: (taskId, deviceId) => {
        this.revokeCloudDocumentTask(taskId, deviceId);
        if (deviceId !== undefined) this.forgetTaskClaim(taskId, deviceId);
      },
    });
    const publish = composed.publish.bind(composed);
    composed.publish = async (view) => {
      await this.prepareCloudDocumentLifecycle(view).catch(() => undefined);
      await publish(view);
      await this.refreshReadOnlyAvailability(view.taskId).catch(() => undefined);
    };
    // HostRuntime reads services.interaction on every publish. Assigning this
    // single port here prevents a second, hidden phone state path.
    this.services.interaction = this.interaction;
  }

  /** The phone-facing API adapter used by the integration HTTP listener. */
  public get api() { return this.phoneApi; }

  /** Host can call this when it creates a task outside the phone command path. */
  public claimTask(taskId: string, deviceId: string): boolean {
    const claimed = this.phoneApi.claimTask(taskId, deviceId);
    if (claimed) this.recordTaskClaim(taskId, deviceId);
    return claimed;
  }

  /**
   * Resolve only the formal page assets. Traversal, source maps and arbitrary
   * files are deliberately excluded from the listener's public surface.
   */
  public staticAsset(pathname: string): PhoneStaticAsset | undefined {
    const relative = pathname === "/" || pathname === "/phone" || pathname === "/phone/" || pathname === "/index.html"
      ? "index.html"
      : pathname === "/manage" || pathname === "/manage/" || pathname === "/manage.html"
        ? "manage.html"
      : pathname.replace(/^\/phone\//u, "").replace(/^\//u, "");
    if (!isHostStaticAssetName(relative)) return undefined;
    if (relative.includes("..") || relative.includes("\\")) return undefined;
    const candidates = [
      resolve(process.cwd(), "web", relative),
      resolve(dirname(fileURLToPath(import.meta.url)), "../../web", relative),
    ];
    const file = candidates.find((candidate) => existsSync(candidate));
    if (!file) return undefined;
    const body = readFileSync(normalize(file), "utf8");
    return { contentType: contentTypeForAsset(relative), body };
  }

  public async close(): Promise<void> {
    this.cloudDocumentTasks.clear();
    this.phoneApi.close();
    await this.interaction.close();
  }

  private callbacksFor(taskId: string): InteractionCallbacks {
    return {
      requestControl: async (request) => {
        if (request.kind === "resume") {
          try {
            const result = await this.runtime.command({
              type: "resume",
              taskId,
              commandId: `phone-resume-${randomUUID()}`,
              pairingId: request.pairingId,
              controlGeneration: request.controlGeneration,
            });
            await this.interaction.publish(result.view);
            if (!result.accepted) return { applied: false, message: result.reason ?? "电脑没有确认继续。" };
            return { applied: true, message: "已恢复接收新的任务进度。" };
          } catch {
            return { applied: false, message: "电脑没有确认继续；请先同步当前任务。" };
          }
        }
        const command: HostCommand = {
          // The phone's urgent button is a safety pause. Cancellation is a
          // separate Host decision and must never be inferred from an
          // interruption while the user is speaking.
          type: request.kind === "cancel" ? "cancel" : "pause",
          taskId,
          commandId: `phone-control-${randomUUID()}`,
          pairingId: request.pairingId,
        };
        const result = await this.runtime.command(command);
        await this.interaction.publish(result.view);
        return result.accepted
          ? { applied: true, message: request.kind === "cancel" ? "任务已取消。" : "任务已暂停，之后的操作先不继续。" }
          : { applied: false, message: result.reason ?? "电脑没有确认暂停。" };
      },
      onDecision: async (decision) => {
        const command: HostCommand = {
          type: decision.kind === "approve" ? "approve" : "reject",
          taskId,
          commandId: `phone-decision-${randomUUID()}`,
          approvalId: decision.approvalId,
          pairingId: decision.pairingId,
          decisionChannel: decision.source,
          readback: decision.readback,
        };
        const result = await this.runtime.command(command);
        await this.interaction.publish(result.view);
        if (!result.accepted) throw new Error(result.reason ?? "Host rejected the decision");
      },
      onUserText: async (input) => {
        // Interaction marks a normal answer explicitly and carries the exact
        // question id.  Never infer "answer" merely because the task happens
        // to be waiting: an explicit 改口 must remain a requirement revision,
        // while a stale answer must be rejected by the Host's current id.
        if (input.answer === true && input.questionId !== undefined && this.runtime.answerClarification !== undefined) {
          const answered = await this.runtime.answerClarification({
            taskId,
            questionId: input.questionId,
            text: input.text,
            ...(input.pairingId === undefined ? {} : { pairingId: input.pairingId }),
          });
          await this.interaction.publish(answered.view);
          if (!answered.accepted) return { answered: false, rejected: true, reason: answered.reason ?? "Host rejected the clarification answer" };
          this.initialTexts.delete(taskId);
          return { answered: true };
        }
        if (input.answer === true && input.questionId !== undefined) {
          throw new Error("Host 尚未接入澄清回答入口");
        }
        const initial = this.initialTexts.get(taskId);
        if (initial !== undefined && initial === input.text) {
          this.initialTexts.delete(taskId);
          return { initial: true };
        }
        this.initialTexts.delete(taskId);
        const result = await this.runtime.command({
          type: "revise",
          taskId,
          commandId: `phone-revise-${randomUUID()}`,
          text: input.text,
          pairingId: input.pairingId,
        });
        await this.interaction.publish(result.view);
        if (!result.accepted) throw new Error(result.reason ?? "Host rejected the revised request");
      },
    };
  }

  private async createTaskFromPhone(session: PairingSession, text: string, scope?: TaskScopeSelection, continuation?: PublicTaskContinuation, startBackend?: PhoneStartBackend, cloudDocument?: boolean, referenceMaterial?: PhoneReferenceMaterial): Promise<TaskView> {
    const taskScope = scope === undefined ? undefined : taskScopeFromSelection(scope);
    type RuntimeCreateTaskInput = Parameters<PhoneBridgeOptions["runtime"]["createTask"]>[0] & { readonly startBackend?: HostStartBackend | "e2b"; readonly cloudDocument?: boolean; readonly referenceMaterial?: PhoneReferenceMaterial };
    const input = {
      text,
      pairingId: session.deviceId,
      ...(taskScope === undefined ? {} : { scope: taskScope }),
      ...(continuation === undefined ? {} : { continuation }),
      ...(startBackend === undefined ? {} : { startBackend }),
      ...(cloudDocument === true ? { cloudDocument: true } : {}),
      ...(referenceMaterial === undefined ? {} : { referenceMaterial }),
    } as RuntimeCreateTaskInput;
    const view = await this.runtime.createTask(input);
    // A rejected initial backend route is already a failed Host task. Do not
    // bind its text as if the Host had accepted the first requirement: the
    // next command must remain a fresh retry/new-task decision, never receive
    // the `{ initial: true }` shortcut.
    if (!failedInitialTaskView(view)) this.initialTexts.set(view.taskId, text);
    if (cloudDocument === true && !failedInitialTaskView(view)) this.cloudDocumentTasks.set(view.taskId, { deviceId: session.deviceId, sessionId: session.sessionId });
    return view;
  }

  private async getTaskContinuation(session: PairingSession, taskId: string): Promise<PublicTaskContinuation | undefined> {
    if (!(this.tasksByDevice.get(session.deviceId)?.has(taskId) ?? false)) return undefined;
    const view = await this.runtime.view(taskId);
    if (!view || !isTerminalTask(view.status)) return undefined;
    return publicContinuationFromView(taskId, view);
  }

  private async canStartNewTask(session: PairingSession, scope: TaskScopeSelection): Promise<{ allowed: boolean; reason?: string }> {
    return this.canStartNewTaskForDevice(session.deviceId, scope);
  }

  private async canStartNewTaskForDevice(deviceId: string, scope: TaskScopeSelection): Promise<{ allowed: boolean; reason?: string }> {
    const unresolved: TaskView[] = [];
    for (const taskId of this.tasksByDevice.get(deviceId) ?? []) {
      if (taskId.startsWith("pending-")) continue;
      const view = await this.runtime.view(taskId);
      if (!view) continue;
      const status = view.status.toLowerCase();
      if (isTerminalTask(status) || status === "paused" || status === "idle") continue;
      if (status === "waiting_verification") {
        if (unresolvedWrite(view)) unresolved.push(view);
        continue;
      }
      return { allowed: false, reason: "同一手机还有任务正在处理或等待决定，请先完成、暂停或改口；不会并行启动新的写入。" };
    }
    if (unresolved.length === 0) return { allowed: true };
    if (scope.mode !== "read") return { allowed: false, reason: "上一项写入结果尚未核实；只能先开始独立的只读任务，不会自动重发。" };
    for (const view of unresolved) {
      const controller = this.interaction.controllers().get(view.taskId);
      const snapshot = controller?.snapshot();
      const operationIds = unresolvedWriteOperationIds(view);
      if (snapshot === undefined
        || snapshot.connection !== "connected"
        || snapshot.controlPending
        || snapshot.approval !== undefined
        || snapshot.status !== "waiting_verification"
        || operationIds.length === 0
        || !operationIds.every((operationId) => hasCompletedWriteExecution(view, operationId))) {
        return { allowed: false, reason: "上一项写入仍缺少可确认的完成回执，暂不能切换；不会自动重发。" };
      }
    }
    return { allowed: true };
  }

  private async refreshReadOnlyAvailability(taskId: string): Promise<void> {
    const controller = this.interaction.controllers().get(taskId);
    if (!controller) return;
    const view = await this.runtime.view(taskId);
    if (!view || view.status.toLowerCase() !== "waiting_verification" || !unresolvedWrite(view)) {
      controller.setReadOnlyTaskAvailability(false);
      return;
    }
    const deviceId = this.deviceForTask(taskId);
    if (deviceId === undefined) {
      controller.setReadOnlyTaskAvailability(false);
      return;
    }
    const result = await this.canStartNewTaskForDevice(deviceId, { mode: "read", allowCommit: false, explicit: true });
    controller.setReadOnlyTaskAvailability(result.allowed);
  }

  private deviceForTask(taskId: string): string | undefined {
    for (const [deviceId, tasks] of this.tasksByDevice) if (tasks.has(taskId)) return deviceId;
    return undefined;
  }

  private recordTaskClaim(taskId: string, deviceId: string): void {
    let tasks = this.tasksByDevice.get(deviceId);
    if (!tasks) {
      tasks = new Set<string>();
      this.tasksByDevice.set(deviceId, tasks);
    }
    tasks.add(taskId);
    void this.refreshReadOnlyAvailability(taskId).catch(() => undefined);
  }

  private forgetTaskClaim(taskId: string, deviceId: string): void {
    const tasks = this.tasksByDevice.get(deviceId);
    if (!tasks) return;
    tasks.delete(taskId);
    if (tasks.size === 0) this.tasksByDevice.delete(deviceId);
  }

  private async reclaimAbortedTask(taskId: string, deviceId: string): Promise<void> {
    this.initialTexts.delete(taskId);
    this.forgetTaskClaim(taskId, deviceId);
    if (this.taskClaimedByAnotherDevice(taskId, deviceId)) return;
    try {
      const view = await this.runtime.view(taskId);
      if (view && !isTerminalTask(view.status) && !this.taskClaimedByAnotherDevice(taskId, deviceId)) {
        await this.runtime.command({
          type: "cancel",
          taskId,
          commandId: `phone-create-aborted-${randomUUID()}`,
          pairingId: deviceId,
        });
      }
    } catch {
      // The phone authority is already gone. Keep the task unclaimed even if
      // Host is closing or the durable task disappeared during cleanup.
    }
    this.phoneApi.releaseTask(taskId, deviceId);
  }

  private taskClaimedByAnotherDevice(taskId: string, deviceId: string): boolean {
    for (const [owner, tasks] of this.tasksByDevice) {
      if (owner !== deviceId && tasks.has(taskId)) return true;
    }
    return false;
  }

  private handleSessionConnected(session: PairingSession): void {
    for (const taskId of this.tasksByDevice.get(session.deviceId) ?? []) {
      // /tasks/new reserves a phone-side id until the first text command
      // creates the durable Host task.  Do not materialize an interaction
      // controller for that placeholder during authentication: doing so
      // makes the first text look like a revise of a task that does not
      // exist, and the real createTaskFromText path is then bypassed.
      if (taskId.startsWith("pending-")) continue;
      // Reconnection used to turn every disconnected controller into a
      // synthetic paused snapshot. That snapshot could win the race with a
      // durable cancelled view and make a refresh look resumable again. Read
      // the Task source of truth first, then reconnect and project that view;
      // the protocol layer also rejects any late non-terminal projection.
      void this.refreshTaskOnReconnect(session, taskId);
    }
  }

  private async refreshTaskOnReconnect(session: PairingSession, taskId: string): Promise<void> {
    const controller = this.interaction.controller(taskId);
    try {
      const view = await this.runtime.view(taskId);
      // A revoke/disconnect may happen while the durable read is in flight.
      // Do not let that old session restore a controller or project its view
      // after ownership has been removed.
      if (!(this.tasksByDevice.get(session.deviceId)?.has(taskId) ?? false)) return;
      controller.setConnection("connected");
      if (view !== undefined) await this.interaction.publish(view);
    } catch {
      // Keep the disconnected projection when the durable view cannot be
      // read. The next authenticated state request will retry the same task;
      // it must not invent a paused or terminal state locally.
    }
  }

  /**
   * A control lease is an authority boundary, not merely a UI connection
   * state. PhoneApi expires only the control lease (the pairing identity can
   * reconnect), while this callback stops every non-terminal Host task claimed
   * by that device and invalidates
   * the phone projection so an old approval cannot be replayed after a drop.
   */
  private handleSessionExpired(session: PairingSession, reason: SessionExpiryReason = "control_lease_expired"): void {
    if (reason !== "control_lease_expired") {
      for (const [taskId, access] of this.cloudDocumentTasks) {
        if (access.sessionId === session.sessionId) this.revokeCloudDocumentTask(taskId, session.deviceId);
      }
    }
    const taskIds = [...(this.tasksByDevice.get(session.deviceId) ?? [])];
    for (const taskId of taskIds) {
      // A pending reservation has no public task state to invalidate yet.
      if (taskId.startsWith("pending-")) continue;
      this.interaction.controller(taskId).setConnection("offline");
    }
    if (reason !== "control_lease_expired") {
      this.tasksByDevice.delete(session.deviceId);
      void Promise.all(taskIds.map(async (taskId) => {
        if (taskId.startsWith("pending-")) {
          this.phoneApi.releaseTask(taskId, session.deviceId);
          return;
        }
        if (this.taskClaimedByAnotherDevice(taskId, session.deviceId)) return;
        try {
          if (!this.taskClaimedByAnotherDevice(taskId, session.deviceId)) {
            await this.runtime.command({
              type: "cancel",
              taskId,
              commandId: `phone-session-expired-${randomUUID()}`,
              pairingId: session.deviceId,
            });
          }
        } catch {
          // The session is already revoked. Keep the local projection offline
          // even if the Host is closing or the task has disappeared.
        } finally {
          this.phoneApi.releaseTask(taskId, session.deviceId);
        }
      }));
      return;
    }
    void Promise.all(taskIds.map((taskId) => this.pauseAfterLeaseExpiry(taskId, session.deviceId))).then(() => {
      // Host.publish() may have projected the pause while the asynchronous
      // command was running; repeat the invalidation after that projection.
      for (const taskId of taskIds) {
        if (taskId.startsWith("pending-")) continue;
        this.interaction.controller(taskId).setConnection("offline");
      }
    });
  }

  private async pauseAfterLeaseExpiry(taskId: string, deviceId: string): Promise<void> {
    // A pending phone-only reservation has no Host task to pause yet.
    if (taskId.startsWith("pending-")) return;
    try {
      const view = await this.runtime.view(taskId);
      if (!view || isTerminalTask(view.status)) return;
      await this.runtime.command({
        type: "pause",
        taskId,
        commandId: `phone-lease-expired-${randomUUID()}`,
        pairingId: deviceId,
      });
    } catch {
      // The authority is already revoked and the projection is offline. A
      // disappearing task or a closed Host must not create an unhandled
      // rejection during lease cleanup.
    }
  }

  private isStartBackendAvailable(backend: PhoneStartBackend, options: PhoneBridgeOptions): boolean {
    if (backend !== "e2b") return true;
    return availableStartBackends(options.config.autoStartBackend, options.services.backend, options.config.backend, options.config.e2bConfigured)?.includes("e2b") ?? false;
  }

  private isCloudDocumentRouteAvailable(): boolean {
    return this.getCloudDocument !== undefined && this.e2bRouteAvailable;
  }

  /**
   * Runtime finalizes the E2B session before entering this wrapper. Keep the
   * terminal phone projection behind one bounded Host-byte read so a refresh
   * cannot observe `completed` and cache a transient document 404.
   */
  private async prepareCloudDocumentLifecycle(view: { readonly taskId: string; readonly status?: string }): Promise<void> {
    const selection = this.cloudDocumentTasks.get(view.taskId);
    if (selection === undefined) return;
    const status = String(view.status ?? "").toLowerCase();
    if (status === "cancelled" || status === "canceled" || status === "failed" || status === "error") {
      this.revokeCloudDocumentTask(view.taskId, selection.deviceId);
      return;
    }
    if (!isSuccessfulTask(view.status) || this.getCloudDocument === undefined) return;
    // This is a readiness check only. The file remains Host-owned; the phone
    // resolver reads it again after authorization and never receives it via
    // task state or SSE.
    const file = await this.getCloudDocument(view.taskId);
    if (file === undefined) return;
  }

  private async resolveCloudDocument(access: CloudDocumentAccess): Promise<CloudDocumentBytes | undefined> {
    const selected = this.cloudDocumentTasks.get(access.taskId);
    if (selected === undefined || selected.deviceId !== access.deviceId || selected.sessionId !== access.sessionId || this.getCloudDocument === undefined) return undefined;
    const view = await this.runtime.view(access.taskId);
    if (view === undefined || !isSuccessfulTask(view.status)) return undefined;
    return this.getCloudDocument(access.taskId);
  }

  private revokeCloudDocumentTask(taskId: string, expectedDeviceId?: string): void {
    const selected = this.cloudDocumentTasks.get(taskId);
    if (expectedDeviceId !== undefined && selected !== undefined && selected.deviceId !== expectedDeviceId) return;
    this.cloudDocumentTasks.delete(taskId);
  }
}

function taskScopeFromSelection(selection: TaskScopeSelection): TaskScopeInput {
  const maxEffect = selection.mode === "ask_before_commit" ? "commit" : selection.mode;
  return { maxEffect, allowCommit: selection.allowCommit, explicit: true };
}

function availableStartBackends(
  enabled: boolean | undefined,
  binding?: HostBackendBinding,
  configuredBackend?: string,
  e2bConfigured?: boolean,
): readonly PhoneStartBackend[] | undefined {
  if (binding === undefined) return undefined;
  const descriptor = binding.descriptor.id.toLocaleLowerCase();
  const configuredE2b = configuredBackend?.toLocaleLowerCase() === "e2b";
  const advertised = (binding as HostBackendBinding & { readonly availableStartBackends?: unknown }).availableStartBackends;
  if (Array.isArray(advertised)) {
    const available = new Set<Exclude<PhoneStartBackend, "auto">>();
    for (const value of advertised) if (value === "edge" || value === "cua" || value === "e2b") available.add(value);
    // A single explicitly configured E2B Host may intentionally hide the
    // route selector while still allowing the first task to request E2B.
    if (configuredE2b && descriptor.includes("e2b")) available.add("e2b");
    if (available.size === 0) return undefined;
    return [
      ...(advertised.includes("auto") ? ["auto" as const] : []),
      ...(available.has("edge") ? ["edge" as const] : []),
      ...(available.has("cua") ? ["cua" as const] : []),
      ...(available.has("e2b") ? ["e2b" as const] : []),
    ];
  }
  const available = new Set<Exclude<PhoneStartBackend, "auto">>();
  if (descriptor.includes("edge")) available.add("edge");
  if (descriptor.includes("cua")) available.add("cua");
  if (descriptor.includes("e2b") && (enabled === true || configuredE2b || e2bConfigured === true)) available.add("e2b");
  if (enabled !== true && !configuredE2b && e2bConfigured !== true) return undefined;
  const switchAction = binding.capabilities.actions.find((action) => action.name === "switch_app");
  const schema = switchAction?.inputSchema;
  const properties = schema && typeof schema === "object" && !Array.isArray(schema)
    ? (schema as { properties?: unknown }).properties
    : undefined;
  const backend = properties && typeof properties === "object" && !Array.isArray(properties)
    ? (properties as { backend?: unknown }).backend
    : undefined;
  const values = backend && typeof backend === "object" && !Array.isArray(backend)
    ? (backend as { enum?: unknown }).enum
    : undefined;
  if (Array.isArray(values)) {
    for (const value of values) {
      if (value === "edge" || value === "cua") available.add(value);
      if (value === "e2b" && enabled === true) available.add(value);
    }
  }
  if (available.size === 0) return undefined;
  return [
    ...(enabled === true ? ["auto" as const] : []),
    ...(available.has("edge") ? ["edge" as const] : []),
    ...(available.has("cua") ? ["cua" as const] : []),
    ...(available.has("e2b") ? ["e2b" as const] : []),
  ];
}

function failedInitialTaskView(view: TaskView): boolean {
  const status = String(view.status || "").toLocaleLowerCase();
  if (status === "failed" || status === "error") return true;
  const result = view.lastResult;
  return result !== null
    && typeof result === "object"
    && !Array.isArray(result)
    && (result as { outcome?: unknown }).outcome === "failed";
}

function publicContinuationFromView(taskId: string, view: TaskView): PublicTaskContinuation | undefined {
  const result = view.lastResult && typeof view.lastResult === "object" && !Array.isArray(view.lastResult)
    ? view.lastResult as Record<string, unknown>
    : undefined;
  const summary = publicContinuationText(result?.text, 2_000);
  const answerStatus = continuationAnswerStatus(result?.outcome ?? result?.status);
  const revision = Number.isSafeInteger(view.revision) && view.revision >= 0 ? view.revision : undefined;
  if (!summary || !answerStatus || revision === undefined) return undefined;
  const sourceUrl = publicContinuationUrl(result?.sourceUrl) ?? publicContinuationUrlFromFacts(view.facts);
  const sourceKind = result?.sourceKind === "body" || result?.sourceKind === "controls" || result?.sourceKind === "authorized-screen"
    ? result.sourceKind
    : undefined;
  const originalRequest = publicContinuationText(view.userRequest, 1_200);
  return {
    parentTaskId: taskId,
    ...(originalRequest === undefined ? {} : { originalRequest }),
    latestAnswer: {
      status: answerStatus,
      summary,
      revision,
      ...(sourceUrl === undefined ? {} : { sourceUrl }),
      ...(sourceKind === undefined ? {} : { sourceKind }),
    },
    latestProgress: "上一项任务的公开结果已保留；当前任务没有继承旧授权。",
  };
}

function continuationAnswerStatus(value: unknown): "success" | "partial" | "blocked" | undefined {
  if (value === "succeeded" || value === "success") return "success";
  if (value === "partial") return "partial";
  if (value === "failed" || value === "blocked" || value === "cancelled" || value === "unknown") return "blocked";
  return undefined;
}

function publicContinuationText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")
    .replace(/-----BEGIN[\s\S]*?-----END[^-]+-----/giu, "[redacted credential]")
    .replace(/((?:password|passwd|passcode|token|secret|api[_ -]?key|authorization|csrf|密码|口令|令牌|密钥)\s*(?:is|是|为|[:=])\s*)(?:Bearer\s+)?[^\s,，;；。.!！?？]+/giu, "$1[redacted]")
    .replace(/(Bearer\s+)[^\s,，;；]+/giu, "$1[redacted]")
    .trim();
  return clean ? clean.slice(0, limit) : undefined;
}

function publicContinuationUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin.slice(0, 500);
  } catch {
    return undefined;
  }
}

function publicContinuationUrlFromFacts(facts: TaskView["facts"]): string | undefined {
  for (const fact of facts ?? []) {
    if (!fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const url = publicContinuationUrl((fact.value as Record<string, unknown>).url);
    if (url !== undefined) return url;
  }
  return undefined;
}

function unresolvedWrite(view: TaskView): boolean {
  if (view.status !== "waiting_verification") return false;
  if (unresolvedWriteOperationIds(view).length > 0) return true;
  const result = view.lastResult && typeof view.lastResult === "object" && !Array.isArray(view.lastResult)
    ? view.lastResult as Record<string, unknown>
    : undefined;
  if (result?.outcome === "unknown") return true;
  return (view.facts ?? []).some((fact) => fact.key === "verification.pending");
}

function unresolvedWriteOperationIds(view: TaskView): readonly string[] {
  const operationIds = new Set<string>();
  for (const fact of view.facts ?? []) {
    if (fact.key !== "verification.pending" || !fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const operationId = (fact.value as Record<string, unknown>).operationId;
    if (typeof operationId === "string" && operationId.trim()) operationIds.add(operationId.trim());
  }
  const result = view.lastResult && typeof view.lastResult === "object" && !Array.isArray(view.lastResult)
    ? view.lastResult as Record<string, unknown>
    : undefined;
  if (result?.outcome === "unknown" && typeof result.operationId === "string" && result.operationId.trim()) operationIds.add(result.operationId.trim());
  return [...operationIds];
}

function hasCompletedWriteExecution(view: TaskView, operationId: string): boolean {
  for (const fact of [...(view.facts ?? [])].reverse()) {
    if (fact.key !== "execution" || !fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const execution = fact.value as Record<string, unknown>;
    if (execution.operationId !== operationId) continue;
    return execution.executionStatus === "executed";
  }
  return false;
}

export function createPhoneBridge(options: PhoneBridgeOptions): PhoneBridge {
  return new PhoneBridge(options);
}

function readVoiceEnvironment(envFile: string | undefined): QwenVoiceEnvironment {
  const selected: Record<string, string> = {};
  const source = envFile ? (() => { try { return readFileSync(resolve(envFile), "utf8"); } catch { return ""; } })() : "";
  for (const line of source.split(/\r?\n/u)) {
    const match = /^\s*(DASHSCOPE_API_KEY|DASHSCOPE_WORKSPACE_ID|DASHSCOPE_REALTIME_ASR_ENDPOINT)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match) continue;
    selected[match[1]!] = match[2]!.trim().replace(/^(['"])(.*)\1$/u, "$2");
  }
  if (Object.keys(selected).length === 0) return process.env as QwenVoiceEnvironment;
  return {
    ...(selected.DASHSCOPE_API_KEY ? { DASHSCOPE_API_KEY: selected.DASHSCOPE_API_KEY } : {}),
    ...(selected.DASHSCOPE_WORKSPACE_ID ? { DASHSCOPE_WORKSPACE_ID: selected.DASHSCOPE_WORKSPACE_ID } : {}),
    ...(selected.DASHSCOPE_REALTIME_ASR_ENDPOINT ? { DASHSCOPE_REALTIME_ASR_ENDPOINT: selected.DASHSCOPE_REALTIME_ASR_ENDPOINT } : {}),
  };
}

function isTerminalTask(status: string): boolean {
  return ["finished", "succeeded", "completed", "failed", "cancelled", "canceled"].includes(status.toLowerCase());
}

function isSuccessfulTask(status: string | undefined): boolean {
  if (status === undefined) return false;
  return ["finished", "succeeded", "completed"].includes(status.toLowerCase());
}

function cloudDocumentProviderFromServices(value: unknown): ((taskId: string) => Promise<CloudDocumentBytes | undefined> | CloudDocumentBytes | undefined) | undefined {
  const candidates = [value, (value as { backend?: unknown } | undefined)?.backend];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const provider = (candidate as { getCloudDocument?: unknown }).getCloudDocument;
    if (typeof provider === "function") return (taskId) => (provider as (taskId: string) => Promise<CloudDocumentBytes | undefined> | CloudDocumentBytes | undefined).call(candidate, taskId);
  }
  return undefined;
}
