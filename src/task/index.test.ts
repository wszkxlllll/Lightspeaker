import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTaskPort } from "./index.js";
import type { TaskApprovalCard } from "./types.js";
import { SqliteStore } from "../store/sqlite.js";
import { asTaskId } from "../shared/ids.js";

test("task owner pairing is persisted and gates views and commands", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-owner-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "owner-scoped task", pairingId: "pair-a" });
    assert.ok(await port.view(created.taskId, "pair-a"));
    assert.equal(await port.view(created.taskId, "pair-b"), undefined);

    const denied = await port.command({
      type: "pause",
      taskId: created.taskId,
      commandId: "pause-from-b",
      pairingId: "pair-b",
    });
    assert.equal(denied.accepted, false);
    assert.equal(denied.reason, "TASK_OWNER_MISMATCH");
    assert.equal(denied.view.status, "forbidden");
    assert.deepEqual(denied.view.facts, []);

    const missing = await port.command({ type: "pause", taskId: created.taskId, commandId: "pause-without-owner" });
    assert.equal(missing.accepted, false);
    assert.equal(missing.reason, "PAIRING_REQUIRED");
    assert.equal(missing.view.status, "forbidden");

    const accepted = await port.command({
      type: "pause",
      taskId: created.taskId,
      commandId: "pause-from-a",
      pairingId: "pair-a",
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.view.status, "paused");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("task port persists pause/resume generation and rejects stale continuation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-resume-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "resume after a short lease", pairingId: "pair-resume" });
    await port.recordFact(created.taskId, {
      kind: "read.observation",
      source: "browser",
      payload: { observationId: "obs-resume", url: "https://example.test/resume", text: "facts", complete: true },
    });
    const paused = await port.command({
      type: "pause",
      taskId: created.taskId,
      commandId: "pause-resume",
      pairingId: "pair-resume",
    });
    assert.equal(paused.accepted, true);
    assert.equal(paused.view.status, "paused");
    assert.equal(paused.view.controlGeneration, 1);

    const stale = await port.resume({
      taskId: created.taskId,
      commandId: "resume-stale",
      pairingId: "pair-resume",
      controlGeneration: 3,
    });
    assert.equal(stale.accepted, false);
    assert.equal(stale.reason, "RESUME_GENERATION_STALE");
    assert.equal(stale.view.status, "paused");

    const resumed = await port.resume({
      taskId: created.taskId,
      commandId: "resume-current",
      pairingId: "pair-resume",
      controlGeneration: 2,
    });
    assert.equal(resumed.accepted, true);
    assert.equal(resumed.view.status, "active");
    assert.equal(resumed.view.controlGeneration, 2);
    const duplicate = await port.resume({
      taskId: created.taskId,
      commandId: "resume-current",
      pairingId: "pair-resume",
      controlGeneration: 2,
    });
    assert.deepEqual(duplicate, resumed);

    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const view = await reopened.view(created.taskId, "pair-resume");
      assert.equal(view?.status, "active");
      assert.equal(view?.controlGeneration, 2);
      assert.equal(view?.facts?.some((fact) => fact.key === "read.observation"), true);
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("task port exposes a durable public clarification and revises the same task", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-clarify-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "find the official schedule", pairingId: "pair-clarify" });
    const waiting = await port.requestClarification(created.taskId, "Which date should I check?");
    assert.equal(waiting.status, "waiting_user");
    assert.equal(waiting.pendingQuestion?.question, "Which date should I check?");
    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const persisted = await reopened.view(created.taskId, "pair-clarify");
      assert.equal(persisted?.pendingQuestion?.question, "Which date should I check?");
      const answered = await reopened.command({
        type: "revise",
        taskId: created.taskId,
        commandId: "clarify-answer",
        pairingId: "pair-clarify",
        text: "Check 2026-12-20",
      });
      assert.equal(answered.accepted, true);
      assert.equal(answered.view.revision, 1);
      assert.equal(answered.view.status, "active");
      assert.equal(answered.view.pendingQuestion, undefined);
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("task port exposes write boundary and finish gate without retrying unknown work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-boundary-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "read-only task", pairingId: "pair-a" });
    await port.recordFact(created.taskId, {
      kind: "read.observation",
      source: "browser",
      payload: { observationId: "obs-boundary", url: "https://example.test/boundary", text: "read facts", complete: true },
    });
    const finished = await port.finishTask({
      taskId: created.taskId,
      status: "completed",
      reason: "read facts are complete",
      evidence: { kind: "read", source: "live-observation", complete: true },
    });
    assert.equal(finished.accepted, true);
    assert.equal(finished.state.status, "completed");
    const duplicate = await port.finishTask({
      taskId: created.taskId,
      status: "completed",
      reason: "do not repeat",
      evidence: { kind: "read", source: "late" },
    });
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, "task_already_terminal");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("replay records a read-only request without consuming the approval", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-replay-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "read confirmation again", pairingId: "pair-a" });
    await port.requestApproval(created.taskId, {
      approvalId: "approval-replay",
      operationId: "operation-replay",
      summary: "a test confirmation",
    });
    const replay = await port.command({
      type: "replay",
      taskId: created.taskId,
      commandId: "replay-1",
      pairingId: "pair-a",
      approvalId: "approval-replay",
    });
    assert.equal(replay.accepted, true);
    assert.equal(replay.view.pendingApproval?.approvalId, "approval-replay");
    assert.equal(replay.view.status, "waiting_approval");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("task public view preserves the structured approval card without Review private binding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-card-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "send one structured card", pairingId: "pair-a" });
    const card: TaskApprovalCard = {
      approvalId: "approval-card",
      operationId: "operation-card",
      taskId: created.taskId,
      revision: created.revision,
      title: "请确认发送操作",
      action: "发送",
      effect: "commit",
      target: { kind: "mail-compose", displayName: "邮件编辑（草稿）" },
      fields: [
        { key: "recipients", label: "收件人", value: "person@example.test", changed: true },
        { key: "subject", label: "主题", value: "安排" },
      ],
      differences: [{ key: "subject", label: "主题", kind: "changed", before: "旧安排", after: "安排" }],
      consequences: [{ kind: "notification", label: "通知", value: "收件人会收到邮件", status: "confirmed", requiresSeparateDecision: false }],
      completeness: { complete: true, missing: [], uncertain: [] },
      speech: { text: "请确认发送操作。", segments: ["请确认发送操作。"], complete: true },
    };
    await port.requestApproval(created.taskId, { approvalId: card.approvalId, operationId: card.operationId, summary: card.speech.text, confirmation: card });
    const view = await port.view(created.taskId, "pair-a");
    assert.deepEqual(view?.pendingApproval?.title, card.title);
    assert.deepEqual(view?.pendingApproval?.fields, card.fields);
    assert.deepEqual(view?.pendingApproval?.differences, card.differences);
    assert.deepEqual(view?.pendingApproval?.consequences, card.consequences);
    assert.deepEqual(view?.pendingApproval?.speech, card.speech);
    assert.equal("privateBindingId" in (view?.pendingApproval?.confirmation ?? {}), false);
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Host-shaped intent, receipt, and verification hooks use one durable operation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-hooks-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "commit one test operation", pairingId: "pair-a" });
    await port.requestApproval(created.taskId, {
      approvalId: "approval-hook",
      operationId: "operation-hook",
      summary: "commit test operation",
    });
    const approval = await port.command({
      type: "approve",
      taskId: created.taskId,
      commandId: "approve-hook",
      pairingId: "pair-a",
      approvalId: "approval-hook",
    });
    assert.equal(approval.accepted, true);
    const intent = await port.recordIntent(created.taskId, {
      taskId: created.taskId,
      operationId: "operation-hook",
      approvalId: "approval-hook",
      effect: "commit",
    });
    assert.equal(intent.accepted, true);
    await port.recordReceipt(created.taskId, {
      result: { receipts: [{ operationId: "operation-hook", status: "performed" }] },
    });
    await port.recordVerification(created.taskId, {
      proposal: { operationId: "operation-hook" },
      verification: { status: "confirmed" },
    });
    const finished = await port.view(created.taskId);
    assert.equal(finished?.status, "succeeded");
    assert.equal(finished?.lastResult?.outcome, "succeeded");
    assert.equal(finished?.lastResult?.source, "verifier");
    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      assert.equal((await reopened.view(created.taskId, "pair-a"))?.lastResult?.outcome, "succeeded");
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("finish hook does not trust a model-only success without a persisted read fact", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-finish-fact-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "read only", pairingId: "pair-a" });
    await port.finish(created.taskId, { status: "success", summary: "the model says done" });
    assert.equal((await port.view(created.taskId))?.status, "active");
    await port.recordFact(created.taskId, {
      kind: "read.observation",
      source: "browser",
      payload: { observationId: "obs-finish", url: "https://example.test/read", text: "facts are complete", complete: true },
    });
    await port.finish(created.taskId, { status: "success", summary: "facts are complete" });
    assert.equal((await port.view(created.taskId))?.status, "succeeded");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("partial finish is failed durably while retaining an honest partial result", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-partial-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "read several fields", pairingId: "pair-partial" });
    await port.finish(created.taskId, { status: "partial", summary: "已读到部分字段，另一个字段仍缺失。" });
    const failed = await port.view(created.taskId, "pair-partial");
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.lastResult?.outcome, "partial");
    assert.match(failed?.lastResult?.text ?? "", /部分字段/u);
    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const persisted = await reopened.view(created.taskId, "pair-partial");
      assert.equal(persisted?.status, "failed");
      assert.equal(persisted?.lastResult?.outcome, "partial");
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verification evidence is bounded before restart while its business conclusion survives", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-verification-redaction-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  let taskId = "";
  try {
    const created = await port.create({ text: "send one verified operation", pairingId: "pair-verify" });
    taskId = created.taskId;
    await port.requestApproval(taskId, { approvalId: "approval-redaction", operationId: "operation-redaction", summary: "send" });
    await port.command({ type: "approve", taskId, commandId: "approve-redaction", pairingId: "pair-verify", approvalId: "approval-redaction" });
    await port.recordIntent(taskId, { taskId, operationId: "operation-redaction", approvalId: "approval-redaction", effect: "commit" });
    await port.recordDispatch({ taskId, operationId: "operation-redaction", attempt: 1 });
    await port.recordReceipt({ taskId, operationId: "operation-redaction", attempt: 1, outcome: "accepted", details: { body: "private body" } });
    await port.recordVerification({ taskId, operationId: "operation-redaction", result: "verified", details: { body: "private body", summary: "已核验业务结果" } });
    assert.equal((await port.view(taskId))?.lastResult?.text, "已核验业务结果");
    port.close();
    const reopened = new SqliteStore(join(directory, "state.sqlite"));
    try {
      const state = reopened.getTaskState(asTaskId(taskId));
      const details = state?.operations["operation-redaction"]?.verification?.details as Record<string, unknown>;
      assert.equal(details.body, undefined);
      assert.equal(details.summary, "已核验业务结果");
      assert.equal(state?.lastResult?.outcome, "succeeded");
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
