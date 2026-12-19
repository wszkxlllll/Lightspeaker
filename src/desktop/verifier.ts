import type { ActProposal, ActStepProposal } from "../provider/contracts.js";
import type { AgentProposal, ExecutionResult, TaskView, VerifierPort } from "../host/contracts.js";
import { DesktopHostFacade } from "./facade.js";
import { desktopActionFromReceipt } from "./execution.js";
import type { DesktopActionResult } from "./contracts.js";

/**
 * Verifier remains a separate Host port.  It asks the same driver for actual
 * post-action state and never treats the driver's dispatch receipt alone as a
 * business success claim.
 */
export class DesktopVerifierPort implements VerifierPort {
  public constructor(private readonly facade: DesktopHostFacade) {}

  public async verify(input: {
    readonly task: TaskView;
    readonly proposal: Extract<AgentProposal, { kind: "act" }>;
    readonly execution: ExecutionResult;
  }): Promise<{ status: "confirmed" | "partial" | "unconfirmed"; result?: unknown; missing?: string[] }> {
    if (input.proposal.taskId !== input.task.taskId || input.proposal.revision !== input.task.revision || input.proposal.generation !== input.task.controlGeneration) {
      return { status: "unconfirmed", missing: ["desktop task revision or control generation is stale"] };
    }
    const steps = (input.proposal.action as ActProposal).steps;
    if (!Array.isArray(steps) || steps.length !== 1) return { status: "unconfirmed", missing: ["desktop verification requires one Host-bound step"] };
    const step = steps[0]!;
    const action = desktopActionFromReceipt(input.execution.receipt);
    if (action === undefined) {
      if (input.execution.status === "blocked" || input.execution.status === "not_started") return { status: "unconfirmed", missing: [input.execution.reason ?? "desktop action was not dispatched"] };
      return { status: "unconfirmed", missing: ["desktop action receipt is unavailable for post-action verification"] };
    }
    if (action.status === "not-dispatched" || action.status === "failed") return { status: "unconfirmed", result: { verified: false }, missing: [action.reason ?? "desktop action was not successfully dispatched"] };
    try {
      const verification = await this.facade.verify(input.task, step, action, new AbortController().signal);
      if (verification.status === "confirmed") return { status: "confirmed", result: verification.result ?? { verified: true, observationId: verification.observation?.observationId ?? action.observationId } };
      if (verification.status === "partial") return { status: "partial", result: verification.result ?? { verified: false }, missing: [...(verification.missing ?? []), ...(verification.reason ? [verification.reason] : [])] };
      return { status: "unconfirmed", result: verification.result ?? { verified: false }, missing: [...(verification.missing ?? []), ...(verification.reason ? [verification.reason] : [])] };
    } catch (error) {
      return { status: "unconfirmed", missing: [`desktop post-action verification failed: ${error instanceof Error ? error.message : String(error)}`] };
    }
  }
}
