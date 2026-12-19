import type { AgentProposal, ExecutionResult, TaskPort, TaskView, VerifierPort } from "./contracts.js";
import type { TaskRecoveryOperation, TaskRecoverySnapshot } from "../task/types.js";
import { setTimeout as delay } from "node:timers/promises";

export interface RecoveryOutcome {
  readonly taskId: string;
  readonly operationId: string;
  readonly status: "verified" | "waiting_verification";
  readonly reason?: string;
}

export interface VerificationRecheckHandle {
  readonly done: Promise<RecoveryOutcome>;
  cancel(): void;
}

/**
 * Schedule a small, cancellable independent-result recheck after a first
 * transient partial result. This never receives an ExecutionPort and can only
 * call the verifier/Task persistence path.
 */
export function scheduleVerificationRecheck(input: {
  readonly taskId: string;
  readonly operationId: string;
  readonly revision?: number;
  readonly controlGeneration?: number;
  readonly task: TaskPort;
  readonly verifier: VerifierPort;
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly onUpdate?: (view: TaskView) => Promise<void> | void;
}): VerificationRecheckHandle {
  const controller = new AbortController();
  const done = runVerificationRecheck(input, controller.signal);
  return { done, cancel: () => controller.abort() };
}

export function shouldScheduleVerification(verification: Awaited<ReturnType<VerifierPort["verify"]>>): boolean {
  if (verification.status !== "partial" && verification.status !== "unconfirmed") return false;
  const result = verification.result && typeof verification.result === "object" ? verification.result as Record<string, unknown> : {};
  if (result.status === "verified") return false;
  if (result.status === "mismatch" && !isTransientMailboxAbsence(result)) return false;
  const missing = verification.missing ?? [];
  return !missing.some((item) => /MAILBOX_(?:RECOVERY_UNAVAILABLE|EXPECTATION_REQUIRED|BASELINE|ACCOUNT_NOT_CONFIGURED|HOST_MUST|UIDVALIDITY)|(?:wrong recipient|duplicate|forbidden|mismatch)/iu.test(item));
}

/**
 * The mailbox adapter represents a not-yet-indexed message as a mismatch
 * consequence because there is no matching message to compare. Only retry
 * when every ordinary field is still absent; a concrete field mismatch or an
 * integrity-only result with otherwise complete fields is final evidence.
 */
function isTransientMailboxAbsence(result: Record<string, unknown>): boolean {
  const items = result.items;
  if (!Array.isArray(items) || items.length === 0) return false;
  let integrityMismatch = false;
  let ordinaryItemCount = 0;
  for (const value of items) {
    if (!value || typeof value !== "object") return false;
    const item = value as Record<string, unknown>;
    const key = item.key;
    const status = item.status;
    if (key === "unexpected-consequence:mailbox-delivery-integrity") {
      if (status !== "mismatch") return false;
      integrityMismatch = true;
      continue;
    }
    ordinaryItemCount += 1;
    if (status !== "missing" && status !== "uncertain") return false;
  }
  return integrityMismatch && ordinaryItemCount > 0;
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
  const proposal = recoveryProposal(current, operation.operationId);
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

async function runVerificationRecheck(input: {
  readonly taskId: string;
  readonly operationId: string;
  readonly revision?: number;
  readonly controlGeneration?: number;
  readonly task: TaskPort;
  readonly verifier: VerifierPort;
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly onUpdate?: (view: TaskView) => Promise<void> | void;
}, signal: AbortSignal): Promise<RecoveryOutcome> {
  const attempts = Math.max(1, Math.min(input.attempts ?? 2, 3));
  const delayMs = Math.max(100, Math.min(input.delayMs ?? 1_000, 5_000));
  let lastReason = "VERIFICATION_RECHECK_UNCONFIRMED";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await delay(delayMs, { signal });
    } catch {
      return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: "VERIFICATION_RECHECK_CANCELLED" };
    }
    if (signal.aborted) return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: "VERIFICATION_RECHECK_CANCELLED" };
    const task = await input.task.view(input.taskId);
    if (task === undefined) return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: "RECOVERY_TASK_UNAVAILABLE" };
    // Verification is a read-only reconciliation of the persisted operation;
    // a later user revision must not silently discard the old write's result.
    // The proposal below is rebuilt against the current task only so Review /
    // Execution cannot treat this recheck as a dispatch for the old revision.
    if (["completed", "succeeded", "failed", "cancelled", "canceled"].includes(task.status.toLowerCase())) return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: "RECOVERY_TASK_TERMINAL" };
    const proposal = recoveryProposal(task, input.operationId);
    let verification: Awaited<ReturnType<VerifierPort["verify"]>>;
    try {
      verification = await input.verifier.verify({
        task,
        proposal,
        execution: { status: "uncertain", reason: "HOST_ASYNC_VERIFICATION_RECHECK" },
      });
    } catch (error) {
      verification = { status: "unconfirmed", missing: [`VERIFICATION_RECHECK_FAILED:${safeError(error)}`] };
    }
    const persisted = await persistVerification(input.task, { taskId: input.taskId, operationId: input.operationId }, proposal, verification);
    if (!persisted.ok) return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: persisted.reason };
    const updated = await input.task.view(input.taskId);
    if (updated !== undefined) await input.onUpdate?.(updated);
    if (verification.status === "confirmed") return { taskId: input.taskId, operationId: input.operationId, status: "verified" };
    lastReason = verification.missing?.join(" ") || "VERIFICATION_RECHECK_UNCONFIRMED";
    if (!shouldScheduleVerification(verification)) return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: lastReason };
  }
  return { taskId: input.taskId, operationId: input.operationId, status: "waiting_verification", reason: lastReason };
}

async function persistVerification(
  taskPort: TaskPort,
  operation: { readonly taskId: string; readonly operationId: string },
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

function recoveryProposal(task: TaskView, operationId: string): Extract<AgentProposal, { kind: "act" }> {
  return {
    kind: "act",
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: {
      steps: [{
        id: operationId,
        operationId,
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
