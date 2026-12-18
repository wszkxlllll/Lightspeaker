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

test("pause advances control generation and revokes unconsumed approval work", () => {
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
  assert.equal(state.operations[operationId].status, "cancelled");
  assert.equal(isCurrentProposal(state, 0, 0), false);
});

test("resume advances a fresh generation, preserves facts, and never revives an unconsumed approval", () => {
  let state = emptyTaskState(taskId, "send once", 0);
  const operationId = asOperationId("op-resume");
  const approvalId = asApprovalId("approval-resume");
  state = applyTaskEvents(state, [
    event(1, "task.created", { originalRequest: "send once" }),
    event(2, "fact.recorded", { factId: "fact-before-pause", kind: "read.observation", source: "browser", payload: { complete: true } }),
    event(3, "operation.created", { operationId, kind: "send", targetKey: "message:resume", revision: 0, controlGeneration: 0 }),
    event(4, "approval.issued", { approvalId, operationId, revision: 0, controlGeneration: 0, summary: "send" }),
    event(5, "approval.decided", { approvalId, decisionId: "decision-resume", decision: "approved", channel: "button" }),
    event(6, "work.registered", { workItemId: "work-resume", kind: "approved-operation", operationId, revision: 0, controlGeneration: 0 }),
    event(7, "task.paused", { reason: "control lease expired", controlGeneration: 1 }),
  ]);
  assert.equal(state.approvals[approvalId].status, "revoked");
  assert.equal(state.operations[operationId].status, "cancelled");
  assert.equal(state.work["work-resume"].status, "cancelled");
  assert.equal(state.facts[0]?.factId, "fact-before-pause");

  state = reduceTask(state, event(8, "task.resumed", { controlGeneration: 2 }));
  assert.equal(state.status, "active");
  assert.equal(state.controlGeneration, 2);
  assert.equal(state.facts[0]?.factId, "fact-before-pause");
  assert.throws(
    () => reduceTask(state, event(9, "approval.decided", { approvalId, decisionId: "late", decision: "approved", channel: "button" })),
    /no longer pending|stale/u,
  );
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
  assert.equal(state.controlGeneration, 2);
  assert.equal(state.facts[0].factId, "late-1");
  assert.equal(isCurrentProposal(state, 0, 0), false);
});

test("a clarification answer advances one generation without becoming a rewritten requirement", () => {
  let state = emptyTaskState(taskId, "find the official schedule", 0);
  state = applyTaskEvents(state, [
    event(1, "task.created", { originalRequest: "find the official schedule" }),
    event(2, "fact.recorded", { factId: "fact-before-answer", kind: "read.observation", source: "browser", payload: { complete: true } }),
    event(3, "task.clarification.requested", { questionId: "question-date", question: "Which date?", revision: 0, controlGeneration: 0 }),
    event(4, "task.clarification.answered", { questionId: "question-date", text: "2026-12-20", factId: "fact-answer", revision: 1, controlGeneration: 1 }),
  ]);
  assert.equal(state.status, "active");
  assert.equal(state.revision, 1);
  assert.equal(state.controlGeneration, 1);
  assert.equal(state.requirement.original, "find the official schedule");
  assert.equal(state.requirement.latest, "find the official schedule");
  assert.equal(state.pendingQuestion, undefined);
  assert.equal(state.facts.some((fact) => fact.factId === "fact-before-answer"), true);
  assert.deepEqual(state.facts.find((fact) => fact.factId === "fact-answer"), {
    factId: "fact-answer",
    kind: "clarification.answer",
    source: "paired-user",
    payload: { questionId: "question-date", text: "2026-12-20" },
    revision: 1,
    controlGeneration: 1,
    recordedAt: 4,
  });
  assert.throws(
    () => reduceTask(state, event(5, "task.clarification.answered", { questionId: "question-date", text: "late", factId: "fact-late", revision: 2, controlGeneration: 2 })),
    /no pending clarification/u,
  );
});
