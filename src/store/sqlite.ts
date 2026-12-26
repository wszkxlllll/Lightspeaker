import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { systemClock, type Clock } from "../shared/clock.js";
import {
  asApprovalId,
  asCommandId,
  asEventId,
  asOperationId,
  asPairingId,
  asTaskId,
  asWorkItemId,
  newId,
  stableDigest,
  stableJson,
  type ApprovalId,
  type OperationId,
  type PairingId,
  type TaskId,
} from "../shared/ids.js";
import { emptyTaskState, TaskTransitionError, reduceTask } from "../task/reducer.js";
import { DEFAULT_TASK_SCOPE, normalizeTaskScope, taskEffectAllowed } from "../task/types.js";
import type {
  ApprovalRecord,
  TaskCommand,
  TaskEvent,
  TaskEventInput,
  TaskState,
  StoredCommandResult,
  OperationRecord,
  TaskApprovalCard,
  TaskResult,
  TaskScope,
  TaskScopeInput,
  WorkItem,
} from "../task/types.js";

export interface SqliteStoreOptions {
  clock?: Clock;
}

export interface AppendedEvent {
  event: TaskEvent;
  state: TaskState;
}

export interface RecoveryOperation {
  taskId: TaskId;
  operationId: OperationId;
  status: OperationRecord["status"];
  action: "check_before_dispatch" | "verify_before_any_retry";
  attempt: number;
}

export interface RecoverySnapshot {
  tasks: TaskState[];
  operations: RecoveryOperation[];
  readyWork: WorkItem[];
}

export interface ClaimedWork {
  item: WorkItem;
  state: TaskState;
  events: TaskEvent[];
}

type SqlRow = Record<string, unknown>;

/**
 * Synchronous SQLite persistence for the single Host process.
 *
 * All state-changing operations use one short SQLite transaction. No caller,
 * model, browser, or phone callback is invoked while that transaction is open.
 */
export class SqliteStore {
  readonly path: string;
  private readonly db: DatabaseSync;
  private readonly clock: Clock;
  private closed = false;

  constructor(path: string, options: SqliteStoreOptions = {}) {
    this.path = resolve(path);
    this.clock = options.clock ?? systemClock;
    mkdirSync(dirname(this.path), { recursive: true });
    this.db = new DatabaseSync(this.path);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    this.initializeSchema();
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  createTask(taskId: TaskId, originalRequest: string, at = this.clock.now(), scope: TaskScopeInput = DEFAULT_TASK_SCOPE): AppendedEvent {
    return this.createOwnedTask(taskId, originalRequest, asPairingId("local-host"), at, scope);
  }

  createOwnedTask(taskId: TaskId, originalRequest: string, ownerPairingId: PairingId, at = this.clock.now(), scope: TaskScopeInput = DEFAULT_TASK_SCOPE): AppendedEvent {
    return this.withTransaction(() => {
      if (this.readTaskRow(taskId)) throw new Error(`task ${taskId} already exists`);
      return this.appendEventTx(taskId, {
        type: "task.created",
        payload: { originalRequest, ownerPairingId, scope: normalizeTaskScope(scope) },
        occurredAt: at,
        eventId: asEventId(newId("evt")),
      });
    });
  }

  getTaskState(taskId: TaskId): TaskState | undefined {
    const row = this.readTaskRow(taskId);
    if (!row) return undefined;
    const state = parseJson<TaskState>(row.snapshot_json);
    // Older snapshots did not carry an owner. Treat them as unbound rather
    // than silently assigning a new pairing and granting cross-device access.
    if (!state.ownerPairingId) state.ownerPairingId = asPairingId("unbound");
    state.scope = normalizeTaskScope(state.scope);
    return state;
  }

  getTaskEvents(taskId: TaskId, afterSequence = 0): TaskEvent[] {
    const rows = this.db
      .prepare(
        `SELECT task_id, sequence, event_id, event_type, occurred_at, payload_json
           FROM task_events WHERE task_id = ? AND sequence > ? ORDER BY sequence`,
      )
      .all(taskId, afterSequence) as SqlRow[];
    return rows.map((row) => ({
      taskId: asTaskId(String(row.task_id)),
      sequence: Number(row.sequence),
      eventId: asEventId(String(row.event_id)),
      type: String(row.event_type) as TaskEvent["type"],
      payload: parseJson(row.payload_json),
      occurredAt: Number(row.occurred_at),
    })) as TaskEvent[];
  }

  appendEvent(taskId: TaskId, input: TaskEventInput): AppendedEvent {
    return this.withTransaction(() => this.appendEventTx(taskId, input));
  }

  /**
   * Commands are deduplicated atomically by the paired session and command id.
   * Reusing a command id with a different body is rejected and never emits an
   * event. A duplicate returns the exact first result, including its events.
   */
  recordCommand(command: TaskCommand): StoredCommandResult {
    return this.withTransaction(() => {
      const bodyHash = stableDigest({
        taskId: command.taskId,
        type: command.type,
        payload: command.payload,
        // Resume and clarification-answer targets are derived from the
        // snapshot that the first command consumed. Once either transition
        // succeeds, a duplicate must still return that result even though the
        // current snapshot has advanced to the next generation.
        ...(command.type === "resume" || command.type === "answer_clarification" ? {} : {
          targetRevision: command.targetRevision,
          targetControlGeneration: command.targetControlGeneration,
        }),
      });
      const existing = this.db
        .prepare("SELECT body_hash, result_json FROM commands WHERE pairing_id = ? AND command_id = ?")
        .get(command.pairingId, command.commandId) as SqlRow | undefined;
      if (existing) {
        if (String(existing.body_hash) !== bodyHash) {
          const state = this.requireTask(command.taskId);
          return { accepted: false, reason: "command_id_reused_with_different_content", state, events: [] };
        }
        return parseJson<StoredCommandResult>(existing.result_json);
      }

      const state = this.requireTask(command.taskId);
      let result: StoredCommandResult;
      try {
        if (command.type === "terminate") {
          const unresolved = unresolvedWriteOperation(state);
          if (unresolved !== undefined) throw new TaskTransitionError(`operation_requires_verification:${unresolved.operationId}`);
        }
        this.checkCommandTarget(state, command);
        const event = this.eventForCommand(state, command);
        const appended = this.appendEventTx(command.taskId, event);
        const events = [appended.event];
        let finalState = appended.state;
        // Approval and the corresponding executable work item share this
        // transaction. A restart can therefore resume/recheck the item
        // without ever treating an approval as a hidden, in-memory signal.
        if (command.type === "decide_approval" && command.payload.decision === "approved") {
          const approval = finalState.approvals[command.payload.approvalId];
          if (approval) {
            const workItemId = asWorkItemId(`work:${approval.approvalId}`);
            if (!finalState.work[workItemId]) {
              const work = this.appendEventTx(command.taskId, {
                type: "work.registered",
                payload: {
                  workItemId,
                  kind: "approved-operation",
                  operationId: approval.operationId,
                  revision: approval.revision,
                  controlGeneration: approval.controlGeneration,
                  details: { approvalId: approval.approvalId },
                },
                occurredAt: this.clock.now(),
                eventId: asEventId(newId("evt")),
              });
              events.push(work.event);
              finalState = work.state;
            }
          }
        }
        result = { accepted: true, state: finalState, events };
      } catch (error) {
        result = {
          accepted: false,
          reason: error instanceof Error ? error.message : String(error),
          state: this.requireTask(command.taskId),
          events: [],
        };
      }

      this.db
        .prepare(
          `INSERT INTO commands(pairing_id, command_id, task_id, body_hash, result_json, accepted_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          command.pairingId,
          command.commandId,
          command.taskId,
          bodyHash,
          stableJson(result),
          this.clock.now(),
        );
      return result;
    });
  }

  issueApproval(input: {
    taskId: TaskId;
    approvalId: ApprovalId;
    operationId: OperationId;
    revision: number;
    controlGeneration: number;
    summary: unknown;
    confirmation?: TaskApprovalCard;
    expiresAt?: number;
  }): AppendedEvent {
    const state = this.requireTask(input.taskId);
    if (!taskEffectAllowed(state.scope, "commit")) throw new TaskTransitionError("task scope does not permit a business write");
    return this.appendEvent(input.taskId, {
      type: "approval.issued",
      payload: input,
      occurredAt: this.clock.now(),
      eventId: asEventId(newId("evt")),
    });
  }

  /**
   * Compensate a Task approval when the in-memory Review decision did not
   * accept the same current confirmation.  The approval is never executable
   * after this event, and the reducer cancels its planned operation/work item.
   */
  revokeApproval(input: {
    taskId: TaskId;
    approvalId: ApprovalId;
    reason: string;
    outcome?: "not_dispatched" | "unknown";
  }): { accepted: boolean; reason?: string; state: TaskState; events: TaskEvent[] } {
    return this.withTransaction(() => {
      const state = this.requireTask(input.taskId);
      const approval = state.approvals[input.approvalId];
      if (!approval) return { accepted: false, reason: "unknown_approval", state, events: [] };
      if (!(approval.status === "pending" || approval.status === "approved") || approval.consumedAt !== undefined) {
        return { accepted: false, reason: "approval_not_revisable", state, events: [] };
      }
      const appended = this.appendEventTx(input.taskId, {
        type: "approval.revoked",
        payload: {
          approvalId: input.approvalId,
          reason: input.reason.trim() || "review decision was not accepted",
          ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
        },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
      return { accepted: true, state: appended.state, events: [appended.event] };
    });
  }

  createOperation(input: {
    taskId: TaskId;
    operationId: OperationId;
    kind: string;
    targetKey: string;
    revision: number;
    controlGeneration: number;
    approvalId?: ApprovalId;
  }): AppendedEvent {
    const state = this.requireTask(input.taskId);
    if (!isNonWriteOperation(input.kind) && !taskEffectAllowed(state.scope, "commit")) throw new TaskTransitionError("task scope does not permit a business write");
    return this.appendEvent(input.taskId, {
      type: "operation.created",
      payload: input,
      occurredAt: this.clock.now(),
      eventId: asEventId(newId("evt")),
    });
  }

  /**
   * Atomically consumes one approved confirmation and records the write
   * intention. The intent is the recovery boundary: after it exists, callers
   * must check the external system before any possible retry.
   */
  registerWriteIntent(input: {
    taskId: TaskId;
    operationId: OperationId;
    approvalId: ApprovalId;
    attempt?: number;
  }): { accepted: boolean; reason?: string; state: TaskState; events: TaskEvent[] } {
    return this.withTransaction(() => {
      const state = this.requireTask(input.taskId);
      if (!taskEffectAllowed(state.scope, "commit")) return this.rejectedIntent(state, "task_scope_forbids_commit");
      const operation = state.operations[input.operationId];
      const approval = state.approvals[input.approvalId];
      if (!operation) return this.rejectedIntent(state, "unknown_operation");
      if (!approval) return this.rejectedIntent(state, "unknown_approval");
      if (operation.status === "intent_registered") {
        if (operation.approvalId === input.approvalId) return { accepted: true, state, events: [] };
        return this.rejectedIntent(state, "operation_already_has_intent");
      }
      if (operation.status !== "planned") return this.rejectedIntent(state, `operation_not_planned:${operation.status}`);
      if (approval.status !== "approved") return this.rejectedIntent(state, "approval_not_approved");
      if (approval.operationId !== operation.operationId) return this.rejectedIntent(state, "approval_operation_mismatch");
      if (approval.revision !== state.revision || approval.controlGeneration !== state.controlGeneration) {
        return this.rejectedIntent(state, "approval_stale");
      }
      const alreadyUsed = this.db
        .prepare("SELECT operation_id FROM write_intents WHERE approval_id = ?")
        .get(input.approvalId) as SqlRow | undefined;
      if (alreadyUsed && String(alreadyUsed.operation_id) !== input.operationId) {
        return this.rejectedIntent(state, "approval_already_consumed");
      }
      // A task may not cross a second write boundary while any other write
      // remains intent-registered, dispatched, or unknown.  The check lives
      // inside this transaction so a changed step/target/shortcut cannot
      // evade it by presenting a new operation id between two callers.
      const unresolved = unresolvedWriteOperation(state, operation.operationId);
      if (unresolved !== undefined) return this.rejectedIntent(state, `operation_requires_verification:${unresolved.operationId}`);

      const appended = this.appendEventTx(input.taskId, {
        type: "operation.intent.registered",
        payload: {
          operationId: input.operationId,
          approvalId: input.approvalId,
          attempt: input.attempt ?? operation.attempt + 1,
        },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
      return { accepted: true, state: appended.state, events: [appended.event] };
    });
  }

  recordDispatch(input: {
    taskId: TaskId;
    operationId: OperationId;
    attempt: number;
    dispatchToken?: string;
  }): AppendedEvent {
    return this.appendEvent(input.taskId, {
      type: "operation.dispatched",
      payload: input,
      occurredAt: this.clock.now(),
      eventId: asEventId(newId("evt")),
    });
  }

  recordReceipt(input: {
    taskId: TaskId;
    operationId: OperationId;
    attempt: number;
    outcome: "accepted" | "not_sent" | "unknown" | "rejected";
    details?: unknown;
  }): AppendedEvent {
    return this.appendEvent(input.taskId, {
      type: "operation.receipt.recorded",
      payload: input,
      occurredAt: this.clock.now(),
      eventId: asEventId(newId("evt")),
    });
  }

  recordVerification(input: {
    taskId: TaskId;
    operationId: OperationId;
    result: "verified" | "mismatch" | "unknown";
    details?: unknown;
  }): AppendedEvent {
    return this.appendEvent(input.taskId, {
      type: "operation.verification.recorded",
      payload: input,
      occurredAt: this.clock.now(),
      eventId: asEventId(newId("evt")),
    });
  }

  recordClarification(input: { taskId: TaskId; question: string }): AppendedEvent {
    return this.withTransaction(() => {
      const state = this.requireTask(input.taskId);
      const question = input.question.trim();
      if (!question) throw new TaskTransitionError("clarification question is empty");
      return this.appendEventTx(input.taskId, {
        type: "task.clarification.requested",
        payload: {
          questionId: newId("question"),
          question,
          revision: state.revision,
          controlGeneration: state.controlGeneration,
        },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
    });
  }

  /**
   * Persist a clarification answer as a new task generation. The question id
   * is checked by the reducer inside the same transaction, so an answer from
   * an old phone view cannot be mistaken for a new requirement revision.
   */
  answerClarification(input: {
    taskId: TaskId;
    questionId: string;
    text: string;
  }): AppendedEvent {
    return this.withTransaction(() => {
      const state = this.requireTask(input.taskId);
      const text = input.text.trim();
      if (!text) throw new TaskTransitionError("clarification answer is empty");
      if (text.length > 4_000) throw new TaskTransitionError("clarification answer is too long");
      return this.appendEventTx(input.taskId, {
        type: "task.clarification.answered",
        payload: {
          questionId: input.questionId,
          text,
          factId: newId("fact"),
          revision: state.revision + 1,
          controlGeneration: state.controlGeneration + 1,
        },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
    });
  }

  /**
   * Close a task only after deterministic evidence has been recorded. A write
   * operation must be independently verified; a read-only finish still has to
   * carry the facts that make the result meaningful. This method only changes
   * local state and never calls an external adapter.
   */
  finishTask(input: {
    taskId: TaskId;
    status: "completed" | "failed" | "cancelled";
    reason: string;
    evidence?: unknown;
    operationId?: OperationId;
    write?: boolean;
    result?: TaskResult;
  }): { accepted: boolean; reason?: string; state: TaskState; events: TaskEvent[] } {
    return this.withTransaction(() => {
      const state = this.requireTask(input.taskId);
      if (["completed", "failed", "cancelled"].includes(state.status)) {
        return { accepted: false, reason: "task_already_terminal", state, events: [] };
      }
      if (input.status === "completed") {
        const partialResult = input.result?.outcome === "partial";
        if (input.write && !taskEffectAllowed(state.scope, "commit")) return { accepted: false, reason: "task_scope_forbids_commit", state, events: [] };
        if (input.evidence === undefined && !partialResult) return { accepted: false, reason: "completion_evidence_required", state, events: [] };
        if (!input.write && !partialResult && (input.evidence === undefined || !hasCurrentReadEvidence(state, input.evidence))) {
          return { accepted: false, reason: "verifiable_read_evidence_required", state, events: [] };
        }
        const unresolved = unresolvedWriteOperation(state);
        if (unresolved) return { accepted: false, reason: `operation_requires_verification:${unresolved.operationId}`, state, events: [] };
        if (input.write && (!input.operationId || state.operations[input.operationId]?.status !== "verified")) {
          return { accepted: false, reason: "write_requires_verified_operation", state, events: [] };
        }
      } else {
        const unresolved = unresolvedWriteOperation(state);
        if (unresolved) return { accepted: false, reason: `operation_requires_verification:${unresolved.operationId}`, state, events: [] };
      }
      const events: TaskEvent[] = [];
      const fact = this.appendEventTx(input.taskId, {
        type: "fact.recorded",
        payload: {
          factId: newId("fact"),
          kind: "task.completion.evidence",
          source: "task",
          payload: input.evidence ?? { reason: input.reason },
        },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
      events.push(fact.event);
      const ended = this.appendEventTx(input.taskId, {
        type: "task.terminated",
        payload: { status: input.status, reason: input.reason, ...(input.result === undefined ? {} : { result: input.result }) },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
      events.push(ended.event);
      return { accepted: true, state: ended.state, events };
    });
  }

  registerWork(input: {
    taskId: TaskId;
    workItemId: WorkItem["workItemId"];
    kind: string;
    operationId?: OperationId;
    revision: number;
    controlGeneration: number;
    wakeAt?: number;
    details?: unknown;
  }): AppendedEvent {
    return this.appendEvent(input.taskId, {
      type: "work.registered",
      payload: input,
      occurredAt: this.clock.now(),
      eventId: asEventId(newId("evt")),
    });
  }

  claimNextWork(taskId: TaskId, workerId: string): ClaimedWork | undefined {
    return this.withTransaction(() => {
      const row = this.db
        .prepare(
          `SELECT work_item_id FROM work_items
             WHERE task_id = ? AND status IN ('ready', 'waiting')
               AND (wake_at IS NULL OR wake_at <= ?)
             ORDER BY COALESCE(wake_at, 0), work_item_id LIMIT 1`,
        )
        .get(taskId, this.clock.now()) as SqlRow | undefined;
      if (!row) return undefined;
      const workItemId = asWorkItemId(String(row.work_item_id));
      const claimed = this.db
        .prepare("UPDATE work_items SET status = 'claimed', claimed_by = ?, claimed_at = ? WHERE work_item_id = ? AND status IN ('ready', 'waiting')")
        .run(workerId, this.clock.now(), workItemId) as { changes?: number };
      if (Number(claimed.changes ?? 0) !== 1) return undefined;

      const appended = this.appendEventTx(taskId, {
        type: "work.claimed",
        payload: { workItemId, workerId },
        occurredAt: this.clock.now(),
        eventId: asEventId(newId("evt")),
      });
      return {
        item: appended.state.work[workItemId],
        state: appended.state,
        events: [appended.event],
      };
    });
  }

  recover(): RecoverySnapshot {
    return this.withTransaction(() => {
      // Approval UI state is session-scoped. After a Host restart, any
      // unconsumed pending/approved decision is revoked and must be rebuilt
      // from fresh evidence; an intent that crossed the dispatch boundary is
      // deliberately preserved for verification.
      const taskRows = this.db.prepare("SELECT task_id FROM tasks ORDER BY task_id").all() as SqlRow[];
      for (const row of taskRows) {
        const taskId = asTaskId(String(row.task_id));
        const state = this.requireTask(taskId);
        for (const approval of Object.values(state.approvals)) {
          if ((approval.status === "pending" || approval.status === "approved") && approval.consumedAt === undefined) {
            this.appendEventTx(taskId, {
              type: "approval.revoked",
              payload: { approvalId: approval.approvalId, reason: "host restarted; fresh evidence required" },
              occurredAt: this.clock.now(),
              eventId: asEventId(newId("evt")),
            });
          }
        }
      }
      // A crashed worker may leave planning work claimed. Re-queueing it is
      // safe: an actual write must still have a persisted intent and is never
      // dispatched from this recovery operation. The recovery is an event so
      // the snapshot and event log remain replay-equivalent.
      const claimedRows = this.db
        .prepare("SELECT task_id, work_item_id FROM work_items WHERE status = 'claimed' ORDER BY task_id, work_item_id")
        .all() as SqlRow[];
      for (const row of claimedRows) {
        this.appendEventTx(asTaskId(String(row.task_id)), {
          type: "work.recovered",
          payload: { workItemId: asWorkItemId(String(row.work_item_id)), reason: "host restarted" },
          occurredAt: this.clock.now(),
          eventId: asEventId(newId("evt")),
        });
      }
      const tasks = taskRows.map((row) => this.requireTask(asTaskId(String(row.task_id))));
      const operationRows = this.db
        .prepare(
          `SELECT task_id, operation_id, status, attempt FROM operations
             WHERE status IN ('intent_registered', 'dispatched', 'unknown') ORDER BY task_id, operation_id`,
        )
        .all() as SqlRow[];
      const operations = operationRows.map((row) => ({
        taskId: asTaskId(String(row.task_id)),
        operationId: asOperationId(String(row.operation_id)),
        status: String(row.status) as OperationRecord["status"],
        action: String(row.status) === "intent_registered" ? "check_before_dispatch" : "verify_before_any_retry",
        attempt: Number(row.attempt),
      })) as RecoveryOperation[];
      const workRows = this.db
        .prepare("SELECT work_item_json FROM work_items WHERE status IN ('ready', 'waiting') ORDER BY work_item_id")
        .all() as SqlRow[];
      const readyWork = workRows.map((row) => parseJson<WorkItem>(row.work_item_json));
      return { tasks, operations, readyWork };
    });
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        latest_sequence INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_events (
        task_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(task_id, sequence),
        FOREIGN KEY(task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS commands (
        pairing_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        PRIMARY KEY(pairing_id, command_id),
        FOREIGN KEY(task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        control_generation INTEGER NOT NULL,
        status TEXT NOT NULL,
        consumed_at INTEGER,
        approval_json TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        operation_json TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS write_intents (
        operation_id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        registered_at INTEGER NOT NULL,
        FOREIGN KEY(operation_id) REFERENCES operations(operation_id) ON DELETE CASCADE,
        FOREIGN KEY(approval_id) REFERENCES approvals(approval_id) ON DELETE RESTRICT,
        FOREIGN KEY(task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS work_items (
        work_item_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        wake_at INTEGER,
        claimed_by TEXT,
        claimed_at INTEGER,
        work_item_json TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_work_ready ON work_items(status, wake_at);
      CREATE INDEX IF NOT EXISTS idx_recovery_operations ON operations(status);
    `);
  }

  private appendEventTx(taskId: TaskId, input: TaskEventInput): AppendedEvent {
    const row = this.readTaskRow(taskId);
    let state: TaskState;
    if (row) {
      state = parseJson<TaskState>(row.snapshot_json);
      if (!state.ownerPairingId) state.ownerPairingId = asPairingId("unbound");
      state.scope = normalizeTaskScope(state.scope);
    } else {
      if (input.type !== "task.created") throw new Error(`task ${taskId} does not exist`);
      state = emptyTaskState(
        taskId,
        input.payload.originalRequest,
        input.occurredAt,
        input.payload.ownerPairingId ?? asPairingId("local-host"),
      );
      // task_events references tasks; seed the row before the first event.
      // The surrounding transaction rolls this seed back if anything fails.
      this.db
        .prepare("INSERT INTO tasks(task_id, latest_sequence, snapshot_json, updated_at) VALUES (?, ?, ?, ?)")
        .run(taskId, state.sequence, stableJson(state), state.updatedAt);
    }
    const event = {
      taskId,
      sequence: state.sequence + 1,
      eventId: input.eventId ?? asEventId(newId("evt")),
      type: input.type,
      payload: input.payload,
      occurredAt: input.occurredAt,
    } as TaskEvent;
    const next = reduceTask(state, event);
    this.db
      .prepare(
        `INSERT INTO task_events(task_id, sequence, event_id, event_type, occurred_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(taskId, event.sequence, event.eventId, event.type, event.occurredAt, stableJson(event.payload));
    this.db
      .prepare(
        `INSERT INTO tasks(task_id, latest_sequence, snapshot_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET latest_sequence = excluded.latest_sequence,
         snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`,
      )
      .run(taskId, next.sequence, stableJson(next), next.updatedAt);
    this.syncNormalizedTables(next, event);
    return { event, state: next };
  }

  private syncNormalizedTables(state: TaskState, event: TaskEvent): void {
    if (event.type === "approval.issued" || event.type === "approval.decided" || event.type === "approval.revoked") {
      const approvalId = event.payload.approvalId;
      if (approvalId) {
        const approval = state.approvals[approvalId];
        this.db
          .prepare(
            `INSERT INTO approvals(approval_id, task_id, operation_id, revision, control_generation, status, consumed_at, approval_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(approval_id) DO UPDATE SET status = excluded.status,
             consumed_at = excluded.consumed_at, approval_json = excluded.approval_json`,
          )
          .run(
            approval.approvalId,
            approval.taskId,
            approval.operationId,
            approval.revision,
            approval.controlGeneration,
            approval.status,
            approval.consumedAt ?? null,
            stableJson(approval),
          );
      }
    }

    if (event.type === "approval.revoked") {
      const approval = state.approvals[event.payload.approvalId];
      const operation = approval === undefined ? undefined : state.operations[approval.operationId];
      if (operation !== undefined) this.syncOperationRow(operation);
      if (operation !== undefined) {
        for (const work of Object.values(state.work)) {
          if (work.operationId === operation.operationId) this.syncWorkRow(work);
        }
      }
    }

    if (
      event.type === "operation.created" ||
      event.type === "operation.intent.registered" ||
      event.type === "operation.dispatched" ||
      event.type === "operation.receipt.recorded" ||
      event.type === "operation.verification.recorded"
    ) {
      const operationId = event.payload.operationId;
      const operation = state.operations[operationId];
      this.syncOperationRow(operation);
      if (event.type === "operation.intent.registered") {
        this.db
          .prepare(
            `INSERT INTO write_intents(operation_id, approval_id, task_id, attempt, registered_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(operation_id) DO UPDATE SET approval_id = excluded.approval_id,
             attempt = excluded.attempt, registered_at = excluded.registered_at`,
          )
          .run(
            operation.operationId,
            event.payload.approvalId,
            operation.taskId,
            operation.attempt,
            event.occurredAt,
          );
      }
    }

    if (
      event.type === "work.registered" ||
      event.type === "work.claimed" ||
      event.type === "work.recovered" ||
      event.type === "work.completed"
    ) {
      const workItemId = event.payload.workItemId;
      const work = state.work[workItemId];
      this.syncWorkRow(work);
    }
  }

  private syncOperationRow(operation: OperationRecord): void {
    this.db
      .prepare(
        `INSERT INTO operations(operation_id, task_id, status, attempt, operation_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(operation_id) DO UPDATE SET status = excluded.status,
         attempt = excluded.attempt, operation_json = excluded.operation_json`,
      )
      .run(operation.operationId, operation.taskId, operation.status, operation.attempt, stableJson(operation));
  }

  private syncWorkRow(work: WorkItem): void {
    this.db
      .prepare(
        `INSERT INTO work_items(work_item_id, task_id, status, wake_at, claimed_by, claimed_at, work_item_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(work_item_id) DO UPDATE SET status = excluded.status,
         wake_at = excluded.wake_at, claimed_by = excluded.claimed_by,
         claimed_at = excluded.claimed_at, work_item_json = excluded.work_item_json`,
      )
      .run(
        work.workItemId,
        work.taskId,
        work.status,
        work.wakeAt ?? null,
        work.claimedBy ?? null,
        work.claimedAt ?? null,
        stableJson(work),
      );
  }

  private eventForCommand(state: TaskState, command: TaskCommand): TaskEventInput {
    const occurredAt = this.clock.now();
    switch (command.type) {
      case "pause":
        return {
          type: "task.paused",
          payload: { reason: command.payload.reason, controlGeneration: state.controlGeneration + 1 },
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      case "resume":
        return {
          type: "task.resumed",
          payload: { controlGeneration: command.payload.controlGeneration },
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      case "accept_requirement":
        return {
          type: "task.requirement.accepted",
          payload: { request: command.payload.request, revision: state.revision + 1, ...(command.payload.scope === undefined ? {} : { scope: command.payload.scope }) },
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      case "answer_clarification":
        return {
          type: "task.clarification.answered",
          payload: {
            questionId: command.payload.questionId,
            text: command.payload.text,
            factId: newId("fact"),
            revision: state.revision + 1,
            controlGeneration: state.controlGeneration + 1,
          },
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      case "decide_approval":
        return {
          type: "approval.decided",
          payload: command.payload,
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      case "replay": {
        const approval = state.approvals[command.payload.approvalId];
        if (
          !approval ||
          approval.status !== "pending" ||
          approval.revision !== state.revision ||
          approval.controlGeneration !== state.controlGeneration
        ) {
          throw new TaskTransitionError("approval is not current and cannot be replayed");
        }
        return {
          type: "fact.recorded",
          payload: {
            factId: newId("fact"),
            kind: "interaction.replay.requested",
            source: "paired-user",
            payload: { approvalId: command.payload.approvalId },
          },
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      }
      case "terminate":
        return {
          type: "task.terminated",
          payload: { status: "cancelled", reason: command.payload.reason },
          occurredAt,
          eventId: asEventId(newId("evt")),
        };
      default:
        return assertNever(command);
    }
  }

  private checkCommandTarget(state: TaskState, command: TaskCommand): void {
    if (command.type !== "pause" && command.targetRevision !== undefined && command.targetRevision !== state.revision) {
      throw new TaskTransitionError("command targets a stale revision");
    }
    if (command.type !== "pause" && command.targetControlGeneration !== undefined && command.targetControlGeneration !== state.controlGeneration) {
      throw new TaskTransitionError("command targets a stale control generation");
    }
    if (command.type === "resume") {
      if (state.status !== "paused") throw new TaskTransitionError("task is not paused");
      if (command.payload.controlGeneration !== state.controlGeneration + 1) {
        throw new TaskTransitionError("RESUME_GENERATION_STALE");
      }
    }
  }

  private rejectedIntent(state: TaskState, reason: string) {
    return { accepted: false, reason, state, events: [] as TaskEvent[] };
  }

  private requireTask(taskId: TaskId): TaskState {
    const state = this.getTaskState(taskId);
    if (!state) throw new Error(`unknown task ${taskId}`);
    return state;
  }

  private readTaskRow(taskId: TaskId): SqlRow | undefined {
    return this.db.prepare("SELECT * FROM tasks WHERE task_id = ?").get(taskId) as SqlRow | undefined;
  }

  private withTransaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original error if rollback itself cannot be performed.
      }
      throw error;
    }
  }
}

function parseJson<T = unknown>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function isNonWriteOperation(kind: string): boolean {
  return /^(?:read|draft|edit)(?:[.:_-]|$)/iu.test(kind.trim());
}

function unresolvedWriteOperation(state: TaskState, excludeOperationId?: OperationId): OperationRecord | undefined {
  return Object.values(state.operations).find((operation) =>
    operation.operationId !== excludeOperationId
    && ["intent_registered", "dispatched", "unknown"].includes(operation.status),
  );
}

function hasCurrentReadEvidence(state: TaskState, explicitEvidence?: unknown): boolean {
  if (verifiableFinishEvidence(explicitEvidence, state)) return true;
  if (verifiableCloudDocumentExportEvidence(explicitEvidence, state) && hasCloudDocumentExportFact(state)) return true;
  return state.facts.some((fact) =>
    /^(?:read|observation)\./u.test(fact.kind) &&
    fact.revision === state.revision &&
    fact.controlGeneration === state.controlGeneration &&
    /^(?:browser|web|application)$/iu.test(fact.source) &&
    verifiableReadPayload(fact.payload, state.taskId),
  );
}

/** A Host-owned DOCX export is a narrow completion proof for an explicitly
 * cloud-document task. It is never a browser observation and is accepted only
 * alongside the same-revision Host fact recorded immediately before finish. */
function verifiableCloudDocumentExportEvidence(value: unknown, state: TaskState): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.source === "cloud-document-export"
    && (record.taskId === undefined || record.taskId === state.taskId)
    && record.revision === state.revision
    && record.generation === state.controlGeneration
    && record.format === "docx"
    && record.readable === true
    && Number.isSafeInteger(record.byteLength)
    && (record.byteLength as number) > 0;
}

function hasCloudDocumentExportFact(state: TaskState): boolean {
  return state.facts.some((fact) => {
    if (fact.kind !== "cloud.document.ready" || fact.source !== "host" || fact.revision !== state.revision || fact.controlGeneration !== state.controlGeneration) return false;
    if (!fact.payload || typeof fact.payload !== "object" || Array.isArray(fact.payload)) return false;
    const payload = fact.payload as Record<string, unknown>;
    const evidence = payload.exportEvidence;
    return verifiableCloudDocumentExportEvidence(evidence, state) && payload.delivery === "cloud-document-ready";
  });
}

/**
 * HostAgentPort binds this compact proof to one real observation.  It is
 * sufficient for a read-only/partial answer; it never authorizes a write.
 * Deliberately no fixed field names or semantic parser are required.
 */
function verifiableFinishEvidence(value: unknown, state: TaskState): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.source !== "browser-observation") return false;
  if (record.taskId !== undefined && record.taskId !== state.taskId) return false;
  if (record.revision !== state.revision || record.generation !== state.controlGeneration) return false;
  if (typeof record.observationId !== "string" || !record.observationId.trim()) return false;
  const sourceKinds = record.sourceKinds;
  const bodyBackedIncomplete = record.complete === false && record.relevant === true && Array.isArray(sourceKinds) && sourceKinds.includes("body");
  if ((record.complete !== true && !bodyBackedIncomplete) || record.relevant !== true) return false;
  if (!Array.isArray(sourceKinds) || sourceKinds.length === 0 || sourceKinds.some((kind) => kind !== "body" && kind !== "controls" && kind !== "authorized-screen")) return false;
  if (record.sourceLocated !== true && !sourceKinds.includes("authorized-screen")) return false;
  if (record.sourceUrl !== undefined && (typeof record.sourceUrl !== "string" || !/^https?:\/\//iu.test(record.sourceUrl))) return false;
  return true;
}

function verifiableReadPayload(value: unknown, taskId: TaskId): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.taskId === "string" && record.taskId !== taskId) return false;
  if (typeof record.observationId !== "string" || !record.observationId.trim()) return false;
  if (typeof record.url !== "string" || !/^https?:\/\//iu.test(record.url)) return false;
  if (typeof record.text === "string" && record.text.trim()) return true;
  const fields = record.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return false;
  return Object.entries(fields as Record<string, unknown>).some(([key, field]) => {
    if (/password|secret|token|cookie|authorization|credential/iu.test(key)) return false;
    if (!field || typeof field !== "object" || Array.isArray(field)) return false;
    const fieldValue = (field as Record<string, unknown>).value;
    return typeof fieldValue === "string" && fieldValue.trim().length > 0;
  });
}

function assertNever(value: never): never {
  throw new Error(`unsupported command ${(value as { type: string }).type}`);
}
