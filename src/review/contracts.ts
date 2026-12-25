/**
 * Review owns the facts that are needed to decide whether one proposed
 * operation may cross a write boundary.  These types deliberately do not
 * mention a browser, a mail provider, a model SDK, or a phone implementation.
 */

export type ReviewValue = string | number | boolean | null | readonly ReviewValue[] | { readonly [key: string]: ReviewValue };

export type EffectClass = "read" | "draft" | "commit" | "unknown";

export type EvidenceSource = "dom" | "accessibility" | "application" | "network" | "mailbox" | "user";

export type ReviewStatus = "allowed" | "approval_required" | "needs_evidence" | "blocked";

export type ReviewReasonCode =
  | "invalid_request"
  | "not_one_item"
  | "out_of_scope"
  | "target_unproven"
  | "missing_required_field"
  | "uncertain_field"
  | "unknown_effect"
  | "possible_commit"
  | "separate_decision"
  | "control_not_ready"
  | "unsupported_evidence"
  | "stale_revision"
  | "approval_not_current"
  | "approval_replayed"
  | "readback_incomplete"
  | "voice_not_eligible"
  | "binding_changed"
  | "permit_consumed";

export interface ReviewReason {
  readonly code: ReviewReasonCode;
  readonly field?: string;
  /** This is a safe explanation. It must not contain a private field value. */
  readonly detail: string;
}

export interface ObservedField {
  readonly key: string;
  readonly label?: string;
  readonly value?: ReviewValue;
  /** A short, privacy-reviewed value used only in the public confirmation. */
  readonly publicValue?: string;
  /** The adapter shortened publicValue but retained the full private value. */
  readonly publicValueTruncated?: boolean;
  /** The adapter deliberately replaced the public value for privacy. */
  readonly publicValueRedacted?: boolean;
  readonly visibility: "public" | "private";
  readonly source: EvidenceSource;
  readonly required?: boolean;
  readonly hidden?: boolean;
  readonly stable?: boolean;
}

export type ConsequenceKind =
  | "external-disclosure"
  | "notification"
  | "attachment"
  | "auto-save"
  | "payment"
  | "permission"
  | "other";

export interface ConsequenceEvidence {
  /** Stable business consequence key; labels are for speech only. */
  readonly key?: string;
  readonly kind: ConsequenceKind;
  readonly label: string;
  readonly value?: ReviewValue;
  readonly publicValue?: string;
  readonly source: EvidenceSource;
  readonly status: "confirmed" | "possible" | "unknown";
  /** A follow-up prompt must not be silently included in another approval. */
  readonly requiresSeparateDecision?: boolean;
}

export interface ActionFacts {
  /** Derived from actual page/application evidence, never from a model label. */
  readonly observed: EffectClass;
  readonly submitBoundary: "absent" | "possible" | "confirmed" | "unknown";
  readonly automaticPersistence: "absent" | "possible" | "confirmed" | "unknown";
  readonly consequences: readonly ConsequenceEvidence[];
}

export interface SurfaceIdentity {
  readonly sessionId: string;
  /** Capture/page-generation metadata; never the business identity by itself. */
  readonly generation: string;
  readonly origin: string;
  readonly path?: string;
  /** A revision may change for an unrelated refresh; it is not a business fingerprint. */
  readonly revision?: string;
}

export interface BusinessTarget {
  readonly kind: string;
  readonly displayName?: string;
  /** The value is retained privately and is never required to be a UI label. */
  readonly identity?: string;
  readonly account?: string;
  readonly workspace?: string;
  /** Stable record, account+record, or this form instance; label-only is not proof. */
  readonly proof: "stable-record" | "account-record" | "form-instance" | "unknown";
}

export interface SurfaceEvidence {
  readonly kind: "email" | "form" | "generic";
  readonly evidenceId: string;
  readonly capturedAt: string;
  readonly surface: SurfaceIdentity;
  readonly target: BusinessTarget;
  readonly fields: readonly ObservedField[];
  readonly control: {
    readonly kind: "none" | "read" | "draft" | "submit" | "commit";
    readonly enabled: boolean;
    readonly located: boolean;
    /** The activation path is a fact, not a permission. Enter and click share the same gate. */
    readonly activation?: "click" | "keypress" | "programmatic" | "other";
  };
  readonly facts: ActionFacts;
  readonly completeness: {
    readonly required: readonly string[];
    readonly missing: readonly string[];
    readonly uncertain: readonly string[];
  };
  readonly source: {
    readonly kind: EvidenceSource;
    readonly direct: boolean;
    readonly authoritative: boolean;
  };
  /** The user can identify the current screen-bound action and approve one dispatch, but this is not business-result verification. */
  readonly userConfirmable?: boolean;
  /** Privacy-safe digest of the screen/focus frame used for a user confirmation. */
  readonly userConfirmationBinding?: string;
}

export interface ActionProposal {
  readonly actionId: string;
  readonly operationId: string;
  readonly description: string;
  readonly modelEffect: EffectClass;
  readonly requestedOperation: "read" | "edit" | "submit" | "send" | "save" | "delete" | "other";
  /** Batch planning is handled by the loop; Review authorizes one operation at a time. */
  readonly steps?: readonly string[];
}

export interface ReviewScope {
  readonly allowCommit: boolean;
  /** Maximum effect permitted by the current durable task scope. */
  readonly maxEffect?: EffectClass;
  readonly allowedTargetKinds?: readonly string[];
}

export interface ReviewInput {
  readonly taskId: string;
  readonly revision: number;
  readonly proposal: ActionProposal;
  readonly evidence: SurfaceEvidence;
  readonly previousEvidence?: SurfaceEvidence;
  readonly scope: ReviewScope;
}

export interface PublicField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly changed?: boolean;
  /** The value was intentionally replaced before it crossed the public boundary. */
  readonly redacted?: boolean;
  /** The public representation is shortened and therefore cannot be a complete readback. */
  readonly truncated?: boolean;
  /** Safe public text is split into these ordered segments when it is long. */
  readonly segments?: readonly string[];
}

export interface PublicDifference {
  readonly key: string;
  readonly label: string;
  readonly kind: "added" | "removed" | "changed" | "unchanged";
  readonly before?: string;
  readonly after?: string;
  readonly beforeRedacted?: boolean;
  readonly afterRedacted?: boolean;
  readonly beforeTruncated?: boolean;
  readonly afterTruncated?: boolean;
  readonly beforeSegments?: readonly string[];
  readonly afterSegments?: readonly string[];
}

export interface PublicConsequence {
  readonly kind: ConsequenceKind;
  readonly label: string;
  readonly value: string;
  readonly status: ConsequenceEvidence["status"];
  readonly requiresSeparateDecision: boolean;
  readonly redacted?: boolean;
  readonly truncated?: boolean;
  readonly segments?: readonly string[];
}

export interface PublicConfirmation {
  readonly approvalId: string;
  readonly operationId: string;
  readonly taskId: string;
  readonly revision: number;
  /** Chinese, public-only title derived from observed evidence. */
  readonly title: string;
  readonly action: string;
  readonly effect: "commit";
  readonly target: { readonly kind: string; readonly displayName: string };
  readonly fields: readonly PublicField[];
  readonly differences: readonly PublicDifference[];
  readonly consequences: readonly PublicConsequence[];
  readonly completeness: {
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly uncertain: readonly string[];
  };
  readonly speech: {
    readonly text: string;
    readonly segments: readonly string[];
    readonly complete: boolean;
  };
  /** Metadata only; the image is fetched through an authenticated ephemeral route. */
  readonly screenImage?: {
    readonly available: true;
    readonly label: string;
  };
  /** Opaque reference only; raw values and binding conditions remain Host-local. */
  readonly privateBindingId: string;
}

export interface PrivateBinding {
  readonly bindingId: string;
  readonly approvalId: string;
  readonly operationId: string;
  readonly taskId: string;
  readonly revision: number;
  readonly evidenceId: string;
  readonly fingerprint: string;
  readonly evidence: SurfaceEvidence;
}

export interface AllowedReview {
  readonly status: "allowed";
  readonly effect: "read" | "draft";
  readonly operationId: string;
  readonly reasons: readonly ReviewReason[];
}

export interface ApprovalRequiredReview {
  readonly status: "approval_required";
  readonly effect: "commit";
  readonly operationId: string;
  readonly confirmation: PublicConfirmation;
  /** Keep this value on the Host side; do not send it to a phone or model. */
  readonly privateBinding: PrivateBinding;
}

export interface NeedsEvidenceReview {
  readonly status: "needs_evidence";
  readonly effect: EffectClass;
  readonly operationId: string;
  readonly reasons: readonly ReviewReason[];
}

export interface BlockedReview {
  readonly status: "blocked";
  readonly effect: EffectClass;
  readonly operationId: string;
  readonly reasons: readonly ReviewReason[];
}

export type ReviewOutcome = AllowedReview | ApprovalRequiredReview | NeedsEvidenceReview | BlockedReview;

export interface ReadbackProof {
  readonly approvalId: string;
  readonly revision: number;
  /** A playback id is mandatory for voice, optional for explicit buttons/text. */
  readonly playbackId?: string;
  readonly completed: boolean;
  readonly channel: "button" | "voice" | "text";
  /** Voice adapter must set this only after its own speaker/echo checks. */
  readonly voiceEligible?: boolean;
}

export interface DecisionInput {
  readonly approvalId: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly revision: number;
  readonly decision: "approve" | "reject";
  readonly readback: ReadbackProof;
}

export interface ApprovalPermit {
  readonly permitId: string;
  readonly approvalId: string;
  readonly operationId: string;
  readonly taskId: string;
  readonly revision: number;
}

export type DecisionOutcome =
  | { readonly status: "approved"; readonly permit: ApprovalPermit }
  | { readonly status: "rejected"; readonly operationId: string }
  | { readonly status: "blocked"; readonly operationId: string; readonly reasons: readonly ReviewReason[] };

export type AuthorizationOutcome =
  | { readonly status: "authorized"; readonly permit: ApprovalPermit }
  | { readonly status: "blocked"; readonly operationId: string; readonly reasons: readonly ReviewReason[] };
