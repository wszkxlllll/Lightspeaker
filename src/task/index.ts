import { join } from "node:path";
import { newId, asApprovalId, asCommandId, asOperationId, asPairingId, asTaskId, stableDigest, stableOperationId } from "../shared/ids.js";
import { SqliteStore } from "../store/sqlite.js";
import { DEFAULT_TASK_SCOPE, normalizeTaskScope, taskEffectAllowed, type PublicTaskContinuation, type TaskApprovalCard, type TaskCommand, type TaskRecoveryOperation, type TaskRecoverySnapshot, type TaskResult, type TaskScope, type TaskScopeInput, type TaskState } from "./types.js";

type TaskPortContext = {
  config?: { dataDir?: string; allowCommit?: boolean };
};

type HostCommand = {
  type: "pause" | "resume" | "cancel" | "revise" | "approve" | "reject" | "replay";
  taskId: string;
  commandId: string;
  pairingId?: string;
  controlGeneration?: number;
  scope?: TaskScopeInput;
  text?: string;
  approvalId?: string;
};

type TaskView = {
  taskId: string;
  status: string;
  revision: number;
  controlGeneration: number;
  /** Durable latest delegation; clarification answers are facts, not replacements. */
  userRequest?: string;
  /** Derived from the durable task.continuation fact; no second memory store. */
  continuation?: PublicTaskContinuation;
  facts?: readonly { key: string; value: unknown; source?: string }[];
  pendingQuestion?: { questionId: string; question: string; revision: number; controlGeneration: number };
  pendingApproval?: {
    approvalId: string;
    operationId?: string;
    revision: number;
    summary: string;
    confirmation?: TaskApprovalCard;
    title?: string;
    action?: string;
    target?: TaskApprovalCard["target"];
    fields?: TaskApprovalCard["fields"];
    differences?: TaskApprovalCard["differences"];
    consequences?: TaskApprovalCard["consequences"];
    speech?: TaskApprovalCard["speech"];
    expiresAt?: number;
  };
  lastResult?: TaskResult;
  scope: TaskScope;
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
  // Keep the startup snapshot available to Host recovery coordination. The
  // store call also revokes stale approvals and re-queues planning work; the
  // returned write operations are never dispatched from this adapter.
  const startupRecovery = store.recover();

  return {
    async create(input: { text: string; pairingId?: string; scope?: TaskScopeInput; continuation?: PublicTaskContinuation }): Promise<TaskView> {
      const taskId = asTaskId(newId("task"));
      const scope = requestedTaskScope(input.scope, context.config?.allowCommit === true);
      store.createOwnedTask(taskId, input.text, asPairingId(input.pairingId ?? "local-host"), undefined, scope);
      const continuation = normalizePublicContinuation(input.continuation);
      if (continuation !== undefined) {
        store.appendEvent(taskId, {
          type: "fact.recorded",
          payload: {
            factId: newId("fact"),
            kind: "task.continuation",
            source: "task",
            payload: continuation,
          },
          occurredAt: Date.now(),
        });
      }
      return toView(store.getTaskState(taskId));
    },

    async view(taskId: string, pairingId?: string): Promise<TaskView | undefined> {
      const state = store.getTaskState(asTaskId(taskId));
      if (state && pairingId !== undefined && state.ownerPairingId !== pairingId) return undefined;
      return state ? toView(state) : undefined;
    },

    async resume(input: { taskId: string; commandId: string; pairingId?: string; controlGeneration?: number }): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
      const taskId = asTaskId(input.taskId);
      const current = store.getTaskState(taskId);
      if (!current) throw new Error(`unknown task ${input.taskId}`);
      if (!input.pairingId) return { accepted: false, reason: "PAIRING_REQUIRED", view: forbiddenView(taskId) };
      if (current.ownerPairingId !== input.pairingId) {
        return { accepted: false, reason: "TASK_OWNER_MISMATCH", view: forbiddenView(taskId) };
      }
      const nextGeneration = current.controlGeneration + 1;
      const result = store.recordCommand({
        commandId: asCommandId(input.commandId),
        pairingId: asPairingId(input.pairingId),
        taskId,
        type: "resume",
        targetRevision: current.revision,
        targetControlGeneration: current.controlGeneration,
        payload: { controlGeneration: input.controlGeneration ?? nextGeneration },
      });
      return { accepted: result.accepted, reason: result.reason, view: toView(result.state) };
    },

    async requestClarification(taskId: string, question: string): Promise<TaskView> {
      const typedTaskId = asTaskId(taskId);
      const current = store.getTaskState(typedTaskId);
      if (!current) throw new Error("unknown task");
      const trimmed = question.trim();
      if (!trimmed) throw new Error("clarification question is empty");
      if (
        current.pendingQuestion?.question === trimmed &&
        current.pendingQuestion.revision === current.revision &&
        current.pendingQuestion.controlGeneration === current.controlGeneration
      ) return toView(current);
      const appended = store.recordClarification({ taskId: typedTaskId, question: trimmed });
      return toView(appended.state);
    },

    async answerClarification(input: {
      taskId: string;
      questionId: string;
      text: string;
      pairingId?: string;
      commandId?: string;
    }): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
      const taskId = asTaskId(input.taskId);
      const current = store.getTaskState(taskId);
      if (!current) throw new Error(`unknown task ${input.taskId}`);
      if (!input.pairingId) return { accepted: false, reason: "PAIRING_REQUIRED", view: forbiddenView(taskId) };
      if (current.ownerPairingId !== input.pairingId) {
        return { accepted: false, reason: "TASK_OWNER_MISMATCH", view: forbiddenView(taskId) };
      }
      const text = input.text.trim();
      if (!input.questionId.trim()) return { accepted: false, reason: "QUESTION_ID_REQUIRED", view: toView(current) };
      if (!text) return { accepted: false, reason: "clarification answer is empty", view: toView(current) };
      const commandId = asCommandId(input.commandId ?? `clarification-answer:${input.questionId}:${stableDigest(text).slice(0, 16)}`);
      const result = store.recordCommand({
        commandId,
        pairingId: asPairingId(input.pairingId),
        taskId,
        type: "answer_clarification",
        targetRevision: current.revision,
        targetControlGeneration: current.controlGeneration,
        payload: { questionId: input.questionId, text },
      });
      return { accepted: result.accepted, reason: result.reason, view: toView(result.state) };
    },

    async command(command: HostCommand): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
      const taskId = asTaskId(command.taskId);
      const current = store.getTaskState(taskId);
      if (!current) throw new Error(`unknown task ${command.taskId}`);
      if (!command.pairingId) return { accepted: false, reason: "PAIRING_REQUIRED", view: forbiddenView(taskId) };
      if (current.ownerPairingId !== command.pairingId) {
        return { accepted: false, reason: "TASK_OWNER_MISMATCH", view: forbiddenView(taskId) };
      }
      if (command.scope !== undefined && command.scope.maxEffect === "commit" && context.config?.allowCommit !== true) {
        return { accepted: false, reason: "TASK_SCOPE_EXCEEDS_SYSTEM_LIMIT", view: toView(current) };
      }
      const taskCommand = toTaskCommand(command, current);
      const result = store.recordCommand(taskCommand);
      return { accepted: result.accepted, reason: result.reason, view: toView(result.state) };
    },

    async revokeApproval(input: { taskId: string; approvalId: string; reason: string; outcome?: "not_dispatched" | "unknown" }): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
      const result = store.revokeApproval({
        taskId: asTaskId(input.taskId),
        approvalId: asApprovalId(input.approvalId),
        reason: input.reason,
        ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
      });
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

    /** Host/Execution hook: protected actions must persist intent before input. */
    async recordIntent(taskId: string, intent: unknown) {
      const record = objectRecord(intent);
      const effect = stringValue(record.effect);
      if (effect === "read" || effect === "draft") return { accepted: true };
      const state = store.getTaskState(asTaskId(taskId));
      if (!state) return { accepted: false, reason: "unknown_task" };
      if (!taskEffectAllowed(state.scope, "commit")) return { accepted: false, reason: "task_scope_forbids_commit" };
      const operationId = stringValue(record.operationId);
      const approvalId = stringValue(record.approvalId);
      if (!operationId || !approvalId) return { accepted: false, reason: "protected_intent_requires_operation_and_approval" };
      const result = await this.registerWriteIntent({
        taskId,
        operationId,
        approvalId,
        ...(numberValue(record.attempt) === undefined ? {} : { attempt: numberValue(record.attempt) }),
      });
      return { accepted: result.accepted, ...(result.reason === undefined ? {} : { reason: result.reason }) };
    },

    async recordDispatch(input: { taskId: string; operationId: string; attempt: number; dispatchToken?: string }) {
      return store.recordDispatch({ ...input, taskId: asTaskId(input.taskId), operationId: asOperationId(input.operationId) });
    },

    async recordReceipt(
      input:
        | {
            taskId: string;
            operationId: string;
            attempt: number;
            outcome: "accepted" | "not_sent" | "unknown" | "rejected";
            details?: unknown;
          }
        | string,
      value?: unknown,
    ) {
      if (typeof input === "string") return this.recordReceiptFact(input, value);
      return store.recordReceipt({ ...input, taskId: asTaskId(input.taskId), operationId: asOperationId(input.operationId) });
    },

    /** Host hook adapter for the Execution receipt shape. */
    async recordReceiptFact(taskId: string, value: unknown): Promise<void> {
      const record = objectRecord(value);
      const result = objectRecord(record.result ?? value);
      // HostRuntime passes the typed ExecutionResult as `{ result }`; its
      // public receipt lives at `result.receipt`, while older adapters passed
      // the compact receipt object directly. Accept both shapes so a durable
      // intent is not left at `intent_registered` merely because the driver
      // returned an uncertain nested receipt.
      const receipt = objectRecord(result.receipt ?? record.receipt);
      const receipts = Array.isArray(result.receipts)
        ? result.receipts
        : Array.isArray(receipt.receipts)
          ? receipt.receipts
          : [];
      const last = objectRecord(receipts.at(-1));
      // Host-bound proposal steps carry the durable business operation. A
      // concrete driver may put a different native request id in its receipt;
      // prefer the bound step whenever the proposal is present, and only use
      // receipt ids for legacy compact receipts without a proposal.
      const proposal = objectRecord(record.proposal);
      const action = objectRecord(proposal.action);
      const steps = Array.isArray(action.steps) ? action.steps : [];
      const proposalStep = objectRecord(steps[0]);
      const operationId = stringValue(proposalStep.operationId)
        || stringValue(proposal.operationId)
        || stringValue(record.operationId)
        || stringValue(last.operationId);
      if (!operationId) return;
      const state = store.getTaskState(asTaskId(taskId));
      const operation = state?.operations[operationId];
      if (!operation) return;
      const status = stringValue(last.status) || stringValue(receipt.status) || stringValue(result.status);
      const outcome = status === "performed" || status === "accepted"
        ? "accepted"
        : status === "possibly-dispatched" || status === "uncertain"
          ? "unknown"
          : "not_sent";
      if ((outcome === "accepted" || outcome === "unknown") && operation.status === "intent_registered") {
        store.recordDispatch({ taskId: asTaskId(taskId), operationId: asOperationId(operationId), attempt: operation.attempt });
      }
      if (["intent_registered", "dispatched", "unknown"].includes(operation.status)) {
        store.recordReceipt({
          taskId: asTaskId(taskId),
          operationId: asOperationId(operationId),
          attempt: operation.attempt,
          outcome,
          details: { status, reason: stringValue(last.reason) || stringValue(record.reason) },
        });
      }
    },

    async recordVerification(
      input:
        | {
            taskId: string;
            operationId: string;
            result: "verified" | "mismatch" | "unknown";
            details?: unknown;
          }
        | string,
      value?: unknown,
    ) {
      if (typeof input === "string") return this.recordVerificationFact(input, value);
      return store.recordVerification({
        ...input,
        taskId: asTaskId(input.taskId),
        operationId: asOperationId(input.operationId),
        ...(input.details === undefined ? {} : { details: redactVerificationDetails(input.details) }),
      });
    },

    /** Host hook adapter for the public verifier result. */
    async recordVerificationFact(taskId: string, value: unknown): Promise<void> {
      const record = objectRecord(value);
      const proposal = objectRecord(record.proposal);
      const verification = objectRecord(record.verification ?? value);
      const state = store.getTaskState(asTaskId(taskId));
      if (!state) throw new Error("TASK_VERIFICATION_UNKNOWN_TASK");
      assertVerificationBinding(taskId, state, record, proposal, verification);
      const operationId = resolveVerificationOperationId(record, proposal, verification);
      const operation = state.operations[operationId];
      if (!operation) throw new Error(`TASK_VERIFICATION_UNKNOWN_OPERATION:${operationId}`);
      if (operation.taskId !== state.taskId) throw new Error(`TASK_VERIFICATION_OPERATION_TASK_MISMATCH:${operationId}`);
      // Independent verification may arrive after a user revision. The old
      // write remains bound to its own operation record; only a future
      // operation is invalid. Verification never grants the new revision a
      // permit or dispatch path.
      if (operation.revision > state.revision || operation.controlGeneration > state.controlGeneration) {
        throw new Error(`TASK_VERIFICATION_STALE_OPERATION:${operationId}`);
      }
      if (!["dispatched", "unknown"].includes(operation.status)) {
        throw new Error(`TASK_VERIFICATION_OPERATION_NOT_PENDING:${operationId}:${operation.status}`);
      }
      const status = stringValue(verification.status);
      const verificationResult = objectRecord(verification.result);
      const nestedStatus = stringValue(verificationResult.status);
      // GenericVerifier returns a public mismatch inside an outer
      // `unconfirmed` envelope. That is concrete negative evidence, not an
      // indeterminate delivery state. Keep the stricter rule for success:
      // only the outer Host verifier status `confirmed` can mark verified.
      const result = isTrustedVerificationMismatch(verificationResult, operationId)
        ? "mismatch"
        : status === "confirmed" && (nestedStatus === "" || nestedStatus === "confirmed" || nestedStatus === "verified")
          ? "verified"
          : nestedStatus === "failed"
            ? "mismatch"
            : "unknown";
      store.recordVerification({ taskId: asTaskId(taskId), operationId: asOperationId(operationId), result, details: redactExecutionFact(value, operationId) });
    },

    async finishTask(input: {
      taskId: string;
      status: "completed" | "failed" | "cancelled";
      reason: string;
      evidence?: unknown;
      operationId?: string;
      write?: boolean;
      result?: TaskResult;
    }) {
      return store.finishTask({
        taskId: asTaskId(input.taskId),
        status: input.status,
        reason: input.reason,
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(input.write === undefined ? {} : { write: input.write }),
        ...(input.operationId === undefined ? {} : { operationId: asOperationId(input.operationId) }),
        ...(input.result === undefined ? {} : { result: input.result }),
      });
    },

    async finish(taskId: string, value: unknown): Promise<{ accepted: boolean; reason?: string; view?: TaskView }> {
      const record = objectRecord(value);
      const status = stringValue(record.status);
      const state = store.getTaskState(asTaskId(taskId));
      if (!state) return { accepted: false, reason: "TASK_NOT_FOUND" };
      const explicitEvidence = record.evidence;
      const safeEvidence = explicitEvidence === undefined ? undefined : redactVerificationDetails(explicitEvidence);
      const operationId = stringValue(record.operationId);
      const operation = operationId ? state.operations[operationId] : undefined;
      const summary = (stringValue(record.summary) || stringValue(record.reason) || (status === "success" ? "completed" : "blocked")).slice(0, 2_000);
      const outcome = status === "success" ? "succeeded" : status === "partial" ? "partial" : status === "blocked" ? "unknown" : "failed";
      const sourceUrl = publicContinuationUrl(objectRecord(safeEvidence).sourceUrl);
      const persistedReadEvidence = state.facts.find((fact) =>
        /^(?:read|observation)\./u.test(fact.kind) &&
        fact.revision === state.revision &&
        fact.controlGeneration === state.controlGeneration &&
        fact.source !== "agent" &&
        fact.source !== "model",
      );
      const result = await this.finishTask({
        taskId,
        status: status === "success" || status === "partial" ? "completed" : "failed",
        reason: summary,
        ...(safeEvidence === undefined && persistedReadEvidence === undefined
          ? {}
          : { evidence: safeEvidence ?? { kind: persistedReadEvidence?.kind, factId: persistedReadEvidence?.factId, source: persistedReadEvidence?.source } }),
        ...(operationId ? { operationId } : {}),
        ...(operation?.kind === "commit" ? { write: true } : {}),
        result: {
          outcome,
          text: summary,
          checkedAt: Date.now(),
          source: "agent",
          ...(operationId ? { operationId: asOperationId(operationId) } : {}),
          ...(sourceUrl === undefined ? {} : { sourceUrl }),
        },
      });
      const latest = store.getTaskState(asTaskId(taskId));
      return {
        accepted: result.accepted,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        ...(latest === undefined ? {} : { view: toView(latest) }),
      };
    },

    async fail(taskId: string, reason: string): Promise<void> {
      const text = (reason.trim() || "任务未完成").slice(0, 2_000);
      await this.finishTask({
        taskId,
        status: "failed",
        reason: text,
        evidence: { reason: text, blocked: true },
        result: { outcome: "failed", text, checkedAt: Date.now(), source: "task" },
      });
    },

    recover(): TaskRecoverySnapshot {
      return {
        tasks: startupRecovery.tasks,
        operations: startupRecovery.operations.map((operation): TaskRecoveryOperation => ({
          taskId: operation.taskId,
          operationId: operation.operationId,
          status: operation.status as TaskRecoveryOperation["status"],
          action: operation.action,
          attempt: operation.attempt,
        })),
        readyWork: startupRecovery.readyWork,
      };
    },

    async requestApproval(
      taskId: string,
      approval: { approvalId: string; summary: string; expiresAt?: number; operationId?: string; confirmation?: TaskApprovalCard },
    ): Promise<void> {
      const typedTaskId = asTaskId(taskId);
      const state = store.getTaskState(typedTaskId);
      if (!state) throw new Error(`unknown task ${taskId}`);
      if (!taskEffectAllowed(state.scope, "commit")) throw new Error("TASK_SCOPE_FORBIDS_COMMIT");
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
          ...(approval.confirmation === undefined ? {} : { confirmation: toTaskApprovalCard(approval.confirmation) }),
          expiresAt: approval.expiresAt,
        });
      }
    },

    async recordExecution(taskId: string, result: unknown): Promise<void> {
      const state = store.getTaskState(asTaskId(taskId));
      if (!state) return;
      const safe = {
        ...redactExecutionFact(result),
        revision: state.revision,
        controlGeneration: state.controlGeneration,
      };
      store.appendEvent(asTaskId(taskId), {
        type: "fact.recorded",
        payload: { factId: newId("fact"), kind: "execution", source: "host", payload: safe, revision: state.revision, controlGeneration: state.controlGeneration },
        occurredAt: Date.now(),
      });
    },

    async recordFact(taskId: string, fact: { kind: string; source: string; payload: unknown }): Promise<void> {
      const state = store.getTaskState(asTaskId(taskId));
      if (!state) return;
      store.appendEvent(asTaskId(taskId), {
        type: "fact.recorded",
        payload: { factId: newId("fact"), kind: fact.kind, source: fact.source, payload: fact.payload, revision: state.revision, controlGeneration: state.controlGeneration },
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
    case "resume":
      return {
        ...base,
        type: "resume",
        payload: { controlGeneration: command.controlGeneration ?? state.controlGeneration + 1 },
      };
    case "cancel":
      return { ...base, type: "terminate", payload: { reason: "user cancelled task" } };
    case "revise":
      return { ...base, type: "accept_requirement", payload: { request: command.text ?? "", ...(command.scope === undefined ? {} : { scope: normalizeTaskScope(command.scope) }) } };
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
  const continuationFact = [...state.facts].reverse().find((fact) => fact.kind === "task.continuation");
  return {
    taskId: state.taskId,
    status: state.status === "completed" ? "succeeded" : state.status,
    revision: state.revision,
    controlGeneration: state.controlGeneration,
    userRequest: state.requirement.latest,
    ...(continuationFact?.payload && typeof continuationFact.payload === "object" ? { continuation: structuredClone(continuationFact.payload) as PublicTaskContinuation } : {}),
    scope: structuredClone(state.scope),
    // Continuation is exposed through the AgentTaskMemory-shaped field above;
    // keep it out of the ordinary facts list so the model receives one copy.
    facts: state.facts.filter((fact) => fact.kind !== "task.continuation").map((fact) => ({ key: fact.kind, value: fact.payload, source: fact.source })),
    ...(state.pendingQuestion === undefined ? {} : { pendingQuestion: structuredClone(state.pendingQuestion) }),
    ...(pending
      ? {
          pendingApproval: {
            approvalId: pending.approvalId,
            operationId: pending.operationId,
            revision: pending.revision,
            summary: summaryText(pending.summary),
            ...(pending.confirmation === undefined ? {} : { confirmation: pending.confirmation }),
            ...(pending.confirmation === undefined ? {} : {
              title: pending.confirmation.title,
              action: pending.confirmation.action,
              target: pending.confirmation.target,
              fields: pending.confirmation.fields,
              differences: pending.confirmation.differences,
              consequences: pending.confirmation.consequences,
              speech: pending.confirmation.speech,
            }),
            ...(pending.expiresAt === undefined ? {} : { expiresAt: pending.expiresAt }),
          },
        }
      : {}),
    ...(state.lastResult === undefined
      ? (state.lastOutcome === undefined ? {} : { lastResult: { outcome: "unknown" as const, text: state.lastOutcome, checkedAt: state.updatedAt, source: "task" } })
      : { lastResult: structuredClone(state.lastResult) }),
  };
}

function forbiddenView(taskId: TaskState["taskId"]): TaskView {
  return { taskId, status: "forbidden", revision: 0, controlGeneration: 0, scope: DEFAULT_TASK_SCOPE, facts: [] };
}

function requestedTaskScope(value: TaskScopeInput | undefined, systemAllowsCommit: boolean): TaskScope {
  const scope = normalizeTaskScope(value);
  if (scope.maxEffect === "commit" && !systemAllowsCommit) throw new Error("TASK_SCOPE_EXCEEDS_SYSTEM_LIMIT");
  return scope;
}

function summaryText(summary: unknown): string {
  if (typeof summary === "string") return summary;
  try {
    return JSON.stringify(summary);
  } catch {
    return "当前操作需要确认";
  }
}

function toTaskApprovalCard(card: TaskApprovalCard): TaskApprovalCard {
  return {
    approvalId: card.approvalId,
    operationId: card.operationId,
    taskId: card.taskId,
    revision: card.revision,
    title: card.title,
    action: card.action,
    effect: card.effect,
    target: { kind: card.target.kind, displayName: card.target.displayName },
    fields: card.fields.map((field) => ({
      key: field.key,
      label: field.label,
      value: field.value,
      ...(field.changed === undefined ? {} : { changed: field.changed }),
      ...(field.redacted === undefined ? {} : { redacted: field.redacted }),
      ...(field.truncated === undefined ? {} : { truncated: field.truncated }),
      ...(field.segments === undefined ? {} : { segments: [...field.segments] }),
    })),
    differences: card.differences.map((difference) => ({
      key: difference.key,
      label: difference.label,
      kind: difference.kind,
      ...(difference.before === undefined ? {} : { before: difference.before }),
      ...(difference.after === undefined ? {} : { after: difference.after }),
      ...(difference.beforeRedacted === undefined ? {} : { beforeRedacted: difference.beforeRedacted }),
      ...(difference.afterRedacted === undefined ? {} : { afterRedacted: difference.afterRedacted }),
      ...(difference.beforeTruncated === undefined ? {} : { beforeTruncated: difference.beforeTruncated }),
      ...(difference.afterTruncated === undefined ? {} : { afterTruncated: difference.afterTruncated }),
      ...(difference.beforeSegments === undefined ? {} : { beforeSegments: [...difference.beforeSegments] }),
      ...(difference.afterSegments === undefined ? {} : { afterSegments: [...difference.afterSegments] }),
    })),
    consequences: card.consequences.map((consequence) => ({
      kind: consequence.kind,
      label: consequence.label,
      value: consequence.value,
      status: consequence.status,
      requiresSeparateDecision: consequence.requiresSeparateDecision,
      ...(consequence.redacted === undefined ? {} : { redacted: consequence.redacted }),
      ...(consequence.truncated === undefined ? {} : { truncated: consequence.truncated }),
      ...(consequence.segments === undefined ? {} : { segments: [...consequence.segments] }),
    })),
    completeness: { complete: card.completeness.complete, missing: [...card.completeness.missing], uncertain: [...card.completeness.uncertain] },
    speech: { text: card.speech.text, segments: [...card.speech.segments], complete: card.speech.complete },
    ...(card.screenImage === undefined ? {} : { screenImage: { available: true as const, label: card.screenImage.label } }),
  };
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function isTrustedVerificationMismatch(result: Record<string, unknown>, operationId: string): boolean {
  if (stringValue(result.status) !== "mismatch") return false;
  const resultOperationId = stringValue(result.operationId);
  if (resultOperationId && resultOperationId !== operationId) return false;
  return result.canReportSuccess !== true;
}

function redactExecutionFact(result: unknown, operationIdOverride?: string): Record<string, unknown> {
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const proposal = record.proposal && typeof record.proposal === "object" ? (record.proposal as Record<string, unknown>) : {};
  const execution = record.result && typeof record.result === "object" ? (record.result as Record<string, unknown>) : {};
  const verification = record.verification && typeof record.verification === "object" ? (record.verification as Record<string, unknown>) : {};
  const verificationResult = verification.result;
  const verificationResultRecord = verificationResult && typeof verificationResult === "object" && !Array.isArray(verificationResult)
    ? verificationResult as Record<string, unknown>
    : undefined;
  const verificationText = typeof verificationResult === "string"
    ? verificationResult
    : verificationResultRecord !== undefined
      ? stringValue(verificationResultRecord.summary) || stringValue(verificationResultRecord.text)
      : "";
  const businessVerified = verification.businessVerified === true
    || verificationResultRecord?.businessVerified === true
    || verificationResultRecord?.status === "verified";
  const steps = objectRecord(proposal.action).steps;
  const effects = Array.isArray(steps)
    ? [...new Set(steps.map((step) => stringValue(objectRecord(step).effect)).filter((effect) => effect === "read" || effect === "draft" || effect === "commit" || effect === "unknown"))]
    : [];
  return {
    operationId: operationIdOverride || (typeof proposal.operationId === "string" ? proposal.operationId : undefined),
    executionStatus: typeof execution.status === "string" ? execution.status : undefined,
    ...(effects.length === 1 ? { effect: effects[0] } : effects.length > 1 ? { effects } : {}),
    verificationStatus: typeof verification.status === "string" ? verification.status : undefined,
    ...(businessVerified ? { businessVerified: true } : {}),
    ...(verificationText ? { verificationSummary: verificationText.slice(0, 1_000) } : {}),
    reason: typeof execution.reason === "string" ? execution.reason : undefined,
    recordedAt: Date.now(),
  };
}

type VerificationCandidate = { value: string; path: string };

function resolveVerificationOperationId(
  record: Record<string, unknown>,
  proposal: Record<string, unknown>,
  verification: Record<string, unknown>,
): string {
  const candidates: VerificationCandidate[] = [];
  const add = (path: string, value: unknown) => {
    const operationId = stringValue(value);
    if (operationId) candidates.push({ value: operationId, path });
  };

  add("operationId", record.operationId);
  add("proposal.operationId", proposal.operationId);
  const action = objectRecord(proposal.action);
  add("proposal.action.operationId", action.operationId);
  add("verification.operationId", verification.operationId);
  const verificationResult = objectRecord(verification.result);
  add("verification.result.operationId", verificationResult.operationId);
  add("result.operationId", objectRecord(record.result).operationId);

  const steps = action.steps;
  if (Array.isArray(steps)) {
    const stepCandidates: VerificationCandidate[] = [];
    steps.forEach((step, index) => {
      const stepRecord = objectRecord(step);
      const operationId = stringValue(stepRecord.operationId);
      if (operationId) stepCandidates.push({ value: operationId, path: `proposal.action.steps[${index}].operationId` });
    });
    if (stepCandidates.length > 0) {
      if (steps.length !== 1) {
        throw new Error("TASK_VERIFICATION_OPERATION_AMBIGUOUS:proposal.action.steps must contain exactly one step");
      }
      candidates.push(...stepCandidates);
    }
  }

  const unique = new Map<string, VerificationCandidate[]>();
  for (const candidate of candidates) {
    const same = unique.get(candidate.value) ?? [];
    same.push(candidate);
    unique.set(candidate.value, same);
  }
  if (unique.size === 0) throw new Error("TASK_VERIFICATION_OPERATION_REQUIRED");
  if (unique.size > 1) {
    const details = [...unique.entries()].map(([value, entries]) => `${entries[0].path}=${value}`).join(",");
    throw new Error(`TASK_VERIFICATION_OPERATION_CONFLICT:${details}`);
  }
  return [...unique.keys()][0];
}

function assertVerificationBinding(
  taskId: string,
  state: TaskState,
  record: Record<string, unknown>,
  proposal: Record<string, unknown>,
  verification: Record<string, unknown>,
): void {
  const bindings: Array<{ path: string; value: Record<string, unknown> }> = [
    { path: "payload", value: record },
    { path: "proposal", value: proposal },
    { path: "verification", value: verification },
    { path: "proposal.action", value: objectRecord(proposal.action) },
    { path: "verification.result", value: objectRecord(verification.result) },
    { path: "result", value: objectRecord(record.result) },
  ];
  for (const binding of bindings) {
    const suppliedTaskId = stringValue(binding.value.taskId);
    if (suppliedTaskId && suppliedTaskId !== taskId) {
      throw new Error(`TASK_VERIFICATION_TASK_MISMATCH:${binding.path}`);
    }
    for (const key of ["pairingId", "ownerPairingId"] as const) {
      const suppliedOwner = stringValue(binding.value[key]);
      if (suppliedOwner && suppliedOwner !== state.ownerPairingId) {
        throw new Error(`TASK_VERIFICATION_OWNER_MISMATCH:${binding.path}.${key}`);
      }
    }
    const suppliedRevision = numberValue(binding.value.revision);
    if (suppliedRevision !== undefined && suppliedRevision !== state.revision) {
      throw new Error(`TASK_VERIFICATION_REVISION_MISMATCH:${binding.path}`);
    }
    const suppliedGeneration = numberValue(binding.value.controlGeneration ?? binding.value.generation);
    if (suppliedGeneration !== undefined && suppliedGeneration !== state.controlGeneration) {
      throw new Error(`TASK_VERIFICATION_GENERATION_MISMATCH:${binding.path}`);
    }
  }
}

function redactVerificationDetails(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.slice(0, 1_000);
  if (Array.isArray(value)) return value.slice(0, 40).map(redactVerificationDetails);
  if (!value || typeof value !== "object") return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
    if (/password|secret|token|cookie|authorization|private.?key|raw|body|content|screenshot|audio/iu.test(key)) continue;
    if (key === "sourceUrl") {
      const safeUrl = publicContinuationUrl(entry);
      if (safeUrl !== undefined) output[key] = safeUrl;
      continue;
    }
    output[key] = redactVerificationDetails(entry);
  }
  return output;
}

function normalizePublicContinuation(value: PublicTaskContinuation | undefined): PublicTaskContinuation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const parentTaskId = cleanContinuationPart(value.parentTaskId, 180);
  const originalRequest = cleanContinuationText(value.originalRequest, 1_200);
  const previousRequests = Array.isArray(value.previousRequests)
    ? value.previousRequests.map((request) => cleanContinuationText(request, 800)).filter((request): request is string => request !== undefined).slice(-4)
    : undefined;
  const answer = value.latestAnswer;
  const summary = answer && typeof answer === "object" ? cleanContinuationText(answer.summary, 2_000) : undefined;
  const revision = answer && typeof answer === "object" && Number.isSafeInteger(answer.revision) && answer.revision >= 0 ? answer.revision : undefined;
  const status = answer?.status === "success" || answer?.status === "partial" || answer?.status === "blocked" ? answer.status : undefined;
  const sourceUrl = publicContinuationUrl(answer?.sourceUrl);
  const observationId = cleanContinuationPart(answer?.observationId, 180);
  const sourceKind = answer?.sourceKind === "body" || answer?.sourceKind === "controls" || answer?.sourceKind === "authorized-screen" ? answer.sourceKind : undefined;
  const latestProgress = cleanContinuationText(value.latestProgress, 500);
  if (!parentTaskId && !originalRequest && !previousRequests?.length && !summary) return undefined;
  return {
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    ...(originalRequest === undefined ? {} : { originalRequest }),
    ...(previousRequests?.length ? { previousRequests } : {}),
    ...(summary === undefined || status === undefined || revision === undefined
      ? {}
      : {
          latestAnswer: {
            status,
            summary,
            revision,
            ...(observationId === undefined ? {} : { observationId }),
            ...(sourceUrl === undefined ? {} : { sourceUrl }),
            ...(sourceKind === undefined ? {} : { sourceKind }),
          },
        }),
    ...(latestProgress === undefined ? {} : { latestProgress }),
  };
}

function cleanContinuationPart(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  return clean ? clean.slice(0, limit) : undefined;
}

function cleanContinuationText(value: unknown, limit: number): string | undefined {
  const clean = cleanContinuationPart(value, limit);
  if (clean === undefined) return undefined;
  return clean
    .replace(/-----BEGIN[\s\S]*?-----END[^-]+-----/giu, "[redacted credential]")
    .replace(/((?:password|passwd|passcode|token|secret|api[_ -]?key|authorization|csrf|密码|口令|令牌|密钥)\s*(?:is|是|为|[:=])\s*)(?:Bearer\s+)?[^\s,，;；。.!！?？]+/giu, "$1[redacted]")
    .replace(/(Bearer\s+)[^\s,，;；]+/giu, "$1[redacted]")
    .slice(0, limit);
}

function publicContinuationUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin.slice(0, 500);
  } catch {
    return undefined;
  }
}

function assertNever(value: never): never {
  throw new Error(`unsupported host command ${String(value)}`);
}
