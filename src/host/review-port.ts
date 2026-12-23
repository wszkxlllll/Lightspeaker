import { ReviewEngine } from "../review/engine.js";
import type { ActionProposal, ApprovalPermit, DecisionOutcome, ReviewInput, SurfaceEvidence } from "../review/contracts.js";
import { newId, stableDigest } from "../shared/ids.js";
import type { HostConfig } from "./config.js";
import type { AgentProposal, DecisionReadback, ReviewDecision, ReviewPort, ReviewContext, TaskView } from "./contracts.js";
import type { TaskScope } from "../task/types.js";
import type { HostBrowserFacade } from "./browser-port.js";

export class BrowserReviewPort implements ReviewPort {
  private readonly engine = new ReviewEngine();
  private readonly pending = new Map<string, PendingReview>();
  private readonly permits = new Map<string, ApprovedReview>();
  private readonly rejected = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  /** Last live evidence for this business operation, used only to describe observed changes. */
  private readonly evidenceHistory = new Map<string, SurfaceEvidence>();

  public constructor(private readonly browser: HostBrowserFacade, private readonly config: HostConfig) {}

  public async evaluate(context: ReviewContext): Promise<ReviewDecision> {
    const step = firstStep(context.proposal);
    const operationId = operationIdOf(context.task, step);
    this.syncTask(context.task.taskId, context.task.revision, context.task.controlGeneration);
    if (step.action === "navigate" && step.effect === "read") return { kind: "allow", effect: "read", permit: undefined };
    const scope = effectiveTaskScope(context.task, this.config);
    const reviewKey = keyFor(context.task.taskId, context.task.revision, context.task.controlGeneration, operationId);
    const accepted = this.permits.get(reviewKey);
    if (accepted !== undefined) {
      if (effectOf(step) === "commit" && !scope.allowCommit) {
        this.permits.delete(reviewKey);
        this.engine.revoke(accepted.permit);
        return { kind: "stop", effect: "commit", reason: "TASK_WRITE_SCOPE_NOT_CURRENT" };
      }
      // The approval callback only records a decision. Execution owns the
      // final gate; it will call authorize() after its own live re-read.
      if (accepted.stepFingerprint !== stableDigest(step)) {
        this.engine.revoke(accepted.permit);
        this.permits.delete(reviewKey);
        return { kind: "stop", effect: "commit", reason: "APPROVED_STEP_CHANGED" };
      }
      return { kind: "allow", effect: "commit", permit: accepted.permit };
    }
    if (this.rejected.has(reviewKey)) return { kind: "stop", reason: "USER_REJECTED_APPROVAL" };

    let evidence;
    try {
      evidence = await this.browser.evidenceFor(step, context.task, context.signal);
    } catch (error) {
      return { kind: "stop", reason: `EVIDENCE_UNAVAILABLE:${safeError(error)}` };
    }
    const proposal: ActionProposal = {
      actionId: String(step.id ?? newId("action")),
      operationId,
      description: `${step.action} on the current observed control`,
      modelEffect: effectOf(step),
      requestedOperation: requestedOperation(step),
      steps: [String(step.id ?? "step")],
    };
    const input: ReviewInput = {
      taskId: context.task.taskId,
      revision: context.task.revision,
      proposal,
      evidence,
      scope,
      ...(this.evidenceHistory.has(historyKey(context.task.taskId, operationId))
        ? { previousEvidence: this.evidenceHistory.get(historyKey(context.task.taskId, operationId)) }
        : {}),
    };
    this.evidenceHistory.set(historyKey(context.task.taskId, operationId), evidence);
    const outcome = this.engine.prepare(input);
    if (outcome.status === "allowed") return { kind: "allow", effect: outcome.effect, permit: undefined };
    if (outcome.status === "approval_required") {
      const canonicalStep = outcome.effect === "commit" && step.effect !== "commit" ? { ...step, effect: "commit" as const } : step;
      this.pending.set(outcome.confirmation.approvalId, { taskId: context.task.taskId, operationId, revision: context.task.revision, controlGeneration: context.task.controlGeneration, step: canonicalStep, stepFingerprint: stableDigest(canonicalStep) });
      return {
        kind: "approval",
        effect: "commit",
        approval: {
          approvalId: outcome.confirmation.approvalId,
          operationId,
          summary: outcome.confirmation.speech.text,
          confirmation: outcome.confirmation,
        },
      };
    }
    if (outcome.status === "needs_evidence") return { kind: "observe", effect: outcome.effect, reason: outcome.reasons.map((item) => item.detail).join(" ") };
    return { kind: "stop", effect: outcome.effect, reason: outcome.reasons.map((item) => item.detail).join(" ") };
  }

  public async decide(input: { task: TaskView; approvalId: string; decision: "approve" | "reject"; channel?: "button" | "voice" | "text"; readback?: DecisionReadback }): Promise<{ accepted: boolean; permit?: unknown; reason?: string }> {
    const pending = this.pending.get(input.approvalId);
    if (!pending || pending.taskId !== input.task.taskId || pending.revision !== input.task.revision || pending.controlGeneration !== input.task.controlGeneration) return { accepted: false, reason: "APPROVAL_NOT_CURRENT" };
    if (!effectiveTaskScope(input.task, this.config).allowCommit) return { accepted: false, reason: "TASK_WRITE_SCOPE_NOT_CURRENT" };
    if (input.channel === undefined || input.readback === undefined) return { accepted: false, reason: "DECISION_READBACK_REQUIRED" };
    const result: DecisionOutcome = this.engine.decide({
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
      this.permits.set(keyFor(pending.taskId, pending.revision, pending.controlGeneration, pending.operationId), { ...pending, permit: result.permit });
      // Do not expose an un-rechecked permit to the caller.  evaluate() owns
      // the only path that can hand the authorized permit to Execution.
      return { accepted: true };
    }
    if (result.status === "rejected") {
      this.pending.delete(input.approvalId);
      this.rejected.add(keyFor(pending.taskId, pending.revision, pending.controlGeneration, pending.operationId));
      return { accepted: true };
    }
    return { accepted: false, reason: result.reasons.map((item) => item.detail).join(" ") };
  }

  /** Final hook consumed by BrowserExecutionPort's pre-dispatch gate. */
  public async authorize(input: { task: TaskView; step: unknown; permit: unknown; evidence: unknown }): Promise<{ authorized: boolean; reason?: string }> {
    const step = asStep(input.step);
    if (step === undefined || !isApprovalPermit(input.permit) || !isSurfaceEvidence(input.evidence)) return { authorized: false, reason: "REVIEW_FINAL_AUTHORIZATION_INPUT_INVALID" };
    this.syncTask(input.task.taskId, input.task.revision, input.task.controlGeneration);
    const operationId = operationIdOf(input.task, step);
    const reviewKey = keyFor(input.task.taskId, input.task.revision, input.task.controlGeneration, operationId);
    const accepted = this.permits.get(reviewKey);
    if (accepted === undefined || accepted.permit !== input.permit) return { authorized: false, reason: "APPROVAL_NOT_CURRENT" };
    const scope = effectiveTaskScope(input.task, this.config);
    if (!scope.allowCommit || (scope.allowedTargetKinds !== undefined && !scope.allowedTargetKinds.includes((input.evidence as SurfaceEvidence).target.kind))) {
      this.permits.delete(reviewKey);
      this.engine.revoke(accepted.permit);
      return { authorized: false, reason: "TASK_WRITE_SCOPE_NOT_CURRENT" };
    }
    if (accepted.stepFingerprint !== stableDigest(step)) {
      this.permits.delete(reviewKey);
      this.engine.revoke(accepted.permit);
      return { authorized: false, reason: "APPROVED_STEP_CHANGED" };
    }
    const authorization = this.engine.authorize(accepted.permit, input.task.revision, input.evidence);
    this.permits.delete(reviewKey);
    if (authorization.status === "authorized") return { authorized: true };
    return { authorized: false, reason: authorization.reasons.map((item) => item.detail).join(" ") };
  }

  private syncTask(taskId: string, revision: number, controlGeneration: number): void {
    const previous = this.revisions.get(taskId);
    const previousGeneration = this.generations.get(taskId);
    if ((previous !== undefined && previous !== revision) || (previousGeneration !== undefined && previousGeneration !== controlGeneration)) {
      this.engine.invalidateTask(taskId, revision);
      for (const [approvalId, pending] of this.pending) if (pending.taskId === taskId) this.pending.delete(approvalId);
      for (const [key, permit] of this.permits) if (permit.taskId === taskId) this.permits.delete(key);
      for (const key of this.rejected) if (key.startsWith(`${taskId}\u0000`)) this.rejected.delete(key);
      for (const key of this.evidenceHistory.keys()) if (key.startsWith(`${taskId}\u0000`)) this.evidenceHistory.delete(key);
    }
    this.revisions.set(taskId, revision);
    this.generations.set(taskId, controlGeneration);
  }
}

interface RawStep {
  readonly id?: unknown;
  readonly action?: unknown;
  readonly effect?: unknown;
  readonly operationId?: unknown;
  readonly arguments?: unknown;
  readonly target?: unknown;
}

interface PendingReview {
  readonly taskId: string;
  readonly operationId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly step: RawStep;
  readonly stepFingerprint: string;
}

interface ApprovedReview extends PendingReview {
  readonly permit: ApprovalPermit;
}

function keyFor(taskId: string, revision: number, controlGeneration: number, operationId: string): string {
  return `${taskId}\u0000${revision}\u0000${controlGeneration}\u0000${operationId}`;
}

function historyKey(taskId: string, operationId: string): string {
  return `${taskId}\u0000${operationId}`;
}

function firstStep(proposal: Extract<AgentProposal, { kind: "act" }>): RawStep {
  const steps = (proposal.action as { steps?: readonly RawStep[] }).steps;
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("ACT_STEPS_EMPTY");
  return steps[0];
}

function operationIdOf(task: TaskView, step: RawStep): string {
  return typeof step.operationId === "string" && step.operationId ? step.operationId : `${task.taskId}:${String(step.id ?? "step")}`;
}

function effectiveTaskScope(task: TaskView, config: HostConfig): { readonly allowCommit: boolean; readonly maxEffect: "read" | "draft" | "commit"; readonly allowedTargetKinds?: readonly string[] } {
  const taskScope: TaskScope | undefined = task.scope;
  const hasExplicitScope = taskScope !== undefined && taskScope.explicit !== false;
  const maxEffect = taskScope?.maxEffect ?? (taskScope?.allowCommit === true ? "commit" : "read");
  return {
    allowCommit: config.allowCommit && hasExplicitScope && (taskScope?.allowCommit === true || maxEffect === "commit") && maxEffect === "commit",
    maxEffect,
    ...(taskScope?.allowedTargetKinds === undefined ? {} : { allowedTargetKinds: [...taskScope.allowedTargetKinds] }),
  };
}

function effectOf(step: RawStep): "read" | "draft" | "commit" | "unknown" {
  return step.effect === "read" || step.effect === "draft" || step.effect === "commit" || step.effect === "unknown" ? step.effect : "unknown";
}

function requestedOperation(step: RawStep): ActionProposal["requestedOperation"] {
  if (step.effect === "read") return "read";
  if (step.effect === "draft") return "edit";
  if (step.effect === "commit") return "submit";
  return "other";
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asStep(value: unknown): RawStep | undefined {
  if (!value || typeof value !== "object") return undefined;
  const step = value as RawStep;
  return typeof step.action === "string" && typeof step.effect === "string" ? step : undefined;
}

function isApprovalPermit(value: unknown): value is ApprovalPermit {
  if (!value || typeof value !== "object") return false;
  const permit = value as Partial<ApprovalPermit>;
  return typeof permit.permitId === "string" && typeof permit.approvalId === "string" && typeof permit.operationId === "string" && typeof permit.taskId === "string" && typeof permit.revision === "number";
}

function isSurfaceEvidence(value: unknown): value is SurfaceEvidence {
  if (!value || typeof value !== "object") return false;
  const evidence = value as Partial<SurfaceEvidence>;
  return typeof evidence.evidenceId === "string"
    && (evidence.kind === "email" || evidence.kind === "form" || evidence.kind === "generic")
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

