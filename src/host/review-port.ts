import { ReviewEngine } from "../review/engine.js";
import type { ActionProposal, ApprovalPermit, DecisionOutcome, ReviewInput, SurfaceEvidence } from "../review/contracts.js";
import { newId, stableDigest } from "../shared/ids.js";
import type { HostConfig } from "./config.js";
import type { AgentProposal, ReviewDecision, ReviewPort, ReviewContext, TaskView } from "./contracts.js";
import type { HostBrowserFacade } from "./browser-port.js";

export class BrowserReviewPort implements ReviewPort {
  private readonly engine = new ReviewEngine();
  private readonly pending = new Map<string, PendingReview>();
  private readonly permits = new Map<string, ApprovedReview>();
  private readonly rejected = new Set<string>();
  private readonly revisions = new Map<string, number>();

  public constructor(private readonly browser: HostBrowserFacade, private readonly config: HostConfig) {}

  public async evaluate(context: ReviewContext): Promise<ReviewDecision> {
    const step = firstStep(context.proposal);
    const operationId = operationIdOf(context.task, step);
    this.syncRevision(context.task.taskId, context.task.revision);
    if (step.action === "navigate" && step.effect === "read") return { kind: "allow", permit: undefined };
    const reviewKey = keyFor(context.task.taskId, context.task.revision, operationId);
    const accepted = this.permits.get(reviewKey);
    if (accepted !== undefined) {
      // The approval callback only records a decision.  Re-read the live
      // business fields at the actual dispatch boundary and consume the
      // one-shot permit only after Review's final binding check succeeds.
      this.permits.delete(reviewKey);
      if (accepted.stepFingerprint !== stableDigest(step)) {
        this.engine.revoke(accepted.permit);
        return { kind: "stop", reason: "APPROVED_STEP_CHANGED" };
      }
      let freshEvidence: SurfaceEvidence;
      try {
        freshEvidence = await this.browser.evidenceFor(accepted.step, context.task);
      } catch (error) {
        this.engine.revoke(accepted.permit);
        return { kind: "stop", reason: `FINAL_EVIDENCE_UNAVAILABLE:${safeError(error)}` };
      }
      const authorization = this.engine.authorize(accepted.permit, context.task.revision, freshEvidence);
      if (authorization.status === "authorized") return { kind: "allow", permit: authorization.permit };
      return { kind: "stop", reason: authorization.reasons.map((item) => item.detail).join(" ") };
    }
    if (this.rejected.has(reviewKey)) return { kind: "stop", reason: "USER_REJECTED_APPROVAL" };

    let evidence;
    try {
      evidence = await this.browser.evidenceFor(step, context.task);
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
      scope: { allowCommit: this.config.allowCommit },
    };
    const outcome = this.engine.prepare(input);
    if (outcome.status === "allowed") return { kind: "allow", permit: undefined };
    if (outcome.status === "approval_required") {
      this.pending.set(outcome.confirmation.approvalId, { taskId: context.task.taskId, operationId, revision: context.task.revision, step, stepFingerprint: stableDigest(step) });
      return {
        kind: "approval",
        approval: {
          approvalId: outcome.confirmation.approvalId,
          operationId,
          summary: outcome.confirmation.speech.text,
        },
      };
    }
    if (outcome.status === "needs_evidence") return { kind: "observe", reason: outcome.reasons.map((item) => item.detail).join(" ") };
    return { kind: "stop", reason: outcome.reasons.map((item) => item.detail).join(" ") };
  }

  public async decide(input: { task: TaskView; approvalId: string; decision: "approve" | "reject" }): Promise<{ accepted: boolean; permit?: unknown; reason?: string }> {
    const pending = this.pending.get(input.approvalId);
    if (!pending || pending.taskId !== input.task.taskId || pending.revision !== input.task.revision) return { accepted: false, reason: "APPROVAL_NOT_CURRENT" };
    const result: DecisionOutcome = this.engine.decide({
      taskId: input.task.taskId,
      operationId: pending.operationId,
      approvalId: input.approvalId,
      revision: input.task.revision,
      decision: input.decision,
      readback: { approvalId: input.approvalId, revision: input.task.revision, playbackId: "button", completed: true, channel: "button" },
    });
    this.pending.delete(input.approvalId);
    if (result.status === "approved") {
      this.permits.set(keyFor(pending.taskId, pending.revision, pending.operationId), { ...pending, permit: result.permit });
      // Do not expose an un-rechecked permit to the caller.  evaluate() owns
      // the only path that can hand the authorized permit to Execution.
      return { accepted: true };
    }
    if (result.status === "rejected") {
      this.rejected.add(keyFor(pending.taskId, pending.revision, pending.operationId));
      return { accepted: true };
    }
    return { accepted: false, reason: result.reasons.map((item) => item.detail).join(" ") };
  }

  private syncRevision(taskId: string, revision: number): void {
    const previous = this.revisions.get(taskId);
    if (previous !== undefined && previous !== revision) {
      this.engine.invalidateTask(taskId, revision);
      for (const [approvalId, pending] of this.pending) if (pending.taskId === taskId) this.pending.delete(approvalId);
      for (const [key, permit] of this.permits) if (permit.taskId === taskId) this.permits.delete(key);
      for (const key of this.rejected) if (key.startsWith(`${taskId}\u0000`)) this.rejected.delete(key);
    }
    this.revisions.set(taskId, revision);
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
  readonly step: RawStep;
  readonly stepFingerprint: string;
}

interface ApprovedReview extends PendingReview {
  readonly permit: ApprovalPermit;
}

function keyFor(taskId: string, revision: number, operationId: string): string {
  return `${taskId}\u0000${revision}\u0000${operationId}`;
}

function firstStep(proposal: Extract<AgentProposal, { kind: "act" }>): RawStep {
  const steps = (proposal.action as { steps?: readonly RawStep[] }).steps;
  if (!Array.isArray(steps) || steps.length === 0) throw new Error("ACT_STEPS_EMPTY");
  return steps[0];
}

function operationIdOf(task: TaskView, step: RawStep): string {
  return typeof step.operationId === "string" && step.operationId ? step.operationId : `${task.taskId}:${String(step.id ?? "step")}`;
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

