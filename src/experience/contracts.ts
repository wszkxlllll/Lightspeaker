/**
 * The experience boundary deliberately carries a redacted, typed summary of
 * one completed run.  It is not a second task/event protocol and has no
 * executable browser or model fields.
 */

export const EXPERIENCE_VERSION = 1 as const;

export const EXPERIENCE_ACTIONS = [
  "find",
  "scroll",
  "open",
  "read",
] as const;

export type ExperienceAction = typeof EXPERIENCE_ACTIONS[number];

/** Only a read observation can teach a reusable method in this version. */
export const EXPERIENCE_EFFECTS = ["read_only"] as const;
export type ExperienceEffect = typeof EXPERIENCE_EFFECTS[number];

export type ExperienceRunOutcome = "succeeded" | "failed" | "unknown";

/**
 * A normalized intent is intentionally a small vocabulary, not user text.
 * The Host/Agent adapter owns mapping a task to these safe tokens.
 */
export interface ExperienceIntent {
  readonly family: string;
  readonly facets: readonly string[];
}

/** Exact redacted fields emitted by Host's ExperienceStageEvidence boundary. */
export interface ExperienceStageEvidenceInput {
  readonly action: string;
  readonly effect: string;
  readonly status: string;
  readonly dispatched: boolean;
  readonly verified: boolean;
}

export interface ExperienceRunInput {
  readonly version: typeof EXPERIENCE_VERSION;
  readonly authorizationSubject: string;
  readonly backendId: string;
  readonly sourceId: string;
  readonly intent: ExperienceIntent;
  readonly outcome: ExperienceRunOutcome;
  readonly stages: readonly ExperienceStageEvidenceInput[];
  /** Current Task revision and the revision captured with the evidence. */
  readonly revision: number;
  readonly evidenceRevision: number;
  /** Current control generation and the generation captured with the evidence. */
  readonly controlGeneration: number;
  readonly evidenceControlGeneration: number;
  /** Accepted only to prove that run/session changes do not affect reuse. */
  readonly taskId?: string;
  readonly sessionId?: string;
}

export interface ExperienceQuery {
  readonly version: typeof EXPERIENCE_VERSION;
  readonly authorizationSubject: string;
  readonly backendId: string;
  readonly sourceId: string;
  readonly intent: ExperienceIntent;
  readonly limit?: number;
}

/** A persisted method stage contains no value, selector, coordinate, or input. */
export interface ExperienceMethodStage {
  readonly action: ExperienceAction;
  readonly effect: ExperienceEffect;
  readonly requiresReview: true;
}

export type ExperienceMethodStatus = "active" | "inactive";

/** Public management projection; scope and intent are not returned. */
export interface ExperienceMethodInfo {
  readonly id: string;
  readonly revision: number;
  readonly status: ExperienceMethodStatus | "expired";
  readonly stages: readonly ExperienceMethodStage[];
  readonly evidenceCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt?: number;
}

/** Returned to a later task on request.  It is guidance, never a replay plan. */
export interface ExperienceSuggestion {
  readonly methodId: string;
  readonly revision: number;
  readonly score: number;
  readonly stages: readonly ExperienceMethodStage[];
  readonly requiresReview: true;
  readonly autoReplayAllowed: false;
}

export type ExperienceLearnStatus = "stored" | "updated" | "rejected" | "blocked";

export interface ExperienceLearnResult {
  readonly status: ExperienceLearnStatus;
  readonly method?: ExperienceMethodInfo;
  readonly reason?: string;
}

export interface ExperienceClock {
  now(): number;
}

export const systemExperienceClock: ExperienceClock = Object.freeze({
  now: () => Date.now(),
});

/** Internal, redacted records written by the local store. */
export interface StoredExperienceMethod {
  readonly kind: "method";
  readonly id: string;
  readonly revision: number;
  readonly scope: {
    readonly authorizationSubjectHash: string;
    readonly backendHash: string;
    readonly sourceHash: string;
  };
  readonly intent: {
    readonly familyHash: string;
    readonly facetHashes: readonly string[];
  };
  readonly stages: readonly ExperienceMethodStage[];
  readonly status: ExperienceMethodStatus;
  readonly evidenceCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt?: number;
}

/** Content-free tombstones prevent a revoked method from being auto-recreated. */
export interface StoredExperienceTombstone {
  readonly kind: "tombstone";
  readonly id: string;
  readonly keyHash: string;
  readonly deletedAt: number;
}

export type StoredExperienceEntry = StoredExperienceMethod | StoredExperienceTombstone;

export interface ExperienceStoreSnapshot {
  readonly version: typeof EXPERIENCE_VERSION;
  /** Persisted feature gate; absent in older files means enabled. */
  readonly enabled?: boolean;
  readonly entries: readonly StoredExperienceEntry[];
}
