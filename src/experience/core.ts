import { createHash } from "node:crypto";
import {
  EXPERIENCE_VERSION,
  type ExperienceAction,
  type ExperienceClock,
  type ExperienceLearnResult,
  type ExperienceMethodInfo,
  type ExperienceMethodStage,
  type ExperienceQuery,
  type ExperienceRunInput,
  type ExperienceSuggestion,
  type StoredExperienceMethod,
  systemExperienceClock,
} from "./contracts.js";
import { MAX_EXPERIENCE_ENTRIES, type ExperienceStore } from "./store.js";

const MAX_STAGES = 16;
const MAX_INTENT_FACETS = 16;
const MAX_LIMIT = 8;
const IDENTITY_MAX_LENGTH = 512;
const TOKEN_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/u;
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufffd]/u;
const NON_DISCRIMINATING_FACETS = new Set(["public", "read", "readonly", "body", "lookup", "find", "search", "query", "observe"]
  .map((facet) => digest("intent-facet", facet)));

interface NormalizedScope {
  readonly authorizationSubjectHash: string;
  readonly backendHash: string;
  readonly sourceHash: string;
}

interface NormalizedIntent {
  readonly familyHash: string;
  readonly facetHashes: readonly string[];
}

export interface DerivedExperience {
  readonly id: string;
  readonly keyHash: string;
  readonly scope: NormalizedScope;
  readonly intent: NormalizedIntent;
  readonly stages: readonly ExperienceMethodStage[];
}

export interface ExperienceCoreOptions {
  readonly clock?: ExperienceClock;
}

/**
 * Fixed, model-free summarizer and local sidecar.  It only produces generic
 * guidance and never exposes an action payload to the Host or Agent.
 */
export class ExperienceCore {
  private readonly clock: ExperienceClock;
  private pending: Promise<void> = Promise.resolve();
  private enabled = true;
  private generation = 0;

  public constructor(private readonly store: ExperienceStore, options: ExperienceCoreOptions = {}) {
    this.clock = options.clock ?? systemExperienceClock;
  }

  public async learn(input: ExperienceRunInput): Promise<ExperienceLearnResult> {
    const derived = deriveExperience(input);
    if (derived === undefined) {
      return { status: "rejected", reason: deriveRejectionReason(input) };
    }
    return this.serial(async () => {
      if (!this.enabled) return { status: "blocked", reason: "experience_disabled" };
      const snapshot = await this.store.read();
      if (snapshot.enabled === false) {
        this.enabled = false;
        return { status: "blocked", reason: "experience_disabled" };
      }
      const now = this.clock.now();
      const index = snapshot.entries.findIndex((entry) => entry.id === derived.id);
      const existing = index < 0 ? undefined : snapshot.entries[index];
      if (existing?.kind === "tombstone") {
        return { status: "blocked", reason: "method_was_removed" };
      }
      if (existing?.kind === "method") {
        if (existing.status !== "active") return { status: "blocked", reason: "method_is_inactive" };
        if (isExpired(existing, now)) return { status: "blocked", reason: "method_is_expired" };
        const updated: StoredExperienceMethod = {
          ...existing,
          revision: existing.revision + 1,
          evidenceCount: existing.evidenceCount + 1,
          updatedAt: Math.max(existing.updatedAt, now),
        };
        const entries = [...snapshot.entries];
        entries[index] = updated;
        await this.store.write({ version: EXPERIENCE_VERSION, enabled: true, entries });
        return { status: "updated", method: toMethodInfo(updated) };
      }
      const method: StoredExperienceMethod = {
        kind: "method",
        id: derived.id,
        revision: 1,
        scope: derived.scope,
        intent: derived.intent,
        stages: derived.stages,
        status: "active",
        evidenceCount: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (snapshot.entries.length >= MAX_EXPERIENCE_ENTRIES) return { status: "blocked", reason: "experience_store_full" };
      await this.store.write({ version: EXPERIENCE_VERSION, enabled: true, entries: [...snapshot.entries, method] });
      return { status: "stored", method: toMethodInfo(method) };
    });
  }

  /**
   * Retrieval is explicit and bounded.  No caller is given enough information
   * to turn a suggestion into a replay without current review and execution
   * checks.
   */
  public async retrieve(input: ExperienceQuery): Promise<ExperienceSuggestion[]> {
    const query = normalizeQuery(input);
    if (query === undefined) return [];
    if (!this.enabled) return [];
    const generation = this.generation;
    const snapshot = await this.store.read();
    if (snapshot.enabled === false) {
      this.enabled = false;
      return [];
    }
    if (!this.enabled || this.generation !== generation) return [];
    const now = this.clock.now();
    const limit = input.limit === undefined ? 3 : clampLimit(input.limit);
    return snapshot.entries
      .filter((entry): entry is StoredExperienceMethod => entry.kind === "method")
      .filter((entry) => entry.status === "active" && !isExpired(entry, now))
      .filter((entry) => sameScope(entry, query.scope))
      .map((entry) => ({ entry, score: intentScore(entry.intent, query.intent) }))
      .filter((item): item is { entry: StoredExperienceMethod; score: number } => item.score >= 0.5)
      .sort((left, right) => right.score - left.score || right.entry.updatedAt - left.entry.updatedAt || left.entry.id.localeCompare(right.entry.id))
      .slice(0, limit)
      .map(({ entry, score }) => ({
        methodId: entry.id,
        revision: entry.revision,
        score,
        stages: cloneStages(entry.stages),
        requiresReview: true as const,
        autoReplayAllowed: false as const,
      }));
  }

  public async list(includeInactive = true): Promise<ExperienceMethodInfo[]> {
    const snapshot = await this.store.read();
    const now = this.clock.now();
    return snapshot.entries
      .filter((entry): entry is StoredExperienceMethod => entry.kind === "method")
      .filter((entry) => includeInactive || (entry.status === "active" && !isExpired(entry, now)))
      .map((entry) => toMethodInfo(entry, now));
  }

  /** Runtime feature gate. A disabled core never learns or returns hints. */
  public async setEnabled(enabled: boolean): Promise<void> {
    await this.serial(async () => {
      const snapshot = await this.store.read();
      if (this.enabled !== enabled || (snapshot.enabled ?? true) !== enabled) this.generation += 1;
      this.enabled = enabled;
      await this.store.write({ version: EXPERIENCE_VERSION, enabled, entries: [...snapshot.entries] });
    });
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public async deactivate(methodId: string): Promise<boolean> {
    return this.serial(async () => this.updateStatus(methodId, "inactive"));
  }

  /** Explicit management action; learning never calls this implicitly. */
  public async activate(methodId: string, expiresAt?: number): Promise<boolean> {
    return this.serial(async () => {
      const snapshot = await this.store.read();
      const index = snapshot.entries.findIndex((entry) => entry.id === methodId);
      const entry = index < 0 ? undefined : snapshot.entries[index];
      if (entry?.kind !== "method" || entry.status !== "inactive") return false;
      const now = this.clock.now();
      const nextExpiry = expiresAt === undefined ? entry.expiresAt : validateExpiry(expiresAt);
      if (nextExpiry !== undefined && nextExpiry <= now) return false;
      this.generation += 1;
      const updated: StoredExperienceMethod = {
        ...entry,
        status: "active",
        revision: entry.revision + 1,
        updatedAt: Math.max(entry.updatedAt, now),
        ...(nextExpiry === undefined ? {} : { expiresAt: nextExpiry }),
      };
      const entries = [...snapshot.entries];
      entries[index] = updated;
      await this.store.write({ version: EXPERIENCE_VERSION, enabled: snapshot.enabled ?? true, entries });
      return true;
    });
  }

  public async setExpiry(methodId: string, expiresAt: number | undefined): Promise<boolean> {
    return this.serial(async () => {
      const snapshot = await this.store.read();
      const index = snapshot.entries.findIndex((entry) => entry.id === methodId);
      const entry = index < 0 ? undefined : snapshot.entries[index];
      if (entry?.kind !== "method") return false;
      const now = this.clock.now();
      if (expiresAt !== undefined) validateExpiry(expiresAt);
      this.generation += 1;
      const updated: StoredExperienceMethod = {
        ...entry,
        revision: entry.revision + 1,
        updatedAt: Math.max(entry.updatedAt, now),
        ...(expiresAt === undefined ? {} : { expiresAt }),
      };
      if (expiresAt === undefined) deleteOptionalExpiry(updated);
      const entries = [...snapshot.entries];
      entries[index] = updated;
      await this.store.write({ version: EXPERIENCE_VERSION, enabled: snapshot.enabled ?? true, entries });
      return true;
    });
  }

  /**
   * Remove content and retain only a hash tombstone.  A later successful run
   * with the same canonical method cannot silently bring it back.
   */
  public async remove(methodId: string): Promise<boolean> {
    return this.serial(async () => {
      const snapshot = await this.store.read();
      const index = snapshot.entries.findIndex((entry) => entry.id === methodId);
      const entry = index < 0 ? undefined : snapshot.entries[index];
      if (entry === undefined || entry.kind === "tombstone") return false;
      const now = this.clock.now();
      this.generation += 1;
      const entries = [...snapshot.entries];
      entries[index] = { kind: "tombstone", id: entry.id, keyHash: entry.id.slice(4), deletedAt: now };
      await this.store.write({ version: EXPERIENCE_VERSION, enabled: snapshot.enabled ?? true, entries });
      return true;
    });
  }

  public async delete(methodId: string): Promise<boolean> {
    return this.remove(methodId);
  }

  /** Explicit management clear; content is removed and the persisted gate closes. */
  public async clear(): Promise<number> {
    return this.serial(async () => {
      this.enabled = false;
      this.generation += 1;
      const snapshot = await this.store.read();
      const removed = snapshot.entries.filter((entry) => entry.kind === "method").length;
      await this.store.write({ version: EXPERIENCE_VERSION, enabled: false, entries: [] });
      return removed;
    });
  }

  /** Atomic user-facing revoke: pause future learning and remove old content. */
  public async clearAndDisable(): Promise<number> {
    return this.clear();
  }

  private async updateStatus(methodId: string, status: "inactive"): Promise<boolean> {
    const snapshot = await this.store.read();
    const index = snapshot.entries.findIndex((entry) => entry.id === methodId);
    const entry = index < 0 ? undefined : snapshot.entries[index];
    if (entry?.kind !== "method" || entry.status === status) return false;
    const now = this.clock.now();
    this.generation += 1;
    const updated: StoredExperienceMethod = {
      ...entry,
      status,
      revision: entry.revision + 1,
      updatedAt: Math.max(entry.updatedAt, now),
    };
    const entries = [...snapshot.entries];
    entries[index] = updated;
    await this.store.write({ version: EXPERIENCE_VERSION, enabled: snapshot.enabled ?? true, entries });
    return true;
  }

  private async serial<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.pending;
    let release!: () => void;
    this.pending = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
}

/** Deterministic, fixed action summarizer; no model or site-specific parser. */
export function deriveExperience(input: ExperienceRunInput): DerivedExperience | undefined {
  const normalized = normalizeRun(input);
  if (normalized === undefined || normalized.outcome !== "succeeded") return undefined;
  const stages = normalized.stages.map((stage) => ({
    action: stage.action,
    effect: stage.effect,
    requiresReview: true as const,
  }));
  const canonical = JSON.stringify({ scope: normalized.scope, intent: normalized.intent, stages });
  const keyHash = digest("method", canonical);
  return {
    id: `exp-${keyHash}`,
    keyHash,
    scope: normalized.scope,
    intent: normalized.intent,
    stages,
  };
}

/** Wiring-facing name: derives only from the redacted Host success receipt. */
export function deriveExperienceFromReceipt(input: ExperienceRunInput): DerivedExperience | undefined {
  return deriveExperience(input);
}

function normalizeRun(input: ExperienceRunInput): {
  readonly outcome: ExperienceRunInput["outcome"];
  readonly scope: NormalizedScope;
  readonly intent: NormalizedIntent;
  readonly stages: readonly ExperienceMethodStage[];
} | undefined {
  const value = input as unknown;
  if (!isRecord(value) || !hasExactKeys(value, ["version", "authorizationSubject", "backendId", "sourceId", "intent", "outcome", "stages", "revision", "evidenceRevision", "controlGeneration", "evidenceControlGeneration"], ["taskId", "sessionId"])
    || value.version !== EXPERIENCE_VERSION || (value.outcome !== "succeeded" && value.outcome !== "failed" && value.outcome !== "unknown")
    || !Array.isArray(value.stages) || value.stages.length < 1 || value.stages.length > MAX_STAGES
    || !revisionPair(value.revision, value.evidenceRevision) || !revisionPair(value.controlGeneration, value.evidenceControlGeneration)
    || !isRecord(value.intent)) return undefined;
  const scopeIntent = normalizeScopeAndIntent(value);
  if (scopeIntent === undefined) return undefined;
  if (value.taskId !== undefined && normalizeIdentity(value.taskId) === undefined) return undefined;
  if (value.sessionId !== undefined && normalizeIdentity(value.sessionId) === undefined) return undefined;
  const stages = value.stages.map((stage) => normalizeStage(stage));
  if (stages.some((stage) => stage === undefined)) return undefined;
  const normalizedStages = stages as ExperienceMethodStage[];
  if (normalizedStages[0]?.action === "read" && normalizedStages.some((stage) => stage.action !== "read")) {
    normalizedStages[0] = { ...normalizedStages[0], action: "find" };
  }
  if (normalizedStages.at(-1)?.action !== "read" || !normalizedStages.some((stage) => stage.action !== "read")) return undefined;
  return {
    outcome: value.outcome,
    scope: scopeIntent.scope,
    intent: scopeIntent.intent,
    stages: normalizedStages,
  };
}

function normalizeQuery(input: ExperienceQuery): { readonly scope: NormalizedScope; readonly intent: NormalizedIntent } | undefined {
  const value = input as unknown;
  if (!isRecord(value)) return undefined;
  return normalizeScopeAndIntent(value);
}

function normalizeStage(value: unknown): ExperienceMethodStage | undefined {
  if (!isRecord(value) || !hasExactKeys(value, ["action", "effect", "status", "dispatched", "verified"])
    || typeof value.action !== "string" || value.effect !== "read" || value.status !== "executed"
    || value.dispatched !== true || value.verified !== true) return undefined;
  const action = genericAction(value.action);
  if (action === undefined) return undefined;
  return {
    action,
    effect: "read_only",
    requiresReview: true,
  };
}

function normalizeScopeAndIntent(value: Record<string, unknown>): { readonly scope: NormalizedScope; readonly intent: NormalizedIntent } | undefined {
  if (!hasExactKeys(value, ["version", "authorizationSubject", "backendId", "sourceId", "intent"], ["outcome", "stages", "revision", "evidenceRevision", "controlGeneration", "evidenceControlGeneration", "taskId", "sessionId", "limit"])
    || value.version !== EXPERIENCE_VERSION || !isRecord(value.intent)) return undefined;
  const authorizationSubject = normalizeIdentity(value.authorizationSubject);
  const backendId = normalizeIdentity(value.backendId);
  const sourceId = normalizeIdentity(value.sourceId);
  if (authorizationSubject === undefined || backendId === undefined || sourceId === undefined
    || !hasExactKeys(value.intent, ["family", "facets"]) || !Array.isArray(value.intent.facets)
    || value.intent.facets.length < 1 || value.intent.facets.length > MAX_INTENT_FACETS) return undefined;
  const family = normalizeToken(value.intent.family);
  const facets = value.intent.facets.map((facet) => normalizeToken(facet));
  if (family === undefined || facets.some((facet) => facet === undefined)) return undefined;
  const safeFacets = [...new Set(facets as string[])].sort();
  if (safeFacets.length !== value.intent.facets.length) return undefined;
  return {
    scope: {
      authorizationSubjectHash: digest("authorization-subject", authorizationSubject),
      backendHash: digest("backend", backendId),
      sourceHash: digest("source", sourceId),
    },
    intent: {
      familyHash: digest("intent-family", family),
      facetHashes: safeFacets.map((facet) => digest("intent-facet", facet)),
    },
  };
}

function genericAction(value: string): ExperienceAction | undefined {
  const key = value.trim().toLowerCase().replace(/[\s_-]+/gu, "");
  if (key === "find" || key === "search" || key === "query" || key === "locate") return "find";
  if (key === "scroll" || key === "scrollintoview") return "scroll";
  if (key === "click" || key === "open" || key === "navigate" || key === "activate") return "open";
  if (key === "observe" || key === "read" || key === "readtext" || key === "gettext" || key === "readback" || key === "verify") return "read";
  return undefined;
}

function normalizeIdentity(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > IDENTITY_MAX_LENGTH || value !== value.trim() || FORBIDDEN_TEXT.test(value)) return undefined;
  return value;
}

function normalizeToken(value: unknown): string | undefined {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) return undefined;
  return value.toLowerCase();
}

function deriveRejectionReason(input: ExperienceRunInput): string {
  const value = input as unknown;
  if (!isRecord(value)) return "invalid_source";
  if (value.outcome !== "succeeded") return "run_not_successful";
  if (Array.isArray(value.stages) && value.stages.some((stage) => isRecord(stage) && stage.effect !== "read")) {
    return "unknown_write_cannot_be_reused";
  }
  if (Array.isArray(value.stages) && value.stages.some((stage) => isRecord(stage)
    && (stage.status !== "executed" || stage.dispatched !== true || stage.verified !== true))) return "missing_verified_evidence";
  return "invalid_or_untrusted_source";
}

function sameScope(entry: StoredExperienceMethod, scope: NormalizedScope): boolean {
  return entry.scope.authorizationSubjectHash === scope.authorizationSubjectHash
    && entry.scope.backendHash === scope.backendHash
    && entry.scope.sourceHash === scope.sourceHash;
}

function intentScore(left: StoredExperienceMethod["intent"], right: NormalizedIntent): number {
  const familyMatches = left.familyHash === right.familyHash;
  const leftFacets = new Set(left.facetHashes.filter((item) => !NON_DISCRIMINATING_FACETS.has(item)));
  const rightFacets = new Set(right.facetHashes.filter((item) => !NON_DISCRIMINATING_FACETS.has(item)));
  const overlap = [...leftFacets].filter((item) => rightFacets.has(item)).length;
  if (overlap === 0) return 0;
  const union = new Set([...leftFacets, ...rightFacets]).size;
  const jaccard = union === 0 ? 0 : overlap / union;
  return Math.min(1, 0.75 * jaccard + (familyMatches ? 0.25 : 0));
}

function isExpired(entry: StoredExperienceMethod, now: number): boolean {
  return entry.expiresAt !== undefined && entry.expiresAt <= now;
}

function toMethodInfo(entry: StoredExperienceMethod, now = Date.now()): ExperienceMethodInfo {
  return {
    id: entry.id,
    revision: entry.revision,
    status: entry.status === "active" && isExpired(entry, now) ? "expired" : entry.status,
    stages: cloneStages(entry.stages),
    evidenceCount: entry.evidenceCount,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
  };
}

function cloneStages(stages: readonly ExperienceMethodStage[]): ExperienceMethodStage[] {
  return stages.map((stage) => ({ action: stage.action, effect: stage.effect, requiresReview: true as const }));
}

function clampLimit(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, MAX_LIMIT) : 0;
}

function validateExpiry(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("expiresAt must be a non-negative timestamp");
  return value;
}

function revisionPair(current: unknown, evidence: unknown): current is number {
  return typeof current === "number" && Number.isSafeInteger(current) && current >= 0 && evidence === current;
}

function deleteOptionalExpiry(method: StoredExperienceMethod): void {
  delete (method as { expiresAt?: number }).expiresAt;
}

function digest(domain: string, value: string): string {
  return createHash("sha256").update(`lightspeaker-experience:v1:${domain}:${value}`, "utf8").digest("hex");
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => allowed.has(key));
}
