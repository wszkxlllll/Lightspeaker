import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { HostConfig } from "./config.js";
import type { HostCommand, HostServices, InteractionPort, TaskView } from "./contracts.js";
import type { HostRuntime } from "./runtime.js";
import { createInteractionPort, type InteractionPort as PhoneInteractionPort } from "../interaction/port.js";
import type { InteractionCallbacks, TaskScopeSelection } from "../interaction/protocol.js";
import type { VoiceProvider } from "../phone/audio.js";
import type { SessionExpiryReason } from "../phone/api.js";
import { createQwenRealtimeVoiceProvider, type QwenVoiceEnvironment } from "../phone/qwen.js";
import type { PairingSession } from "../phone/pairing.js";
import type { PublicTaskContinuation, TaskScopeInput } from "../task/types.js";
import { contentTypeForAsset, isHostStaticAssetName } from "./static-assets.js";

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
  readonly config: Pick<HostConfig, "phoneOrigin" | "port"> & { readonly envFile?: string; readonly allowCommit?: boolean };
  readonly voiceProvider?: VoiceProvider;
  /** Primarily for deterministic Host integration tests; production defaults to 30s. */
  readonly controlLeaseMs?: number;
  /** Injectable clock for deterministic lease integration tests. */
  readonly now?: () => number;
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

  public constructor(options: PhoneBridgeOptions) {
    this.runtime = options.runtime;
    this.services = options.services;
    let composed: PhoneInteractionPort | undefined;
    composed = createInteractionPort({
      config: { phoneOrigin: options.config.phoneOrigin, port: options.config.port },
      voiceProvider: options.voiceProvider ?? createQwenRealtimeVoiceProvider(readVoiceEnvironment(options.config.envFile)),
      getPublicBootstrap: () => ({ scope: { maxEffect: options.config.allowCommit === true ? "commit" : "draft", allowCommit: options.config.allowCommit === true, explicit: true } }),
      controlLeaseMs: options.controlLeaseMs ?? 30_000,
      onSessionConnected: (session) => this.handleSessionConnected(session),
      onSessionExpired: (session, reason) => this.handleSessionExpired(session, reason),
      onTaskClaimed: (taskId, deviceId) => this.recordTaskClaim(taskId, deviceId),
      onTaskCreationAborted: (taskId, deviceId) => this.reclaimAbortedTask(taskId, deviceId),
      now: options.now,
      interactionCallbacks: (taskId) => this.callbacksFor(taskId),
      getTaskContinuation: (session, taskId) => this.getTaskContinuation(session, taskId),
      canStartNewTask: (session) => this.canStartNewTask(session),
      createTaskFromText: async (session, text, scope, continuation) => {
        const view = await this.createTaskFromPhone(session, text, scope, continuation);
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

  private async createTaskFromPhone(session: PairingSession, text: string, scope?: TaskScopeSelection, continuation?: PublicTaskContinuation): Promise<TaskView> {
    const taskScope = scope === undefined ? undefined : taskScopeFromSelection(scope);
    const view = await this.runtime.createTask({ text, pairingId: session.deviceId, ...(taskScope === undefined ? {} : { scope: taskScope }), ...(continuation === undefined ? {} : { continuation }) });
    this.initialTexts.set(view.taskId, text);
    return view;
  }

  private async getTaskContinuation(session: PairingSession, taskId: string): Promise<PublicTaskContinuation | undefined> {
    if (!(this.tasksByDevice.get(session.deviceId)?.has(taskId) ?? false)) return undefined;
    const view = await this.runtime.view(taskId);
    if (!view || !isTerminalTask(view.status)) return undefined;
    return publicContinuationFromView(taskId, view);
  }

  private async canStartNewTask(session: PairingSession): Promise<{ allowed: boolean; reason?: string }> {
    for (const taskId of this.tasksByDevice.get(session.deviceId) ?? []) {
      if (taskId.startsWith("pending-")) continue;
      const view = await this.runtime.view(taskId);
      if (view && unresolvedWrite(view)) {
        return { allowed: false, reason: "上一项写入结果尚未核实，请先查看当前任务状态；不会自动重发。" };
      }
    }
    return { allowed: true };
  }

  private recordTaskClaim(taskId: string, deviceId: string): void {
    let tasks = this.tasksByDevice.get(deviceId);
    if (!tasks) {
      tasks = new Set<string>();
      this.tasksByDevice.set(deviceId, tasks);
    }
    tasks.add(taskId);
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
      this.interaction.controller(taskId).setConnection("connected");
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
}

function taskScopeFromSelection(selection: TaskScopeSelection): TaskScopeInput {
  const maxEffect = selection.mode === "ask_before_commit" ? "commit" : selection.mode;
  return { maxEffect, allowCommit: selection.allowCommit, explicit: true };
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
  const result = view.lastResult && typeof view.lastResult === "object" && !Array.isArray(view.lastResult)
    ? view.lastResult as Record<string, unknown>
    : undefined;
  if (result?.outcome === "unknown") return true;
  return (view.facts ?? []).some((fact) => fact.key === "verification.pending");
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
