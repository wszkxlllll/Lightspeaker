import { randomUUID } from "node:crypto";
import { InteractionController, INTERACTION_PROTOCOL, type InteractionCommand, type TaskScopeSelection } from "../interaction/protocol.js";
import { PairingError, PairingService, type PairingSession } from "./pairing.js";
import { VoiceAdapterError, VoiceSessionManager } from "./audio.js";
import { stableDigest } from "../shared/ids.js";
import type { PublicTaskContinuation } from "../task/types.js";
import type { ConfirmationImage } from "../desktop/screenshot-crop.js";
import { CloudDocumentError, normalizeCloudDocumentFilename, CLOUD_DOCUMENT_MAX_BYTES, CLOUD_DOCUMENT_MEDIA_TYPE, type CloudDocumentAccess, type CloudDocumentBytes, type PhoneCloudDocumentStore } from "./cloud-document.js";

export type SessionExpiryReason = "control_lease_expired" | "session_revoked" | "session_disconnected" | "session_expired";
/** User-selectable initial backend. This never changes an existing task route. */
export type PhoneStartBackend = "auto" | "edge" | "cua" | "e2b";

/** UTF-8 text read locally by the phone; the original file is never uploaded. */
export interface PhoneReferenceMaterial {
  readonly filename: string;
  readonly mimeType: "text/plain; charset=utf-8";
  readonly text: string;
}

export interface PhoneApiRequest {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
  /** Integration marks the local Host management page; it is not inferred from headers. */
  readonly local?: boolean;
  readonly origin?: string;
}

export interface PhoneApiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface PhoneApiOptions {
  readonly pairing: PairingService;
  readonly voice: VoiceSessionManager;
  readonly interaction?: InteractionController;
  readonly getInteraction?: (session: PairingSession, taskId: string) => InteractionController | undefined;
  /** Read-only facts for a terminal-task follow-up; never includes authority. */
  readonly getTaskContinuation?: (session: PairingSession, taskId: string) => Promise<PublicTaskContinuation | undefined> | PublicTaskContinuation | undefined;
  readonly getPublicBootstrap?: (session?: PairingSession) => Readonly<Record<string, unknown>>;
  /** Resolve a current, bounded approval image without exposing the source frame. */
  readonly getApprovalImage?: (input: {
    readonly session: PairingSession;
    readonly taskId: string;
    readonly approvalId: string;
    readonly revision: number;
    readonly controlGeneration: number;
  }) => Promise<ConfirmationImage | undefined>;
  readonly createTask?: (session: PairingSession, scope?: TaskScopeSelection) => Promise<{ readonly taskId: string; readonly snapshot?: unknown }> | { readonly taskId: string; readonly snapshot?: unknown };
  /** Prevent a same-device task switch from hiding an unresolved write. */
  readonly canStartNewTask?: (session: PairingSession, scope: TaskScopeSelection) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };
  readonly createTaskFromText?: (session: PairingSession, text: string, scope?: TaskScopeSelection, continuation?: PublicTaskContinuation, startBackend?: PhoneStartBackend, cloudDocument?: boolean, referenceMaterial?: PhoneReferenceMaterial) => Promise<{ readonly taskId: string }> | { readonly taskId: string };
  /** Host-private completed DOCX handoff. The store never exposes sandbox paths. */
  readonly cloudDocuments?: PhoneCloudDocumentStore;
  /** Optional resolver for a Host-owned artifact; bytes are fetched only for an authorized request. */
  readonly resolveCloudDocument?: (access: CloudDocumentAccess) => Promise<CloudDocumentBytes | undefined> | CloudDocumentBytes | undefined;
  /** Reject a start route that is not configured and ready on this Host. */
  readonly isStartBackendAvailable?: (backend: PhoneStartBackend) => boolean | { readonly available: boolean; readonly reason?: string };
  /** Validate a requested cloud document against the selected route and task scope. */
  readonly isCloudDocumentAvailable?: (session: PairingSession, input: { readonly startBackend: PhoneStartBackend; readonly scope: TaskScopeSelection }) => Promise<boolean | { readonly available: boolean; readonly reason?: string }> | boolean | { readonly available: boolean; readonly reason?: string };
  /** Reclaim a Host task created after the phone session lost authority before delivery. */
  readonly onTaskCreationAborted?: (taskId: string, deviceId: string) => Promise<void> | void;
  /** Short control lease independent from the long-lived pairing session. */
  readonly controlLeaseMs?: number;
  readonly onSessionConnected?: (session: PairingSession) => void;
  readonly onSessionExpired?: (session: PairingSession, reason: SessionExpiryReason) => void;
  /** Host-side ownership index. Called only after a task is assigned to a device. */
  readonly onTaskClaimed?: (taskId: string, deviceId: string) => void;
  /** Host-side cleanup hook for a task that is no longer owned by its device. */
  readonly onTaskReleased?: (taskId: string, deviceId?: string) => void;
  readonly now?: () => number;
  readonly defaultOrigin?: string;
}

interface PendingTaskAlias {
  readonly taskId: string;
  readonly commandId: string;
  readonly commandKey: string;
}

interface FailedTaskCommand {
  readonly taskId: string;
  readonly code: "TASK_START_FAILED";
  readonly message: string;
  readonly snapshot?: unknown;
}

/**
 * Framework-neutral route adapter. Integration owns the HTTP listener, HTTPS
 * certificate policy and local Host page; this adapter owns auth, route shape,
 * idempotent command forwarding and public redaction.
 */
export class PhoneApi {
  private readonly pairing: PairingService;
  private readonly voice: VoiceSessionManager;
  private readonly interaction?: InteractionController;
  private readonly getInteraction?: PhoneApiOptions["getInteraction"];
  private readonly getTaskContinuation?: PhoneApiOptions["getTaskContinuation"];
  private readonly getPublicBootstrap?: PhoneApiOptions["getPublicBootstrap"];
  private readonly getApprovalImage?: PhoneApiOptions["getApprovalImage"];
  private readonly createTask?: PhoneApiOptions["createTask"];
  private readonly canStartNewTask?: PhoneApiOptions["canStartNewTask"];
  private readonly createTaskFromText?: PhoneApiOptions["createTaskFromText"];
  private cloudDocuments?: PhoneCloudDocumentStore;
  private resolveCloudDocument?: PhoneApiOptions["resolveCloudDocument"];
  private isStartBackendAvailable?: PhoneApiOptions["isStartBackendAvailable"];
  private isCloudDocumentAvailable?: PhoneApiOptions["isCloudDocumentAvailable"];
  private readonly onTaskCreationAborted?: PhoneApiOptions["onTaskCreationAborted"];
  private readonly controlLeaseMs: number;
  private readonly onSessionConnected?: PhoneApiOptions["onSessionConnected"];
  private readonly onSessionExpired?: PhoneApiOptions["onSessionExpired"];
  private readonly onTaskClaimed?: PhoneApiOptions["onTaskClaimed"];
  private onTaskReleased?: PhoneApiOptions["onTaskReleased"];
  private readonly now: () => number;
  private readonly defaultOrigin: string;
  private readonly taskOwners = new Map<string, string>();
  /** A consumed pending slot may be retried only by its original command/session. */
  private readonly pendingTaskAliases = new Map<string, PendingTaskAlias>();
  private readonly leaseUntil = new Map<string, number>();
  private readonly leaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly commandTaskIds = new Map<string, string>();
  private readonly commandDigests = new Map<string, string>();
  /** A failed initial route is a durable no-op for this command id. */
  private readonly failedTaskCommands = new Map<string, FailedTaskCommand>();
  private readonly creationTails = new Map<string, Promise<void>>();
  private readonly reservedTaskScopes = new Map<string, TaskScopeSelection>();
  private readonly reservedTaskSessions = new Map<string, string>();
  private readonly terminalFollowups = new Map<string, string>();
  private readonly unsubscribePairingExpiry: () => void;

  public constructor(options: PhoneApiOptions) {
    this.pairing = options.pairing;
    this.voice = options.voice;
    this.interaction = options.interaction;
    this.getInteraction = options.getInteraction;
    this.getTaskContinuation = options.getTaskContinuation;
    this.getPublicBootstrap = options.getPublicBootstrap;
    this.getApprovalImage = options.getApprovalImage;
    this.createTask = options.createTask;
    this.canStartNewTask = options.canStartNewTask;
    this.createTaskFromText = options.createTaskFromText;
    this.cloudDocuments = options.cloudDocuments;
    this.resolveCloudDocument = options.resolveCloudDocument;
    this.isStartBackendAvailable = options.isStartBackendAvailable;
    this.isCloudDocumentAvailable = options.isCloudDocumentAvailable;
    this.onTaskCreationAborted = options.onTaskCreationAborted;
    this.controlLeaseMs = positiveLease(options.controlLeaseMs, 30_000);
    this.onSessionConnected = options.onSessionConnected;
    this.onSessionExpired = options.onSessionExpired;
    this.onTaskClaimed = options.onTaskClaimed;
    this.onTaskReleased = options.onTaskReleased;
    this.now = options.now ?? Date.now;
    this.defaultOrigin = options.defaultOrigin ?? "https://localhost";
    this.unsubscribePairingExpiry = this.pairing.onSessionExpired((session) => {
      this.clearDeviceFollowups(session.deviceId);
      this.onSessionExpired?.(session, "session_expired");
    });
  }

  /** Host assigns a task to the paired device that requested it. */
  public claimTask(taskId: string, deviceId: string): boolean {
    const owner = this.taskOwners.get(taskId);
    if (owner !== undefined && owner !== deviceId) return false;
    this.taskOwners.set(taskId, deviceId);
    this.onTaskClaimed?.(taskId, deviceId);
    return true;
  }

  /**
   * Host assembly can attach the private document handoff after composing the
   * existing interaction port. This keeps the phone protocol independent of
   * backend implementations and avoids a second task/event path.
   */
  public configureCloudDocumentSupport(options: Pick<PhoneApiOptions, "cloudDocuments" | "resolveCloudDocument" | "isStartBackendAvailable" | "isCloudDocumentAvailable" | "onTaskReleased">): void {
    this.cloudDocuments = options.cloudDocuments;
    this.resolveCloudDocument = options.resolveCloudDocument;
    this.isStartBackendAvailable = options.isStartBackendAvailable;
    this.isCloudDocumentAvailable = options.isCloudDocumentAvailable;
    this.onTaskReleased = options.onTaskReleased;
  }

  /** Remove the current owner; an expected device prevents a late cleanup from touching a reassigned task. */
  public releaseTask(taskId: string, expectedDeviceId?: string): void {
    const owner = this.taskOwners.get(taskId);
    if (expectedDeviceId !== undefined && owner !== undefined && owner !== expectedDeviceId) return;
    this.taskOwners.delete(taskId);
    this.reservedTaskScopes.delete(taskId);
    this.reservedTaskSessions.delete(taskId);
    this.onTaskReleased?.(taskId, owner);
  }

  public close(): void {
    for (const timer of this.leaseTimers.values()) clearTimeout(timer);
    this.leaseTimers.clear();
    this.leaseUntil.clear();
    this.commandTaskIds.clear();
    this.commandDigests.clear();
    this.failedTaskCommands.clear();
    this.pendingTaskAliases.clear();
    this.reservedTaskScopes.clear();
    this.reservedTaskSessions.clear();
    this.creationTails.clear();
    this.terminalFollowups.clear();
    this.unsubscribePairingExpiry();
  }

  public async handle(request: PhoneApiRequest): Promise<PhoneApiResponse> {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") return response(204, undefined);
    const url = parseUrl(request.path);
    const path = url.pathname.replace(/\/{2,}/gu, "/").replace(/\/$/u, "") || "/";
    try {
      if (path === "/api/phone/bootstrap" && method === "GET") return this.bootstrap(request);
      if (path === "/api/pairing/challenge" && method === "GET") return this.challenge(request);
      if (path === "/api/pairing/request" && method === "POST") return this.pairingRequest(request);
      const pairingRequestMatch = /^\/api\/pairing\/requests\/([^/]+)$/u.exec(path);
      if (pairingRequestMatch && method === "GET") return this.pairingStatus(pairingRequestMatch[1]!, url);
      if (pairingRequestMatch && method === "POST" && this.bodyKind(request) === "approve") return this.pairingApprove(request, pairingRequestMatch[1]!);
      if (pairingRequestMatch && method === "POST" && this.bodyKind(request) === "reject") return this.pairingReject(request, pairingRequestMatch[1]!);
      if (path === "/api/pairing/sessions" && method === "GET") return this.pairingSessions(request);
      const pairingSessionMatch = /^\/api\/pairing\/sessions\/([^/]+)$/u.exec(path);
      if (pairingSessionMatch && method === "POST" && this.bodyKind(request) === "revoke") return this.pairingRevoke(request, pairingSessionMatch[1]!);
      if (path === "/api/phone/approval-image" && method === "GET") return await this.approvalImage(request, url);
      const documentInfoMatch = /^\/api\/phone\/tasks\/([A-Za-z0-9_-]{1,256})\/document\/info$/u.exec(path);
      if (documentInfoMatch && method === "GET") return await this.cloudDocumentInfo(request, documentInfoMatch[1]!);
      const documentMatch = /^\/api\/phone\/tasks\/([A-Za-z0-9_-]{1,256})\/document$/u.exec(path);
      if (documentMatch && method === "GET") return await this.cloudDocumentDownload(request, documentMatch[1]!);
      if (path === "/api/phone/state" && method === "GET") return this.state(request, url);
      if (path === "/api/phone/events" && method === "GET") return this.events(request, url);
      const receiptMatch = /^\/api\/phone\/commands\/([^/]+)$/u.exec(path);
      if (receiptMatch && method === "GET") return this.commandReceipt(request, url, receiptMatch[1]!);
      if (path === "/api/phone/commands" && method === "POST") return await this.command(request);
      if (path === "/api/phone/playback" && method === "POST") return this.playback(request);
      if (path === "/api/phone/tasks/new" && method === "POST") return await this.newTask(request);
      if (path === "/api/phone/disconnect" && method === "POST") return this.disconnect(request);
      if (path === "/api/voice/capabilities" && method === "GET") return response(200, this.voice.capabilities());
      const voiceMatch = /^\/api\/voice\/sessions(?:\/([^/]+)(?:\/(chunks|finish|cancel|events))?)?$/u.exec(path);
      if (voiceMatch) return await this.voiceRoute(request, url, voiceMatch[1], voiceMatch[2]);
      return errorResponse(404, "ROUTE_NOT_FOUND", "这个手机端功能不存在。");
    } catch (error) {
      return toErrorResponse(error);
    }
  }

  private bootstrap(request: PhoneApiRequest): PhoneApiResponse {
    const session = this.authorizeOptional(request);
    return response(200, {
      protocol: INTERACTION_PROTOCOL,
      pairingRequired: session === undefined,
      connected: session !== undefined,
      capabilities: { text: true, voice: this.voice.capabilities().available, playback: true, buttons: true },
      voice: this.voice.capabilities(),
      ...(session ? { session: publicPhoneSession(session) } : {}),
      ...(this.getPublicBootstrap?.(session) ?? {}),
    });
  }

  private challenge(request: PhoneApiRequest): PhoneApiResponse {
    this.requireLocal(request);
    const origin = request.origin ?? header(request, "origin") ?? this.defaultOrigin;
    try {
      return response(200, this.pairing.createChallenge(origin));
    } catch {
      return errorResponse(400, "PAIRING_ORIGIN_INSECURE", "手机配对需要 HTTPS 安全入口；不会自动安装证书或暴露公网。");
    }
  }

  private pairingRequest(request: PhoneApiRequest): PhoneApiResponse {
    const body = asRecord(request.body);
    const token = stringValue(body.token);
    if (!token) return errorResponse(400, "PAIRING_TOKEN_INVALID", "请输入电脑生成的配对链接。");
    const pairing = this.pairing.requestPairing(token, stringValue(body.deviceName) ?? "手机");
    return response(202, pairing);
  }

  private pairingStatus(requestId: string, url: URL): PhoneApiResponse {
    const token = url.searchParams.get("token");
    const status = this.pairing.requestStatus(requestId);
    if (status.status === "approved" && token) {
      const session = this.pairing.claimApprovedSession(requestId, token);
      return response(200, { ...status, session: publicPhoneSession(session) });
    }
    return response(200, status);
  }

  private pairingApprove(request: PhoneApiRequest, requestId: string): PhoneApiResponse {
    this.requireLocal(request);
    return response(200, this.pairing.approve(requestId));
  }

  private pairingReject(request: PhoneApiRequest, requestId: string): PhoneApiResponse {
    this.requireLocal(request);
    return response(200, this.pairing.reject(requestId));
  }

  private pairingSessions(request: PhoneApiRequest): PhoneApiResponse {
    this.requireLocal(request);
    return response(200, { devices: this.pairing.sessionsList(), pending: this.pairing.pendingRequests() });
  }

  private pairingRevoke(request: PhoneApiRequest, sessionId: string): PhoneApiResponse {
    this.requireLocal(request);
    const session = this.pairing.revoke(sessionId);
    if (session === undefined) return errorResponse(404, "SESSION_NOT_FOUND", "这台设备已经退出或不存在。");
    this.leaseUntil.delete(session.sessionId);
    this.clearLeaseTimer(session.sessionId);
    this.clearDeviceFollowups(session.deviceId);
    this.onSessionExpired?.(session, "session_revoked");
    return response(200, { revoked: true, sessionId: session.sessionId, deviceId: session.deviceId });
  }

  private state(request: PhoneApiRequest, url: URL): PhoneApiResponse {
    const session = this.authorize(request);
    const taskId = url.searchParams.get("taskId") ?? "default";
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const controller = this.controllerFor(session, taskId);
    if (!controller) return errorResponse(404, "TASK_NOT_FOUND", "当前没有可显示的任务。");
    const after = integerQuery(url.searchParams.get("after"), 0);
    return response(200, { snapshot: controller.snapshot(), events: controller.events(after) });
  }

  private events(request: PhoneApiRequest, url: URL): PhoneApiResponse {
    return this.state(request, url);
  }

  private async approvalImage(request: PhoneApiRequest, url: URL): Promise<PhoneApiResponse> {
    const session = this.authorize(request);
    const taskId = stringValue(url.searchParams.get("taskId"));
    const approvalId = stringValue(url.searchParams.get("approvalId"));
    const revision = integerQuery(url.searchParams.get("revision"), -1);
    const controlGeneration = integerQuery(url.searchParams.get("controlGeneration"), -1);
    if (!taskId || !approvalId || revision < 0 || controlGeneration < 0) return errorResponse(400, "APPROVAL_IMAGE_QUERY_INVALID", "确认截图请求缺少当前审批编号。" );
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const controller = this.controllerFor(session, taskId);
    const snapshot = controller?.snapshot();
    const approval = snapshot?.approval;
    if (!controller || !approval || snapshot?.status !== "waiting_user" || approval.approvalId !== approvalId) return errorResponse(404, "APPROVAL_IMAGE_UNAVAILABLE", "当前审批没有可用的请求确认画面。" );
    if (snapshot.revision !== revision || snapshot.controlGeneration !== controlGeneration) return errorResponse(409, "APPROVAL_IMAGE_STALE", "这项审批已经过期，请先同步当前状态。" );
    if (approval.expiresAt <= this.now()) return errorResponse(410, "APPROVAL_EXPIRED", "这项审批已经过期，请重新查看当前操作。" );
    if (approval.screenImage?.available !== true || this.getApprovalImage === undefined) return errorResponse(404, "APPROVAL_IMAGE_UNAVAILABLE", "当前审批没有可用的请求确认画面。" );
    const image = await this.getApprovalImage({ session, taskId, approvalId, revision, controlGeneration });
    if (image === undefined) return errorResponse(404, "APPROVAL_IMAGE_UNAVAILABLE", "当前审批没有可用的请求确认画面。" );
    // The resize can finish after a pause, revision, approval, or session revoke.
    // Re-read the public controller and ownership before returning any bytes.
    if (!this.sessionStillAuthorized(session)) return errorResponse(401, "SESSION_INVALID", pairingMessage("SESSION_INVALID"));
    const latestAccessError = this.taskAccessError(session, taskId);
    if (latestAccessError) return latestAccessError;
    const latestSnapshot = this.controllerFor(session, taskId)?.snapshot();
    const latestApproval = latestSnapshot?.approval;
    if (!latestApproval || latestSnapshot?.status !== "waiting_user" || latestApproval.approvalId !== approvalId) return errorResponse(404, "APPROVAL_IMAGE_UNAVAILABLE", "当前审批没有可用的请求确认画面。" );
    if (latestSnapshot.revision !== revision || latestSnapshot.controlGeneration !== controlGeneration) return errorResponse(409, "APPROVAL_IMAGE_STALE", "这项审批已经过期，请先同步当前状态。" );
    if (latestApproval.expiresAt <= this.now()) return errorResponse(410, "APPROVAL_EXPIRED", "这项审批已经过期，请重新查看当前操作。" );
    const output = response(200, { mediaType: image.mediaType, width: image.width, height: image.height, dataBase64: image.dataBase64 });
    return { ...output, headers: { ...output.headers, "cache-control": "no-store, private" } };
  }

  private async cloudDocumentInfo(request: PhoneApiRequest, taskId: string): Promise<PhoneApiResponse> {
    const session = this.authorize(request);
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const document = await this.resolveAuthorizedCloudDocument({ taskId, deviceId: session.deviceId, sessionId: session.sessionId });
    if (!document) return errorResponse(404, "CLOUD_DOCUMENT_NOT_READY", "云文档尚未完成或不属于当前手机任务。" );
    // Metadata is intentionally separate from task events.  In particular,
    // no file bytes, sandbox path, or provider response enters SSE/state.
    return response(200, {
      documentId: document.documentId,
      filename: document.filename,
      size: document.size,
      mediaType: document.mediaType,
      ...(document.createdAt === undefined ? {} : { createdAt: document.createdAt }),
      ...(document.expiresAt === undefined ? {} : { expiresAt: document.expiresAt }),
      downloadPath: `/api/phone/tasks/${encodeURIComponent(taskId)}/document`,
    });
  }

  private async cloudDocumentDownload(request: PhoneApiRequest, taskId: string): Promise<PhoneApiResponse> {
    const session = this.authorize(request);
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const document = await this.resolveAuthorizedCloudDocument({ taskId, deviceId: session.deviceId, sessionId: session.sessionId });
    if (!document) return errorResponse(404, "CLOUD_DOCUMENT_NOT_READY", "云文档尚未完成或不属于当前手机任务。" );
    return {
      status: 200,
      headers: {
        "content-type": document.mediaType,
        "content-length": String(document.size),
        "content-disposition": contentDisposition(document.filename),
        "cache-control": "no-store, private",
        // Safari accepts an attachment response from a fetch/blob handoff;
        // this also prevents an intermediate cache from retaining the file.
        "x-content-type-options": "nosniff",
      },
      body: document.bytes,
    };
  }

  private async resolveAuthorizedCloudDocument(access: CloudDocumentAccess): Promise<{
    readonly documentId: string;
    readonly filename: string;
    readonly mediaType: typeof CLOUD_DOCUMENT_MEDIA_TYPE;
    readonly size: number;
    readonly createdAt?: number;
    readonly expiresAt?: number;
    readonly bytes: Uint8Array;
  } | undefined> {
    if (this.cloudDocuments !== undefined) {
      const document = this.cloudDocuments.download(access);
      return document === undefined ? undefined : document;
    }
    if (this.resolveCloudDocument === undefined) return undefined;
    const file = await this.resolveCloudDocument(access);
    if (file === undefined) return undefined;
    const filename = normalizeCloudDocumentFilename(file.filename);
    if (!(file.bytes instanceof Uint8Array) || file.bytes.byteLength === 0 || file.bytes.byteLength > CLOUD_DOCUMENT_MAX_BYTES) {
      throw new CloudDocumentError("CLOUD_DOCUMENT_INVALID", "云文档大小超出手机交付上限。", 400);
    }
    return {
      documentId: `task-${access.taskId}`,
      filename,
      mediaType: CLOUD_DOCUMENT_MEDIA_TYPE,
      size: file.bytes.byteLength,
      bytes: new Uint8Array(file.bytes),
    };
  }

  private commandReceipt(request: PhoneApiRequest, url: URL, commandId: string): PhoneApiResponse {
    const session = this.authorize(request);
    const requestedTaskId = url.searchParams.get("taskId") ?? this.commandTaskIds.get(`${session.sessionId}:${commandId}`) ?? "default";
    const taskId = this.resolvePendingAlias(session, requestedTaskId, commandId);
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const controller = this.controllerFor(session, taskId);
    const receipt = controller?.receipt(commandId);
    if (!controller || !receipt) return errorResponse(404, "COMMAND_NOT_FOUND", "电脑尚未保存这项命令的回执，请先同步任务状态。");
    return response(200, { receipt, snapshot: controller.snapshot() });
  }

  private async command(request: PhoneApiRequest): Promise<PhoneApiResponse> {
    const session = this.authorize(request);
    this.requireCsrf(request, session);
    const body = asRecord(request.body);
    const requestedScope = parseTaskScope(body.scope);
    if (body.scope !== undefined && requestedScope === undefined) return errorResponse(400, "TASK_SCOPE_INVALID", "权限上限无效，请从手机页面提供的三档范围中选择。" );
    const requestedStartBackend = parseStartBackend(body.startBackend);
    if (body.startBackend !== undefined && requestedStartBackend === undefined) return errorResponse(400, "START_BACKEND_INVALID", "起始入口无效，请从自动选择、网页或本机桌面中选择。" );
    const requestedCloudDocument = parseCloudDocument(body.cloudDocument);
    if (body.cloudDocument !== undefined && requestedCloudDocument === undefined && body.cloudDocument !== false) {
      return errorResponse(400, "CLOUD_DOCUMENT_INVALID", "云文档选项无效，请使用 true 或省略该选项。" );
    }
    const requestedReferenceMaterial = parseReferenceMaterial(body.referenceMaterial);
    if (body.referenceMaterial !== undefined && requestedReferenceMaterial === undefined) return errorResponse(400, "REFERENCE_MATERIAL_INVALID", "参考材料必须是手机本地读取的一份 UTF-8 .txt 文本。" );
    if (requestedStartBackend !== undefined) {
      const available = this.isStartBackendAvailable?.(requestedStartBackend);
      if (available !== undefined && !startBackendAvailability(available).available) {
        return errorResponse(409, "START_BACKEND_UNAVAILABLE", startBackendAvailability(available).reason ?? "所选起始入口尚未配置就绪。" );
      }
    }
    const requestedTaskId = stringValue(body.taskId) ?? "default";
    const commandId = stringValue(body.commandId);
    const taskId = this.resolvePendingAlias(session, requestedTaskId, commandId);
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const reservedScope = this.reservedTaskScopes.get(taskId);
    const effectiveScope = requestedScope ?? reservedScope ?? defaultTaskScope();
    const existingController = taskId.startsWith("pending-") ? undefined : this.controllerFor(session, taskId);
    const initialInput = stringValue(body.kind) === "text" || stringValue(body.kind) === "speech_final";
    if (requestedCloudDocument && !initialInput) return errorResponse(409, "CLOUD_DOCUMENT_START_ONLY", "云文档只能随新任务的第一条文字或语音要求创建。" );
    if (requestedCloudDocument && existingController !== undefined) return errorResponse(409, "CLOUD_DOCUMENT_TASK_ACTIVE", "正在执行的任务不能改为云文档任务，请先开始一项新任务。" );
    if (requestedReferenceMaterial && !initialInput) return errorResponse(409, "REFERENCE_MATERIAL_START_ONLY", "参考材料只能随新任务的第一条文字或语音要求发送。" );
    if (requestedReferenceMaterial && existingController !== undefined) return errorResponse(409, "REFERENCE_MATERIAL_TASK_ACTIVE", "正在执行的任务不能追加参考材料，请先开始新任务。" );
    if (requestedCloudDocument && (requestedStartBackend !== "e2b" || effectiveScope.mode === "read")) {
      return errorResponse(403, requestedStartBackend === "e2b" ? "CLOUD_DOCUMENT_WRITE_SCOPE_REQUIRED" : "CLOUD_DOCUMENT_E2B_REQUIRED", requestedStartBackend === "e2b" ? "取回云文档需要选择可写任务范围。" : "取回云文档只能选择已配置的 E2B 起始入口。" );
    }
    if (requestedReferenceMaterial && requestedStartBackend !== "e2b") return errorResponse(403, "REFERENCE_MATERIAL_E2B_REQUIRED", "参考材料只随 E2B 云文档任务发送；手机不会上传原始文件。" );
    if (requestedCloudDocument && this.isCloudDocumentAvailable !== undefined) {
      const available = await this.isCloudDocumentAvailable(session, { startBackend: "e2b", scope: effectiveScope });
      const decision = startBackendAvailability(available);
      if (!decision.available) return errorResponse(409, "CLOUD_DOCUMENT_UNAVAILABLE", decision.reason ?? "当前 Host 尚未提供云文档交付能力。" );
    }
    if (taskId.startsWith("pending-") && reservedScope !== undefined && requestedScope !== undefined && !sameTaskScope(reservedScope, requestedScope)) {
      return errorResponse(409, "TASK_SCOPE_CONFLICT", "这项手机预留任务的权限范围已经锁定，第一条要求不能改动。" );
    }
    const commandKey = commandId === undefined ? undefined : `${session.sessionId}:${commandId}`;
    const commandDigest = commandKey === undefined ? undefined : stableDigest(body);
    if (commandKey !== undefined) {
      const priorTaskId = this.commandTaskIds.get(commandKey);
      const priorDigest = this.commandDigests.get(commandKey);
      if (priorTaskId !== undefined && priorDigest !== undefined && priorDigest !== commandDigest) {
        return errorResponse(409, "COMMAND_CONFLICT", "同一个命令编号已经对应了另一项手机操作。" );
      }
      const priorFailure = this.failedTaskCommands.get(commandKey);
      if (priorFailure !== undefined) return taskStartFailureResponse(priorFailure);
        if (priorTaskId !== undefined && commandId !== undefined) {
        const priorController = this.controllerFor(session, priorTaskId);
        const priorReceipt = priorController?.receipt(commandId);
        if (priorController && priorReceipt) {
          return response(priorReceipt.status === "rejected" ? 409 : priorReceipt.status === "outcome_unknown" ? 503 : 200, { receipt: priorReceipt, snapshot: priorController.snapshot() });
        }
          return errorResponse(503, "COMMAND_IN_FLIGHT", "同一条手机命令正在创建任务，请稍后同步原回执。" );
      }
    }
    // A /tasks/new reservation is only a phone-side slot. Even if a previous
    // reconnect materialized a placeholder controller, the first text must
    // create the durable Host task instead of being treated as a revise.
    let controller = taskId.startsWith("pending-") ? undefined : this.controllerFor(session, taskId);
    const text = stringValue(body.text);
    let createdFollowup = false;
    let createdTaskId: string | undefined;
    let createdFollowupKey: string | undefined;
    if (controller && initialInput && text && isTerminalInteractionStatus(controller.snapshot().status)) {
      const releaseFollowup = await this.acquireCreationLock(`create:${session.deviceId}`);
      try {
      // A terminal Task is immutable.  A follow-up text command starts a new
      // same-session task rather than revising the completed/cancelled one.
      // This fallback is always read-only: a stale client must not smuggle the
      // previous task's write scope, approvals, or browser bindings forward.
      // A fresh /tasks/new flow is required for an explicitly chosen scope.
      if (!this.createTaskFromText) return errorResponse(409, "TASK_TERMINAL", "当前任务已经结束，请先开始新任务。" );
      const followupKey = `${session.deviceId}:${taskId}`;
      if (this.terminalFollowups.has(followupKey)) return errorResponse(409, "TASK_FOLLOWUP_EXISTS", "当前任务已经有后续任务，请先同步那项任务。" );
      const scope = defaultTaskScope();
      const followupGuard = await this.guardNewTaskCreation(session, scope);
      if (followupGuard !== undefined) return followupGuard;
      const continuation = await this.getTaskContinuation?.(session, taskId);
      const continuationAccessError = this.taskAccessError(session, taskId);
      if (!this.sessionStillAuthorized(session)) return errorResponse(401, "SESSION_INVALID", pairingMessage("SESSION_INVALID"));
      if (continuationAccessError) return continuationAccessError;
      const created = await this.createTaskFromText(session, text, scope, continuation);
      if (created.taskId) {
        const sourceAccessError = this.taskAccessError(session, taskId);
        if (!this.sessionStillAuthorized(session)) {
          await this.abortCreatedTask(created.taskId, session.deviceId);
          return errorResponse(401, "SESSION_INVALID", pairingMessage("SESSION_INVALID"));
        }
        if (sourceAccessError) {
          await this.abortCreatedTask(created.taskId, session.deviceId);
          return sourceAccessError;
        }
        createdFollowup = true;
        createdTaskId = created.taskId;
        createdFollowupKey = followupKey;
        this.terminalFollowups.set(followupKey, created.taskId);
        if (!this.claimTask(created.taskId, session.deviceId)) {
          this.terminalFollowups.delete(followupKey);
          await this.abortCreatedTask(created.taskId, session.deviceId);
          return errorResponse(403, "TASK_NOT_OWNED", "这项任务已经属于另一台已配对设备。");
        }
        controller = this.controllerFor(session, created.taskId);
        if (controller) body.taskId = created.taskId;
        if (commandKey !== undefined) {
          this.commandTaskIds.set(commandKey, created.taskId);
          this.commandDigests.set(commandKey, commandDigest ?? stableDigest(body));
        }
      }
      } finally {
        releaseFollowup();
      }
    }
    if (!controller && !createdFollowup && this.createTaskFromText && initialInput && text) {
      const releaseMaterialization = await this.acquireCreationLock(`create:${session.deviceId}`);
      try {
        if (commandKey !== undefined) {
          const priorTaskId = this.commandTaskIds.get(commandKey);
          const priorDigest = this.commandDigests.get(commandKey);
          if (priorTaskId !== undefined && priorDigest !== undefined && priorDigest !== commandDigest) {
            return errorResponse(409, "COMMAND_CONFLICT", "同一个命令编号已经对应了另一项手机操作。" );
          }
          if (priorTaskId !== undefined && commandId !== undefined) {
            const priorController = this.controllerFor(session, priorTaskId);
            const priorReceipt = priorController?.receipt(commandId);
            if (priorController && priorReceipt) {
              return response(priorReceipt.status === "rejected" ? 409 : priorReceipt.status === "outcome_unknown" ? 503 : 200, { receipt: priorReceipt, snapshot: priorController.snapshot() });
            }
            return errorResponse(503, "COMMAND_IN_FLIGHT", "同一条手机命令正在创建任务，请稍后同步原回执。" );
          }
        }
        const latestAccessError = this.taskAccessError(session, taskId);
        if (latestAccessError) return latestAccessError;
      // A pending reservation owns its scope.  Do not let a stale or hostile
      // first command replace a read-only reservation with a write-capable
      // scope before the durable Host task exists.
      const scope = taskId.startsWith("pending-")
        ? reservedScope ?? requestedScope ?? defaultTaskScope()
        : requestedScope ?? defaultTaskScope();
      const materializationGuard = await this.guardNewTaskCreation(session, scope);
      if (materializationGuard !== undefined) return materializationGuard;
      if (!this.sessionStillAuthorized(session)) return errorResponse(401, "SESSION_INVALID", pairingMessage("SESSION_INVALID"));
      // This is the one durable creation path that may consume the selected
      // initial route.  The value is deliberately not forwarded to the
      // InteractionController below, so a retry/revise/approval cannot change
      // an already-created task's backend.
      const created = await this.createTaskFromText(session, text, scope, undefined, requestedStartBackend, requestedCloudDocument, requestedReferenceMaterial);
      if (created.taskId) {
        const sourceAccessError = this.taskAccessError(session, taskId);
        if (!this.sessionStillAuthorized(session)) {
          await this.abortCreatedTask(created.taskId, session.deviceId);
          return errorResponse(401, "SESSION_INVALID", pairingMessage("SESSION_INVALID"));
        }
        if (sourceAccessError) {
          await this.abortCreatedTask(created.taskId, session.deviceId);
          return sourceAccessError;
        }
        createdTaskId = created.taskId;
        if (taskId.startsWith("pending-")) {
          this.releaseTask(taskId);
          this.rememberPendingAlias(session, taskId, created.taskId, commandId);
        }
        if (!this.claimTask(created.taskId, session.deviceId)) {
          await this.abortCreatedTask(created.taskId, session.deviceId);
          return errorResponse(403, "TASK_NOT_OWNED", "这项任务已经属于另一台已配对设备。");
        }
        controller = this.controllerFor(session, created.taskId);
        if (controller) body.taskId = created.taskId;
        if (commandKey !== undefined) {
          this.commandTaskIds.set(commandKey, created.taskId);
          this.commandDigests.set(commandKey, commandDigest ?? stableDigest(body));
        }
      }
      } finally {
        releaseMaterialization();
      }
    }
    if (!controller) {
      if (createdFollowupKey !== undefined) this.terminalFollowups.delete(createdFollowupKey);
      if (createdTaskId !== undefined) await this.abortCreatedTask(createdTaskId, session.deviceId);
      return errorResponse(404, "TASK_NOT_FOUND", "当前没有可控制的任务。");
    }
    const activeTaskId = controller.taskId;
    this.claimTask(activeTaskId, session.deviceId);
    if (createdTaskId !== undefined && initialInput && text && isFailedInteractionStatus(controller.snapshot().status)) {
      const failure: FailedTaskCommand = {
        taskId: activeTaskId,
        code: "TASK_START_FAILED",
        message: "这项委托没有开始：起始入口暂时不可用。请重新选择网页或本机桌面后重试；手机不会自动重发。",
        snapshot: controller.snapshot(),
      };
      if (commandKey !== undefined) this.failedTaskCommands.set(commandKey, failure);
      return taskStartFailureResponse(failure);
    }
    // Never trust a client-supplied pairing id. The Host bridge uses this
    // authenticated device id for task ownership and audit attribution.
    // `startBackend` is a creation-only transport field. Never let it enter a
    // revise, clarification, approval, or control command after task creation.
    const { startBackend: _startBackend, cloudDocument: _cloudDocument, referenceMaterial: _referenceMaterial, ...commandBody } = body;
    const command = { ...commandBody, ...(requestedScope === undefined ? {} : { scope: requestedScope }), sessionId: session.sessionId, pairingId: session.deviceId, taskId: activeTaskId, protocol: body.protocol ?? INTERACTION_PROTOCOL } as unknown as InteractionCommand;
    const commandKeyForStorage = `${session.sessionId}:${command.commandId}`;
    this.commandTaskIds.set(commandKeyForStorage, activeTaskId);
    this.commandDigests.set(commandKeyForStorage, commandDigest ?? stableDigest(body));
    if (this.commandTaskIds.size > 2_048) {
      const oldest = this.commandTaskIds.keys().next().value!;
      this.commandTaskIds.delete(oldest);
      this.commandDigests.delete(oldest);
      this.dropPendingAliases(oldest);
    }
    const receipt = await controller.handle(command);
    return response(receipt.status === "rejected" ? 409 : receipt.status === "outcome_unknown" ? 503 : 200, { receipt, snapshot: controller.snapshot() });
  }

  private disconnect(request: PhoneApiRequest): PhoneApiResponse {
    const session = this.authorize(request);
    this.requireCsrf(request, session);
    this.pairing.revoke(session.sessionId);
    this.leaseUntil.delete(session.sessionId);
    this.clearLeaseTimer(session.sessionId);
    this.clearDeviceFollowups(session.deviceId);
    this.onSessionExpired?.(session, "session_disconnected");
    return response(200, { disconnected: true });
  }

  private playback(request: PhoneApiRequest): PhoneApiResponse {
    const session = this.authorize(request);
    this.requireCsrf(request, session);
    const body = asRecord(request.body);
    const taskId = stringValue(body.taskId) ?? "default";
    const accessError = this.taskAccessError(session, taskId);
    if (accessError) return accessError;
    const controller = this.controllerFor(session, taskId);
    if (!controller) return errorResponse(404, "TASK_NOT_FOUND", "当前没有可更新播报的任务。");
    const playbackId = stringValue(body.playbackId);
    const action = stringValue(body.action);
    if (!playbackId || (action !== "started" && action !== "ended" && action !== "interrupted")) return errorResponse(400, "INVALID_PLAYBACK", "播报回执缺少有效编号。");
    const applied = action === "started" ? controller.markPlaybackStarted(playbackId) : action === "ended" ? controller.markPlaybackEnded(playbackId) : controller.markPlaybackInterrupted(playbackId);
    return response(applied ? 200 : 409, { applied, snapshot: controller.snapshot() });
  }

  private async newTask(request: PhoneApiRequest): Promise<PhoneApiResponse> {
    const session = this.authorize(request);
    this.requireCsrf(request, session);
    const body = asRecord(request.body);
    const scope = body.scope === undefined ? defaultTaskScope() : parseTaskScope(body.scope);
    if (scope === undefined) return errorResponse(400, "TASK_SCOPE_INVALID", "权限上限无效，请从手机页面提供的三档范围中选择。" );
    if (!this.createTask) return errorResponse(503, "TASK_CREATE_UNAVAILABLE", "电脑端尚未提供新任务入口，请先在 Host 端开始下一项任务。");
    const release = await this.acquireCreationLock(`create:${session.deviceId}`);
    try {
      const existingReservation = this.pendingReservationFor(session);
      if (existingReservation !== undefined) {
        const existingScope = this.reservedTaskScopes.get(existingReservation);
        if (existingScope !== undefined && !sameTaskScope(existingScope, scope)) return errorResponse(409, "TASK_SCOPE_CONFLICT", "这项手机预留任务的权限范围已经锁定，第一条要求不能改动。" );
        return response(201, { taskId: existingReservation });
      }
      const switchGuard = await this.canStartNewTask?.(session, scope);
      if (switchGuard && !switchGuard.allowed) return errorResponse(409, "TASK_RESULT_UNVERIFIED", switchGuard.reason ?? "上一项写入结果尚未核实，请先查看其状态。" );
      const created = await this.createTask(session, scope);
      this.reservedTaskScopes.set(created.taskId, scope);
      this.reservedTaskSessions.set(created.taskId, session.sessionId);
      return response(201, created);
    } finally {
      release();
    }
  }

  private async voiceRoute(request: PhoneApiRequest, url: URL, sessionId?: string, action?: string): Promise<PhoneApiResponse> {
    const session = this.authorize(request);
    this.requireCsrf(request, session, request.method.toUpperCase() !== "GET");
    if (sessionId === undefined && request.method.toUpperCase() === "POST") {
      const body = asRecord(request.body);
      const started = await this.voice.start(session.deviceId, stringValue(body.requestId) ?? cryptoRandomId());
      return response(201, started);
    }
    if (!sessionId) return errorResponse(400, "VOICE_SESSION_NOT_FOUND", "缺少语音会话编号。");
    const after = integerValue(asRecord(request.body).afterEventSequence ?? url.searchParams.get("after"), 0);
    if (action === "chunks" && request.method.toUpperCase() === "POST") {
      const body = asRecord(request.body);
      const sequence = integerValue(body.sequence, -1);
      const bytes = decodeAudio(body.dataBase64);
      const update = await this.voice.append(session.deviceId, sessionId, { sequence, data: bytes }, after);
      return response(200, update);
    }
    if (action === "finish" && request.method.toUpperCase() === "POST") return response(200, await this.voice.finish(session.deviceId, sessionId, after));
    if (action === "cancel" && request.method.toUpperCase() === "POST") return response(200, await this.voice.cancel(session.deviceId, sessionId, after));
    if (action === "events" && request.method.toUpperCase() === "GET") return response(200, await this.voiceEvents(session.deviceId, sessionId, after));
    return errorResponse(404, "ROUTE_NOT_FOUND", "这个语音操作不存在。");
  }

  private async voiceEvents(deviceId: string, sessionId: string, after: number) {
    return this.voice.snapshot(deviceId, sessionId, after);
  }

  private controllerFor(session: PairingSession, taskId: string): InteractionController | undefined {
    return this.getInteraction?.(session, taskId) ?? this.interaction;
  }

  private resolvePendingAlias(session: PairingSession, taskId: string, commandId: string | undefined): string {
    if (!commandId || !taskId.startsWith("pending-")) return taskId;
    const alias = this.pendingTaskAliases.get(`${session.sessionId}:${taskId}`);
    return alias?.commandId === commandId ? alias.taskId : taskId;
  }

  private rememberPendingAlias(session: PairingSession, pendingTaskId: string, taskId: string, commandId: string | undefined): void {
    if (!commandId) return;
    const commandKey = `${session.sessionId}:${commandId}`;
    this.pendingTaskAliases.set(`${session.sessionId}:${pendingTaskId}`, { taskId, commandId, commandKey });
  }

  private dropPendingAliases(commandKey: string): void {
    for (const [key, alias] of this.pendingTaskAliases) if (alias.commandKey === commandKey) this.pendingTaskAliases.delete(key);
  }

  private sessionStillAuthorized(session: PairingSession): boolean {
    try {
      const current = this.pairing.authorize(session.sessionToken);
      return current.sessionId === session.sessionId && current.deviceId === session.deviceId;
    } catch {
      return false;
    }
  }

  private async abortCreatedTask(taskId: string, deviceId: string): Promise<void> {
    this.releaseTask(taskId, deviceId);
    try { await this.onTaskCreationAborted?.(taskId, deviceId); } catch { /* cleanup is best effort after authority loss */ }
  }

  private async guardNewTaskCreation(session: PairingSession, scope: TaskScopeSelection): Promise<PhoneApiResponse | undefined> {
    const guard = await this.canStartNewTask?.(session, scope);
    if (guard && !guard.allowed) return errorResponse(409, "TASK_RESULT_UNVERIFIED", guard.reason ?? "上一项写入结果尚未核实，请先查看其状态。" );
    return undefined;
  }

  private async acquireCreationLock(key: string): Promise<() => void> {
    const previous = this.creationTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.creationTails.set(key, tail);
    await previous;
    return () => {
      release();
      if (this.creationTails.get(key) === tail) this.creationTails.delete(key);
    };
  }

  private pendingReservationFor(session: PairingSession): string | undefined {
    for (const taskId of this.reservedTaskScopes.keys()) {
      if (taskId.startsWith("pending-")
        && this.taskOwners.get(taskId) === session.deviceId
        && this.reservedTaskSessions.get(taskId) === session.sessionId) return taskId;
    }
    return undefined;
  }

  private taskAccessError(session: PairingSession, taskId: string): PhoneApiResponse | undefined {
    const owner = this.taskOwners.get(taskId);
    if (owner !== undefined && owner !== session.deviceId) return errorResponse(403, "TASK_NOT_OWNED", "这项任务属于另一台已配对设备。");
    if (owner === undefined && taskId !== "default") return errorResponse(403, "TASK_NOT_OWNED", "这项任务尚未授权给当前手机。");
    return undefined;
  }

  private authorize(request: PhoneApiRequest): PairingSession {
    const token = bearer(request);
    if (!token) throw new PairingError("SESSION_INVALID");
    const session = this.pairing.authorize(token);
    const now = this.now();
    const lease = this.leaseUntil.get(session.sessionId);
    if (lease !== undefined && lease <= now) {
      this.leaseUntil.delete(session.sessionId);
      this.onSessionExpired?.(session, "control_lease_expired");
    }
    this.leaseUntil.set(session.sessionId, now + this.controlLeaseMs);
    this.armLease(session);
    this.onSessionConnected?.(session);
    return session;
  }

  private armLease(session: PairingSession): void {
    this.clearLeaseTimer(session.sessionId);
    const timer = setTimeout(() => {
      this.leaseTimers.delete(session.sessionId);
      if ((this.leaseUntil.get(session.sessionId) ?? 0) > this.now()) return;
      this.leaseUntil.delete(session.sessionId);
      this.onSessionExpired?.(session, "control_lease_expired");
    }, this.controlLeaseMs + 10);
    timer.unref?.();
    this.leaseTimers.set(session.sessionId, timer);
  }

  private clearLeaseTimer(sessionId: string): void {
    const timer = this.leaseTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.leaseTimers.delete(sessionId);
  }

  private clearDeviceFollowups(deviceId: string): void {
    const prefix = `${deviceId}:`;
    for (const key of this.terminalFollowups.keys()) if (key.startsWith(prefix)) this.terminalFollowups.delete(key);
  }

  private authorizeOptional(request: PhoneApiRequest): PairingSession | undefined {
    const token = bearer(request);
    if (!token) return undefined;
    try { return this.authorize(request); } catch { return undefined; }
  }

  private requireCsrf(request: PhoneApiRequest, session: PairingSession, required = true): void {
    if (!required) return;
    const csrf = header(request, "x-csrf-token");
    if (!csrf || csrf !== session.csrfToken) throw new PairingError("SESSION_INVALID");
  }

  private requireLocal(request: PhoneApiRequest): void {
    if (request.local !== true) throw new PairingError("SESSION_INVALID");
  }

  private bodyKind(request: PhoneApiRequest): string | undefined {
    return stringValue(asRecord(request.body).action);
  }
}

function response(status: number, body: unknown): PhoneApiResponse {
  return { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body };
}

function errorResponse(status: number, code: string, message: string): PhoneApiResponse {
  return response(status, { error: { code, message } });
}

function taskStartFailureResponse(failure: FailedTaskCommand): PhoneApiResponse {
  return response(503, { error: { code: failure.code, message: failure.message, retryable: true }, snapshot: failure.snapshot });
}

function toErrorResponse(error: unknown): PhoneApiResponse {
  if (error instanceof CloudDocumentError) return errorResponse(error.status, error.code, error.message);
  if (error instanceof PairingError) {
    const status = error.code === "SESSION_INVALID" ? 401 : error.code === "PAIRING_BUSY" || error.code === "DEVICE_LIMIT_REACHED" ? 429 : error.code === "PAIRING_REQUEST_EXPIRED" ? 410 : 400;
    return errorResponse(status, error.code, pairingMessage(error.code));
  }
  if (error instanceof VoiceAdapterError) return errorResponse(error.status, error.code, error.message);
  if (error instanceof Error && error.message === "TASK_SCOPE_EXCEEDS_SYSTEM_LIMIT") return errorResponse(403, "TASK_SCOPE_EXCEEDS_SYSTEM_LIMIT", "电脑当前系统上限不允许该任务申请提交；请改为只读或草稿范围。" );
  if (error instanceof Error && error.message === "TASK_SCOPE_FORBIDS_COMMIT") return errorResponse(403, "TASK_SCOPE_FORBIDS_COMMIT", "当前任务范围不允许提交，批准按钮不能扩大任务权限。" );
  return errorResponse(500, "PHONE_API_ERROR", "手机端操作没有完成，请刷新状态后再试。");
}

function pairingMessage(code: PairingError["code"]): string {
  if (code === "PAIRING_TOKEN_INVALID") return "配对链接无效或已过期，请让电脑生成新的链接。";
  if (code === "PAIRING_REQUEST_EXPIRED") return "配对请求已过期，请重新扫描电脑上的链接。";
  if (code === "PAIRING_BUSY") return "电脑上有太多待处理配对请求，请先处理。";
  if (code === "DEVICE_LIMIT_REACHED") return "电脑已达到授权手机数量上限。";
  return "手机授权已失效，请重新配对。";
}

function parseUrl(path: string): URL {
  return new URL(path, "https://lightspeaker.invalid");
}

function header(request: PhoneApiRequest, name: string): string | undefined {
  const wanted = name.toLowerCase();
  const entry = Object.entries(request.headers ?? {}).find(([key]) => key.toLowerCase() === wanted);
  return entry?.[1]?.trim() || undefined;
}

function bearer(request: PhoneApiRequest): string | undefined {
  const value = header(request, "authorization");
  return value?.match(/^Bearer\s+(.+)$/iu)?.[1]?.trim();
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function integerValue(value: unknown, fallback: number): number { return typeof value === "number" && Number.isSafeInteger(value) ? value : typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : fallback; }
function integerQuery(value: string | null, fallback: number): number { return integerValue(value, fallback); }
function cryptoRandomId(): string { return randomUUID(); }

function decodeAudio(value: unknown): Uint8Array {
  if (typeof value !== "string" || value.length === 0 || value.length > 100_000) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "音频分包内容无效。");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "音频分包内容无效。");
  let decoded: string;
  try { decoded = atob(value); } catch { throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "音频分包内容无效。"); }
  if (decoded.length === 0 || decoded.length % 2 !== 0) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "音频分包内容无效。");
  const bytes = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) bytes[index] = decoded.charCodeAt(index);
  return bytes;
}

function publicPhoneSession(session: PairingSession): Readonly<Record<string, unknown>> {
  return { sessionId: session.sessionId, deviceId: session.deviceId, deviceName: session.deviceName, sessionToken: session.sessionToken, csrfToken: session.csrfToken, expiresAt: session.expiresAt };
}

function positiveLease(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 1_000 ? value : fallback;
}

function isTerminalInteractionStatus(status: string): boolean {
  return status === "completed" || status === "cancelled" || status === "error";
}

function isFailedInteractionStatus(status: string): boolean {
  return status === "error";
}

function defaultTaskScope(): TaskScopeSelection {
  return { mode: "read", allowCommit: false, explicit: true };
}

function parseTaskScope(value: unknown): TaskScopeSelection | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value);
  const mode = record.mode;
  if (mode !== "read" && mode !== "draft" && mode !== "ask_before_commit") return undefined;
  const allowCommit = mode === "ask_before_commit";
  if (record.allowCommit !== undefined && record.allowCommit !== allowCommit) return undefined;
  return { mode, allowCommit, explicit: true };
}

function parseStartBackend(value: unknown): PhoneStartBackend | undefined {
  if (value === undefined) return undefined;
  return value === "auto" || value === "edge" || value === "cua" || value === "e2b" ? value : undefined;
}

function parseCloudDocument(value: unknown): boolean | undefined {
  if (value === undefined || value === false) return undefined;
  return value === true ? true : undefined;
}

function parseReferenceMaterial(value: unknown): PhoneReferenceMaterial | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value);
  const filename = stringValue(record.filename);
  const mimeType = record.mimeType;
  const text = typeof record.text === "string" ? record.text : undefined;
  if (!filename || !/\.txt$/iu.test(filename) || filename.length > 128 || /[/\\\u0000-\u001f\u007f<>:"|?*]/u.test(filename)) return undefined;
  if (mimeType !== "text/plain; charset=utf-8" && mimeType !== "text/plain") return undefined;
  if (text === undefined || text.length === 0 || text.includes("\u0000") || text.includes("\ufffd")) return undefined;
  if (new TextEncoder().encode(text).byteLength > 128 * 1024) return undefined;
  return { filename, mimeType: "text/plain; charset=utf-8", text };
}

function startBackendAvailability(value: boolean | { readonly available: boolean; readonly reason?: string }): { readonly available: boolean; readonly reason?: string } {
  return typeof value === "boolean" ? { available: value } : value;
}

function contentDisposition(filename: string): string {
  // normalizeCloudDocumentFilename has already rejected control characters
  // and path separators. Keep a conservative ASCII fallback for old Safari,
  // while filename* preserves the original Unicode display name.
  const ascii = filename.replace(/[^A-Za-z0-9._-]/gu, "_").replace(/_+/gu, "_") || "document.docx";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function sameTaskScope(left: TaskScopeSelection, right: TaskScopeSelection): boolean {
  return left.mode === right.mode && left.allowCommit === right.allowCommit;
}
