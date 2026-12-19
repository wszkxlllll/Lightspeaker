import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  EXPERIENCE_ACTIONS,
  EXPERIENCE_EFFECTS,
  EXPERIENCE_VERSION,
  type ExperienceMethodStage,
  type ExperienceStoreSnapshot,
  type StoredExperienceEntry,
  type StoredExperienceMethod,
  type StoredExperienceTombstone,
} from "./contracts.js";

const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const METHOD_ID_PATTERN = /^exp-[a-f0-9]{64}$/u;
export const MAX_EXPERIENCE_ENTRIES = 512;
const MAX_STORE_BYTES = 4 * 1024 * 1024;

export interface ExperienceStore {
  read(): Promise<ExperienceStoreSnapshot>;
  write(snapshot: ExperienceStoreSnapshot): Promise<void>;
}

export class InMemoryExperienceStore implements ExperienceStore {
  private snapshot: ExperienceStoreSnapshot = emptyExperienceSnapshot();

  public async read(): Promise<ExperienceStoreSnapshot> {
    return cloneSnapshot(this.snapshot);
  }

  public async write(snapshot: ExperienceStoreSnapshot): Promise<void> {
    this.snapshot = parseExperienceSnapshot(snapshot);
  }
}

/**
 * A small JSON store is sufficient for the sidecar.  Writes are atomic and
 * use UTF-8; the main task SQLite ledger remains the owner of task facts.
 */
export class FileExperienceStore implements ExperienceStore {
  public readonly filePath: string;

  public constructor(directory: string) {
    this.filePath = resolve(directory, "experiences.json");
  }

  public async read(): Promise<ExperienceStoreSnapshot> {
    try {
      const info = await stat(this.filePath);
      if (!info.isFile() || info.size > MAX_STORE_BYTES) throw new Error("store file exceeds the local bound");
      const text = await readFile(this.filePath, { encoding: "utf8" });
      let value: unknown;
      try {
        value = JSON.parse(text) as unknown;
      } catch (error) {
        throw new Error(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      return parseExperienceSnapshot(value);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return emptyExperienceSnapshot();
      if (error instanceof Error && error.message.startsWith("Experience store")) throw error;
      throw new Error(`Experience store is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  public async write(snapshot: ExperienceStoreSnapshot): Promise<void> {
    const validated = parseExperienceSnapshot(snapshot);
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    try {
      await rename(temporary, this.filePath);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }
}

export function emptyExperienceSnapshot(): ExperienceStoreSnapshot {
  return { version: EXPERIENCE_VERSION, enabled: true, entries: [] };
}

/** Parse and fail closed on unknown or untrusted persisted fields. */
export function parseExperienceSnapshot(value: unknown): ExperienceStoreSnapshot {
  if (!isRecord(value) || !hasExactKeys(value, ["version", "entries"], ["enabled"]) || value.version !== EXPERIENCE_VERSION
    || value.enabled !== undefined && typeof value.enabled !== "boolean"
    || !Array.isArray(value.entries) || value.entries.length > MAX_EXPERIENCE_ENTRIES) {
    throw new Error("Experience store has an invalid snapshot");
  }
  const entries = value.entries.map((entry) => parseExperienceEntry(entry));
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error("Experience store contains duplicate method ids");
    ids.add(entry.id);
  }
  return { version: EXPERIENCE_VERSION, enabled: value.enabled ?? true, entries };
}

function parseExperienceEntry(value: unknown): StoredExperienceEntry {
  if (!isRecord(value) || typeof value.kind !== "string") throw new Error("Experience store entry is invalid");
  if (value.kind === "method") return parseMethod(value);
  if (value.kind === "tombstone") return parseTombstone(value);
  throw new Error("Experience store entry kind is invalid");
}

function parseMethod(value: Record<string, unknown>): StoredExperienceMethod {
  if (!hasExactKeys(value, ["kind", "id", "revision", "scope", "intent", "stages", "status", "evidenceCount", "createdAt", "updatedAt"], ["expiresAt"])
    || value.kind !== "method" || typeof value.id !== "string" || !METHOD_ID_PATTERN.test(value.id)
    || !positiveInteger(value.revision) || !isRecord(value.scope) || !isRecord(value.intent)
    || !Array.isArray(value.stages) || value.stages.length < 1 || value.stages.length > 16
    || (value.status !== "active" && value.status !== "inactive")
    || !positiveInteger(value.evidenceCount) || !timestamp(value.createdAt) || !timestamp(value.updatedAt)
    || (value.expiresAt !== undefined && !timestamp(value.expiresAt))) {
    throw new Error("Experience store method is invalid");
  }
  if (!hasExactKeys(value.scope, ["authorizationSubjectHash", "backendHash", "sourceHash"])
    || !hash(value.scope.authorizationSubjectHash) || !hash(value.scope.backendHash) || !hash(value.scope.sourceHash)) {
    throw new Error("Experience store method scope is invalid");
  }
  if (!hasExactKeys(value.intent, ["familyHash", "facetHashes"]) || !hash(value.intent.familyHash)
    || !Array.isArray(value.intent.facetHashes) || value.intent.facetHashes.length < 1 || value.intent.facetHashes.length > 16
    || !value.intent.facetHashes.every((item) => hash(item))
    || new Set(value.intent.facetHashes).size !== value.intent.facetHashes.length) {
    throw new Error("Experience store method intent is invalid");
  }
  const stages = value.stages.map((stage) => parseMethodStage(stage));
  return {
    kind: "method",
    id: value.id,
    revision: value.revision,
    scope: {
      authorizationSubjectHash: value.scope.authorizationSubjectHash,
      backendHash: value.scope.backendHash,
      sourceHash: value.scope.sourceHash,
    },
    intent: { familyHash: value.intent.familyHash, facetHashes: [...value.intent.facetHashes] },
    stages,
    status: value.status,
    evidenceCount: value.evidenceCount,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
  };
}

function parseTombstone(value: Record<string, unknown>): StoredExperienceTombstone {
  if (!hasExactKeys(value, ["kind", "id", "keyHash", "deletedAt"]) || value.kind !== "tombstone"
    || typeof value.id !== "string" || !METHOD_ID_PATTERN.test(value.id) || !hash(value.keyHash)
    || value.keyHash !== value.id.slice(4) || !timestamp(value.deletedAt)) {
    throw new Error("Experience store tombstone is invalid");
  }
  return { kind: "tombstone", id: value.id, keyHash: value.keyHash, deletedAt: value.deletedAt };
}

function parseMethodStage(value: unknown): ExperienceMethodStage {
  if (!isRecord(value) || !hasExactKeys(value, ["action", "effect", "requiresReview"])
    || !EXPERIENCE_ACTIONS.includes(value.action as never) || !EXPERIENCE_EFFECTS.includes(value.effect as never)
    || value.requiresReview !== true) {
    throw new Error("Experience store method stage is invalid");
  }
  return {
    action: value.action as ExperienceMethodStage["action"],
    effect: value.effect as ExperienceMethodStage["effect"],
    requiresReview: true,
  };
}

function cloneSnapshot(snapshot: ExperienceStoreSnapshot): ExperienceStoreSnapshot {
  return parseExperienceSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => allowed.has(key));
}

function hash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNodeError(value: unknown, code: string): boolean {
  return typeof value === "object" && value !== null && (value as { code?: unknown }).code === code;
}
