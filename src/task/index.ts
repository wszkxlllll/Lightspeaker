import { join } from "node:path";
import { newId, asApprovalId, asCommandId, asOperationId, asPairingId, asTaskId, stableOperationId } from "../shared/ids.js";
import { SqliteStore } from "../store/sqlite.js";
import type { TaskCommand, TaskState } from "./types.js";

type TaskPortContext = {
  config?: { dataDir?: string };
};

type HostCommand = {
  type: "pause" | "cancel" | "revise" | "approve" | "reject" | "replay";
  taskId: string;
  commandId: string;
  pairingId?: string;
  text?: string;
  approvalId?: string;
};

type TaskView = {
  taskId: string;
  status: string;
  revision: number;
  controlGeneration: number;
  pendingApproval?: {
    approvalId: string;
    revision: number;
    summary: string;
    expiresAt?: number;
  };
  lastResult?: unknown;
};

/**
 * Host-facing adapter. It translates the small public view/command shape into
 * the durable task reducer; it does not expose raw events or private evidence.
 */
export function createTaskPort(context: TaskPortContext = {}) {
  const dataDir = context.config?.dataDir ?? process.env.LIGHTSPEAKER_DATA_DIR ?? join(process.cwd(), ".lightspeaker");
  const store = new SqliteStore(join(dataDir, "state.sqlite"));
  // Re-queue only durable planning work. Persisted write intents are returned
  // for verification/ownership checks and are never automatically dispatched.
  store.recover();

  return {
    async create(input: { text: string; pairingId?: string }): Promise<TaskView> {
      const taskId = asTaskId(newId("task"));
      store.createOwnedTask(taskId, input.text, asPairingId(input.pairingId ?? "local-host"));
      return toView(store.getTaskState(taskId));
    },

    async view(taskId: string, pairingId?: string): Promise<TaskView | undefined> {
      const state = store.getTaskState(asTaskId(taskId));
      if (state && pairingId !== undefined && state.ownerPairingId !== pairingId) return undefined;
      return state ? toView(state) : undefined;
    },

    async command(command: HostCommand): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
      const taskId = asTaskId(command.taskId);
      const current = store.getTaskState(taskId);
      if (!current) throw new Error(`unknown task ${command.taskId}`);
      if (!command.pairingId) return { accepted: false, reason: "PAIRING_REQUIRED", view: toView(current) };
      if (current.ownerPairingId !== command.pairingId) {
        return { accepted: false, reason: "TASK_OWNER_MISMATCH", view: toView(current) };
      }
      const taskCommand = toTaskCommand(command, current);
      const result = store.recordCommand(taskCommand);
      return { accepted: result.accepted, reason: result.reason, view: toView(result.state) };
    },

    async registerWriteIntent(input: {
      taskId: string;
      operationId: string;
      approvalId: string;
      attempt?: number;
    }) {
      return store.registerWriteIntent({
        taskId: asTaskId(input.taskId),
        operationId: asOperationId(input.operationId),
        approvalId: asApprovalId(input.approvalId),
        attempt: input.attempt,
      });
    },

    async recordDispatch(input: { taskId: string; operationId: string; attempt: number; dispatchToken?: string }) {
      return store.recordDispatch({ ...input, taskId: asTaskId(input.taskId), operationId: asOperationId(input.operationId) });
    },

    async recordReceipt(input: {
      taskId: string;
      operationId: string;
      attempt: number;
      outcome: "accepted" | "not_sent" | "unknown" | "rejected";
      details?: unknown;
    }) {
      return store.recordReceipt({ ...input, taskId: asTaskId(input.taskId), operationId: asOperationId(input.operationId) });
    },

    async recordVerification(input: {
      taskId: string;
      operationId: string;
      result: "verified" | "mismatch" | "unknown";
      details?: unknown;
    }) {
      return store.recordVerification({ ...input, taskId: asTaskId(input.taskId), operationId: asOperationId(input.operationId) });
    },

    async finishTask(input: {
      taskId: string;
      status: "completed" | "failed" | "cancelled";
      reason: string;
      evidence?: unknown;
      operationId?: string;
      write?: boolean;
    }) {
      return store.finishTask({
        taskId: asTaskId(input.taskId),
        status: input.status,
        reason: input.reason,
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(input.write === undefined ? {} : { write: input.write }),
        ...(input.operationId === undefined ? {} : { operationId: asOperationId(input.operationId) }),
      });
    },

    recover() {
      return store.recover();
    },

    async requestApproval(
      taskId: string,
      approval: { approvalId: string; summary: string; expiresAt?: number; operationId?: string },
    ): Promise<void> {
      const typedTaskId = asTaskId(taskId);
      const state = store.getTaskState(typedTaskId);
      if (!state) throw new Error(`unknown task ${taskId}`);
      const approvalId = asApprovalId(approval.approvalId);
      const operationId = asOperationId(
        approval.operationId ?? stableOperationId(typedTaskId, `approval:${approval.approvalId}`),
      );
      if (!state.operations[operationId]) {
        store.createOperation({
          taskId: typedTaskId,
          operationId,
          kind: "commit",
          targetKey: `approval:${approval.approvalId}`,
          revision: state.revision,
          controlGeneration: state.controlGeneration,
          approvalId,
        });
      }
      if (!store.getTaskState(typedTaskId)?.approvals[approvalId]) {
        const latest = store.getTaskState(typedTaskId);
        if (!latest) throw new Error(`unknown task ${taskId}`);
        store.issueApproval({
          taskId: typedTaskId,
          approvalId,
          operationId,
          revision: latest.revision,
          controlGeneration: latest.controlGeneration,
          summary: approval.summary,
          expiresAt: approval.expiresAt,
        });
      }
    },

    async recordExecution(taskId: string, result: unknown): Promise<void> {
      const state = store.getTaskState(asTaskId(taskId));
      if (!state) return;
      const safe = redactExecutionFact(result);
      store.appendEvent(asTaskId(taskId), {
        type: "fact.recorded",
        payload: { factId: newId("fact"), kind: "execution", source: "host", payload: safe },
        occurredAt: Date.now(),
      });
    },

    close(): void {
      store.close();
    },
  };
}

export const taskPort = createTaskPort;

function toTaskCommand(command: HostCommand, state: TaskState): TaskCommand {
  const base = {
    commandId: asCommandId(command.commandId),
    pairingId: asPairingId(command.pairingId ?? ""),
    taskId: state.taskId,
    targetRevision: state.revision,
    targetControlGeneration: state.controlGeneration,
  };
  switch (command.type) {
    case "pause":
      return { ...base, type: "pause", payload: { reason: "user requested pause" } };
    case "cancel":
      return { ...base, type: "terminate", payload: { reason: "user cancelled task" } };
    case "revise":
      return { ...base, type: "accept_requirement", payload: { request: command.text ?? "" } };
    case "approve":
      return {
        ...base,
        type: "decide_approval",
        payload: {
          approvalId: asApprovalId(command.approvalId ?? ""),
          decisionId: command.commandId,
          decision: "approved",
          channel: "button",
        },
      };
    case "reject":
      return {
        ...base,
        type: "decide_approval",
        payload: {
          approvalId: asApprovalId(command.approvalId ?? ""),
          decisionId: command.commandId,
          decision: "rejected",
          channel: "button",
        },
      };
    case "replay":
      return {
        ...base,
        type: "replay",
        payload: { approvalId: asApprovalId(command.approvalId ?? "") },
      };
    default:
      return assertNever(command.type);
  }
}

function toView(state: TaskState | undefined): TaskView {
  if (!state) throw new Error("task state is required");
  const pending = Object.values(state.approvals).find(
    (approval) =>
      approval.status === "pending" &&
      approval.revision === state.revision &&
      approval.controlGeneration === state.controlGeneration,
  );
  return {
    taskId: state.taskId,
    status: state.status === "completed" ? "succeeded" : state.status,
    revision: state.revision,
    controlGeneration: state.controlGeneration,
    ...(pending
      ? {
          pendingApproval: {
            approvalId: pending.approvalId,
            revision: pending.revision,
            summary: summaryText(pending.summary),
            ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
          },
        }
      : {}),
    ...(state.lastOutcome === undefined ? {} : { lastResult: state.lastOutcome }),
  };
}

function summaryText(summary: unknown): string {
  if (typeof summary === "string") return summary;
  try {
    return JSON.stringify(summary);
  } catch {
    return "当前操作需要确认";
  }
}

function redactExecutionFact(result: unknown): Record<string, unknown> {
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const proposal = record.proposal && typeof record.proposal === "object" ? (record.proposal as Record<string, unknown>) : {};
  const execution = record.result && typeof record.result === "object" ? (record.result as Record<string, unknown>) : {};
  const verification = record.verification && typeof record.verification === "object" ? (record.verification as Record<string, unknown>) : {};
  return {
    operationId: typeof proposal.operationId === "string" ? proposal.operationId : undefined,
    executionStatus: typeof execution.status === "string" ? execution.status : undefined,
    verificationStatus: typeof verification.status === "string" ? verification.status : undefined,
    reason: typeof execution.reason === "string" ? execution.reason : undefined,
    recordedAt: Date.now(),
  };
}

function assertNever(value: never): never {
  throw new Error(`unsupported host command ${String(value)}`);
}
