import type {
  ApprovalId,
  CommandId,
  EventId,
  OperationId,
  PairingId,
  TaskId,
  WorkItemId,
} from "../shared/ids.js";

/**
 * Public-only approval card persisted with a task.  It deliberately omits
 * Review's private binding reference; Task never needs that capability to
 * render or recover the phone-facing card.
 */
export interface TaskApprovalCard {
  approvalId: string;
  operationId: string;
  taskId: string;
  revision: number;
  title: string;
  action: string;
  effect: "commit";
  target: { kind: string; displayName: string };
  fields: readonly { key: string; label: string; value: string; changed?: boolean; redacted?: boolean; truncated?: boolean; segments?: readonly string[] }[];
  differences: readonly { key: string; label: string; kind: "added" | "removed" | "changed" | "unchanged"; before?: string; after?: string; beforeRedacted?: boolean; afterRedacted?: boolean; beforeTruncated?: boolean; afterTruncated?: boolean; beforeSegments?: readonly string[]; afterSegments?: readonly string[] }[];
  consequences: readonly { kind: string; label: string; value: string; status: "confirmed" | "possible" | "unknown"; requiresSeparateDecision: boolean; redacted?: boolean; truncated?: boolean; segments?: readonly string[] }[];
  completeness: { complete: boolean; missing: readonly string[]; uncertain: readonly string[] };
  speech: { text: string; segments: readonly string[]; complete: boolean };
  /** Metadata only; the screenshot is fetched via the authenticated phone route. */
  screenImage?: { available: true; label: string };
}

export type TaskLifecycle =
  | "active"
  | "paused"
  | "waiting_user"
  | "waiting_approval"
  | "waiting_verification"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * Durable ceiling for one task's requested operation.  This is narrower than
 * the Host/system capability and is never inferred from natural-language
 * task text.  A missing value in an old event/snapshot is read-only.
 */
export type TaskOperationEffect = "read" | "draft" | "commit";

export interface TaskScope {
  readonly maxEffect: TaskOperationEffect;
  readonly allowedTargetKinds?: readonly string[];
  /** Compatibility projection for Host/Review; maxEffect is authoritative. */
  readonly allowCommit: boolean;
  readonly explicit?: boolean;
}

export type TaskScopeInput = Partial<Pick<TaskScope, "maxEffect" | "allowCommit" | "explicit">> & Pick<TaskScope, "allowedTargetKinds">;

export const DEFAULT_TASK_SCOPE: TaskScope = Object.freeze({ maxEffect: "read", allowCommit: false, explicit: true });

export function normalizeTaskScope(value: unknown): TaskScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return DEFAULT_TASK_SCOPE;
  const record = value as { maxEffect?: unknown; allowedTargetKinds?: unknown };
  const maxEffect: TaskOperationEffect = record.maxEffect === "commit" || record.maxEffect === "draft" || record.maxEffect === "read" ? record.maxEffect : "read";
  const allowedTargetKinds = Array.isArray(record.allowedTargetKinds)
    ? [...new Set(record.allowedTargetKinds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))]
    : undefined;
  return {
    maxEffect,
    allowCommit: maxEffect === "commit",
    explicit: true,
    ...(allowedTargetKinds === undefined ? {} : { allowedTargetKinds }),
  };
}

export function taskEffectAllowed(scope: TaskScope, effect: "read" | "draft" | "commit"): boolean {
  const rank = { read: 0, draft: 1, commit: 2 } as const;
  return rank[effect] <= rank[scope.maxEffect];
}

export type ApprovalStatus = "pending" | "approved" | "rejected" | "revoked";

export type OperationLifecycle =
  | "planned"
  | "intent_registered"
  | "dispatched"
  | "not_dispatched"
  | "unknown"
  | "verified"
  | "mismatch"
  | "rejected"
  | "cancelled";

export type WorkLifecycle = "ready" | "claimed" | "waiting" | "completed" | "cancelled";

export interface TaskRequirement {
  original: string;
  latest: string;
  acceptedAt: number;
}

export interface ApprovalRecord {
  approvalId: ApprovalId;
  taskId: TaskId;
  operationId: OperationId;
  revision: number;
  controlGeneration: number;
  summary: unknown;
  confirmation?: TaskApprovalCard;
  status: ApprovalStatus;
  issuedAt: number;
  expiresAt?: number;
  decisionId?: string;
  decisionChannel?: "button" | "voice" | "text" | "system";
  decidedAt?: number;
  consumedAt?: number;
}

export interface OperationReceipt {
  outcome: "accepted" | "not_sent" | "unknown" | "rejected";
  details?: unknown;
  receivedAt: number;
}

export interface OperationVerification {
  result: "verified" | "mismatch" | "unknown";
  details?: unknown;
  checkedAt: number;
}

export interface OperationRecord {
  operationId: OperationId;
  taskId: TaskId;
  kind: string;
  targetKey: string;
  revision: number;
  controlGeneration: number;
  approvalId?: ApprovalId;
  status: OperationLifecycle;
  attempt: number;
  intentAt?: number;
  dispatchedAt?: number;
  dispatchToken?: string;
  receipt?: OperationReceipt;
  verification?: OperationVerification;
}

/** Host-start recovery view. It contains durable operation state only; it is
 * never projected to the model or phone surfaces. */
export interface TaskRecoveryOperation {
  taskId: TaskId;
  operationId: OperationId;
  status: "intent_registered" | "dispatched" | "unknown";
  action: "check_before_dispatch" | "verify_before_any_retry";
  attempt: number;
}

export interface TaskRecoverySnapshot {
  tasks: readonly TaskState[];
  operations: readonly TaskRecoveryOperation[];
  readyWork: readonly WorkItem[];
}

export interface TaskFact {
  factId: string;
  kind: string;
  source: string;
  payload: unknown;
  revision?: number;
  controlGeneration?: number;
  recordedAt: number;
}

export interface TaskQuestion {
  questionId: string;
  question: string;
  revision: number;
  controlGeneration: number;
  askedAt: number;
}

export interface TaskResult {
  outcome: "succeeded" | "partial" | "failed" | "cancelled" | "unknown";
  text: string;
  checkedAt: number;
  source: string;
  operationId?: OperationId;
  verified?: boolean;
  /** Public origin only; query strings and private paths are never persisted. */
  sourceUrl?: string;
}

/**
 * Public, read-only lineage attached to a fresh follow-up Task.  Task stores
 * this under the ordinary `task.continuation` fact key so the existing
 * HostAgentPort facts path can project it to the model.  It is context only:
 * it carries no scope, approval, browser target, receipt, or dispatch right.
 */
export interface PublicTaskContinuation {
  /** Stable lineage is for audit only; Agent ignores it as a permission. */
  readonly parentTaskId?: string;
  /** Shape intentionally matches AgentTaskMemory for the existing HostAgentPort edge. */
  readonly originalRequest?: string;
  readonly previousRequests?: readonly string[];
  readonly latestAnswer?: {
    readonly status: "success" | "partial" | "blocked";
    readonly summary: string;
    readonly revision: number;
    readonly observationId?: string;
    readonly sourceUrl?: string;
    readonly sourceKind?: "body" | "controls" | "authorized-screen";
  };
  readonly latestProgress?: string;
}

export interface WorkItem {
  workItemId: WorkItemId;
  taskId: TaskId;
  kind: string;
  operationId?: OperationId;
  revision: number;
  controlGeneration: number;
  status: WorkLifecycle;
  wakeAt?: number;
  claimedBy?: string;
  claimedAt?: number;
  details?: unknown;
}

export interface TaskState {
  schemaVersion: 1;
  taskId: TaskId;
  /** Pairing/session that created the task; kept private to Host/Task. */
  ownerPairingId: PairingId;
  scope: TaskScope;
  createdAt: number;
  updatedAt: number;
  sequence: number;
  revision: number;
  controlGeneration: number;
  status: TaskLifecycle;
  requirement: TaskRequirement;
  approvals: Record<string, ApprovalRecord>;
  operations: Record<string, OperationRecord>;
  work: Record<string, WorkItem>;
  facts: TaskFact[];
  pendingQuestion?: TaskQuestion;
  lastResult?: TaskResult;
  lastOutcome?: string;
}

export interface TaskEventBase<TType extends string, TPayload> {
  type: TType;
  payload: TPayload;
  occurredAt: number;
  eventId?: EventId;
}

export type TaskEventInput =
  | TaskEventBase<"task.created", { originalRequest: string; ownerPairingId?: PairingId; scope?: TaskScope }>
  | TaskEventBase<"task.requirement.accepted", { request: string; revision: number; scope?: TaskScope }>
  | TaskEventBase<
      "task.clarification.requested",
      { questionId: string; question: string; revision: number; controlGeneration: number }
    >
  | TaskEventBase<
      "task.clarification.answered",
      { questionId: string; text: string; factId: string; revision: number; controlGeneration: number }
    >
  | TaskEventBase<"task.paused", { reason: string; controlGeneration: number }>
  | TaskEventBase<"task.resumed", { controlGeneration: number }>
  | TaskEventBase<
      "task.terminated",
      { status: "completed" | "failed" | "cancelled"; reason: string; result?: TaskResult }
    >
  | TaskEventBase<
      "proposal.recorded",
      {
        proposalId: string;
        revision: number;
        controlGeneration: number;
        kind: string;
        payload: unknown;
      }
    >
  | TaskEventBase<
      "approval.issued",
      {
        approvalId: ApprovalId;
        operationId: OperationId;
        revision: number;
        controlGeneration: number;
        summary: unknown;
        confirmation?: TaskApprovalCard;
        expiresAt?: number;
      }
    >
  | TaskEventBase<
      "approval.decided",
      {
        approvalId: ApprovalId;
        decisionId: string;
        decision: "approved" | "rejected";
        channel: "button" | "voice" | "text" | "system";
      }
    >
  | TaskEventBase<"approval.revoked", { approvalId: ApprovalId; reason: string; outcome?: "not_dispatched" | "unknown" }>
  | TaskEventBase<
      "operation.created",
      {
        operationId: OperationId;
        kind: string;
        targetKey: string;
        revision: number;
        controlGeneration: number;
        approvalId?: ApprovalId;
      }
    >
  | TaskEventBase<
      "operation.intent.registered",
      { operationId: OperationId; approvalId: ApprovalId; attempt: number }
    >
  | TaskEventBase<
      "operation.dispatched",
      { operationId: OperationId; attempt: number; dispatchToken?: string }
    >
  | TaskEventBase<
      "operation.receipt.recorded",
      {
        operationId: OperationId;
        attempt: number;
        outcome: OperationReceipt["outcome"];
        details?: unknown;
      }
    >
  | TaskEventBase<
      "operation.verification.recorded",
      { operationId: OperationId; result: OperationVerification["result"]; details?: unknown }
    >
  | TaskEventBase<
      "fact.recorded",
      { factId: string; kind: string; source: string; payload: unknown; revision?: number; controlGeneration?: number }
    >
  | TaskEventBase<
      "work.registered",
      {
        workItemId: WorkItemId;
        kind: string;
        operationId?: OperationId;
        revision: number;
        controlGeneration: number;
        wakeAt?: number;
        details?: unknown;
      }
    >
  | TaskEventBase<"work.claimed", { workItemId: WorkItemId; workerId: string }>
  | TaskEventBase<"work.recovered", { workItemId: WorkItemId; reason: string }>
  | TaskEventBase<"work.completed", { workItemId: WorkItemId; outcome: "completed" | "waiting" | "cancelled" }>;

export type TaskEvent = TaskEventInput extends infer TEvent
  ? TEvent extends TaskEventBase<infer TType, infer TPayload>
    ? {
        taskId: TaskId;
        sequence: number;
        eventId: EventId;
        type: TType;
        payload: TPayload;
        occurredAt: number;
      }
    : never
  : never;

export interface TaskCommandBase<TType extends string, TPayload> {
  commandId: CommandId;
  pairingId: PairingId;
  taskId: TaskId;
  type: TType;
  payload: TPayload;
  targetRevision?: number;
  targetControlGeneration?: number;
  sentAt?: number;
}

export type TaskCommand =
  | TaskCommandBase<"pause", { reason: string }>
  | TaskCommandBase<"resume", { controlGeneration: number }>
  | TaskCommandBase<"accept_requirement", { request: string; scope?: TaskScope }>
  | TaskCommandBase<"answer_clarification", { questionId: string; text: string }>
  | TaskCommandBase<
      "decide_approval",
      {
        approvalId: ApprovalId;
        decisionId: string;
        decision: "approved" | "rejected";
        channel: "button" | "voice" | "text" | "system";
      }
    >
  | TaskCommandBase<"replay", { approvalId: ApprovalId }>
  | TaskCommandBase<"terminate", { reason: string }>;

export interface StoredCommandResult {
  accepted: boolean;
  reason?: string;
  state: TaskState;
  events: TaskEvent[];
}

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskLifecycle> = new Set([
  "completed",
  "failed",
  "cancelled",
]);
