import { createHash, randomUUID } from "node:crypto";

/** Identifiers are kept as strings at the module boundary so adapters do not share a domain object. */
export type TaskId = string & { readonly __taskId: unique symbol };
export type EventId = string & { readonly __eventId: unique symbol };
export type CommandId = string & { readonly __commandId: unique symbol };
export type PairingId = string & { readonly __pairingId: unique symbol };
export type ApprovalId = string & { readonly __approvalId: unique symbol };
export type OperationId = string & { readonly __operationId: unique symbol };
export type ActionId = string & { readonly __actionId: unique symbol };
export type WorkItemId = string & { readonly __workItemId: unique symbol };

export function asTaskId(value: string): TaskId {
  return value as TaskId;
}

export function asEventId(value: string): EventId {
  return value as EventId;
}

export function asCommandId(value: string): CommandId {
  return value as CommandId;
}

export function asPairingId(value: string): PairingId {
  return value as PairingId;
}

export function asApprovalId(value: string): ApprovalId {
  return value as ApprovalId;
}

export function asOperationId(value: string): OperationId {
  return value as OperationId;
}

export function asActionId(value: string): ActionId {
  return value as ActionId;
}

export function asWorkItemId(value: string): WorkItemId {
  return value as WorkItemId;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

/**
 * The operation key describes the business consequence, not the UI gesture.
 * Thus a retry through a different button or coordinate cannot create a new
 * operation id, while an explicitly new user request can use a new key.
 */
export function stableOperationId(taskId: TaskId | string, operationKey: string): OperationId {
  const digest = createHash("sha256")
    .update(`${taskId}\u0000${operationKey}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return asOperationId(`op_${digest}`);
}

export function stableDigest(value: unknown): string {
  return createHash("sha256").update(stableJson(value), "utf8").digest("hex");
}

/** Small canonical JSON helper used for command dedupe and event snapshots. */
export function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortJson(entry)]),
    );
  }
  return value;
}
