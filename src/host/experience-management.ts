/**
 * The only HTTP-facing adapter for private, long-term Host experience.
 *
 * The store is supplied by Host composition (the learning core/hub).  This
 * module deliberately has no model, browser, phone, or task-loop dependency:
 * it can expose a redacted snapshot and accept only the three explicit local
 * management operations.  The transport still has to mark the request as
 * loopback management; `local` is checked again here so this adapter is safe
 * to call directly in tests and cannot accidentally become a phone route.
 */

export const TRUSTED_EXPERIENCE_PATH = "/api/management/experience" as const;

export interface PublicExperienceItem {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly learnedAt?: string;
  readonly readOnlyTaskCount?: number;
}

export interface PublicExperienceSnapshot {
  readonly enabled: boolean;
  readonly items: readonly PublicExperienceItem[];
  readonly updatedAt?: string;
  readonly binding?: {
    readonly authorized: boolean;
    readonly ready: boolean;
    readonly message: string;
  };
}

/**
 * A production learning hub implements this narrow port.  Its methods may
 * return the new snapshot, or return any internal value which is sanitized
 * before it leaves the Host.
 */
export interface TrustedExperienceStore {
  readonly getSnapshot: () => Promise<unknown> | unknown;
  readonly setEnabled: (enabled: boolean, pairingId?: string) => Promise<unknown> | unknown;
  readonly clear: () => Promise<unknown> | unknown;
  /** Prefer this when the backing store can commit the disable and deletion atomically. */
  readonly clearAndDisable?: () => Promise<unknown> | unknown;
  /** Explicitly bind one currently paired device to the local experience profile. */
  readonly bindPairing?: (pairingId: string) => Promise<unknown> | unknown;
}

export interface TrustedExperienceRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly local?: boolean;
}

export interface TrustedExperienceResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export class TrustedExperienceManagement {
  #mutationTail: Promise<void> = Promise.resolve();

  public constructor(private readonly store: TrustedExperienceStore | undefined) {}

  public async handle(request: TrustedExperienceRequest): Promise<TrustedExperienceResponse> {
    if (request.local !== true) return errorResponse(403, "LOCAL_MANAGEMENT_ONLY", "本机长期经验只在受信电脑管理页可用。普通手机和访客不能读取。" );
    if (!isExperiencePath(request.path)) return errorResponse(404, "ROUTE_NOT_FOUND", "本机经验管理接口不存在。" );
    if (this.store === undefined) return errorResponse(503, "EXPERIENCE_UNAVAILABLE", "本机经验服务尚未接入；当前不会读取或写入任何经验。" );

    const method = request.method.toUpperCase();
    try {
      if (method === "GET") return snapshotResponse(await this.store.getSnapshot());
      if (method === "DELETE") return snapshotResponse(await this.clearAndDisable());
      if (method !== "POST") return errorResponse(405, "METHOD_NOT_ALLOWED", "本机经验只支持读取、明确启停和删除。" );

      const action = parseAction(request.body);
      if (action === undefined) return errorResponse(400, "EXPERIENCE_ACTION_INVALID", "请明确选择开启、暂停或删除本机经验。" );
      if (action.kind === "clear") return snapshotResponse(await this.clearAndDisable());
      if (action.kind === "bind") {
        if (this.store.bindPairing === undefined) return errorResponse(409, "EXPERIENCE_PAIRING_BINDING_UNAVAILABLE", "当前 Host 尚未接入配对授权；本机经验保持关闭。" );
        return snapshotResponse(await this.mutate(() => this.store!.bindPairing!(action.pairingId)));
      }
      return snapshotResponse(await this.mutate(() => this.store!.setEnabled(action.kind === "enable", action.kind === "enable" ? action.pairingId : undefined)));
    } catch (error) {
      if (error instanceof ExperienceManagementError) return errorResponse(error.status, error.code, error.message);
      return errorResponse(503, "EXPERIENCE_OPERATION_FAILED", "本机经验操作没有完成；请刷新状态后重试。" );
    }
  }

  private async clearAndDisable(): Promise<unknown> {
    return this.mutate(async () => {
      if (this.store!.clearAndDisable !== undefined) return this.store!.clearAndDisable();
      // The fallback keeps the public contract safe for older stores: a clear
      // operation never leaves automatic learning enabled.  New durable stores
      // should implement clearAndDisable to commit both changes atomically.
      await this.store!.setEnabled(false);
      return this.store!.clear();
    });
  }

  private async mutate<T>(operation: () => Promise<T> | T): Promise<T> {
    const previous = this.#mutationTail;
    let release!: () => void;
    this.#mutationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

export function createTrustedExperienceManagement(store: TrustedExperienceStore | undefined): TrustedExperienceManagement {
  return new TrustedExperienceManagement(store);
}

export function isExperiencePath(path: string | undefined): boolean {
  if (path === undefined) return false;
  try {
    const pathname = new URL(path, "http://lightspeaker.invalid").pathname.replace(/\/{2,}/gu, "/").replace(/\/$/u, "") || "/";
    return pathname === TRUSTED_EXPERIENCE_PATH;
  } catch {
    return false;
  }
}

type ExperienceManagementAction =
  | { readonly kind: "enable"; readonly pairingId?: string }
  | { readonly kind: "pause" }
  | { readonly kind: "clear" }
  | { readonly kind: "bind"; readonly pairingId: string };

function parseAction(body: unknown): ExperienceManagementAction | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((key) => key !== "action" && key !== "pairingId")) return undefined;
  const action = record.action;
  const pairingId = typeof record.pairingId === "string" ? record.pairingId.trim() : undefined;
  if (record.pairingId !== undefined && (!pairingId || pairingId.length > 512 || /[\u0000-\u001f\u007f]/u.test(pairingId))) return undefined;
  if (action === "enable") return pairingId === undefined ? { kind: "enable" } : { kind: "enable", pairingId };
  if (action === "pause" || action === "disable") return pairingId === undefined ? { kind: "pause" } : undefined;
  if (action === "clear" || action === "delete") return pairingId === undefined ? { kind: "clear" } : undefined;
  if (action === "bind" && pairingId !== undefined) return { kind: "bind", pairingId };
  return undefined;
}

/** Known local-management failures are returned without exposing store details. */
export class ExperienceManagementError extends Error {
  public constructor(
    public readonly code: "EXPERIENCE_PAIRING_NOT_ACTIVE" | "EXPERIENCE_PROFILE_NOT_READY",
    message: string,
  ) {
    super(message);
    this.name = "ExperienceManagementError";
    this.status = 409;
  }

  public readonly status: 409;
}

function snapshotResponse(value: unknown): TrustedExperienceResponse {
  return jsonResponse(200, { ok: true, ...sanitizeSnapshot(value) });
}

function sanitizeSnapshot(value: unknown): PublicExperienceSnapshot {
  const record = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const rawItems = Array.isArray(record.items) ? record.items : Array.isArray(record.learned) ? record.learned : Array.isArray(record.entries) ? record.entries : [];
  const items: PublicExperienceItem[] = [];
  for (const [index, raw] of rawItems.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const title = safeText(item.title ?? item.name ?? item.label, 120);
    const summary = safeText(item.summary ?? item.description ?? item.value, 500);
    if (!title && !summary) continue;
    const id = safeText(item.id ?? item.key, 160) || `experience-${index + 1}`;
    const learnedAt = safeDate(item.learnedAt ?? item.createdAt ?? item.updatedAt);
    const readOnlyTaskCount = safeCount(item.readOnlyTaskCount ?? item.taskCount ?? item.successCount);
    items.push({
      id,
      title: title || "未命名经验",
      summary,
      ...(learnedAt === undefined ? {} : { learnedAt }),
      ...(readOnlyTaskCount === undefined ? {} : { readOnlyTaskCount }),
    });
    if (items.length >= 100) break;
  }
  const updatedAt = safeDate(record.updatedAt);
  const binding = record.binding !== null && typeof record.binding === "object" && !Array.isArray(record.binding)
    ? record.binding as Record<string, unknown>
    : undefined;
  return {
    enabled: record.enabled === true,
    items,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(binding === undefined || typeof binding.message !== "string"
      ? {}
      : { binding: { authorized: binding.authorized === true, ready: binding.ready === true, message: safeText(binding.message, 240) } }),
  };
}

function safeText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, max);
}

function safeDate(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function safeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function errorResponse(status: number, code: string, message: string): TrustedExperienceResponse {
  return jsonResponse(status, { error: { code, message } });
}

function jsonResponse(status: number, body: unknown): TrustedExperienceResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    body,
  };
}
