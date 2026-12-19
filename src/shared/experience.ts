/**
 * A deliberately small, model-safe description of a previously useful
 * read-only method.  It is advisory context only: it carries no answer,
 * input value, control reference, approval, receipt, or dispatch right.
 */
export interface ExperienceHint {
  readonly intent: string;
  readonly method: string;
  /** Public origin only; paths, query strings, and credentials are excluded. */
  readonly sourceOrigin?: string;
}
