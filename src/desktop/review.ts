import { ReviewEngine } from "../review/engine.js";
import type { ActionProposal, ApprovalPermit, ReviewInput, SurfaceEvidence } from "../review/contracts.js";
import type { ActProposal, ActStepProposal } from "../provider/contracts.js";
import type { HostConfig } from "../host/config.js";
import type { DecisionReadback, AgentProposal, ReviewContext, ReviewDecision, ReviewPort, TaskView } from "../host/contracts.js";
import { DesktopHostFacade } from "./facade.js";
import type { ConfirmationImage } from "./screenshot-crop.js";
import { stableDigest } from "../shared/ids.js";

interface PendingReview {
  readonly taskId: string;
  readonly operationId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly observationId: string;
  readonly step: ActStepProposal;
  readonly stepFingerprint: string;
  readonly screenConfirmation?: boolean;
}

interface ApprovedReview extends PendingReview {
  readonly permit: ApprovalPermit;
}

/** Desktop Review uses the same ReviewEngine and approval protocol as Browser. */
export class DesktopReviewPort implements ReviewPort {
  private readonly engine = new ReviewEngine();
  private readonly pending = new Map<string, PendingReview>();
  private readonly permits = new Map<string, ApprovedReview>();
  private readonly rejected = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private readonly evidenceHistory = new Map<string, SurfaceEvidence>();

  public constructor(private readonly facade: DesktopHostFacade, private readonly config: HostConfig) {}

  public async evaluate(context: ReviewContext): Promise<ReviewDecision> {
    const step = firstStep(context.proposal);
    const operationId = operationIdOf(context.task, step);
    const capability = this.facade.capabilities().actions.find((item) => item.name === step.action);
    if (capability === undefined) return { kind: "stop", reason: `DESKTOP_ACTION_UNAVAILABLE:${step.action}` };
    this.syncTask(context.task.taskId, context.task.revision, context.task.controlGeneration);
    const key = reviewKey(context.task, operationId);
    const accepted = this.permits.get(key);
    if (accepted !== undefined) {
      if (!effectiveTaskScope(context.task, this.config).allowCommit) {
        this.permits.delete(key);
        this.engine.revoke(accepted.permit);
        return { kind: "stop", effect: "commit", reason: "DESKTOP_TASK_WRITE_SCOPE_NOT_CURRENT" };
      }
      if (accepted.stepFingerprint !== stableDigest(step)) {
        this.permits.delete(key);
        this.engine.revoke(accepted.permit);
        return { kind: "stop", effect: "commit", reason: "DESKTOP_APPROVED_STEP_CHANGED" };
      }
      return { kind: "allow", effect: "commit", permit: accepted.permit };
    }
    if (this.rejected.has(key)) return { kind: "stop", reason: "DESKTOP_USER_REJECTED_APPROVAL" };

    let inspection;
    try {
      inspection = await this.facade.inspect(context.task, step, context.signal ?? new AbortController().signal);
    } catch (error) {
      return { kind: "stop", reason: `DESKTOP_EVIDENCE_UNAVAILABLE:${safeError(error)}` };
    }
    if (!inspection.live || inspection.evidence === undefined) return { kind: "observe", reason: inspection.reason ?? "DESKTOP_TARGET_NOT_LIVE" };
    if (!isSurfaceEvidence(inspection.evidence)) return { kind: "stop", reason: "DESKTOP_EVIDENCE_INVALID" };
    // Every desktop backend (CUA and E2B alike) must derive the final effect
    // from its live evidence. Backend identity is not a safety exception: a
    // screenshot-bound coordinate can still be a draft or an unknown write.
    const reviewEffect = effectFromEvidence(step, inspection.evidence);
    const proposal: ActionProposal = {
      actionId: String(step.id || "desktop-step"),
      operationId,
      description: `${step.action} on the current authorized desktop target`,
      // The adapter's live evidence is the source of the effect class. A
      // model label may request a higher-risk operation, but it cannot turn a
      // proven ordinary key/click/input action into an approval boundary; a
      // missing boundary remains unknown and therefore stops for evidence.
      modelEffect: reviewEffect,
      requestedOperation: requestedOperationForEffect(reviewEffect),
      steps: [String(step.id || "desktop-step")],
    };
    const input: ReviewInput = {
      taskId: context.task.taskId,
      revision: context.task.revision,
      proposal,
      evidence: inspection.evidence,
      scope: effectiveTaskScope(context.task, this.config),
      ...(this.evidenceHistory.has(historyKey(context.task.taskId, operationId)) ? { previousEvidence: this.evidenceHistory.get(historyKey(context.task.taskId, operationId)) } : {}),
    };
    this.evidenceHistory.set(historyKey(context.task.taskId, operationId), inspection.evidence);
    const outcome = this.engine.prepare(input);
    if (outcome.status === "allowed") return { kind: "allow", effect: outcome.effect, permit: undefined };
    if (outcome.status === "needs_evidence") return { kind: "observe", effect: outcome.effect, reason: outcome.reasons.map((item) => item.detail).join(" ") };
    if (outcome.status === "blocked") return { kind: "stop", effect: outcome.effect, reason: outcome.reasons.map((item) => item.detail).join(" ") };
    const canonicalStep = outcome.effect === "commit" && step.effect !== "commit" ? { ...step, effect: "commit" as const } : step;
    this.pending.set(outcome.confirmation.approvalId, {
      taskId: context.task.taskId,
      operationId,
      revision: context.task.revision,
      controlGeneration: context.task.controlGeneration,
      observationId: inspection.observationId,
      step: canonicalStep,
      stepFingerprint: stableDigest(canonicalStep),
      ...(inspection.evidence.userConfirmable === true ? { screenConfirmation: true } : {}),
    });
    const confirmation = inspection.evidence.userConfirmable === true
      ? { ...outcome.confirmation, screenImage: { available: true as const, label: "请求确认时的画面" } }
      : outcome.confirmation;
    return {
      kind: "approval",
      effect: "commit",
      approval: {
        approvalId: outcome.confirmation.approvalId,
        operationId,
        summary: outcome.confirmation.speech.text,
        confirmation,
      },
    };
  }

  /**
   * Resolve a confirmation image only while the exact pending Review binding
   * is still current. The facade resizes the already-bound observation; this
   * method never asks the desktop driver for another frame.
   */
  public async confirmationImage(
    input: { readonly taskId: string; readonly approvalId: string; readonly revision: number; readonly controlGeneration: number },
    signal?: AbortSignal,
  ): Promise<ConfirmationImage | undefined> {
    const pending = this.pending.get(input.approvalId);
    if (pending === undefined
      || pending.taskId !== input.taskId
      || pending.revision !== input.revision
      || pending.controlGeneration !== input.controlGeneration
      || pending.screenConfirmation !== true) return undefined;
    const image = await this.facade.confirmationImage({ taskId: input.taskId, revision: input.revision, controlGeneration: input.controlGeneration, observationId: pending.observationId }, signal);
    const stillPending = this.pending.get(input.approvalId);
    if (stillPending !== pending) return undefined;
    return image;
  }

  public async decide(input: { task: TaskView; approvalId: string; decision: "approve" | "reject"; channel?: "button" | "voice" | "text"; readback?: DecisionReadback }): Promise<{ accepted: boolean; permit?: unknown; reason?: string }> {
    const pending = this.pending.get(input.approvalId);
    if (pending === undefined || pending.taskId !== input.task.taskId || pending.revision !== input.task.revision || pending.controlGeneration !== input.task.controlGeneration) return { accepted: false, reason: "DESKTOP_APPROVAL_NOT_CURRENT" };
    if (!effectiveTaskScope(input.task, this.config).allowCommit) return { accepted: false, reason: "DESKTOP_TASK_WRITE_SCOPE_NOT_CURRENT" };
    if (pending.screenConfirmation === true && input.decision === "reject" && (input.channel === "button" || input.channel === "text" || input.channel === "voice" && input.readback?.voiceEligible === true)) {
      this.pending.delete(input.approvalId);
      this.rejected.add(reviewKey(input.task, pending.operationId));
      return { accepted: true };
    }
    if (pending.screenConfirmation === true && input.channel !== "button") return { accepted: false, reason: "DESKTOP_SCREEN_CONFIRM_BUTTON_REQUIRED" };
    if (input.channel === undefined || input.readback === undefined) return { accepted: false, reason: "DESKTOP_DECISION_READBACK_REQUIRED" };
    const result = this.engine.decide({
      taskId: input.task.taskId,
      operationId: pending.operationId,
      approvalId: input.approvalId,
      revision: input.task.revision,
      decision: input.decision,
      readback: {
        approvalId: input.approvalId,
        revision: input.task.revision,
        ...(input.readback.playbackId === undefined ? {} : { playbackId: input.readback.playbackId }),
        completed: input.readback.completed,
        channel: input.channel,
        ...(input.readback.voiceEligible === undefined ? {} : { voiceEligible: input.readback.voiceEligible }),
      },
    });
    if (result.status === "approved") {
      this.pending.delete(input.approvalId);
      this.permits.set(reviewKey(input.task, pending.operationId), { ...pending, permit: result.permit });
      return { accepted: true };
    }
    if (result.status === "rejected") {
      this.pending.delete(input.approvalId);
      this.rejected.add(reviewKey(input.task, pending.operationId));
      return { accepted: true };
    }
    return { accepted: false, reason: result.reasons.map((item) => item.detail).join(" ") };
  }

  /** Final, live evidence binding consumed immediately before driver input. */
  public async authorize(input: { task: TaskView; step: unknown; permit: unknown; evidence: unknown }): Promise<{ authorized: boolean; reason?: string }> {
    const step = asStep(input.step);
    if (step === undefined || !isApprovalPermit(input.permit) || !isSurfaceEvidence(input.evidence)) return { authorized: false, reason: "DESKTOP_FINAL_AUTHORIZATION_INPUT_INVALID" };
    this.syncTask(input.task.taskId, input.task.revision, input.task.controlGeneration);
    const operationId = operationIdOf(input.task, step);
    const key = reviewKey(input.task, operationId);
    const accepted = this.permits.get(key);
    if (accepted === undefined || accepted.permit !== input.permit) return { authorized: false, reason: "DESKTOP_APPROVAL_NOT_CURRENT" };
    if (accepted.stepFingerprint !== stableDigest(step)) {
      this.permits.delete(key);
      this.engine.revoke(accepted.permit);
      return { authorized: false, reason: "DESKTOP_APPROVED_STEP_CHANGED" };
    }
    const scope = effectiveTaskScope(input.task, this.config);
    if (!scope.allowCommit || (scope.allowedTargetKinds !== undefined && !scope.allowedTargetKinds.includes(input.evidence.target.kind))) {
      this.permits.delete(key);
      this.engine.revoke(accepted.permit);
      return { authorized: false, reason: "DESKTOP_TASK_WRITE_SCOPE_NOT_CURRENT" };
    }
    this.permits.delete(key);
    const authorization = this.engine.authorize(accepted.permit, input.task.revision, input.evidence);
    if (authorization.status === "authorized") return { authorized: true };
    return { authorized: false, reason: authorization.reasons.map((item) => item.detail).join(" ") };
  }

  private syncTask(taskId: string, revision: number, generation: number): void {
    const previousRevision = this.revisions.get(taskId);
    const previousGeneration = this.generations.get(taskId);
    if ((previousRevision !== undefined && previousRevision !== revision) || (previousGeneration !== undefined && previousGeneration !== generation)) {
      this.engine.invalidateTask(taskId, revision);
      for (const [approvalId, pending] of this.pending) if (pending.taskId === taskId) this.pending.delete(approvalId);
      for (const [key, permit] of this.permits) if (permit.taskId === taskId) this.permits.delete(key);
      for (const key of this.rejected) if (key.startsWith(`${taskId}\u0000`)) this.rejected.delete(key);
      for (const key of this.evidenceHistory.keys()) if (key.startsWith(`${taskId}\u0000`)) this.evidenceHistory.delete(key);
    }
    this.revisions.set(taskId, revision);
    this.generations.set(taskId, generation);
  }
}

function firstStep(proposal: Extract<AgentProposal, { kind: "act" }>): ActStepProposal {
  const steps = (proposal.action as ActProposal).steps;
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("DESKTOP_ACT_STEPS_EMPTY");
  return steps[0]!;
}

function asStep(value: unknown): ActStepProposal | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const step = value as Partial<ActStepProposal>;
  return typeof step.id === "string" && typeof step.action === "string" && !!step.arguments && typeof step.arguments === "object" && !!step.target && typeof step.target === "object" && (step.effect === "read" || step.effect === "draft" || step.effect === "commit" || step.effect === "unknown") ? step as ActStepProposal : undefined;
}

function operationIdOf(task: TaskView, step: ActStepProposal): string {
  const value = (step as ActStepProposal & { readonly operationId?: unknown }).operationId;
  return typeof value === "string" && value.trim() ? value.trim() : `${task.taskId}:${step.id}`;
}

function reviewKey(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration">, operationId: string): string {
  return `${task.taskId}\u0000${task.revision}\u0000${task.controlGeneration}\u0000${operationId}`;
}

function historyKey(taskId: string, operationId: string): string {
  return `${taskId}\u0000${operationId}`;
}

function effectOf(step: ActStepProposal): "read" | "draft" | "commit" | "unknown" {
  return step.effect;
}

function requestedOperation(step: ActStepProposal): ActionProposal["requestedOperation"] {
  if (step.effect === "read") return "read";
  if (step.effect === "draft") return "edit";
  if (step.effect === "commit") return "submit";
  return "other";
}

function effectFromEvidence(step: ActStepProposal, evidence: SurfaceEvidence): "read" | "draft" | "commit" | "unknown" {
  if (step.effect === "commit" && evidence.userConfirmable === true) return "commit";
  const actual = evidence.facts.submitBoundary === "confirmed" || evidence.facts.automaticPersistence === "confirmed" || evidence.control.kind === "submit" || evidence.control.kind === "commit"
    ? "commit" as const
    : evidence.facts.submitBoundary === "unknown" || evidence.facts.submitBoundary === "possible" || evidence.facts.automaticPersistence === "unknown" || evidence.facts.automaticPersistence === "possible" || evidence.facts.observed === "unknown"
      ? "unknown" as const
      : evidence.facts.observed === "draft" || evidence.control.kind === "draft"
        ? "draft" as const
        : evidence.facts.observed === "read" || evidence.control.kind === "read" || evidence.control.kind === "none"
          ? "read" as const
          : effectOf(step);
  // An explicit commit request is never downgraded merely because a generic
  // visual/native signal looks ordinary. It may proceed only when the same
  // live evidence proves the commit boundary and Review can create an actual
  // approval; otherwise Review keeps it at commit/unknown and asks for proof.
  if (step.effect === "commit" && actual !== "commit") return actual === "unknown" ? "unknown" : "commit";
  return actual;
}

function requestedOperationForEffect(effect: "read" | "draft" | "commit" | "unknown"): ActionProposal["requestedOperation"] {
  if (effect === "read") return "read";
  if (effect === "draft") return "edit";
  if (effect === "commit") return "submit";
  return "other";
}

function effectiveTaskScope(task: TaskView, config: HostConfig): { readonly allowCommit: boolean; readonly maxEffect: "read" | "draft" | "commit"; readonly allowedTargetKinds?: readonly string[] } {
  const scope = task.scope;
  const maxEffect = scope?.maxEffect ?? (scope?.allowCommit === true ? "commit" : "read");
  return {
    allowCommit: config.allowCommit && scope?.explicit !== false && (scope?.allowCommit === true || maxEffect === "commit") && maxEffect === "commit",
    maxEffect,
    ...(scope?.allowedTargetKinds === undefined ? {} : { allowedTargetKinds: [...scope.allowedTargetKinds] }),
  };
}

function isApprovalPermit(value: unknown): value is ApprovalPermit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const permit = value as Partial<ApprovalPermit>;
  return typeof permit.permitId === "string" && typeof permit.approvalId === "string" && typeof permit.operationId === "string" && typeof permit.taskId === "string" && typeof permit.revision === "number";
}

function isSurfaceEvidence(value: unknown): value is SurfaceEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const evidence = value as Partial<SurfaceEvidence>;
  return (evidence.kind === "email" || evidence.kind === "form" || evidence.kind === "generic")
    && typeof evidence.evidenceId === "string"
    && Array.isArray(evidence.fields)
    && evidence.target !== undefined
    && evidence.surface !== undefined
    && evidence.control !== undefined
    && evidence.facts !== undefined
    && evidence.completeness !== undefined
    && evidence.source !== undefined
    && typeof evidence.source.direct === "boolean"
    && typeof evidence.source.authoritative === "boolean";
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
