import { randomUUID } from "node:crypto";

/** The only file type currently exposed through the phone document route. */
export const CLOUD_DOCUMENT_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const CLOUD_DOCUMENT_MAX_BYTES = 8 * 1024 * 1024;
export const CLOUD_DOCUMENT_MAX_FILENAME_CHARS = 128;
export const CLOUD_DOCUMENT_DEFAULT_TTL_MS = 30 * 60 * 1_000;

export interface CloudDocumentBytes {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

export interface CloudDocumentAccess {
  readonly taskId: string;
  readonly deviceId: string;
  readonly sessionId: string;
}

export interface CloudDocumentDescriptor {
  readonly documentId: string;
  readonly taskId: string;
  readonly filename: string;
  readonly mediaType: typeof CLOUD_DOCUMENT_MEDIA_TYPE;
  readonly size: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly downloadPath: string;
}

export interface CloudDocumentDownload extends CloudDocumentDescriptor {
  readonly bytes: Uint8Array;
}

export type CloudDocumentErrorCode = "CLOUD_DOCUMENT_INVALID" | "CLOUD_DOCUMENT_NOT_FOUND" | "CLOUD_DOCUMENT_EXPIRED";

export class CloudDocumentError extends Error {
  public readonly code: CloudDocumentErrorCode;
  public readonly status: 400 | 404 | 410;

  public constructor(code: CloudDocumentErrorCode, message: string, status: 400 | 404 | 410) {
    super(message);
    this.name = "CloudDocumentError";
    this.code = code;
    this.status = status;
  }
}

interface CloudDocumentEntry extends CloudDocumentDescriptor {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly bytes: Uint8Array;
}

export interface CloudDocumentStoreOptions {
  readonly now?: () => number;
  readonly ttlMs?: number;
}

/**
 * Host-private, in-memory handoff for one completed E2B DOCX.
 *
 * The store deliberately has no path or sandbox identifier. A Writer adapter
 * gives it already-collected bytes, and the phone API receives only a bounded
 * metadata descriptor or a copy of those bytes after all ownership checks.
 */
export class PhoneCloudDocumentStore {
  private readonly entries = new Map<string, CloudDocumentEntry>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly now: () => number;
  private readonly ttlMs: number;

  public constructor(options: CloudDocumentStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = Number.isSafeInteger(options.ttlMs) && options.ttlMs! > 0 ? options.ttlMs! : CLOUD_DOCUMENT_DEFAULT_TTL_MS;
  }

  public publish(access: CloudDocumentAccess, file: CloudDocumentBytes): CloudDocumentDescriptor {
    const filename = normalizeCloudDocumentFilename(file?.filename);
    if (!(file?.bytes instanceof Uint8Array) || file.bytes.byteLength === 0 || file.bytes.byteLength > CLOUD_DOCUMENT_MAX_BYTES) {
      throw new CloudDocumentError("CLOUD_DOCUMENT_INVALID", "云文档大小超出手机交付上限。", 400);
    }
    const existing = this.entries.get(access.taskId);
    if (existing !== undefined) {
      if (sameAccess(existing, access)) return descriptorWithoutBytes(existing);
      throw new CloudDocumentError("CLOUD_DOCUMENT_NOT_FOUND", "云文档不属于当前手机任务。", 404);
    }
    const createdAt = this.now();
    const entry: CloudDocumentEntry = {
      documentId: randomUUID(),
      taskId: access.taskId,
      deviceId: access.deviceId,
      sessionId: access.sessionId,
      filename,
      mediaType: CLOUD_DOCUMENT_MEDIA_TYPE,
      size: file.bytes.byteLength,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      downloadPath: `/api/phone/tasks/${encodeURIComponent(access.taskId)}/document`,
      bytes: new Uint8Array(file.bytes),
    };
    this.entries.set(access.taskId, entry);
    this.armExpiry(entry);
    return descriptorWithoutBytes(entry);
  }

  public info(access: CloudDocumentAccess): CloudDocumentDescriptor | undefined {
    const entry = this.authorizedEntry(access);
    return entry === undefined ? undefined : descriptorWithoutBytes(entry);
  }

  public download(access: CloudDocumentAccess): CloudDocumentDownload | undefined {
    const entry = this.authorizedEntry(access);
    if (entry === undefined) return undefined;
    return { ...descriptorWithoutBytes(entry), bytes: new Uint8Array(entry.bytes) };
  }

  /** Remove one task result. An expected device prevents stale cleanup races. */
  public revokeTask(taskId: string, expectedDeviceId?: string): void {
    const entry = this.entries.get(taskId);
    if (entry === undefined || (expectedDeviceId !== undefined && entry.deviceId !== expectedDeviceId)) return;
    this.remove(taskId);
  }

  public revokeSession(sessionId: string): void {
    for (const [taskId, entry] of this.entries) if (entry.sessionId === sessionId) this.remove(taskId);
  }

  public revokeDevice(deviceId: string): void {
    for (const [taskId, entry] of this.entries) if (entry.deviceId === deviceId) this.remove(taskId);
  }

  public clear(): void {
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    this.entries.clear();
  }

  public close(): void {
    this.clear();
  }

  private authorizedEntry(access: CloudDocumentAccess): CloudDocumentEntry | undefined {
    const entry = this.entries.get(access.taskId);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.remove(access.taskId);
      throw new CloudDocumentError("CLOUD_DOCUMENT_EXPIRED", "云文档已过期，请重新生成。", 410);
    }
    // Treat an ownership mismatch as not found. This avoids confirming that
    // another device has a result while the API's task check remains the
    // primary authorization boundary.
    if (!sameAccess(entry, access)) return undefined;
    return entry;
  }

  private armExpiry(entry: CloudDocumentEntry): void {
    const delay = Math.max(1, entry.expiresAt - this.now());
    const timer = setTimeout(() => {
      this.expiryTimers.delete(entry.taskId);
      const current = this.entries.get(entry.taskId);
      if (current === entry && current.expiresAt <= this.now()) this.remove(entry.taskId);
      else if (current === entry) this.armExpiry(current);
    }, delay + 5);
    timer.unref?.();
    this.expiryTimers.set(entry.taskId, timer);
  }

  private remove(taskId: string): void {
    this.entries.delete(taskId);
    const timer = this.expiryTimers.get(taskId);
    if (timer !== undefined) clearTimeout(timer);
    this.expiryTimers.delete(taskId);
  }
}

export function normalizeCloudDocumentFilename(value: unknown): string {
  const raw = typeof value === "string" && value.trim() ? value.trim() : "document.docx";
  const normalized = raw.normalize("NFC");
  if (normalized.length === 0 || normalized.length > CLOUD_DOCUMENT_MAX_FILENAME_CHARS || normalized === "." || normalized === ".." || /[/\\\u0000-\u001f\u007f<>:"|?*]/u.test(normalized)) {
    throw new CloudDocumentError("CLOUD_DOCUMENT_INVALID", "云文档文件名无效。", 400);
  }
  const trimmed = normalized.replace(/\.+$/u, "").trim();
  if (trimmed.length === 0 || trimmed.length > CLOUD_DOCUMENT_MAX_FILENAME_CHARS || !/\.docx$/iu.test(trimmed)) {
    throw new CloudDocumentError("CLOUD_DOCUMENT_INVALID", "云文档只支持 DOCX 文件。", 400);
  }
  return trimmed;
}

function sameAccess(entry: Pick<CloudDocumentEntry, "taskId" | "deviceId" | "sessionId">, access: CloudDocumentAccess): boolean {
  return entry.taskId === access.taskId && entry.deviceId === access.deviceId && entry.sessionId === access.sessionId;
}

function descriptorWithoutBytes(entry: CloudDocumentEntry): CloudDocumentDescriptor {
  const { bytes: _bytes, deviceId: _deviceId, sessionId: _sessionId, ...descriptor } = entry;
  return descriptor;
}
