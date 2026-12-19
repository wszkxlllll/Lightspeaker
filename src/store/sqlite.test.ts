import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "../shared/clock.js";
import {
  asApprovalId,
  asCommandId,
  asOperationId,
  asPairingId,
  asTaskId,
} from "../shared/ids.js";
import { SqliteStore } from "./sqlite.js";

function withStore(callback: (store: SqliteStore, path: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-store-test-"));
  const path = join(directory, "state.sqlite");
  const store = new SqliteStore(path, { clock: fixedClock(1_000) });
  try {
    callback(store, path);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function createWriteTask(store: SqliteStore, taskId: import("../shared/ids.js").TaskId, request: string): void {
  store.createTask(taskId, request, undefined, { maxEffect: "commit" });
}

function approveWrite(store: SqliteStore, taskId: import("../shared/ids.js").TaskId, approvalId: import("../shared/ids.js").ApprovalId, pairingId: string): void {
  const result = store.recordCommand({
    commandId: asCommandId(`decision-${approvalId}`),
    pairingId: asPairingId(pairingId),
    taskId,
    type: "decide_approval",
    payload: { approvalId, decisionId: `decision-${approvalId}`, decision: "approved", channel: "button" },
  });
  assert.equal(result.accepted, true);
}

function prepareApprovedOperation(
  store: SqliteStore,
  taskId: import("../shared/ids.js").TaskId,
  operationId: string,
  approvalId: string,
  targetKey: string,
): { operationId: import("../shared/ids.js").OperationId; approvalId: import("../shared/ids.js").ApprovalId } {
  const typedOperationId = asOperationId(operationId);
  const typedApprovalId = asApprovalId(approvalId);
  store.createOperation({ taskId, operationId: typedOperationId, kind: "send", targetKey, revision: 0, controlGeneration: 0 });
  store.issueApproval({ taskId, approvalId: typedApprovalId, operationId: typedOperationId, revision: 0, controlGeneration: 0, summary: { targetKey } });
  approveWrite(store, taskId, typedApprovalId, `pair-${operationId}`);
  return { operationId: typedOperationId, approvalId: typedApprovalId };
}

test("command dedupe returns first result and rejects content reuse", () => {
  withStore((store) => {
    const taskId = asTaskId("task-command");
    const pairingId = asPairingId("pairing-1");
    store.createTask(taskId, "read only");
    const command = {
      commandId: asCommandId("command-pause"),
      pairingId,
      taskId,
      type: "pause" as const,
      payload: { reason: "stop" },
    };
    const first = store.recordCommand(command);
    const duplicate = store.recordCommand(command);
    assert.equal(first.accepted, true);
    assert.deepEqual(duplicate, first);
    const reused = store.recordCommand({ ...command, payload: { reason: "different" } });
    assert.equal(reused.accepted, false);
    assert.equal(reused.reason, "command_id_reused_with_different_content");
    assert.equal(store.getTaskEvents(taskId).length, 2);
  });
});

test("approved write intent is occupied once and unknown receipt survives restart", () => {
  withStore((store, path) => {
    const taskId = asTaskId("task-write");
    const operationId = asOperationId("op-write");
    const approvalId = asApprovalId("approval-write");
    const pairingId = asPairingId("pairing-write");
    createWriteTask(store, taskId, "send a test message");
    store.createOperation({
      taskId,
      operationId,
      kind: "send",
      targetKey: "message:test",
      revision: 0,
      controlGeneration: 0,
    });
    store.issueApproval({
      taskId,
      approvalId,
      operationId,
      revision: 0,
      controlGeneration: 0,
      summary: { recipient: "test" },
    });
    const decision = store.recordCommand({
      commandId: asCommandId("decision-1"),
      pairingId,
      taskId,
      type: "decide_approval",
      targetRevision: 0,
      targetControlGeneration: 0,
      payload: {
        approvalId,
        decisionId: "decision-1",
        decision: "approved",
        channel: "button",
      },
    });
    assert.equal(decision.accepted, true);
    assert.equal(decision.events.some((event) => event.type === "work.registered"), true);
    assert.equal(decision.state.work["work:approval-write"].status, "ready");
    assert.equal(store.registerWriteIntent({ taskId, operationId, approvalId }).accepted, true);
    assert.equal(store.registerWriteIntent({ taskId, operationId, approvalId }).accepted, true);
    store.recordReceipt({ taskId, operationId, attempt: 1, outcome: "unknown", details: { connection: "lost" } });
    store.close();

    const reopened = new SqliteStore(path, { clock: fixedClock(2_000) });
    try {
      const state = reopened.getTaskState(taskId);
      assert.ok(state);
      if (!state) throw new Error("task state was not restored");
      assert.equal(state.operations[operationId].status, "unknown");
      const recovery = reopened.recover();
      assert.equal(recovery.operations.length, 1);
      assert.equal(recovery.operations[0].action, "verify_before_any_retry");
    } finally {
      reopened.close();
    }
  });
});

test("an unresolved write blocks a new operation id at the transactional intent boundary", () => {
  withStore((store) => {
    const taskId = asTaskId("task-write-cross-operation");
    createWriteTask(store, taskId, "send once and do not resend while unknown");
    const old = prepareApprovedOperation(store, taskId, "op-old-unknown", "approval-old-unknown", "recipient:old");
    assert.equal(store.registerWriteIntent({ taskId, ...old }).accepted, true);
    store.recordReceipt({ taskId, operationId: old.operationId, attempt: 1, outcome: "unknown", details: { transport: "lost" } });

    const replacement = prepareApprovedOperation(store, taskId, "op-new-target", "approval-new-target", "recipient:new");
    const rejected = store.registerWriteIntent({ taskId, ...replacement });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, `operation_requires_verification:${old.operationId}`);
    assert.equal(store.getTaskState(taskId)?.operations[replacement.operationId].status, "planned");

    for (const [operationId, approvalId, targetKey] of [
      ["op-new-step", "approval-new-step", "step:alternate"],
      ["op-new-shortcut", "approval-new-shortcut", "shortcut:enter"],
    ] as const) {
      const candidate = prepareApprovedOperation(store, taskId, operationId, approvalId, targetKey);
      const blocked = store.registerWriteIntent({ taskId, ...candidate });
      assert.equal(blocked.accepted, false);
      assert.equal(blocked.reason, `operation_requires_verification:${old.operationId}`);
    }
    assert.equal(store.getTaskEvents(taskId).filter((event) => event.type === "operation.intent.registered").length, 1);
  });
});

test("a new approved operation is allowed after the earlier write is proven not sent, rejected, or verified", () => {
  withStore((store) => {
    const taskId = asTaskId("task-write-terminal-outcomes");
    createWriteTask(store, taskId, "new sends after terminal evidence");

    const notSent = prepareApprovedOperation(store, taskId, "op-not-sent", "approval-not-sent", "target:not-sent");
    assert.equal(store.registerWriteIntent({ taskId, ...notSent }).accepted, true);
    store.recordReceipt({ taskId, operationId: notSent.operationId, attempt: 1, outcome: "not_sent" });
    const afterNotSent = prepareApprovedOperation(store, taskId, "op-after-not-sent", "approval-after-not-sent", "target:after-not-sent");
    assert.equal(store.registerWriteIntent({ taskId, ...afterNotSent }).accepted, true);
    store.recordReceipt({ taskId, operationId: afterNotSent.operationId, attempt: 1, outcome: "not_sent" });

    const rejected = { operationId: asOperationId("op-rejected"), approvalId: asApprovalId("approval-rejected") };
    store.createOperation({ taskId, operationId: rejected.operationId, kind: "send", targetKey: "target:rejected", revision: 0, controlGeneration: 0 });
    store.issueApproval({ taskId, approvalId: rejected.approvalId, operationId: rejected.operationId, revision: 0, controlGeneration: 0, summary: "rejected" });
    const rejection = store.recordCommand({
      commandId: asCommandId("decision-reject-terminal"),
      pairingId: asPairingId("pair-op-rejected"),
      taskId,
      type: "decide_approval",
      payload: { approvalId: rejected.approvalId, decisionId: "decision-reject-terminal", decision: "rejected", channel: "button" },
    });
    assert.equal(rejection.accepted, true);
    const afterRejected = prepareApprovedOperation(store, taskId, "op-after-rejected", "approval-after-rejected", "target:after-rejected");
    assert.equal(store.registerWriteIntent({ taskId, ...afterRejected }).accepted, true);
    store.recordReceipt({ taskId, operationId: afterRejected.operationId, attempt: 1, outcome: "not_sent" });

    // Keep the task non-terminal while checking that a verified operation no
    // longer blocks a later explicit operation in the same task ledger.
    const hold = asOperationId("op-hold-planned");
    store.createOperation({ taskId, operationId: hold, kind: "send", targetKey: "target:hold", revision: 0, controlGeneration: 0 });
    const verified = prepareApprovedOperation(store, taskId, "op-verified", "approval-verified", "target:verified");
    assert.equal(store.registerWriteIntent({ taskId, ...verified }).accepted, true);
    store.recordReceipt({ taskId, operationId: verified.operationId, attempt: 1, outcome: "accepted" });
    store.recordVerification({ taskId, operationId: verified.operationId, result: "verified", details: { checked: true } });
    const afterVerified = prepareApprovedOperation(store, taskId, "op-after-verified", "approval-after-verified", "target:after-verified");
    assert.equal(store.registerWriteIntent({ taskId, ...afterVerified }).accepted, true);
  });
});

test("termination preserves an unresolved write for verification and never creates a retry", () => {
  withStore((store) => {
    const taskId = asTaskId("task-write-cancelled");
    const pairingId = asPairingId("pair-write-cancelled");
    createWriteTask(store, taskId, "cancel after uncertain send");
    const old = prepareApprovedOperation(store, taskId, "op-cancelled-unknown", "approval-cancelled-unknown", "target:cancelled");
    assert.equal(store.registerWriteIntent({ taskId, ...old }).accepted, true);
    store.recordReceipt({ taskId, operationId: old.operationId, attempt: 1, outcome: "unknown" });
    const terminated = store.recordCommand({
      commandId: asCommandId("terminate-write-cancelled"),
      pairingId,
      taskId,
      type: "terminate",
      payload: { reason: "user cancelled follow-up" },
    });
    assert.equal(terminated.accepted, false);
    assert.equal(terminated.reason, `operation_requires_verification:${old.operationId}`);
    assert.equal(terminated.state.status, "waiting_verification");
    assert.equal(terminated.state.operations[old.operationId].status, "unknown");
    assert.equal(store.recover().operations.some((operation) => operation.operationId === old.operationId), true);

    const registeredTask = asTaskId("task-write-registered");
    createWriteTask(store, registeredTask, "cannot terminate after intent registration");
    const registered = prepareApprovedOperation(store, registeredTask, "op-registered", "approval-registered", "target:registered");
    assert.equal(store.registerWriteIntent({ taskId: registeredTask, ...registered }).accepted, true);
    const registeredTerminate = store.recordCommand({
      commandId: asCommandId("terminate-write-registered"),
      pairingId: asPairingId("pair-write-registered"),
      taskId: registeredTask,
      type: "terminate",
      payload: { reason: "user cancelled before dispatch" },
    });
    assert.equal(registeredTerminate.accepted, false);
    assert.equal(registeredTerminate.reason, `operation_requires_verification:${registered.operationId}`);
    assert.equal(registeredTerminate.state.operations[registered.operationId].status, "intent_registered");

    const dispatchedTask = asTaskId("task-write-dispatched");
    createWriteTask(store, dispatchedTask, "cannot terminate after dispatch");
    const dispatched = prepareApprovedOperation(store, dispatchedTask, "op-dispatched", "approval-dispatched", "target:dispatched");
    assert.equal(store.registerWriteIntent({ taskId: dispatchedTask, ...dispatched }).accepted, true);
    store.recordDispatch({ taskId: dispatchedTask, operationId: dispatched.operationId, attempt: 1 });
    const dispatchedTerminate = store.recordCommand({
      commandId: asCommandId("terminate-write-dispatched"),
      pairingId: asPairingId("pair-write-dispatched"),
      taskId: dispatchedTask,
      type: "terminate",
      payload: { reason: "user cancelled after dispatch" },
    });
    assert.equal(dispatchedTerminate.accepted, false);
    assert.equal(dispatchedTerminate.reason, `operation_requires_verification:${dispatched.operationId}`);
    assert.equal(dispatchedTerminate.state.operations[dispatched.operationId].status, "dispatched");

    const failedTask = asTaskId("task-write-failed");
    createWriteTask(store, failedTask, "fail after uncertain send");
    const failedOperation = prepareApprovedOperation(store, failedTask, "op-failed-unknown", "approval-failed-unknown", "target:failed");
    assert.equal(store.registerWriteIntent({ taskId: failedTask, ...failedOperation }).accepted, true);
    store.recordReceipt({ taskId: failedTask, operationId: failedOperation.operationId, attempt: 1, outcome: "unknown" });
    const failed = store.finishTask({ taskId: failedTask, status: "failed", reason: "user stopped after uncertainty" });
    assert.equal(failed.accepted, false);
    assert.equal(failed.reason, `operation_requires_verification:${failedOperation.operationId}`);
    assert.equal(failed.state.operations[failedOperation.operationId].status, "unknown");
    assert.equal(store.recover().operations.some((operation) => operation.operationId === failedOperation.operationId), true);
  });
});

test("two store handles cannot create a second intent for one approval", () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-store-race-"));
  const path = join(directory, "state.sqlite");
  const clock = fixedClock(3_000);
  const first = new SqliteStore(path, { clock });
  const second = new SqliteStore(path, { clock });
  try {
    const taskId = asTaskId("task-race");
    const operationId = asOperationId("op-race");
    const approvalId = asApprovalId("approval-race");
    createWriteTask(first, taskId, "send once");
    first.createOperation({
      taskId,
      operationId,
      kind: "send",
      targetKey: "message:race",
      revision: 0,
      controlGeneration: 0,
    });
    first.issueApproval({ taskId, approvalId, operationId, revision: 0, controlGeneration: 0, summary: {} });
    first.recordCommand({
      commandId: asCommandId("decision-race"),
      pairingId: asPairingId("pairing-race"),
      taskId,
      type: "decide_approval",
      payload: { approvalId, decisionId: "d-race", decision: "approved", channel: "button" },
    });
    const left = first.registerWriteIntent({ taskId, operationId, approvalId });
    const right = second.registerWriteIntent({ taskId, operationId, approvalId });
    assert.equal(left.accepted, true);
    assert.equal(right.accepted, true);
    assert.equal(second.getTaskEvents(taskId).filter((item) => item.type === "operation.intent.registered").length, 1);
  } finally {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recovery re-queues claimed planning work through an event", () => {
  withStore((store) => {
    const taskId = asTaskId("task-work-recovery");
    const workItemId = "work-recovery" as import("../shared/ids.js").WorkItemId;
    store.createTask(taskId, "read a page");
    store.registerWork({ taskId, workItemId, kind: "observe", revision: 0, controlGeneration: 0 });
    const claimed = store.claimNextWork(taskId, "worker-a");
    assert.ok(claimed);
    if (!claimed) throw new Error("work was not claimed");
    assert.equal(claimed.item.status, "claimed");
    const recovery = store.recover();
    assert.equal(recovery.readyWork.some((item) => item.workItemId === workItemId && item.status === "ready"), true);
    const state = store.getTaskState(taskId);
    assert.ok(state);
    if (!state) throw new Error("task state was not restored");
    assert.equal(state.work[workItemId].status, "ready");
    assert.equal(store.getTaskEvents(taskId).some((item) => item.type === "work.recovered"), true);
  });
});

test("stale approval and termination commands cannot revive a task", () => {
  withStore((store) => {
    const taskId = asTaskId("task-stop");
    const pairingId = asPairingId("pairing-stop");
    const operationId = asOperationId("op-stop");
    const approvalId = asApprovalId("approval-stop");
    createWriteTask(store, taskId, "prepare then stop");
    store.createOperation({ taskId, operationId, kind: "send", targetKey: "message:stop", revision: 0, controlGeneration: 0 });
    store.issueApproval({ taskId, approvalId, operationId, revision: 0, controlGeneration: 0, summary: "send" });
    const pause = store.recordCommand({
      commandId: asCommandId("pause-stop"),
      pairingId,
      taskId,
      type: "pause",
      payload: { reason: "changed mind" },
    });
    assert.equal(pause.accepted, true);
    const lateApproval = store.recordCommand({
      commandId: asCommandId("late-approval"),
      pairingId,
      taskId,
      type: "decide_approval",
      targetRevision: 0,
      targetControlGeneration: 0,
      payload: { approvalId, decisionId: "late", decision: "approved", channel: "button" },
    });
    assert.equal(lateApproval.accepted, false);
    assert.equal(store.getTaskState(taskId)?.approvals[approvalId].status, "revoked");
    const terminate = store.recordCommand({
      commandId: asCommandId("terminate-stop"),
      pairingId,
      taskId,
      type: "terminate",
      payload: { reason: "user ended task" },
    });
    assert.equal(terminate.accepted, true);
    assert.equal(terminate.state.status, "cancelled");
    const resume = store.recordCommand({
      commandId: asCommandId("resume-stop"),
      pairingId,
      taskId,
      type: "resume",
      payload: { controlGeneration: 2 },
    });
    assert.equal(resume.accepted, false);
    assert.equal(resume.state.status, "cancelled");
  });
});

test("durable resume advances generation, keeps facts, and rejects old approval work", () => {
  withStore((store) => {
    const taskId = asTaskId("task-resume");
    const pairingId = asPairingId("pairing-resume");
    const operationId = asOperationId("op-resume");
    const approvalId = asApprovalId("approval-resume");
    createWriteTask(store, taskId, "resume after a short lease");
    store.appendEvent(taskId, {
      type: "fact.recorded",
      payload: { factId: "fact-resume", kind: "read.observation", source: "browser", payload: { complete: true } },
      occurredAt: 1_001,
    });
    store.createOperation({ taskId, operationId, kind: "send", targetKey: "message:resume", revision: 0, controlGeneration: 0 });
    store.issueApproval({ taskId, approvalId, operationId, revision: 0, controlGeneration: 0, summary: "send" });
    const approved = store.recordCommand({
      commandId: asCommandId("decision-resume"),
      pairingId,
      taskId,
      type: "decide_approval",
      payload: { approvalId, decisionId: "decision-resume", decision: "approved", channel: "button" },
    });
    assert.equal(approved.accepted, true);
    assert.equal(approved.state.work["work:approval-resume"].status, "ready");

    const paused = store.recordCommand({
      commandId: asCommandId("pause-resume"),
      pairingId,
      taskId,
      type: "pause",
      payload: { reason: "short lease expired" },
    });
    assert.equal(paused.accepted, true);
    assert.equal(paused.state.controlGeneration, 1);
    assert.equal(paused.state.approvals[approvalId].status, "revoked");
    assert.equal(paused.state.work["work:approval-resume"].status, "cancelled");

    const resumed = store.recordCommand({
      commandId: asCommandId("resume-resume"),
      pairingId,
      taskId,
      type: "resume",
      targetRevision: 0,
      targetControlGeneration: 1,
      payload: { controlGeneration: 2 },
    });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.state.status, "active");
    assert.equal(resumed.state.controlGeneration, 2);
    assert.equal(resumed.state.facts.some((fact) => fact.factId === "fact-resume"), true);
    assert.deepEqual(store.recordCommand({
      commandId: asCommandId("resume-resume"),
      pairingId,
      taskId,
      type: "resume",
      targetRevision: 0,
      targetControlGeneration: 1,
      payload: { controlGeneration: 2 },
    }), resumed);
    const late = store.recordCommand({
      commandId: asCommandId("late-approval-resume"),
      pairingId,
      taskId,
      type: "decide_approval",
      targetRevision: 0,
      targetControlGeneration: 1,
      payload: { approvalId, decisionId: "late", decision: "approved", channel: "button" },
    });
    assert.equal(late.accepted, false);
    assert.equal(store.getTaskState(taskId)?.approvals[approvalId].status, "revoked");
  });
});

test("clarification question persists across restart and clears only on the revised requirement", () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-clarification-restart-"));
  const path = join(directory, "state.sqlite");
  const first = new SqliteStore(path, { clock: fixedClock(8_000) });
  const taskId = asTaskId("task-clarification");
  try {
    first.createTask(taskId, "find the official schedule");
    first.recordClarification({ taskId, question: "Which date should I check?" });
    assert.equal(first.getTaskState(taskId)?.status, "waiting_user");
    assert.equal(first.getTaskState(taskId)?.pendingQuestion?.question, "Which date should I check?");
    first.close();
    const reopened = new SqliteStore(path, { clock: fixedClock(9_000) });
    try {
      const pending = reopened.getTaskState(taskId);
      assert.equal(pending?.status, "waiting_user");
      assert.equal(pending?.pendingQuestion?.question, "Which date should I check?");
      const answered = reopened.appendEvent(taskId, {
        type: "task.requirement.accepted",
        payload: { request: "Check the official schedule for 2026-12-20", revision: 1 },
        occurredAt: 9_001,
      });
      assert.equal(answered.state.status, "active");
      assert.equal(answered.state.revision, 1);
      assert.equal(answered.state.controlGeneration, 1);
      assert.equal(answered.state.pendingQuestion, undefined);
      assert.equal(answered.state.requirement.latest, "Check the official schedule for 2026-12-20");
    } finally {
      reopened.close();
    }
  } finally {
    first.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("clarification answer command requires the current question id and preserves the original requirement", () => {
  withStore((store) => {
    const taskId = asTaskId("task-clarification-answer");
    const pairingId = asPairingId("pair-clarification-answer");
    store.createOwnedTask(taskId, "find the official schedule", pairingId);
    store.appendEvent(taskId, {
      type: "fact.recorded",
      payload: { factId: "fact-before-answer", kind: "read.observation", source: "browser", payload: { complete: true } },
      occurredAt: 1_001,
    });
    store.recordClarification({ taskId, question: "Which date should I check?" });
    const waiting = store.getTaskState(taskId);
    assert.equal(waiting?.pendingQuestion?.question, "Which date should I check?");
    const questionId = waiting?.pendingQuestion?.questionId;
    assert.ok(questionId);

    const wrongQuestion = store.recordCommand({
      commandId: asCommandId("answer-wrong-question"),
      pairingId,
      taskId,
      type: "answer_clarification",
      targetRevision: 0,
      targetControlGeneration: 0,
      payload: { questionId: "question-other", text: "2026-12-20" },
    });
    assert.equal(wrongQuestion.accepted, false);
    assert.equal(wrongQuestion.reason, "clarification question id mismatch");
    assert.equal(store.getTaskState(taskId)?.status, "waiting_user");

    const answered = store.recordCommand({
      commandId: asCommandId("answer-current-question"),
      pairingId,
      taskId,
      type: "answer_clarification",
      targetRevision: 0,
      targetControlGeneration: 0,
      payload: { questionId, text: "2026-12-20" },
    });
    assert.equal(answered.accepted, true);
    assert.equal(answered.state.revision, 1);
    assert.equal(answered.state.controlGeneration, 1);
    assert.equal(answered.state.requirement.original, "find the official schedule");
    assert.equal(answered.state.requirement.latest, "find the official schedule");
    assert.equal(answered.state.pendingQuestion, undefined);
    assert.equal(answered.state.facts.some((fact) => fact.factId === "fact-before-answer"), true);
    assert.deepEqual(answered.state.facts.find((fact) => fact.kind === "clarification.answer")?.payload, {
      questionId,
      text: "2026-12-20",
    });

    const duplicate = store.recordCommand({
      commandId: asCommandId("answer-current-question"),
      pairingId,
      taskId,
      type: "answer_clarification",
      targetRevision: 0,
      targetControlGeneration: 0,
      payload: { questionId, text: "2026-12-20" },
    });
    assert.deepEqual(duplicate, answered);
  });
});

test("read completion persists evidence and closes the task once", () => {
  withStore((store) => {
    const taskId = asTaskId("task-finish");
    store.createTask(taskId, "read a page");
    store.appendEvent(taskId, {
      type: "fact.recorded",
      payload: {
        factId: "fact-read-finish",
        kind: "read.observation",
        source: "browser",
        payload: { observationId: "obs-1", url: "https://example.test/page", text: "Official page text", complete: true },
        revision: 0,
        controlGeneration: 0,
      },
      occurredAt: 1_001,
    });
    const completed = store.finishTask({
      taskId,
      status: "completed",
      reason: "facts complete",
      evidence: { observationId: "obs-1", complete: true },
    });
    assert.equal(completed.accepted, true);
    assert.equal(completed.state.status, "completed");
    assert.equal(completed.state.facts.some((fact) => fact.kind === "task.completion.evidence"), true);
    const duplicate = store.finishTask({
      taskId,
      status: "completed",
      reason: "late finish",
      evidence: { observationId: "obs-2", complete: true },
    });
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, "task_already_terminal");
  });
});

test("read completion rejects unrelated, stale, and source-less evidence", () => {
  withStore((store) => {
    const unrelated = asTaskId("task-unrelated-evidence");
    store.createTask(unrelated, "read");
    store.appendEvent(unrelated, {
      type: "fact.recorded",
      payload: {
        factId: "fact-unrelated",
        kind: "read.observation",
        source: "browser",
        payload: { taskId: "other-task", observationId: "obs-other", url: "https://example.test/other", text: "other", complete: true },
        revision: 0,
        controlGeneration: 0,
      },
      occurredAt: 1_001,
    });
    assert.equal(store.finishTask({ taskId: unrelated, status: "completed", reason: "wrong task", evidence: { observationId: "obs-other" } }).reason, "verifiable_read_evidence_required");

    const stale = asTaskId("task-stale-evidence");
    store.createTask(stale, "read");
    store.appendEvent(stale, {
      type: "fact.recorded",
      payload: {
        factId: "fact-stale",
        kind: "read.observation",
        source: "browser",
        payload: { observationId: "obs-stale", url: "https://example.test/stale", text: "stale", complete: true },
        revision: 1,
        controlGeneration: 0,
      },
      occurredAt: 1_001,
    });
    assert.equal(store.finishTask({ taskId: stale, status: "completed", reason: "old revision", evidence: { observationId: "obs-stale" } }).reason, "verifiable_read_evidence_required");

    const noSource = asTaskId("task-no-source");
    store.createTask(noSource, "read");
    store.appendEvent(noSource, {
      type: "fact.recorded",
      payload: {
        factId: "fact-no-source",
        kind: "read.observation",
        source: "",
        payload: { observationId: "obs-no-source", url: "https://example.test/no-source", text: "text", complete: true },
        revision: 0,
        controlGeneration: 0,
      },
      occurredAt: 1_001,
    });
    assert.equal(store.finishTask({ taskId: noSource, status: "completed", reason: "missing source", evidence: { observationId: "obs-no-source" } }).reason, "verifiable_read_evidence_required");

    const readableIncomplete = asTaskId("task-readable-incomplete");
    store.createTask(readableIncomplete, "read");
    const incomplete = store.finishTask({
      taskId: readableIncomplete,
      status: "completed",
      reason: "readable body is sufficient",
      evidence: {
        source: "browser-observation",
        taskId: readableIncomplete,
        revision: 0,
        generation: 0,
        observationId: "obs-readable-incomplete",
        complete: false,
        relevant: true,
        sourceKinds: ["body"],
        sourceLocated: true,
        sourceUrl: "https://example.test/incomplete",
      },
    });
    assert.equal(incomplete.accepted, true);
  });
});

test("task owner survives a store restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-owner-restart-"));
  const path = join(directory, "state.sqlite");
  const first = new SqliteStore(path, { clock: fixedClock(4_000) });
  const taskId = asTaskId("task-owner-restart");
  first.createOwnedTask(taskId, "owner persists", asPairingId("pair-a"));
  first.close();
  const reopened = new SqliteStore(path, { clock: fixedClock(5_000) });
  try {
    assert.equal(reopened.getTaskState(taskId)?.ownerPairingId, "pair-a");
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("restart revokes an unconsumed approval and keeps it out of executable work", () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-approval-restart-"));
  const path = join(directory, "state.sqlite");
  const first = new SqliteStore(path, { clock: fixedClock(6_000) });
  const taskId = asTaskId("task-approval-restart");
  const operationId = asOperationId("op-approval-restart");
  const approvalId = asApprovalId("approval-restart");
    createWriteTask(first, taskId, "restart before approval");
  first.createOperation({ taskId, operationId, kind: "send", targetKey: "message:restart", revision: 0, controlGeneration: 0 });
  first.issueApproval({ taskId, approvalId, operationId, revision: 0, controlGeneration: 0, summary: "send" });
  first.close();
  const reopened = new SqliteStore(path, { clock: fixedClock(7_000) });
  try {
    const recovery = reopened.recover();
    const state = reopened.getTaskState(taskId);
    assert.ok(state);
    if (!state) throw new Error("task state was not restored");
    assert.equal(state.approvals[approvalId].status, "revoked");
    assert.equal(state.operations[operationId].status, "cancelled");
    assert.equal(recovery.readyWork.some((item) => item.operationId === operationId), false);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
