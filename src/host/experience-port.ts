import type { TaskView } from "./contracts.js";
import type { ExperienceHint } from "../shared/experience.js";

/** Durable learning scope. Values must come from an explicitly selected local
 * profile/environment, never from model text or a transient browser target. */
export interface ExperienceScopeKey {
  readonly authorizationSubject: string;
  readonly backendId: string;
  readonly sourceId: string;
}

/** Redacted, action-level evidence collected by Host after real execution. */
export interface ExperienceStageEvidence {
  readonly action: string;
  readonly effect: string;
  readonly status: string;
  readonly dispatched: boolean;
  readonly verified: boolean;
}

export type ExperienceRecordStatus = "stored" | "updated" | "rejected" | "blocked" | "skipped";

export interface ExperienceRecordResult {
  readonly status: ExperienceRecordStatus;
  readonly reason?: string;
}

/**
 * Host-side boundary for the optional long-term experience adapter.
 *
 * The adapter is opt-in (`enabled === true`) and owns its durable storage,
 * subject/environment isolation, redaction, audit trail, and disable switch.
 * Host only decides when a task is eligible and which paired subject owns it;
 * it never interprets a hint as evidence or permission.
 */
export interface ExperiencePort {
  /** Must be explicitly true. An absent or false value keeps the feature off. */
  readonly enabled?: boolean;
  /** Monotonic lifecycle generation; changes invalidate in-flight hints. */
  readonly generation?: number;

  /** Re-checks the live authority before a hint or learn crosses the boundary. */
  validateTask?(input: { readonly taskId: string; readonly pairingId: string; readonly task: TaskView; readonly scope: ExperienceScopeKey }): Promise<boolean> | boolean;

  /**
   * Resolve the persistent profile/environment/source scope for this pairing.
   * A production adapter should return undefined when the user has not
   * explicitly selected an allowed profile; Host then keeps experience off for
   * this task. Pairing ids alone are intentionally not durable across restart.
   */
  resolveScope?(input: { readonly taskId: string; readonly pairingId: string; readonly task: TaskView }): Promise<ExperienceScopeKey | undefined> | ExperienceScopeKey | undefined;

  /** Bind a newly created task to the current private pairing. */
  bindTask?(input: { readonly taskId: string; readonly subjectKey: string; readonly pairingId?: string; readonly scope?: ExperienceScopeKey }): Promise<void> | void;

  /**
   * Return a bounded, already-redacted method hint for the current new-task
   * context. Implementations must enforce the same subject and environment.
   */
  hintsForTask?(input: { readonly task: TaskView; readonly signal: AbortSignal; readonly pairingId?: string; readonly scope?: ExperienceScopeKey }): Promise<readonly ExperienceHint[]>;

  /**
   * Persist one successful read-only task. The adapter must summarize only
   * useful intent, successful action/terminal state, and public source data.
   */
  recordSuccess?(input: { readonly task: TaskView; readonly sourceOrigin?: string; readonly pairingId?: string; readonly scope?: ExperienceScopeKey; readonly stages?: readonly ExperienceStageEvidence[]; readonly generation?: number }): Promise<ExperienceRecordResult | void> | ExperienceRecordResult | void;

  close?(): Promise<void> | void;
}
