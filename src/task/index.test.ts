import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTaskPort } from "./index.js";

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

    const missing = await port.command({ type: "pause", taskId: created.taskId, commandId: "pause-without-owner" });
    assert.equal(missing.accepted, false);
    assert.equal(missing.reason, "PAIRING_REQUIRED");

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

test("task port exposes write boundary and finish gate without retrying unknown work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-boundary-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "read-only task", pairingId: "pair-a" });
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
    await port.recordFact(created.taskId, { kind: "read.observation", source: "browser", payload: { complete: true } });
    await port.finish(created.taskId, { status: "success", summary: "facts are complete" });
    assert.equal((await port.view(created.taskId))?.status, "succeeded");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
