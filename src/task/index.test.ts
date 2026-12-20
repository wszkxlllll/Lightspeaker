import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTaskPort } from "./index.js";
import type { TaskApprovalCard } from "./types.js";
import { SqliteStore } from "../store/sqlite.js";
import { asTaskId } from "../shared/ids.js";

const commitScope = { maxEffect: "commit" as const };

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

test("a follow-up task persists one AgentTaskMemory-shaped public continuation fact", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-continuation-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({
      text: "出处呢",
      pairingId: "pair-continuation",
      continuation: {
        parentTaskId: "task-finished",
        originalRequest: "查周一开放时间",
        latestAnswer: {
          status: "success",
          summary: "周一 10:00 开放。",
          revision: 2,
          sourceUrl: "https://example.test",
          sourceKind: "body",
        },
        latestProgress: "上一项结果已保留。",
      },
    });
    const view = await port.view(created.taskId, "pair-continuation");
    assert.equal(view?.continuation?.parentTaskId, "task-finished");
    assert.equal(view?.continuation?.latestAnswer?.sourceUrl, "https://example.test");
    assert.equal(view?.facts?.some((fact) => fact.key === "task.continuation"), false);
    assert.equal(view?.scope.maxEffect, "read");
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
      assert.equal(answered.view.controlGeneration, 1);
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

test("task port binds a clarification answer to its durable question and owner", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-answer-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "find the official schedule", pairingId: "pair-answer" });
    await port.recordFact(created.taskId, {
      kind: "read.observation",
      source: "browser",
      payload: { observationId: "obs-before-answer", url: "https://example.test/schedule", text: "official", complete: true },
    });
    const waiting = await port.requestClarification(created.taskId, "Which date should I check?");
    const questionId = waiting.pendingQuestion?.questionId;
    assert.ok(questionId);

    const wrongOwner = await port.answerClarification({
      taskId: created.taskId,
      questionId,
      text: "2026-12-20",
      pairingId: "pair-other",
      commandId: "answer-wrong-owner",
    });
    assert.equal(wrongOwner.accepted, false);
    assert.equal(wrongOwner.reason, "TASK_OWNER_MISMATCH");

    const answered = await port.answerClarification({
      taskId: created.taskId,
      questionId,
      text: "2026-12-20",
      pairingId: "pair-answer",
      commandId: "answer-date",
    });
    assert.equal(answered.accepted, true);
    assert.equal(answered.view.revision, 1);
    assert.equal(answered.view.controlGeneration, 1);
    assert.equal(answered.view.status, "active");
    assert.equal(answered.view.userRequest, "find the official schedule");
    assert.equal(answered.view.pendingQuestion, undefined);
    assert.equal(answered.view.facts?.some((fact) => fact.key === "read.observation"), true);
    assert.deepEqual(answered.view.facts?.find((fact) => fact.key === "clarification.answer")?.value, {
      questionId,
      text: "2026-12-20",
    });

    const duplicate = await port.answerClarification({
      taskId: created.taskId,
      questionId,
      text: "2026-12-20",
      pairingId: "pair-answer",
      commandId: "answer-date",
    });
    assert.deepEqual(duplicate, answered);

    const stale = await port.answerClarification({
      taskId: created.taskId,
      questionId: "question-other",
      text: "2026-12-21",
      pairingId: "pair-answer",
      commandId: "answer-stale-question",
    });
    assert.equal(stale.accepted, false);
    assert.match(stale.reason ?? "", /no pending clarification|question id mismatch/u);

    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const view = await reopened.view(created.taskId, "pair-answer");
      assert.equal(view?.revision, 1);
      assert.equal(view?.controlGeneration, 1);
      assert.equal(view?.userRequest, "find the official schedule");
      assert.equal(view?.facts?.some((fact) => fact.key === "clarification.answer"), true);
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
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "read confirmation again", pairingId: "pair-a", scope: commitScope });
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
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "send one structured card", pairingId: "pair-a", scope: commitScope });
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
    assert.equal(view?.pendingApproval?.operationId, card.operationId);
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

test("a revised approval revokes the old card and consumes the new decision once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-revised-approval-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "send the first version", pairingId: "pair-revised", scope: commitScope });
    await port.requestApproval(created.taskId, { approvalId: "approval-old", operationId: "operation-old", summary: "send old" });
    const revised = await port.command({ type: "revise", taskId: created.taskId, commandId: "revise-approval", pairingId: "pair-revised", text: "send the revised version" });
    assert.equal(revised.accepted, true);
    assert.equal(revised.view.pendingApproval, undefined);

    const staleDecision = await port.command({ type: "approve", taskId: created.taskId, commandId: "approve-old", pairingId: "pair-revised", approvalId: "approval-old" });
    assert.equal(staleDecision.accepted, false);

    await port.requestApproval(created.taskId, { approvalId: "approval-new", operationId: "operation-new", summary: "send new" });
    const current = await port.view(created.taskId, "pair-revised");
    assert.equal(current?.pendingApproval?.approvalId, "approval-new");
    assert.equal(current?.pendingApproval?.operationId, "operation-new");
    const approved = await port.command({ type: "approve", taskId: created.taskId, commandId: "approve-new", pairingId: "pair-revised", approvalId: "approval-new" });
    assert.equal(approved.accepted, true);
    const replay = await port.command({ type: "approve", taskId: created.taskId, commandId: "approve-new-replay", pairingId: "pair-revised", approvalId: "approval-new" });
    assert.equal(replay.accepted, false);

    assert.equal((await port.recordIntent(created.taskId, { operationId: "operation-new", approvalId: "approval-new", effect: "commit" })).accepted, true);
    await port.recordDispatch({ taskId: created.taskId, operationId: "operation-new", attempt: 1 });
    await port.recordReceipt({ taskId: created.taskId, operationId: "operation-new", attempt: 1, outcome: "accepted" });
    await port.recordVerification({ taskId: created.taskId, operationId: "operation-new", result: "verified", details: { summary: "new operation verified" } });
    assert.equal((await port.view(created.taskId, "pair-revised"))?.status, "succeeded");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Host-shaped intent, receipt, and verification hooks use one durable operation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-hooks-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "commit one test operation", pairingId: "pair-a", scope: commitScope });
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

test("formal nested verifier operation completes the matching business item and survives restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-nested-verification-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "send one nested operation", pairingId: "pair-nested", scope: commitScope });
    await port.requestApproval(created.taskId, { approvalId: "approval-nested", operationId: "operation-nested", summary: "send" });
    assert.equal((await port.command({
      type: "approve",
      taskId: created.taskId,
      commandId: "approve-nested",
      pairingId: "pair-nested",
      approvalId: "approval-nested",
    })).accepted, true);
    assert.equal((await port.recordIntent(created.taskId, {
      taskId: created.taskId,
      operationId: "operation-nested",
      approvalId: "approval-nested",
      effect: "commit",
    })).accepted, true);
    await port.recordDispatch({ taskId: created.taskId, operationId: "operation-nested", attempt: 1 });
    await port.recordReceipt({ taskId: created.taskId, operationId: "operation-nested", attempt: 1, outcome: "accepted" });

    await port.recordVerification(created.taskId, {
      proposal: {
        taskId: created.taskId,
        revision: created.revision,
        generation: created.controlGeneration,
        ownerPairingId: "pair-nested",
        action: { steps: [{ id: "send", operationId: "operation-nested", effect: "commit" }] },
      },
      verification: {
        status: "confirmed",
        result: {
          operationId: "operation-nested",
          status: "verified",
          summary: "business result confirmed",
        },
      },
    });
    const completed = await port.view(created.taskId, "pair-nested");
    assert.equal(completed?.status, "succeeded");
    assert.equal(completed?.lastResult?.operationId, "operation-nested");
    assert.equal(completed?.lastResult?.text, "business result confirmed");
    port.close();

    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const persisted = await reopened.view(created.taskId, "pair-nested");
      assert.equal(persisted?.status, "succeeded");
      assert.equal(persisted?.lastResult?.operationId, "operation-nested");
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("nested verifier operation conflicts and owner mismatches are rejected explicitly", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-verification-binding-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "verify one bound operation", pairingId: "pair-binding", scope: commitScope });
    await port.requestApproval(created.taskId, { approvalId: "approval-binding", operationId: "operation-binding", summary: "send" });
    await port.command({ type: "approve", taskId: created.taskId, commandId: "approve-binding", pairingId: "pair-binding", approvalId: "approval-binding" });
    await port.recordIntent(created.taskId, { operationId: "operation-binding", approvalId: "approval-binding", effect: "commit" });
    await port.recordDispatch({ taskId: created.taskId, operationId: "operation-binding", attempt: 1 });
    await port.recordReceipt({ taskId: created.taskId, operationId: "operation-binding", attempt: 1, outcome: "accepted" });

    await assert.rejects(
      () => port.recordVerification(created.taskId, {
        proposal: { action: { steps: [{ operationId: "operation-binding" }] } },
        verification: { status: "confirmed", result: { operationId: "operation-other" } },
      }),
      /TASK_VERIFICATION_OPERATION_CONFLICT/u,
    );
    await assert.rejects(
      () => port.recordVerification(created.taskId, {
        proposal: { ownerPairingId: "pair-other", action: { steps: [{ operationId: "operation-binding" }] } },
        verification: { status: "confirmed", result: { operationId: "operation-binding" } },
      }),
      /TASK_VERIFICATION_OWNER_MISMATCH/u,
    );
    const unchanged = await port.view(created.taskId, "pair-binding");
    assert.equal(unchanged?.status, "active");
    assert.equal(unchanged?.lastResult, undefined);
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("nested verifier uncertainty becomes durable waiting_verification instead of a false success", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-nested-unknown-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "send and check later", pairingId: "pair-unknown", scope: commitScope });
    await port.requestApproval(created.taskId, { approvalId: "approval-unknown", operationId: "operation-unknown", summary: "send" });
    await port.command({ type: "approve", taskId: created.taskId, commandId: "approve-unknown", pairingId: "pair-unknown", approvalId: "approval-unknown" });
    await port.recordIntent(created.taskId, { operationId: "operation-unknown", approvalId: "approval-unknown", effect: "commit" });
    await port.recordDispatch({ taskId: created.taskId, operationId: "operation-unknown", attempt: 1 });
    await port.recordReceipt({ taskId: created.taskId, operationId: "operation-unknown", attempt: 1, outcome: "accepted" });
    await port.recordVerification(created.taskId, {
      proposal: { action: { steps: [{ operationId: "operation-unknown" }] } },
      verification: { status: "unconfirmed", result: { operationId: "operation-unknown", status: "verified", summary: "mailbox not available" } },
    });
    const waiting = await port.view(created.taskId, "pair-unknown");
    assert.equal(waiting?.status, "waiting_verification");

    port.close();
    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const persisted = await reopened.view(created.taskId, "pair-unknown");
      assert.equal(persisted?.status, "waiting_verification");
      assert.equal(persisted?.facts?.some((fact) => fact.key === "execution"), false);
    } finally {
      reopened.close();
    }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an old uncertain write remains independently verifiable after a new user revision", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-old-operation-revision-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const created = await port.create({ text: "send and check later", pairingId: "pair-old-operation", scope: commitScope });
    await port.requestApproval(created.taskId, { approvalId: "approval-old-operation", operationId: "operation-old-operation", summary: "send" });
    assert.equal((await port.command({ type: "approve", taskId: created.taskId, commandId: "approve-old-operation", pairingId: "pair-old-operation", approvalId: "approval-old-operation" })).accepted, true);
    assert.equal((await port.recordIntent(created.taskId, { operationId: "operation-old-operation", approvalId: "approval-old-operation", effect: "commit" })).accepted, true);
    await port.recordDispatch({ taskId: created.taskId, operationId: "operation-old-operation", attempt: 1 });
    await port.recordReceipt({ taskId: created.taskId, operationId: "operation-old-operation", attempt: 1, outcome: "unknown" });
    const revised = await port.command({ type: "revise", taskId: created.taskId, commandId: "revise-after-unknown", pairingId: "pair-old-operation", text: "prepare a different request" });
    assert.equal(revised.accepted, true);
    assert.equal(revised.view.revision, 1);
    assert.equal(revised.view.status, "active");

    await port.recordVerification(created.taskId, {
      proposal: { operationId: "operation-old-operation" },
      verification: { status: "confirmed", result: { operationId: "operation-old-operation", status: "verified" } },
    });
    const after = await port.view(created.taskId);
    assert.equal(after?.revision, 1);
    assert.notEqual(after?.status, "completed");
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

test("finish hook accepts a compact current observation proof without fixed fields", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-finish-evidence-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "普通网页查询", pairingId: "pair-evidence" });
    const result = await port.finish(created.taskId, {
      status: "success",
      summary: "页面正文足以回答，来源为当前获准页面。",
      evidence: {
        source: "browser-observation",
        taskId: created.taskId,
        revision: 0,
        generation: 0,
        observationId: "observation-current",
        sourceUrl: "https://example.test/private/path?token=redacted",
        complete: true,
        sourceKinds: ["body"],
        sourceLocated: true,
        relevant: true,
      },
    });
    assert.equal(result.accepted, true);
    const view = await port.view(created.taskId, "pair-evidence");
    assert.equal(view?.status, "succeeded");
    const completion = view?.facts?.find((fact) => fact.key === "task.completion.evidence")?.value as { sourceUrl?: string } | undefined;
    assert.equal(completion?.sourceUrl, "https://example.test");
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("partial finish is completed durably while retaining an honest partial result", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-partial-"));
  const port = createTaskPort({ config: { dataDir: directory } });
  try {
    const created = await port.create({ text: "read several fields", pairingId: "pair-partial" });
    await port.finish(created.taskId, { status: "partial", summary: "已读到部分字段，另一个字段仍缺失。" });
    const completed = await port.view(created.taskId, "pair-partial");
    assert.equal(completed?.status, "succeeded");
    assert.equal(completed?.lastResult?.outcome, "partial");
    assert.match(completed?.lastResult?.text ?? "", /部分字段/u);
    const reopened = createTaskPort({ config: { dataDir: directory } });
    try {
      const persisted = await reopened.view(created.taskId, "pair-partial");
      assert.equal(persisted?.status, "succeeded");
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
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  let taskId = "";
  try {
    const created = await port.create({ text: "send one verified operation", pairingId: "pair-verify", scope: commitScope });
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

test("task scope defaults to read, persists, and cannot be widened by a revision", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-scope-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const readTask = await port.create({ text: "只查不要发送", pairingId: "pair-scope" });
    assert.equal(readTask.scope.maxEffect, "read");
    await assert.rejects(() => port.requestApproval(readTask.taskId, { approvalId: "approval-read", operationId: "operation-read", summary: "send" }), /TASK_SCOPE_FORBIDS_COMMIT/u);
    const deniedIntent = await port.recordIntent(readTask.taskId, { operationId: "operation-read", approvalId: "approval-read", effect: "commit" });
    assert.deepEqual(deniedIntent, { accepted: false, reason: "task_scope_forbids_commit" });
    const widened = await port.command({ type: "revise", taskId: readTask.taskId, commandId: "scope-expand", pairingId: "pair-scope", text: "改成发送", scope: { maxEffect: "commit" } });
    assert.equal(widened.accepted, false);
    assert.match(widened.reason ?? "", /cannot expand task operation scope/u);
    const reopened = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
    try { assert.equal((await reopened.view(readTask.taskId, "pair-scope"))?.scope.maxEffect, "read"); } finally { reopened.close(); }
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("explicit task scope allows draft or commit only within the system cap", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-scope-explicit-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  try {
    const task = await port.create({ text: "允许提交但仍需逐项审批", pairingId: "pair-scope", scope: { maxEffect: "commit" } });
    assert.equal(task.scope.maxEffect, "commit");
    const narrowed = await port.command({ type: "revise", taskId: task.taskId, commandId: "scope-narrow", pairingId: "pair-scope", text: "只保留草稿", scope: { maxEffect: "draft" } });
    assert.equal(narrowed.accepted, true);
    assert.equal(narrowed.view.scope.maxEffect, "draft");
    const widened = await port.command({ type: "revise", taskId: task.taskId, commandId: "scope-reexpand", pairingId: "pair-scope", text: "再次发送", scope: { maxEffect: "commit" } });
    assert.equal(widened.accepted, false);
    assert.match(widened.reason ?? "", /cannot expand task operation scope/u);
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("system write cap rejects an explicit commit task before persistence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-task-scope-system-cap-"));
  const port = createTaskPort({ config: { dataDir: directory, allowCommit: false } });
  try {
    await assert.rejects(() => port.create({ text: "提交测试", pairingId: "pair-scope", scope: { maxEffect: "commit" } }), /TASK_SCOPE_EXCEEDS_SYSTEM_LIMIT/u);
  } finally {
    port.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
