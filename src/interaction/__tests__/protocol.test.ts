import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractionController, INTERACTION_PROTOCOL, classifyDecision, type ApprovalView } from "../protocol.js";

function command(taskId: string, commandId: string, kind: Parameters<InteractionController["handle"]>[0]["kind"], extra: Record<string, unknown> = {}) {
  return { protocol: INTERACTION_PROTOCOL, commandId, sessionId: "phone-1", taskId, kind, ...extra } as Parameters<InteractionController["handle"]>[0];
}

function approval(revision: number): ApprovalView {
  return {
    approvalId: "approval-1",
    operationId: "operation-1",
    revision,
    title: "准备发送通知",
    consequence: "邮件会发到陈老师的隔离收件箱。",
    fields: [{ label: "收件人", value: "陈老师" }, { label: "场次", value: "下午三点二十分" }],
    speakText: "准备发送给陈老师，下午三点二十分。确认发送吗？",
    speechComplete: true,
    expiresAt: 10_000,
    buttonAvailable: true,
    voiceAvailable: false,
  };
}

test("approval is bound to a completed playback and a later utterance", async () => {
  let now = 1_000;
  const decisions: string[] = [];
  const controller = new InteractionController("task-1", {
    now: () => now,
    onDecision: (decision) => { decisions.push(`${decision.kind}:${decision.source}`); },
  });
  controller.setWorking();
  assert.equal(controller.presentApproval(approval(0)), true);
  const playback = controller.queuePlayback("准备发送给陈老师，下午三点二十分。确认发送吗？", "approval-1");
  assert.equal(controller.markPlaybackStarted(playback.playbackId), true);
  // A voice onset while the confirmation is being read belongs to an
  // interruption, not to a later approval. The interruption path is tested
  // separately; here the first complete utterance starts after playback.
  now = 1_500;
  assert.equal(controller.markPlaybackEnded(playback.playbackId), true);
  now = 1_600;
  const final = await controller.handle(command("task-1", "c2", "speech_final", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "u2", text: "确认发送" }));
  assert.equal(final.status, "applied");
  assert.deepEqual(decisions, ["approve:voice"]);
});

test("speech onset invalidates playback, raises generation, and late approval cannot pass", async () => {
  const controls: string[] = [];
  let now = 1_000;
  const controller = new InteractionController("task-2", {
    now: () => now,
    requestControl: async (request) => { controls.push(request.kind); return { applied: true }; },
  });
  controller.presentApproval(approval(0));
  const playback = controller.queuePlayback("确认内容", "approval-1");
  controller.markPlaybackStarted(playback.playbackId);
  const onset = await controller.handle(command("task-2", "c1", "speech_onset", { playbackId: playback.playbackId }));
  assert.equal(onset.status, "applied");
  assert.deepEqual(controls, ["speech_onset"]);
  assert.equal(controller.snapshot().controlGeneration, 1);
  assert.equal(controller.snapshot().approval, undefined);
  const late = await controller.handle(command("task-2", "c2", "approve", { approvalId: "approval-1" }));
  assert.equal(late.status, "rejected");
});

test("explicit cancel is distinct from the urgent pause control", async () => {
  const controls: string[] = [];
  const controller = new InteractionController("task-cancel", {
    requestControl: async (request) => { controls.push(request.kind); return { applied: true }; },
  });
  const cancelled = await controller.handle(command("task-cancel", "cancel-1", "cancel"));
  assert.equal(cancelled.status, "applied");
  assert.deepEqual(controls, ["cancel"]);
  assert.equal(controller.snapshot().status, "cancelled");
});

test("speech onset after a complete approval playback stays bound to that approval", async () => {
  let now = 1_000;
  const decisions: string[] = [];
  const controller = new InteractionController("task-approval", { now: () => now, onDecision: (decision) => { decisions.push(decision.kind); } });
  controller.presentApproval(approval(0));
  const playback = controller.queuePlayback("确认内容", "approval-1");
  controller.markPlaybackStarted(playback.playbackId);
  now = 1_100;
  controller.markPlaybackEnded(playback.playbackId);
  const onset = await controller.handle(command("task-approval", "onset", "speech_onset", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "u1" }));
  assert.equal(onset.status, "accepted");
  assert.equal(controller.snapshot().approval?.approvalId, "approval-1");
  now = 1_200;
  const final = await controller.handle(command("task-approval", "final", "speech_final", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "u1", text: "同意" }));
  assert.equal(final.status, "applied");
  assert.deepEqual(decisions, ["approve"]);
});

test("incomplete or absent speech proof never becomes voice-eligible on playback ended", async () => {
  const incomplete: ApprovalView = { ...approval(0), speechComplete: false };
  const controller = new InteractionController("task-incomplete-speech", { now: () => 1_000 });
  controller.presentApproval(incomplete);
  const playback = controller.queuePlayback("不完整的播报", incomplete.approvalId);
  controller.markPlaybackStarted(playback.playbackId);
  controller.markPlaybackEnded(playback.playbackId);
  assert.equal(controller.snapshot().approval?.voiceAvailable, false);
  const rejected = await controller.handle(command("task-incomplete-speech", "voice-incomplete", "speech_final", { approvalId: incomplete.approvalId, playbackId: playback.playbackId, utteranceId: "u-incomplete", text: "同意" }));
  assert.equal(rejected.status, "rejected");

  const queued = new InteractionController("task-no-playback", { now: () => 1_000 });
  queued.presentApproval({ ...approval(0), speechComplete: true });
  const notPlayed = queued.queuePlayback("尚未播放", "approval-1");
  const noPlayback = await queued.handle(command("task-no-playback", "voice-no-playback", "speech_final", { approvalId: "approval-1", playbackId: notPlayed.playbackId, utteranceId: "u-no-playback", text: "同意" }));
  assert.equal(noPlayback.status, "rejected");
});

test("same command is idempotent and conflicting reuse is rejected", async () => {
  const controller = new InteractionController("task-3");
  const first = await controller.handle(command("task-3", "same", "text", { text: "查询东馆" }));
  const duplicate = await controller.handle(command("task-3", "same", "text", { text: "查询东馆" }));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.eventSequence, first.eventSequence);
  const conflict = await controller.handle(command("task-3", "same", "text", { text: "查询西馆" }));
  assert.equal(conflict.status, "rejected");
});

test("revision invalidates a current approval and accepts the new request", async () => {
  let seen = "";
  const controller = new InteractionController("task-4", { onUserText: ({ text }) => { seen = text; } });
  controller.presentApproval(approval(0));
  const revised = await controller.handle(command("task-4", "c1", "text", { approvalId: "approval-1", text: "改发给陈老师，改到下午" }));
  assert.equal(revised.status, "applied");
  assert.equal(controller.snapshot().revision, 1);
  assert.equal(controller.snapshot().approval, undefined);
  assert.equal(seen, "改发给陈老师，改到下午");
});

test("decision classifier does not treat a short acknowledgement as approval", () => {
  assert.equal(classifyDecision("嗯"), "ambiguous");
  assert.equal(classifyDecision("同意"), "approve");
  assert.equal(classifyDecision("同意，但改到明天"), "revise");
  assert.equal(classifyDecision("不要发送"), "reject");
});

test("Host approval projection queues exactly one phone playback for the current confirmation", () => {
  const controller = new InteractionController("task-projection");
  controller.syncTaskView({ taskId: "task-projection", status: "waiting_approval", revision: 0, controlGeneration: 0, pendingApproval: { approvalId: "approval-projection", operationId: "operation-projection", summary: "准备发送通知" } });
  assert.equal(controller.snapshot().playback?.state, "queued");
  const firstSequence = controller.snapshot().eventSequence;
  controller.syncTaskView({ taskId: "task-projection", status: "waiting_approval", revision: 0, controlGeneration: 0, pendingApproval: { approvalId: "approval-projection", operationId: "operation-projection", summary: "准备发送通知" } });
  assert.equal(controller.snapshot().eventSequence, firstSequence);
});

test("Host approval projection preserves public target fields, differences, consequences, and speech segments", () => {
  const controller = new InteractionController("task-rich-approval");
  controller.syncTaskView({
    taskId: "task-rich-approval",
    status: "waiting_approval",
    revision: 0,
    controlGeneration: 0,
    pendingApproval: {
      approvalId: "approval-rich",
      operationId: "operation-rich",
      title: "确认发送通知",
      action: "send",
      target: { kind: "联系人", displayName: "公开测试联系人" },
      fields: [{ label: "内容", value: "公开测试文本", required: true }],
      differences: [{ key: "body", label: "内容", kind: "changed", before: "旧内容", after: "公开测试文本" }],
      consequences: [{ label: "外部通知", value: "会发送一条通知", status: "possible", requiresSeparateDecision: false }],
      speech: { text: "请确认发送公开测试文本", segments: ["请确认", "发送公开测试文本"], complete: true },
    },
  });
  const snapshot = controller.snapshot();
  assert.equal(snapshot.approval?.title, "确认发送通知");
  assert.equal(snapshot.approval?.target?.displayName, "公开测试联系人");
  assert.equal(snapshot.approval?.differences?.[0]?.after, "公开测试文本");
  assert.equal(snapshot.approval?.consequences?.[0]?.label, "外部通知");
  assert.deepEqual(snapshot.approval?.speechSegments, ["请确认", "发送公开测试文本"]);
  assert.equal(snapshot.playback?.text, "请确认发送公开测试文本");
});

test("Host succeeded view closes the public phone task instead of leaving it working", () => {
  const controller = new InteractionController("task-completed-projection");
  controller.syncTaskView({ taskId: "task-completed-projection", status: "succeeded", revision: 1, controlGeneration: 1, lastResult: { text: "已完成" } });
  assert.equal(controller.snapshot().status, "completed");
  assert.equal(controller.snapshot().result?.text, "已完成");
});

test("a stale approval command cannot pass even when its approval id is still visible", async () => {
  const controller = new InteractionController("task-stale", { now: () => 1_000 });
  controller.presentApproval(approval(0));
  const playback = controller.queuePlayback("确认内容", "approval-1");
  controller.markPlaybackStarted(playback.playbackId);
  controller.markPlaybackEnded(playback.playbackId);
  const stale = await controller.handle(command("task-stale", "stale", "approve", { approvalId: "approval-1", revision: 0, controlGeneration: 99 }));
  assert.equal(stale.status, "rejected");
});
