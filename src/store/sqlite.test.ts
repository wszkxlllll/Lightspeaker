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
