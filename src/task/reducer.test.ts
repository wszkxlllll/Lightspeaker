import assert from "node:assert/strict";
import { test } from "node:test";
import { asApprovalId, asOperationId, asTaskId } from "../shared/ids.js";
import { applyTaskEvents, emptyTaskState, isCurrentProposal, reduceTask } from "./reducer.js";
import type { TaskEvent } from "./types.js";

const taskId = asTaskId("task-reducer");

function event(sequence: number, type: TaskEvent["type"], payload: unknown, occurredAt = sequence): TaskEvent {
  return {
    taskId,
    sequence,
    type,
    payload,
    eventId: `event-${sequence}` as TaskEvent["eventId"],
    occurredAt,
  } as TaskEvent;
}

test("pause advances control generation and preserves operations while revoking approval", () => {
  let state = emptyTaskState(taskId, "prepare a message", 0);
  const operationId = asOperationId("op-message");
  const approvalId = asApprovalId("approval-message");
  const events: TaskEvent[] = [
    event(1, "task.created", { originalRequest: "prepare a message" }),
    event(2, "operation.created", {
      operationId,
      kind: "send",
      targetKey: "message:1",
      revision: 0,
      controlGeneration: 0,
    }),
    event(3, "approval.issued", {
      approvalId,
      operationId,
      revision: 0,
      controlGeneration: 0,
      summary: { recipient: "test" },
    }),
    event(4, "task.paused", { reason: "user changed the request", controlGeneration: 1 }),
  ];
  state = applyTaskEvents(state, events);
  assert.equal(state.status, "paused");
  assert.equal(state.controlGeneration, 1);
  assert.equal(state.approvals[approvalId].status, "revoked");
  assert.equal(state.operations[operationId].status, "planned");
  assert.equal(isCurrentProposal(state, 0, 0), false);
});

test("late proposal is retained as a fact but cannot change current requirement", () => {
  let state = emptyTaskState(taskId, "morning", 0);
  state = reduceTask(state, event(1, "task.created", { originalRequest: "morning" }));
  state = reduceTask(state, event(2, "task.paused", { reason: "interrupt", controlGeneration: 1 }));
  state = reduceTask(state, event(3, "task.requirement.accepted", { request: "afternoon", revision: 1 }));
  state = reduceTask(
    state,
    event(4, "proposal.recorded", {
      proposalId: "late-1",
      revision: 0,
      controlGeneration: 0,
      kind: "action",
      payload: { recipient: "old" },
    }),
  );
  assert.equal(state.requirement.latest, "afternoon");
  assert.equal(state.revision, 1);
  assert.equal(state.facts[0].factId, "late-1");
  assert.equal(isCurrentProposal(state, 0, 0), false);
});
