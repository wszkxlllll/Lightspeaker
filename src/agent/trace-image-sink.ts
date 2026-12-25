import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { resizeScreenshot } from "../desktop/screenshot-crop.js";

/**
 * This sink is deliberately opt-in. It receives the image already attached to
 * a provider request and writes only a bounded local thumbnail for the private
 * acceptance trace. It never captures another frame or uploads image bytes.
 */
export interface TraceImageInput {
  readonly mediaType: string;
  readonly dataBase64: string;
  readonly width?: number;
  readonly height?: number;
}

export interface TraceImageEvidence {
  readonly captured: true;
  /** AgentObservation has no capture timestamp, so do not infer one. */
  readonly captureTimeKnown: false;
  readonly observationId: string;
  readonly attached: boolean;
  readonly registered: boolean;
  readonly sourceMediaType: string;
  readonly sourceDigest: string;
  readonly sourceBytes: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly thumbnail?: {
    readonly mediaType: "image/jpeg";
    readonly relativePath: string;
    readonly digest: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    readonly reused: boolean;
  };
  readonly registeredAt?: string;
  readonly reason?: string;
}

export interface PreparedTraceImage {
  readonly evidence: TraceImageEvidence;
  readonly source?: Buffer;
  readonly image: TraceImageInput;
}

const MAX_THUMBNAIL_DIMENSION = 900;
const MAX_THUMBNAIL_BYTES = 1_200_000;
const MAX_REGISTERED_IMAGES = 64;
const MAX_REGISTERED_BYTES = 12 * 1024 * 1024;

interface ThumbnailRecord {
  readonly relativePath: string;
  readonly digest: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly registeredAt: string;
}

export class AgentTraceImageSink {
  private readonly traceRoot?: string;
  private readonly imageDir?: string;
  private readonly thumbnails = new Map<string, ThumbnailRecord>();
  private registeredCount = 0;
  private registeredBytes = 0;
  private registrationTail: Promise<void> = Promise.resolve();

  public constructor(traceFile?: string, imageDir?: string) {
    if (traceFile === undefined || imageDir === undefined || process.platform !== "win32") return;
    const root = resolve(dirname(traceFile));
    const candidate = resolve(imageDir);
    const candidateRelative = relative(root, candidate);
    // The private runner places the image directory below the trace directory.
    // Reject an arbitrary path instead of turning a trace option into a file
    // export mechanism.
    if (candidateRelative === "" || candidateRelative === ".." || candidateRelative.startsWith(`..${sep}`) || isAbsolute(candidateRelative)) return;
    this.traceRoot = root;
    this.imageDir = candidate;
  }

  public get enabled(): boolean {
    return this.traceRoot !== undefined && this.imageDir !== undefined;
  }

  /** Synchronous metadata for model.request. No file I/O occurs. */
  public prepare(observationId: string, image: TraceImageInput | undefined, attached: boolean): PreparedTraceImage | undefined {
    if (!this.enabled || image === undefined) return undefined;
    const source = decodeBase64(image.dataBase64);
    const sourceWidth = source === undefined ? finiteDimension(image.width) : pngDimension(source, 16) ?? finiteDimension(image.width);
    const sourceHeight = source === undefined ? finiteDimension(image.height) : pngDimension(source, 20) ?? finiteDimension(image.height);
    const evidence: TraceImageEvidence = {
      captured: true,
      captureTimeKnown: false,
      observationId,
      attached,
      registered: false,
      sourceMediaType: image.mediaType,
      sourceDigest: source === undefined ? digestText(image.dataBase64) : digestBytes(source),
      sourceBytes: source?.byteLength ?? 0,
      ...(sourceWidth === undefined ? {} : { sourceWidth }),
      ...(sourceHeight === undefined ? {} : { sourceHeight }),
      ...(attached ? { reason: source === undefined ? "invalid_base64" : "registration_pending" } : { reason: "not_attached_to_model_request" }),
    };
    return { evidence, ...(source === undefined ? {} : { source }), image };
  }

  /** Serialize only thumbnail encoding, not provider.decide(). */
  public register(prepared: PreparedTraceImage): Promise<TraceImageEvidence> {
    const run = this.registrationTail.then(() => this.persist(prepared));
    this.registrationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private async persist(prepared: PreparedTraceImage): Promise<TraceImageEvidence> {
    const base = prepared.evidence;
    if (!base.attached || prepared.source === undefined || this.imageDir === undefined || this.traceRoot === undefined) return base;
    if (this.registeredCount >= MAX_REGISTERED_IMAGES || this.registeredBytes >= MAX_REGISTERED_BYTES) return { ...base, reason: "trace_image_budget_exhausted" };
    const thumbnail = await resizeScreenshot({
      mediaType: prepared.image.mediaType,
      dataBase64: prepared.image.dataBase64,
      width: base.sourceWidth ?? prepared.image.width ?? 0,
      height: base.sourceHeight ?? prepared.image.height ?? 0,
      maxLongEdge: MAX_THUMBNAIL_DIMENSION,
      maxBytes: MAX_THUMBNAIL_BYTES,
    });
    if (thumbnail === undefined) return { ...base, reason: "thumbnail_encoder_unavailable" };
    const thumbnailBytes = Buffer.from(thumbnail.dataBase64, "base64");
    if (thumbnailBytes.byteLength > MAX_THUMBNAIL_BYTES) return { ...base, reason: "thumbnail_too_large" };
    const thumbnailDigest = digestBytes(thumbnailBytes);
    const existing = this.thumbnails.get(thumbnailDigest);
    if (existing !== undefined) return { ...base, registered: true, thumbnail: { ...existing, mediaType: "image/jpeg", reused: true }, registeredAt: existing.registeredAt, reason: undefined };

    await mkdir(this.imageDir, { recursive: true });
    const fileName = `${thumbnailDigest}.jpg`;
    const filePath = resolve(this.imageDir, fileName);
    const relativePath = relative(this.traceRoot, filePath).split(sep).join("/");
    const registeredAt = new Date().toISOString();
    let reused = false;
    try {
      await access(filePath, constants.F_OK);
      const current = await readFile(filePath);
      if (digestBytes(current) !== thumbnailDigest) return { ...base, reason: "thumbnail_path_collision" };
      reused = true;
    } catch {
      try {
        await writeFile(filePath, thumbnailBytes, { flag: "wx" });
      } catch (error) {
        if (!isAlreadyExists(error)) return { ...base, reason: "thumbnail_write_failed" };
        const current = await readFile(filePath).catch(() => undefined);
        if (current === undefined || digestBytes(current) !== thumbnailDigest) return { ...base, reason: "thumbnail_path_collision" };
        reused = true;
      }
    }
    const record: ThumbnailRecord = { relativePath, digest: thumbnailDigest, bytes: thumbnailBytes.byteLength, width: thumbnail.width, height: thumbnail.height, registeredAt };
    this.thumbnails.set(thumbnailDigest, record);
    if (!reused) {
      this.registeredCount += 1;
      this.registeredBytes += thumbnailBytes.byteLength;
    }
    return { ...base, registered: true, thumbnail: { ...record, mediaType: "image/jpeg", reused }, registeredAt, reason: undefined };
  }
}

function finiteDimension(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function decodeBase64(value: string): Buffer | undefined {
  if (value.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 0 ? undefined : bytes;
}

function digestBytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function digestText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function pngDimension(bytes: Buffer, offset: number): number | undefined {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 || bytes.toString("ascii", 12, 16) !== "IHDR") return undefined;
  try {
    const value = bytes.readUInt32BE(offset);
    return value > 0 ? value : undefined;
  } catch { return undefined; }
}

function isAlreadyExists(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "EEXIST";
}
