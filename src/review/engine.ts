import { newId, stableDigest } from "../shared/ids.js";
import type {
  ActionProposal,
  AllowedReview,
  ApprovalPermit,
  ApprovalRequiredReview,
  AuthorizationOutcome,
  BlockedReview,
  BusinessTarget,
  DecisionInput,
  DecisionOutcome,
  EffectClass,
  ObservedField,
  PrivateBinding,
  PublicConfirmation,
  PublicConsequence,
  PublicDifference,
  PublicField,
  ReviewInput,
  ReviewOutcome,
  ReviewReason,
  SurfaceEvidence,
} from "./contracts.js";

const effectRank: Readonly<Record<EffectClass, number>> = { read: 0, draft: 1, commit: 2, unknown: 3 };

interface PendingApproval {
  readonly input: ReviewInput;
  readonly binding: PrivateBinding;
  readonly confirmation: PublicConfirmation;
  consumed: boolean;
}

interface PermitState {
  readonly permit: ApprovalPermit;
  readonly binding: PrivateBinding;
  consumed: boolean;
  revoked: boolean;
}

function labelOf(field: ObservedField): string {
  return field.label?.trim() || field.key;
}

function publicValueOf(field: ObservedField): string {
  if (field.publicValue !== undefined) return field.publicValue;
  if (field.visibility === "private") return "[private value]";
  return displayValue(field.value);
}

function displayValue(value: unknown): string {
  if (value === undefined) return "[unknown]";
  if (value === null) return "none";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(displayValue).join(", ");
  return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${displayValue(item)}`).join(", ");
}

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, cloneValue(item)])) as T;
}

function cloneEvidence(evidence: SurfaceEvidence): SurfaceEvidence {
  return cloneValue(evidence);
}

function fieldMap(evidence: SurfaceEvidence): Map<string, ObservedField> {
  return new Map(evidence.fields.map((field) => [field.key, field]));
}

function businessProjection(evidence: SurfaceEvidence): unknown {
  return {
    kind: evidence.kind,
    surface: {
      sessionId: evidence.surface.sessionId,
      origin: evidence.surface.origin,
      path: evidence.surface.path,
    },
    target: {
      kind: evidence.target.kind,
      identity: evidence.target.identity,
      account: evidence.target.account,
      workspace: evidence.target.workspace,
      proof: evidence.target.proof,
    },
    fields: [...evidence.fields]
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((field) => ({ key: field.key, value: field.value, visibility: field.visibility, required: field.required, hidden: field.hidden })),
    control: {
      kind: evidence.control.kind,
      enabled: evidence.control.enabled,
      located: evidence.control.located,
    },
    facts: {
      observed: evidence.facts.observed,
      submitBoundary: evidence.facts.submitBoundary,
      automaticPersistence: evidence.facts.automaticPersistence,
      consequences: evidence.facts.consequences.map((consequence) => ({
        key: consequence.key ?? `${consequence.kind}\u0000${consequence.label}`,
        kind: consequence.kind,
        value: consequence.value,
        status: consequence.status,
        requiresSeparateDecision: consequence.requiresSeparateDecision,
      })),
    },
    completeness: evidence.completeness,
  };
}

export function evidenceFingerprint(evidence: SurfaceEvidence): string {
  return stableDigest(businessProjection(evidence));
}

export interface EvidenceDifference {
  readonly key: string;
  readonly kind: "added" | "removed" | "changed" | "unchanged";
  readonly before?: ObservedField;
  readonly after?: ObservedField;
}

export function diffEvidence(before: SurfaceEvidence | undefined, after: SurfaceEvidence): readonly EvidenceDifference[] {
  if (before === undefined) return [];
  const left = fieldMap(before), right = fieldMap(after);
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort((a, b) => a.localeCompare(b));
  return keys.map((key) => {
    const oldField = left.get(key), newField = right.get(key);
    if (oldField === undefined) return { key, kind: "added", after: newField };
    if (newField === undefined) return { key, kind: "removed", before: oldField };
    return stableDigest({ value: oldField.value, visibility: oldField.visibility, required: oldField.required, hidden: oldField.hidden }) ===
      stableDigest({ value: newField.value, visibility: newField.visibility, required: newField.required, hidden: newField.hidden })
      ? { key, kind: "unchanged", before: oldField, after: newField }
      : { key, kind: "changed", before: oldField, after: newField };
  });
}

/**
 * Return the effect that can be defended from the actual evidence. Model
 * labels are deliberately not accepted here. A possible or unknown write
 * boundary is treated as unknown until the adapter supplies stronger facts.
 */
export function observedEffect(evidence: SurfaceEvidence): EffectClass {
  const { facts, control } = evidence;
  if (facts.submitBoundary === "confirmed" || facts.automaticPersistence === "confirmed" || control.kind === "submit" || control.kind === "commit") return "commit";
  if (facts.submitBoundary === "possible" || facts.submitBoundary === "unknown" || facts.automaticPersistence === "possible" || facts.automaticPersistence === "unknown") return "unknown";
  if (facts.consequences.some((consequence) => consequence.status !== "confirmed" || consequence.kind !== "other")) {
    const hasRisk = facts.consequences.some((consequence) => consequence.kind !== "other");
    if (hasRisk) return "commit";
  }
  if (facts.observed === "commit") return "commit";
  if (facts.observed === "unknown") return "unknown";
  if (facts.observed === "draft" || control.kind === "draft") return "draft";
  if (facts.observed === "read" || control.kind === "read" || control.kind === "none") return "read";
  return "unknown";
}

function hasCommitProof(evidence: SurfaceEvidence): boolean {
  return evidence.facts.submitBoundary === "confirmed"
    || evidence.facts.automaticPersistence === "confirmed"
    || evidence.control.kind === "submit"
    || evidence.control.kind === "commit"
    || evidence.facts.consequences.some((consequence) => consequence.status === "confirmed" && consequence.kind !== "other");
}

function missingRequiredFields(evidence: SurfaceEvidence): readonly string[] {
  const fields = fieldMap(evidence);
  return [...new Set([
    ...evidence.completeness.missing,
    ...evidence.completeness.required.filter((key) => fields.get(key)?.value === undefined),
  ])];
}

function effectiveEffect(modelEffect: EffectClass, actual: EffectClass): EffectClass {
  if (actual === "unknown") return "unknown";
  // An explicit structural observation is enough to classify an operation;
  // the model's `unknown` claim must not block a proven commit or draft.
  if (modelEffect === "unknown") return actual;
  return effectRank[modelEffect] > effectRank[actual] ? modelEffect : actual;
}

function reason(code: ReviewReason["code"], detail: string, field?: string): ReviewReason {
  return { code, detail, ...(field === undefined ? {} : { field }) };
}

function uniqueReasons(reasons: readonly ReviewReason[]): readonly ReviewReason[] {
  const seen = new Set<string>();
  return reasons.filter((item) => {
    const key = `${item.code}\u0000${item.field ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function publicDifferences(before: SurfaceEvidence | undefined, after: SurfaceEvidence): readonly PublicDifference[] {
  return diffEvidence(before, after).map((difference) => ({
    key: difference.key,
    label: labelOf(difference.after ?? difference.before!),
    kind: difference.kind,
    ...(difference.before === undefined ? {} : { before: publicValueOf(difference.before) }),
    ...(difference.after === undefined ? {} : { after: publicValueOf(difference.after) }),
  }));
}

function publicConsequences(evidence: SurfaceEvidence): readonly PublicConsequence[] {
  return evidence.facts.consequences.map((consequence) => ({
    kind: consequence.kind,
    label: consequence.label,
    value: consequence.publicValue ?? displayValue(consequence.value),
    requiresSeparateDecision: consequence.requiresSeparateDecision === true,
  }));
}

function confirmationSpeech(action: ActionProposal, target: BusinessTarget, fields: readonly PublicField[], consequences: readonly PublicConsequence[]): { readonly text: string; readonly segments: readonly string[]; readonly complete: boolean } {
  const segments = [
    `Proposed ${action.requestedOperation} for ${target.displayName ?? target.kind}.`,
    ...fields.map((field) => `${field.label}: ${field.value}.`),
    ...consequences.map((item) => `Additional consequence ${item.label}: ${item.value}.`),
    "This approval covers one operation only.",
  ];
  return { text: segments.join(" "), segments, complete: true };
}

function allowed(effect: "read" | "draft", input: ReviewInput): AllowedReview {
  return { status: "allowed", effect, operationId: input.proposal.operationId, reasons: [] };
}

function incompleteOutcome(input: ReviewInput, effect: EffectClass, reasons: readonly ReviewReason[]): ReviewOutcome {
  return { status: "needs_evidence", effect, operationId: input.proposal.operationId, reasons: uniqueReasons(reasons) };
}

function blockedOutcome(input: ReviewInput, effect: EffectClass, reasons: readonly ReviewReason[]): BlockedReview {
  return { status: "blocked", effect, operationId: input.proposal.operationId, reasons: uniqueReasons(reasons) };
}

function targetDisplay(target: BusinessTarget): string {
  return target.displayName ?? target.kind;
}

function makeBinding(input: ReviewInput, approvalId: string): PrivateBinding {
  const bindingId = newId("binding");
  return {
    bindingId,
    approvalId,
    operationId: input.proposal.operationId,
    taskId: input.taskId,
    revision: input.revision,
    evidenceId: input.evidence.evidenceId,
    fingerprint: evidenceFingerprint(input.evidence),
    evidence: cloneEvidence(input.evidence),
  };
}

function makeConfirmation(input: ReviewInput, binding: PrivateBinding): PublicConfirmation {
  const fields = input.evidence.fields.map((field) => ({
    key: field.key,
    label: labelOf(field),
    value: publicValueOf(field),
    ...(input.previousEvidence === undefined ? {} : { changed: publicDifferences(input.previousEvidence, input.evidence).some((item) => item.key === field.key && item.kind === "changed") }),
  }));
  const consequences = publicConsequences(input.evidence);
  return {
    approvalId: binding.approvalId,
    operationId: input.proposal.operationId,
    taskId: input.taskId,
    revision: input.revision,
    action: input.proposal.requestedOperation,
    effect: "commit",
    target: { kind: input.evidence.target.kind, displayName: targetDisplay(input.evidence.target) },
    fields,
    differences: publicDifferences(input.previousEvidence, input.evidence),
    consequences,
    completeness: {
      complete: input.evidence.completeness.missing.length === 0 && input.evidence.completeness.uncertain.length === 0,
      missing: [...input.evidence.completeness.missing],
      uncertain: [...input.evidence.completeness.uncertain],
    },
    speech: confirmationSpeech(input.proposal, input.evidence.target, fields, consequences),
    privateBindingId: binding.bindingId,
  };
}

function clonePermit(permit: ApprovalPermit): ApprovalPermit {
  return Object.freeze({ ...permit });
}

export class ReviewEngine {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly revisions = new Map<string, number>();
  private readonly permits = new WeakMap<object, PermitState>();
  private readonly permitStates = new Set<PermitState>();

  /** Prepare one operation. A batch is split by the loop before this method. */
  prepare(input: ReviewInput): ReviewOutcome {
    const proposal = input.proposal;
    if (!input.taskId || !proposal.operationId || !proposal.actionId || !input.evidence.evidenceId) {
      return blockedOutcome(input, "unknown", [reason("invalid_request", "Task, action, operation and evidence identifiers are required.")]);
    }
    if (proposal.steps !== undefined && proposal.steps.length !== 1) return blockedOutcome(input, "unknown", [reason("not_one_item", "Review authorizes one operation at a time; split the batch into individually checked steps.")]);
    const previousRevision = this.revisions.get(input.taskId);
    if (previousRevision !== undefined && previousRevision !== input.revision) this.invalidateTask(input.taskId, input.revision);
    this.revisions.set(input.taskId, input.revision);
    // A new proposal for the same business operation supersedes any earlier
    // approval, including when the new evidence is incomplete and gets
    // rejected below.
    this.invalidateOperation(input.taskId, proposal.operationId);

    const actual = observedEffect(input.evidence);
    const effect = effectiveEffect(proposal.modelEffect, actual);
    if (input.scope.allowedTargetKinds !== undefined && !input.scope.allowedTargetKinds.includes(input.evidence.target.kind)) {
      return blockedOutcome(input, effect, [reason("out_of_scope", "The target kind is outside the current user scope.")]);
    }
    const reasons: ReviewReason[] = [];
    if (!input.evidence.source.direct || !input.evidence.source.authoritative) reasons.push(reason("unsupported_evidence", "The operation is not backed by direct authoritative interface evidence."));
    // Reads and non-persisting drafts may operate on the current live control;
    // a stable business record is mandatory only once a write can take effect.
    if (effect === "commit" && (input.evidence.target.proof === "unknown" || input.evidence.target.identity === undefined || input.evidence.target.identity.length === 0)) reasons.push(reason("target_unproven", "The business target is not uniquely proven by a stable record, account-record pair, or form instance."));
    for (const field of missingRequiredFields(input.evidence)) reasons.push(reason("missing_required_field", "A required field is missing from the current evidence.", field));
    for (const field of input.evidence.completeness.uncertain) reasons.push(reason("uncertain_field", "A required field is present but its value or effect is uncertain.", field));
    if (input.evidence.control.kind !== "none" && (!input.evidence.control.enabled || !input.evidence.control.located)) reasons.push(reason("control_not_ready", "The current operation boundary is not enabled and located."));
    if (input.evidence.facts.consequences.some((item) => item.requiresSeparateDecision === true)) reasons.push(reason("separate_decision", "An additional consequence needs its own confirmation item."));
    if (effect === "unknown") reasons.push(reason("unknown_effect", "The actual effect cannot be distinguished from a write boundary."));
    if (input.evidence.facts.submitBoundary === "possible" || input.evidence.facts.automaticPersistence === "possible") reasons.push(reason("possible_commit", "The page may submit or persist automatically; a stronger observation is required."));
    if (effect === "commit" && !hasCommitProof(input.evidence)) reasons.push(reason("control_not_ready", "The evidence does not prove the first point at which this operation can take effect."));

    if (effect === "read" || effect === "draft") {
      if (reasons.length > 0) return incompleteOutcome(input, effect, reasons);
      return allowed(effect, input);
    }
    if (effect !== "commit") return incompleteOutcome(input, effect, reasons);
    if (!input.scope.allowCommit) return blockedOutcome(input, effect, [reason("out_of_scope", "The current scope does not permit a business write.")]);
    if (reasons.length > 0) return incompleteOutcome(input, effect, reasons);
    if (actual !== "commit") return incompleteOutcome(input, effect, [reason("unknown_effect", "The model proposed a write, but the current interface evidence does not prove the write boundary.")]);
    const approvalId = newId("approval");
    const binding = makeBinding(input, approvalId);
    const confirmation = makeConfirmation(input, binding);
    const outcome: ApprovalRequiredReview = { status: "approval_required", effect: "commit", operationId: proposal.operationId, confirmation, privateBinding: binding };
    this.pending.set(approvalId, { input, binding, confirmation, consumed: false });
    return outcome;
  }

  decide(input: DecisionInput): DecisionOutcome {
    const pending = this.pending.get(input.approvalId);
    if (pending === undefined || pending.consumed) return { status: "blocked", operationId: input.operationId, reasons: [reason("approval_replayed", "This approval is no longer current.")] };
    if (pending.input.taskId !== input.taskId || pending.input.revision !== input.revision || pending.input.proposal.operationId !== input.operationId) {
      return { status: "blocked", operationId: input.operationId, reasons: [reason("stale_revision", "The decision does not reference the current task revision and operation.")] };
    }
    if (input.readback.approvalId !== input.approvalId || input.readback.revision !== input.revision || !input.readback.completed || !input.readback.playbackId) {
      return { status: "blocked", operationId: input.operationId, reasons: [reason("readback_incomplete", "The current confirmation was not completely read back."),] };
    }
    if (input.readback.channel === "voice" && input.readback.voiceEligible !== true) {
      return { status: "blocked", operationId: input.operationId, reasons: [reason("voice_not_eligible", "Voice approval is not eligible for this playback and speaker context.")] };
    }
    pending.consumed = true;
    this.pending.delete(input.approvalId);
    if (input.decision === "reject") return { status: "rejected", operationId: input.operationId };
    const permit = clonePermit({
      permitId: newId("permit"),
      approvalId: pending.binding.approvalId,
      operationId: pending.binding.operationId,
      taskId: pending.binding.taskId,
      revision: pending.binding.revision,
    });
    const state: PermitState = { permit, binding: pending.binding, consumed: false, revoked: false };
    this.permits.set(permit, state);
    this.permitStates.add(state);
    return { status: "approved", permit };
  }

  /**
   * Final pre-dispatch gate. It consumes the permit before returning success;
   * a lost/uncertain dispatch therefore cannot be retried through another UI
   * gesture. The verifier must be used to establish the business result.
   */
  authorize(permit: ApprovalPermit, currentRevision: number, currentEvidence: SurfaceEvidence): AuthorizationOutcome {
    const state = this.permits.get(permit as object);
    if (state === undefined || state.consumed || state.revoked) return { status: "blocked", operationId: permit.operationId, reasons: [reason("permit_consumed", "This approval permit has already been consumed or revoked.")] };
    if (state.permit.taskId !== permit.taskId || state.permit.operationId !== permit.operationId || state.permit.revision !== currentRevision) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: [reason("stale_revision", "The approval revision is no longer current.")] };
    }
    if (evidenceFingerprint(currentEvidence) !== state.binding.fingerprint) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: [reason("binding_changed", "The account, target, fields, options, or effect changed after approval.")] };
    }
    const actual = observedEffect(currentEvidence);
    if (actual !== "commit" || !hasCommitProof(currentEvidence) || !currentEvidence.source.direct || !currentEvidence.source.authoritative || missingRequiredFields(currentEvidence).length > 0 || currentEvidence.completeness.uncertain.length > 0 || currentEvidence.target.proof === "unknown" || currentEvidence.target.identity === undefined || currentEvidence.target.identity.length === 0) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: [reason("binding_changed", "The final evidence no longer proves the approved write boundary and values.")] };
    }
    state.consumed = true;
    return { status: "authorized", permit };
  }

  /** Revoke a decided permit when the Host step itself no longer matches. */
  revoke(permit: ApprovalPermit): void {
    const state = this.permits.get(permit as object);
    if (state !== undefined) state.revoked = true;
  }

  /** A correction or task replacement invalidates old approvals and permits. */
  invalidateTask(taskId: string, nextRevision?: number): void {
    if (nextRevision !== undefined) this.revisions.set(taskId, nextRevision);
    for (const pending of this.pending.values()) if (pending.input.taskId === taskId) pending.consumed = true;
    for (const state of this.permitStates) if (state.permit.taskId === taskId) state.revoked = true;
    for (const [approvalId, pending] of this.pending.entries()) if (pending.input.taskId === taskId) this.pending.delete(approvalId);
  }

  /** Invalidate every prior authorization for one business operation. */
  private invalidateOperation(taskId: string, operationId: string): void {
    for (const pending of this.pending.values()) {
      if (pending.input.taskId === taskId && pending.input.proposal.operationId === operationId) pending.consumed = true;
    }
    for (const state of this.permitStates) {
      if (state.permit.taskId === taskId && state.permit.operationId === operationId) state.revoked = true;
    }
    for (const [approvalId, pending] of this.pending.entries()) {
      if (pending.input.taskId === taskId && pending.input.proposal.operationId === operationId) this.pending.delete(approvalId);
    }
  }
}

