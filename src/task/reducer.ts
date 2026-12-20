import { asPairingId } from "../shared/ids.js";
import type { OperationId, PairingId, TaskId } from "../shared/ids.js";
import type { TaskEvent, TaskEventInput, TaskState } from "./types.js";
import { DEFAULT_TASK_SCOPE, TERMINAL_TASK_STATUSES, normalizeTaskScope, taskEffectAllowed } from "./types.js";

export class TaskTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskTransitionError";
  }
}

export function emptyTaskState(
  taskId: TaskId,
  originalRequest: string,
  at: number,
  ownerPairingId: PairingId = asPairingId("local-host"),
): TaskState {
  return {
    schemaVersion: 1,
    taskId,
    ownerPairingId,
    scope: DEFAULT_TASK_SCOPE,
    createdAt: at,
    updatedAt: at,
    sequence: 0,
    revision: 0,
    controlGeneration: 0,
    status: "active",
    requirement: { original: originalRequest, latest: originalRequest, acceptedAt: at },
    approvals: {},
    operations: {},
    work: {},
    facts: [],
  };
}

export function reduceTask(state: TaskState, event: TaskEvent): TaskState {
  if (event.taskId !== state.taskId) {
    throw new TaskTransitionError(`event belongs to ${event.taskId}, expected ${state.taskId}`);
  }
  if (event.sequence !== state.sequence + 1) {
    throw new TaskTransitionError(`event sequence ${event.sequence} is not next after ${state.sequence}`);
  }

  const next = structuredClone(state);
  next.sequence = event.sequence;
  next.updatedAt = event.occurredAt;

  switch (event.type) {
    case "task.created":
      if (state.sequence !== 0) throw new TaskTransitionError("task.created can only be the first event");
      next.requirement = {
        original: event.payload.originalRequest,
        latest: event.payload.originalRequest,
        acceptedAt: event.occurredAt,
      };
      if (event.payload.ownerPairingId !== undefined) next.ownerPairingId = event.payload.ownerPairingId;
      next.scope = normalizeTaskScope(event.payload.scope);
      break;

    case "task.requirement.accepted":
      ensureNotTerminal(state);
      if (event.payload.revision <= state.revision) {
        throw new TaskTransitionError("requirement revision must increase");
      }
      next.revision = event.payload.revision;
      // Host closes the old execution lane before applying a revise. Advance
      // the durable control generation in the same transition so the new
      // model proposal, Review key, and Execution lane share one generation.
      next.controlGeneration = state.controlGeneration + 1;
      next.requirement.latest = event.payload.request;
      next.requirement.acceptedAt = event.occurredAt;
      if (event.payload.scope !== undefined) {
        const requestedScope = normalizeTaskScope(event.payload.scope);
        if (!taskEffectAllowed(state.scope, requestedScope.maxEffect) || !targetKindsCanNarrow(state.scope.allowedTargetKinds, requestedScope.allowedTargetKinds)) {
          throw new TaskTransitionError("requirement cannot expand task operation scope");
        }
        next.scope = requestedScope;
      }
      next.status = "active";
      delete next.pendingQuestion;
      revokeStaleApprovals(next);
      break;

    case "task.clarification.requested":
      ensureNotTerminal(state);
      if (event.payload.revision !== state.revision || event.payload.controlGeneration !== state.controlGeneration) {
        throw new TaskTransitionError("clarification must target the current task revision and control generation");
      }
      next.pendingQuestion = {
        questionId: event.payload.questionId,
        question: event.payload.question,
        revision: event.payload.revision,
        controlGeneration: event.payload.controlGeneration,
        askedAt: event.occurredAt,
      };
      next.status = "waiting_user";
      break;

    case "task.clarification.answered": {
      ensureNotTerminal(state);
      const pending = state.pendingQuestion;
      if (pending === undefined) throw new TaskTransitionError("no pending clarification question");
      if (pending.questionId !== event.payload.questionId) throw new TaskTransitionError("clarification question id mismatch");
      if (pending.revision !== state.revision || pending.controlGeneration !== state.controlGeneration) {
        throw new TaskTransitionError("clarification question is stale");
      }
      if (event.payload.revision !== state.revision + 1) throw new TaskTransitionError("clarification answer revision must advance");
      if (event.payload.controlGeneration !== state.controlGeneration + 1) throw new TaskTransitionError("clarification answer generation must advance");
      const answer = event.payload.text.trim();
      if (!answer) throw new TaskTransitionError("clarification answer is empty");
      if (answer.length > 4_000) throw new TaskTransitionError("clarification answer is too long");
      next.revision = event.payload.revision;
      next.controlGeneration = event.payload.controlGeneration;
      next.status = "active";
      delete next.pendingQuestion;
      // The answer is a fact attached to the new generation. Keep the
      // requirement text untouched: a clarification answer supplements the
      // original delegation and is not a silently rewritten task.
      next.facts.push({
        factId: event.payload.factId,
        kind: "clarification.answer",
        source: "paired-user",
        payload: { questionId: event.payload.questionId, text: answer },
        revision: event.payload.revision,
        controlGeneration: event.payload.controlGeneration,
        recordedAt: event.occurredAt,
      });
      revokeStaleApprovals(next);
      break;
    }

    case "task.paused":
      ensureNotTerminal(state);
      if (event.payload.controlGeneration !== state.controlGeneration + 1) {
        throw new TaskTransitionError("pause must advance control generation");
      }
      next.controlGeneration = event.payload.controlGeneration;
      next.status = "paused";
      next.lastOutcome = event.payload.reason;
      revokePendingApprovals(next, event.payload.reason);
      break;

    case "task.resumed":
      ensureNotTerminal(state);
      if (state.status !== "paused") {
        throw new TaskTransitionError("task must be paused before it can resume");
      }
      if (event.payload.controlGeneration !== state.controlGeneration + 1) {
        throw new TaskTransitionError("resume must advance control generation");
      }
      next.controlGeneration = event.payload.controlGeneration;
      next.status = "active";
      break;

    case "task.terminated":
      if (TERMINAL_TASK_STATUSES.has(state.status)) return next;
      next.status = event.payload.status;
      next.lastOutcome = event.payload.reason;
      if (event.payload.result !== undefined) next.lastResult = structuredClone(event.payload.result);
      revokePendingApprovals(next, event.payload.reason);
      for (const work of Object.values(next.work)) {
        if (work.status === "ready" || work.status === "claimed" || work.status === "waiting") {
          work.status = "cancelled";
        }
      }
      break;

    case "proposal.recorded":
      // Proposals are facts. They never directly change task progress or grant a write.
      next.facts.push({
        factId: event.payload.proposalId,
        kind: `proposal.${event.payload.kind}`,
        source: "agent",
        payload: {
          revision: event.payload.revision,
          controlGeneration: event.payload.controlGeneration,
          value: event.payload.payload,
        },
        recordedAt: event.occurredAt,
      });
      break;

    case "approval.issued":
      ensureNotTerminal(state);
      if (event.payload.revision !== state.revision || event.payload.controlGeneration !== state.controlGeneration) {
        throw new TaskTransitionError("approval must target the current task revision and control generation");
      }
      if (next.approvals[event.payload.approvalId]) {
        throw new TaskTransitionError(`approval ${event.payload.approvalId} already exists`);
      }
      next.approvals[event.payload.approvalId] = {
        approvalId: event.payload.approvalId,
        taskId: state.taskId,
        operationId: event.payload.operationId,
        revision: event.payload.revision,
        controlGeneration: event.payload.controlGeneration,
        summary: structuredClone(event.payload.summary),
        ...(event.payload.confirmation === undefined ? {} : { confirmation: structuredClone(event.payload.confirmation) }),
        status: "pending",
        issuedAt: event.occurredAt,
        expiresAt: event.payload.expiresAt,
      };
      next.status = "waiting_approval";
      break;

    case "approval.decided": {
      const approval = requireApproval(next, event.payload.approvalId);
      if (approval.status !== "pending") throw new TaskTransitionError("approval is no longer pending");
      if (approval.revision !== state.revision || approval.controlGeneration !== state.controlGeneration) {
        throw new TaskTransitionError("approval is stale");
      }
      approval.status = event.payload.decision;
      approval.decisionId = event.payload.decisionId;
      approval.decisionChannel = event.payload.channel;
      approval.decidedAt = event.occurredAt;
      next.status = "active";
      const operation = next.operations[approval.operationId];
      if (operation && event.payload.decision === "rejected") operation.status = "rejected";
      break;
    }

    case "approval.revoked": {
      const approval = requireApproval(next, event.payload.approvalId);
      if ((approval.status === "pending" || approval.status === "approved") && approval.consumedAt === undefined) {
        approval.status = "revoked";
        const outcomeUnknown = event.payload.outcome === "unknown";
        next.status = outcomeUnknown ? "waiting_verification" : "paused";
        next.lastOutcome = event.payload.reason;
        const operation = next.operations[approval.operationId];
        if (operation) {
          operation.status = outcomeUnknown && operation.status === "planned" ? "unknown" : operation.status === "planned" ? "cancelled" : operation.status;
          for (const work of Object.values(next.work)) {
            if (work.operationId !== operation.operationId || !["ready", "claimed", "waiting"].includes(work.status)) continue;
            work.status = outcomeUnknown ? "waiting" : "cancelled";
            if (outcomeUnknown) {
              delete work.claimedBy;
              delete work.claimedAt;
            }
          }
        }
      }
      break;
    }

    case "operation.created":
      ensureNotTerminal(state);
      if (event.payload.revision !== state.revision || event.payload.controlGeneration !== state.controlGeneration || state.status === "paused") {
        throw new TaskTransitionError("operation belongs to a stale task generation");
      }
      if (next.operations[event.payload.operationId]) {
        throw new TaskTransitionError(`operation ${event.payload.operationId} already exists`);
      }
      next.operations[event.payload.operationId] = {
        operationId: event.payload.operationId,
        taskId: state.taskId,
        kind: event.payload.kind,
        targetKey: event.payload.targetKey,
        revision: event.payload.revision,
        controlGeneration: event.payload.controlGeneration,
        approvalId: event.payload.approvalId,
        status: "planned",
        attempt: 0,
      };
      break;

    case "operation.intent.registered": {
      const operation = requireOperation(next, event.payload.operationId);
      const approval = requireApproval(next, event.payload.approvalId);
      if (operation.status !== "planned" && operation.status !== "intent_registered") {
        throw new TaskTransitionError(`operation ${operation.operationId} cannot register intent from ${operation.status}`);
      }
      if (approval.status !== "approved") throw new TaskTransitionError("only an approved approval can be consumed");
      if (approval.operationId !== operation.operationId) throw new TaskTransitionError("approval targets another operation");
      if (approval.consumedAt !== undefined && operation.status !== "intent_registered") {
        throw new TaskTransitionError("approval was already consumed");
      }
      operation.status = "intent_registered";
      operation.approvalId = approval.approvalId;
      operation.attempt = event.payload.attempt;
      operation.intentAt = event.occurredAt;
      approval.consumedAt = event.occurredAt;
      next.status = "active";
      break;
    }

    case "operation.dispatched": {
      const operation = requireOperation(next, event.payload.operationId);
      if (operation.status !== "intent_registered") {
        throw new TaskTransitionError(`operation ${operation.operationId} cannot dispatch from ${operation.status}`);
      }
      if (event.payload.attempt !== operation.attempt) throw new TaskTransitionError("dispatch attempt mismatch");
      operation.status = "dispatched";
      operation.dispatchedAt = event.occurredAt;
      operation.dispatchToken = event.payload.dispatchToken;
      break;
    }

    case "operation.receipt.recorded": {
      const operation = requireOperation(next, event.payload.operationId);
      if (event.payload.attempt !== operation.attempt) throw new TaskTransitionError("receipt attempt mismatch");
      if (
        operation.status !== "dispatched" &&
        operation.status !== "unknown" &&
        operation.status !== "intent_registered"
      ) {
        throw new TaskTransitionError(`operation ${operation.operationId} has no dispatch to receive`);
      }
      operation.receipt = {
        outcome: event.payload.outcome,
        details: structuredClone(event.payload.details),
        receivedAt: event.occurredAt,
      };
      operation.status =
        event.payload.outcome === "not_sent"
          ? "not_dispatched"
          : event.payload.outcome === "unknown"
            ? "unknown"
            : event.payload.outcome === "rejected"
              ? "rejected"
              : "dispatched";
      if (operation.status === "unknown") next.status = "waiting_verification";
      break;
    }

    case "operation.verification.recorded": {
      const operation = requireOperation(next, event.payload.operationId);
      if (operation.status !== "dispatched" && operation.status !== "unknown") {
        throw new TaskTransitionError(`operation ${operation.operationId} cannot be verified from ${operation.status}`);
      }
      operation.verification = {
        result: event.payload.result,
        details: structuredClone(event.payload.details),
        checkedAt: event.occurredAt,
      };
      operation.status = event.payload.result;
      if (event.payload.result === "verified") {
        const allSettled = Object.values(next.operations).every((entry) =>
          ["verified", "not_dispatched", "rejected", "cancelled"].includes(entry.status),
        );
        if (allSettled && operation.revision === state.revision && operation.controlGeneration === state.controlGeneration) {
          next.status = "completed";
          next.lastResult = {
            outcome: "succeeded",
            text: verificationText(event.payload.details, operation.operationId, event.payload.result),
            checkedAt: event.occurredAt,
            source: "verifier",
            operationId: operation.operationId,
            verified: true,
          };
        }
      } else if (event.payload.result === "mismatch") {
        next.status = "failed";
        next.lastResult = {
          outcome: "failed",
          text: verificationText(event.payload.details, operation.operationId, event.payload.result),
          checkedAt: event.occurredAt,
          source: "verifier",
          operationId: operation.operationId,
        };
      } else {
        next.status = "waiting_verification";
      }
      break;
    }

    case "fact.recorded":
      next.facts.push({
        factId: event.payload.factId,
        kind: event.payload.kind,
        source: event.payload.source,
        payload: structuredClone(event.payload.payload),
        ...(event.payload.revision === undefined ? {} : { revision: event.payload.revision }),
        ...(event.payload.controlGeneration === undefined ? {} : { controlGeneration: event.payload.controlGeneration }),
        recordedAt: event.occurredAt,
      });
      break;

    case "work.registered":
      ensureNotTerminal(state);
      if (event.payload.revision !== state.revision || event.payload.controlGeneration !== state.controlGeneration || state.status === "paused") {
        throw new TaskTransitionError("work belongs to a stale task generation");
      }
      if (next.work[event.payload.workItemId]) throw new TaskTransitionError("work item already exists");
      next.work[event.payload.workItemId] = {
        workItemId: event.payload.workItemId,
        taskId: state.taskId,
        kind: event.payload.kind,
        operationId: event.payload.operationId,
        revision: event.payload.revision,
        controlGeneration: event.payload.controlGeneration,
        status: "ready",
        wakeAt: event.payload.wakeAt,
        details: structuredClone(event.payload.details),
      };
      break;

    case "work.claimed": {
      const work = requireWork(next, event.payload.workItemId);
      if (work.status !== "ready" && work.status !== "waiting") throw new TaskTransitionError("work is not claimable");
      work.status = "claimed";
      work.claimedBy = event.payload.workerId;
      work.claimedAt = event.occurredAt;
      break;
    }

    case "work.recovered": {
      const work = requireWork(next, event.payload.workItemId);
      if (work.status !== "claimed") throw new TaskTransitionError("only claimed work can be recovered");
      work.status = "ready";
      delete work.claimedBy;
      delete work.claimedAt;
      break;
    }

    case "work.completed": {
      const work = requireWork(next, event.payload.workItemId);
      work.status = event.payload.outcome;
      break;
    }

    default:
      assertNever(event);
  }

  return next;
}

function targetKindsCanNarrow(current: readonly string[] | undefined, next: readonly string[] | undefined): boolean {
  if (current === undefined) return true;
  if (next === undefined) return false;
  const allowed = new Set(current);
  return next.every((kind) => allowed.has(kind));
}

export function applyTaskEvents(initial: TaskState, events: TaskEvent[]): TaskState {
  return events.reduce(reduceTask, initial);
}

export function isCurrentProposal(state: TaskState, revision: number, controlGeneration: number): boolean {
  return state.revision === revision && state.controlGeneration === controlGeneration && state.status !== "paused";
}

function ensureNotTerminal(state: TaskState): void {
  if (TERMINAL_TASK_STATUSES.has(state.status)) throw new TaskTransitionError(`task is ${state.status}`);
}

function revokePendingApprovals(state: TaskState, _reason: string): void {
  for (const approval of Object.values(state.approvals)) {
    if ((approval.status === "pending" || approval.status === "approved") && approval.consumedAt === undefined) {
      approval.status = "revoked";
      const operation = state.operations[approval.operationId];
      if (operation?.status === "planned") operation.status = "cancelled";
      for (const work of Object.values(state.work)) {
        if (work.operationId === approval.operationId && ["ready", "claimed", "waiting"].includes(work.status)) {
          work.status = "cancelled";
        }
      }
    }
  }
}

function revokeStaleApprovals(state: TaskState): void {
  for (const approval of Object.values(state.approvals)) {
    if (
      (approval.status === "pending" || approval.status === "approved") &&
      approval.consumedAt === undefined &&
      approval.revision !== state.revision
    ) {
      approval.status = "revoked";
      const operation = state.operations[approval.operationId];
      if (operation?.status === "planned") operation.status = "cancelled";
      for (const work of Object.values(state.work)) {
        if (work.operationId === approval.operationId && ["ready", "claimed", "waiting"].includes(work.status)) {
          work.status = "cancelled";
        }
      }
    }
  }
}

function requireApproval(state: TaskState, approvalId: string) {
  const approval = state.approvals[approvalId];
  if (!approval) throw new TaskTransitionError(`unknown approval ${approvalId}`);
  return approval;
}

function requireOperation(state: TaskState, operationId: string) {
  const operation = state.operations[operationId];
  if (!operation) throw new TaskTransitionError(`unknown operation ${operationId}`);
  return operation;
}

function requireWork(state: TaskState, workItemId: string) {
  const work = state.work[workItemId];
  if (!work) throw new TaskTransitionError(`unknown work item ${workItemId}`);
  return work;
}

function verificationText(details: unknown, operationId: OperationId, result: "verified" | "mismatch"): string {
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const record = details as Record<string, unknown>;
    for (const key of ["summary", "text", "message", "conclusion", "verificationSummary"]) {
      if (typeof record[key] === "string" && record[key].trim()) return record[key] as string;
    }
  }
  return result === "verified" ? `已核验操作 ${operationId}` : `操作 ${operationId} 的核验不匹配`;
}

function assertNever(value: never): never {
  throw new TaskTransitionError(`unsupported event ${(value as { type: string }).type}`);
}
