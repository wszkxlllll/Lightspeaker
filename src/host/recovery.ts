import type { AgentProposal, ExecutionResult, TaskPort, TaskView, VerifierPort } from "./contracts.js";
import type { TaskRecoveryOperation, TaskRecoverySnapshot } from "../task/types.js";

export interface RecoveryOutcome {
  readonly taskId: string;
  readonly operationId: string;
  readonly status: "verified" | "waiting_verification";
  readonly reason?: string;
}

/**
 * Reconcile durable write intents after a Host restart without opening a
 * browser or asking the model for a new action. The verifier's independent
 * adapter is the only external read performed here; an unresolved result is
 * deliberately persisted as waiting_verification so normal execution cannot
 * retry it.
 */
export async function recoverOutstandingVerifications(input: {
  readonly snapshot: TaskRecoverySnapshot | undefined;
  readonly task: TaskPort;
  readonly verifier: VerifierPort;
}): Promise<readonly RecoveryOutcome[]> {
  const operations = input.snapshot?.operations ?? [];
  const outcomes: RecoveryOutcome[] = [];
  for (const operation of operations) {
    outcomes.push(await recoverOne(operation, input.task, input.verifier));
  }
  return outcomes;
}

async function recoverOne(operation: TaskRecoveryOperation, taskPort: TaskPort, verifier: VerifierPort): Promise<RecoveryOutcome> {
  const task = await taskPort.view(operation.taskId);
  if (task === undefined) return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason: "RECOVERY_TASK_UNAVAILABLE" };
  if (["completed", "succeeded", "failed", "cancelled", "canceled"].includes(task.status.toLowerCase())) {
    return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason: "RECOVERY_TASK_TERMINAL" };
  }

  // A persisted intent crossed the last safe boundary. Normalize a missing
  // driver receipt to unknown before reading the external result. This is a
  // durable state transition only; it never invokes Execution or GUI input.
  if (operation.status === "intent_registered" || operation.status === "dispatched") {
    if (taskPort.recordReceipt === undefined) return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason: "RECOVERY_RECEIPT_PERSIST_UNAVAILABLE" };
    try {
      await taskPort.recordReceipt(operation.taskId, {
        result: {
          receipts: [{
            operationId: operation.operationId,
            status: "possibly-dispatched",
            reason: `HOST_RECOVERY_${operation.action.toUpperCase()}`,
          }],
        },
      });
    } catch (error) {
      return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason: `RECOVERY_RECEIPT_PERSIST_FAILED:${safeError(error)}` };
    }
  }

  const current = await taskPort.view(operation.taskId);
  if (current === undefined) return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason: "RECOVERY_TASK_UNAVAILABLE" };
  const proposal = recoveryProposal(current, operation);
  const execution: ExecutionResult = {
    status: "uncertain",
    reason: operation.action === "check_before_dispatch" ? "HOST_RECOVERY_CHECK_BEFORE_DISPATCH" : "HOST_RECOVERY_VERIFY_BEFORE_ANY_RETRY",
  };
  let verification: Awaited<ReturnType<VerifierPort["verify"]>>;
  try {
    verification = await verifier.verify({ task: current, proposal, execution });
  } catch (error) {
    verification = { status: "unconfirmed", missing: [`RECOVERY_VERIFIER_FAILED:${safeError(error)}`] };
  }

  const persisted = await persistVerification(taskPort, operation, proposal, verification);
  if (!persisted.ok) return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason: persisted.reason };
  if (verification.status === "confirmed") return { taskId: operation.taskId, operationId: operation.operationId, status: "verified" };
  const reason = verification.missing?.join(" ") || "RECOVERY_RESULT_UNCONFIRMED";
  try {
    await taskPort.recordFact?.(operation.taskId, {
      kind: "recovery.waiting_verification",
      source: "system",
      payload: { operationId: operation.operationId, reason },
    });
  } catch {
    // The operation verification record remains the durable source of truth;
    // a public fact is only an explanatory projection.
  }
  return { taskId: operation.taskId, operationId: operation.operationId, status: "waiting_verification", reason };
}

async function persistVerification(
  taskPort: TaskPort,
  operation: TaskRecoveryOperation,
  proposal: Extract<AgentProposal, { kind: "act" }>,
  verification: Awaited<ReturnType<VerifierPort["verify"]>>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (taskPort.recordVerification === undefined) return { ok: false, reason: "RECOVERY_VERIFICATION_PERSIST_UNAVAILABLE" };
  try {
    // Put the operation id at the public proposal boundary because the Task
    // adapter intentionally does not inspect private Review bindings during
    // restart recovery.
    await taskPort.recordVerification(operation.taskId, {
      proposal: { operationId: operation.operationId, taskId: proposal.taskId },
      verification: { operationId: operation.operationId, status: verification.status, ...(verification.result === undefined ? {} : { result: verification.result }), ...(verification.missing === undefined ? {} : { missing: verification.missing }) },
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `RECOVERY_VERIFICATION_PERSIST_FAILED:${safeError(error)}` };
  }
}

function recoveryProposal(task: TaskView, operation: TaskRecoveryOperation): Extract<AgentProposal, { kind: "act" }> {
  return {
    kind: "act",
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: {
      steps: [{
        id: operation.operationId,
        operationId: operation.operationId,
        action: "recover_business_result",
        effect: "commit",
        arguments: {},
        target: { reference: "recovery:independent-result" },
      }],
    },
  } as Extract<AgentProposal, { kind: "act" }>;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
