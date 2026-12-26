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
  const onset = await controller.handle(command("task-1", "c-onset", "speech_onset", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "u2" }));
  assert.equal(onset.status, "accepted");
  now = 1_700;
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

test("replay re-reads the current approval with a new playback id without opening a model or control path", async () => {
  const controls: string[] = [];
  let now = 1_000;
  const controller = new InteractionController("task-replay-current", {
    now: () => now,
    requestControl: async (request) => { controls.push(request.kind); return { applied: true }; },
  });
  controller.presentApproval(approval(0));
  const firstPlayback = controller.queuePlayback("确认当前通知内容", "approval-1");
  assert.equal(controller.markPlaybackStarted(firstPlayback.playbackId), true);
  now = 1_200;
  const replay = await controller.handle(command("task-replay-current", "replay-current", "replay", { approvalId: "approval-1", revision: 0 }));
  assert.equal(replay.status, "applied");
  const snapshot = controller.snapshot();
  assert.equal(snapshot.status, "waiting_user");
  assert.equal(snapshot.approval?.approvalId, "approval-1");
  assert.notEqual(snapshot.playback?.playbackId, firstPlayback.playbackId);
  assert.equal(snapshot.playback?.approvalId, "approval-1");
  assert.deepEqual(controls, []);
  assert.equal(controller.markPlaybackEnded(firstPlayback.playbackId), false);

  const lateOldPlaybackVoice = await controller.handle(command("task-replay-current", "old-playback-voice", "speech_final", {
    approvalId: "approval-1",
    playbackId: firstPlayback.playbackId,
    utteranceId: "old-utterance",
    text: "确认发送",
  }));
  assert.equal(lateOldPlaybackVoice.status, "rejected");
  assert.equal(controller.snapshot().approval?.approvalId, "approval-1");
});

test("replay cannot create a task or resume ordinary work after an approval expires or a task is terminal", async () => {
  let now = 1_000;
  const controller = new InteractionController("task-replay-negative", { now: () => now });
  controller.presentApproval({ ...approval(0), expiresAt: 1_100 });
  controller.queuePlayback("会过期的确认", "approval-1");
  now = 1_101;
  const expired = await controller.handle(command("task-replay-negative", "replay-expired", "replay", { approvalId: "approval-1", revision: 0 }));
  assert.equal(expired.status, "rejected");
  assert.equal(controller.snapshot().approval, undefined);
  assert.equal(controller.snapshot().playback, undefined);

  controller.setWorking("正在查看普通页面。");
  const working = await controller.handle(command("task-replay-negative", "replay-working", "replay", { approvalId: "approval-1", revision: 0 }));
  assert.equal(working.status, "rejected");
  assert.equal(controller.snapshot().status, "working");
  assert.equal(controller.snapshot().playback, undefined);

  controller.setResult({ outcome: "succeeded", text: "已完成", checkedAt: now });
  const terminal = await controller.handle(command("task-replay-negative", "replay-terminal", "replay", { approvalId: "approval-1", revision: 0 }));
  assert.equal(terminal.status, "rejected");
  assert.equal(controller.snapshot().status, "completed");
  assert.equal(controller.snapshot().result?.text, "已完成");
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

test("a paused task accepts a fresh voice correction without issuing another pause", async () => {
  const controls: string[] = [];
  const texts: string[] = [];
  const controller = new InteractionController("paused-voice-correction", {
    requestControl: async (request) => { controls.push(request.kind); return { applied: true }; },
    onUserText: (input) => { texts.push(input.text); },
  });
  controller.setWorking();
  const oldUtterance = "old-utterance";
  assert.equal((await controller.handle(command(controller.taskId, "old-partial", "speech_partial", { utteranceId: oldUtterance, text: "旧要求" }))).status, "accepted");
  assert.equal((await controller.handle(command(controller.taskId, "pause-before-correction", "urgent_stop"))).status, "applied");
  assert.equal(controller.snapshot().status, "paused");
  assert.equal(controller.snapshot().controlGeneration, 1);

  const lateOldFinal = await controller.handle(command(controller.taskId, "old-final", "speech_final", { utteranceId: oldUtterance, text: "旧要求的迟到尾包" }));
  assert.equal(lateOldFinal.status, "rejected");
  assert.equal(lateOldFinal.message, "暂停前的语音转写已失效。");

  const newUtterance = "new-utterance";
  const onset = await controller.handle(command(controller.taskId, "new-onset", "speech_onset", { utteranceId: newUtterance }));
  assert.equal(onset.status, "accepted");
  assert.deepEqual(controls, ["urgent_stop"]);
  assert.equal(controller.snapshot().status, "paused");
  assert.equal(controller.snapshot().controlGeneration, 1);

  const revised = await controller.handle(command(controller.taskId, "new-final", "speech_final", { utteranceId: newUtterance, text: "新的改口要求" }));
  assert.equal(revised.status, "applied");
  assert.deepEqual(texts, ["新的改口要求"]);
  assert.equal(controller.snapshot().status, "working");
  assert.equal(controller.snapshot().revision, 1);
  assert.equal(controller.snapshot().controlGeneration, 2);
});

test("an authoritative paused projection retires an older transcript before voice correction", async () => {
  const texts: string[] = [];
  const controller = new InteractionController("projected-paused-voice", {
    onUserText: (input) => { texts.push(input.text); },
  });
  controller.setWorking();
  await controller.handle(command(controller.taskId, "old-partial", "speech_partial", { utteranceId: "projected-old", text: "旧要求" }));
  controller.syncTaskView({ taskId: controller.taskId, status: "paused", revision: 0, controlGeneration: 1 });
  const late = await controller.handle(command(controller.taskId, "projected-old-final", "speech_final", { utteranceId: "projected-old", text: "旧要求尾包" }));
  assert.equal(late.status, "rejected");
  const fresh = await controller.handle(command(controller.taskId, "projected-new-final", "speech_final", { utteranceId: "projected-new", text: "新的改口" }));
  assert.equal(fresh.status, "applied");
  assert.deepEqual(texts, ["新的改口"]);
});

test("a late paused snapshot cannot retire a new transcript after resume", async () => {
  const texts: string[] = [];
  const controller = new InteractionController("after-resume", { onUserText: ({ text }) => { texts.push(text); } });
  controller.syncTaskView({ taskId: controller.taskId, status: "active", revision: 0, controlGeneration: 2 });
  await controller.handle(command(controller.taskId, "fresh-draft", "speech_partial", { utteranceId: "fresh", text: "请改成" }));
  controller.syncTaskView({ taskId: controller.taskId, status: "paused", revision: 0, controlGeneration: 1 });
  assert.equal(controller.snapshot().transcript?.utteranceId, "fresh");
  const result = await controller.handle(command(controller.taskId, "new-final", "speech_final", {
    utteranceId: "fresh", text: "请改成下午", revision: 0, controlGeneration: 2,
  }));
  assert.equal(result.status, "applied");
  assert.deepEqual(texts, ["请改成下午"]);
});

test("a correction bound to an old pause cannot revise the current task", async () => {
  const texts: string[] = [];
  const controller = new InteractionController("pause-guard", { onUserText: ({ text }) => { texts.push(text); } });
  controller.syncTaskView({ taskId: controller.taskId, status: "paused", revision: 0, controlGeneration: 3 });
  const stale = await controller.handle(command(controller.taskId, "late-final", "speech_final", {
    utteranceId: "never-seen", text: "旧内容", revision: 0, controlGeneration: 1,
  }));
  assert.equal(stale.status, "rejected");
  assert.deepEqual(texts, []);
  const current = await controller.handle(command(controller.taskId, "fresh-final", "speech_final", {
    utteranceId: "new", text: "改查下午", revision: 0, controlGeneration: 3,
  }));
  assert.equal(current.status, "applied");
  assert.deepEqual(texts, ["改查下午"]);
});

test("paused correction final without a new onset is accepted after the old transcript is retired", async () => {
  const texts: string[] = [];
  const controller = new InteractionController("paused-final-only", { onUserText: (input) => { texts.push(input.text); } });
  controller.setWorking();
  await controller.handle(command(controller.taskId, "old-partial", "speech_partial", { utteranceId: "final-only-old", text: "旧要求" }));
  await controller.handle(command(controller.taskId, "pause-final-only", "urgent_stop"));
  const revised = await controller.handle(command(controller.taskId, "fresh-final-only", "speech_final", { utteranceId: "final-only-new", text: "暂停后的新要求" }));
  assert.equal(revised.status, "applied");
  assert.deepEqual(texts, ["暂停后的新要求"]);
  assert.equal(controller.snapshot().revision, 1);
});

test("uncertain pause and cancel keep the prior task status until Host confirmation", async () => {
  for (const [kind, taskId] of [["pause", "task-uncertain-pause"], ["cancel", "task-uncertain-cancel"]] as const) {
    const controller = new InteractionController(taskId, {
      requestControl: async () => ({ applied: false, message: "电脑没有回传确认" }),
    });
    controller.setWorking();
    const receipt = await controller.handle(command(taskId, `${kind}-uncertain`, kind));
    assert.equal(receipt.status, "outcome_unknown");
    assert.equal(controller.snapshot().status, "working", `${kind} must not become a terminal state before confirmation`);
    assert.equal(controller.snapshot().controlPending, true);
    assert.equal(controller.snapshot().connection, "reconnecting");
  }
});

test("polling during a pause then cancel never observes a speculative terminal state", async () => {
  const taskId = "phone-stop-poll";
  const pending: Array<(value: { applied: boolean }) => void> = [];
  const generations: number[] = [];
  const controller = new InteractionController(taskId, {
    requestControl: (request) => {
      generations.push(request.controlGeneration);
      return new Promise((resolve) => pending.push(resolve));
    },
  });
  controller.setWorking();
  const pause = controller.handle(command(taskId, "pause-1", "urgent_stop"));
  const cancel = controller.handle(command(taskId, "cancel-1", "cancel"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().status, "working");
  assert.equal(controller.snapshot().controlPending, true);
  assert.equal(controller.snapshot().controlGeneration, 0);
  assert.equal(controller.setProgress({ text: "旧播报", phase: "observing", controlGeneration: 0 }), false);
  pending[0]!({ applied: true });
  assert.equal((await pause).status, "applied");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().status, "paused");
  assert.equal(controller.snapshot().controlPending, true);
  pending[1]!({ applied: true });
  assert.equal((await cancel).status, "applied");
  assert.deepEqual(generations, [1, 2]);
  assert.equal(controller.snapshot().status, "cancelled");
  assert.equal(controller.snapshot().controlPending, false);
});

test("an unconfirmed stop does not consume the Host generation or admit an old approval", async () => {
  const taskId = "phone-retry-stop";
  const generations: number[] = [];
  const controller = new InteractionController(taskId, {
    requestControl: (request) => {
      generations.push(request.controlGeneration);
      if (request.kind === "urgent_stop") throw new Error("private driver error");
      return { applied: request.kind === "cancel" };
    },
  });
  controller.setWorking();
  assert.equal((await controller.handle(command(taskId, "pause-1", "urgent_stop"))).status, "outcome_unknown");
  assert.equal(controller.snapshot().controlGeneration, 0);
  assert.equal(controller.snapshot().status, "working");
  controller.setConnection("connected");
  controller.syncTaskView({ taskId, revision: 0, controlGeneration: 0, status: "waiting_approval",
    pendingApproval: { approvalId: "late", operationId: "old", expiresAt: Date.now() + 30000 } });
  assert.equal(controller.snapshot().approval, undefined);
  assert.equal((await controller.handle(command(taskId, "cancel-1", "cancel"))).status, "applied");
  assert.deepEqual(generations, [1, 1]);
  assert.equal(controller.snapshot().controlGeneration, 1);
  assert.equal(controller.snapshot().status, "cancelled");
});

test("durable completion wins when it arrives during an unconfirmed cancel", async () => {
  const taskId = "phone-finished-during-cancel";
  const controller = new InteractionController(taskId);
  controller.setWorking();
  controller.bindCallbacks({
    requestControl: () => {
      controller.syncTaskView({ taskId, status: "completed", revision: 0, controlGeneration: 0 });
      return { applied: false };
    },
  });
  assert.equal((await controller.handle(command(taskId, "cancel-before-reply", "cancel"))).status, "rejected");
  assert.equal(controller.snapshot().status, "completed");
  assert.equal(controller.snapshot().controlPending, false);
  assert.equal(controller.snapshot().controlGeneration, 0);
});

test("late durable cancel replaces the unknown phone receipt without a second dispatch", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const controller = new InteractionController("late-cancel", {
    requestControl: () => { calls += 1; return new Promise<never>(() => {}); },
  });
  controller.setWorking();
  const request = command(controller.taskId, "stop-once", "cancel");
  const response = controller.handle(request);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3000);
  assert.equal((await response).status, "outcome_unknown");
  controller.syncTaskView({ taskId: controller.taskId, status: "active", controlGeneration: 0 });
  assert.equal(controller.receipt(request.commandId)?.status, "outcome_unknown");
  controller.syncTaskView({ taskId: controller.taskId, status: "cancelled", controlGeneration: 0 });
  controller.syncTaskView({ taskId: controller.taskId, status: "cancelled", controlGeneration: 0 });
  controller.syncTaskView({ taskId: controller.taskId, status: "paused", controlGeneration: 1 });
  const snapshot = controller.snapshot();
  assert.equal(snapshot.status, "cancelled");
  assert.equal(snapshot.connection, "connected");
  assert.equal(snapshot.controlPending, false);
  assert.equal(snapshot.latestNotice, "任务已取消。");
  assert.equal(controller.receipt(request.commandId)?.status, "applied");
  assert.equal(controller.events().filter((event) => event.type === "control.applied").length, 1);
  const duplicate = await controller.handle(request);
  assert.equal(duplicate.status, "applied");
  assert.equal(duplicate.duplicate, true);
  assert.equal(calls, 1);
});

test("an adapter's late stop receipt settles only the command still pending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const supersede of [false, true]) {
    let acknowledge!: (receipt: { applied: boolean }) => void;
    const controller = new InteractionController("late-pause", {
      requestControl: ({ kind }) => kind === "cancel" ? { applied: true } : new Promise((resolve) => { acknowledge = resolve; }),
    });
    controller.setWorking();
    const response = controller.handle(command(controller.taskId, "pause", "urgent_stop"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(3000);
    assert.equal((await response).status, "outcome_unknown");
    if (supersede) await controller.handle(command(controller.taskId, "end", "cancel"));
    acknowledge({ applied: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(controller.snapshot().status, supersede ? "cancelled" : "paused");
    assert.equal(controller.snapshot().controlPending, false);
    assert.equal(controller.snapshot().connection, "connected");
    assert.equal(controller.receipt("pause")?.status, supersede ? "outcome_unknown" : "applied");
  }
});

test("an older pause cannot acknowledge the following cancel in the same generation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controls: string[] = [];
  const controller = new InteractionController("overlapping-stops", {
    requestControl: ({ kind }) => { controls.push(kind); return new Promise<never>(() => {}); },
  });
  controller.setWorking();
  for (const kind of ["urgent_stop", "cancel"] as const) {
    const response = controller.handle(command(controller.taskId, kind, kind));
    await new Promise<void>((resolve) => setImmediate(resolve));
    t.mock.timers.tick(3000);
    assert.equal((await response).status, "outcome_unknown");
  }
  controller.syncTaskView({ taskId: controller.taskId, status: "paused", controlGeneration: 1 });
  assert.equal(controller.snapshot().controlPending, true);
  assert.equal(controller.receipt("cancel")?.status, "outcome_unknown");
  controller.setConnection("connected");
  assert.equal((await controller.handle(command(controller.taskId, "resume", "resume"))).status, "rejected");
  controller.syncTaskView({ taskId: controller.taskId, status: "cancelled", controlGeneration: 1 });
  assert.equal(controller.receipt("cancel")?.status, "applied");
  assert.equal(controller.snapshot().status, "cancelled");
  assert.equal(controller.snapshot().controlPending, false);
  assert.deepEqual(controls, ["urgent_stop", "cancel"]);
});

test("a lost pause acknowledgement cannot hold up a queued cancel", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: string[] = [];
  const controller = new InteractionController("lost-pause", {
    requestControl: async ({ kind }) => {
      requests.push(kind);
      if (kind === "urgent_stop") return new Promise<never>(() => {});
      return { applied: true };
    },
  });
  controller.setWorking();
  const pause = controller.handle(command(controller.taskId, "one", "urgent_stop"));
  const cancel = controller.handle(command(controller.taskId, "two", "cancel"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3000);
  assert.equal((await pause).status, "outcome_unknown");
  assert.equal((await cancel).status, "applied");
  assert.deepEqual(requests, ["urgent_stop", "cancel"]);
  assert.equal(controller.snapshot().status, "cancelled");
  controller.syncTaskView({ taskId: controller.taskId, status: "paused", controlGeneration: 1 });
  assert.equal(controller.snapshot().status, "cancelled");
});

test("two overlapping copies of a stop command apply exactly once", async () => {
  let requests = 0;
  const controller = new InteractionController("phone-control-retry", {
    requestControl: async () => { requests++; return { applied: true }; },
  });
  controller.setWorking();
  const pause = command(controller.taskId, "same-id", "urgent_stop");
  const [first, second] = await Promise.all([controller.handle(pause), controller.handle(pause)]);
  assert.equal(first.status, "applied");
  assert.equal(second.duplicate, true);
  assert.equal(requests, 1);
  assert.equal(controller.snapshot().controlGeneration, 1);
});

test("uncertain resume keeps the paused generation and an explicit retry can continue once", async () => {
  const controls: string[] = [];
  let resumeCalls = 0;
  const controller = new InteractionController("task-uncertain-resume", {
    requestControl: async (request) => {
      controls.push(request.kind);
      if (request.kind === "resume") {
        resumeCalls += 1;
        return resumeCalls === 1 ? { applied: false, message: "电脑没有回传继续确认" } : { applied: true };
      }
      return { applied: true };
    },
  });
  controller.setWorking();
  const paused = await controller.handle(command("task-uncertain-resume", "pause-before-resume", "urgent_stop"));
  assert.equal(paused.status, "applied");
  assert.equal(controller.snapshot().controlGeneration, 1);

  const unknown = await controller.handle(command("task-uncertain-resume", "resume-unknown", "resume"));
  assert.equal(unknown.status, "outcome_unknown");
  assert.equal(controller.snapshot().status, "paused");
  assert.equal(controller.snapshot().controlPending, true);
  assert.equal(controller.snapshot().controlGeneration, 1);

  const duplicate = await controller.handle(command("task-uncertain-resume", "resume-unknown", "resume"));
  assert.equal(duplicate.status, "outcome_unknown");
  assert.equal(duplicate.duplicate, true);
  assert.equal(resumeCalls, 1);

  const retried = await controller.handle(command("task-uncertain-resume", "resume-retry", "resume"));
  assert.equal(retried.status, "applied");
  assert.equal(controller.snapshot().status, "working");
  assert.equal(controller.snapshot().controlPending, false);
  assert.equal(controller.snapshot().controlGeneration, 2);
  assert.deepEqual(controls, ["urgent_stop", "resume", "resume"]);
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
  now = 1_200;
  const onset = await controller.handle(command("task-approval", "onset", "speech_onset", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "u1" }));
  assert.equal(onset.status, "accepted");
  assert.equal(controller.snapshot().approval?.approvalId, "approval-1");
  now = 1_300;
  const final = await controller.handle(command("task-approval", "final", "speech_final", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "u1", text: "同意" }));
  assert.equal(final.status, "applied");
  assert.deepEqual(decisions, ["approve"]);
});

test("incomplete or absent speech proof never becomes voice-eligible on playback ended", async () => {
  const incomplete: ApprovalView = { ...approval(0), speechComplete: false };
  let incompleteNow = 1_000;
  const controller = new InteractionController("task-incomplete-speech", { now: () => incompleteNow });
  controller.presentApproval(incomplete);
  const playback = controller.queuePlayback("不完整的播报", incomplete.approvalId);
  controller.markPlaybackStarted(playback.playbackId);
  controller.markPlaybackEnded(playback.playbackId);
  incompleteNow = 1_100;
  const onset = await controller.handle(command("task-incomplete-speech", "onset-incomplete", "speech_onset", { approvalId: incomplete.approvalId, playbackId: playback.playbackId, utteranceId: "u-incomplete" }));
  assert.equal(onset.status, "accepted");
  assert.equal(controller.snapshot().approval?.voiceAvailable, false);
  const rejected = await controller.handle(command("task-incomplete-speech", "voice-incomplete", "speech_final", { approvalId: incomplete.approvalId, playbackId: playback.playbackId, utteranceId: "u-incomplete", text: "同意" }));
  assert.equal(rejected.status, "rejected");

  const noOnset = new InteractionController("task-no-onset", { now: () => 1_000 });
  noOnset.presentApproval({ ...approval(0), speechComplete: true });
  const ended = noOnset.queuePlayback("已播放但没有起声事件", "approval-1");
  noOnset.markPlaybackStarted(ended.playbackId);
  noOnset.markPlaybackEnded(ended.playbackId);
  const backgroundDecision = await noOnset.handle(command("task-no-onset", "voice-background", "speech_final", { approvalId: "approval-1", playbackId: ended.playbackId, utteranceId: "u-background", text: "同意" }));
  assert.equal(backgroundDecision.status, "rejected");

  const queued = new InteractionController("task-no-playback", { now: () => 1_000 });
  queued.presentApproval({ ...approval(0), speechComplete: true });
  const notPlayed = queued.queuePlayback("尚未播放", "approval-1");
  const noPlayback = await queued.handle(command("task-no-playback", "voice-no-playback", "speech_final", { approvalId: "approval-1", playbackId: notPlayed.playbackId, utteranceId: "u-no-playback", text: "同意" }));
  assert.equal(noPlayback.status, "rejected");
});

test("incomplete public confirmation closes approval but keeps safe rejection available", async () => {
  const decisions: string[] = [];
  const controller = new InteractionController("task-incomplete-card", { onDecision: ({ kind }) => { decisions.push(kind); } });
  controller.syncTaskView({
    taskId: "task-incomplete-card",
    status: "waiting_approval",
    pendingApproval: {
      approvalId: "approval-incomplete-card",
      operationId: "operation-incomplete-card",
      summary: "准备提交",
      confirmation: {
        fields: [{ label: "收件人", value: "[private value]", redacted: true }],
        completeness: { complete: false, missing: ["收件人"], uncertain: [] },
      },
      speech: { text: "准备提交", complete: true },
    },
  });
  assert.equal(controller.snapshot().approval?.buttonAvailable, false);
  const playback = controller.queuePlayback("准备提交", "approval-incomplete-card");
  controller.markPlaybackStarted(playback.playbackId);
  controller.markPlaybackEnded(playback.playbackId);
  assert.equal(controller.snapshot().approval?.voiceAvailable, false);
  const approve = await controller.handle(command("task-incomplete-card", "approve-incomplete-card", "approve", { approvalId: "approval-incomplete-card" }));
  assert.equal(approve.status, "rejected");
  assert.deepEqual(decisions, []);
});

test("complete text stays button-available when only speech playback is unavailable", async () => {
  const decisions: string[] = [];
  const controller = new InteractionController("task-text-complete", { onDecision: ({ kind }) => { decisions.push(kind); } });
  controller.syncTaskView({
    taskId: "task-text-complete",
    status: "waiting_approval",
    pendingApproval: {
      approvalId: "approval-text-complete",
      operationId: "operation-text-complete",
      summary: "准备提交",
      confirmation: {
        fields: [{ label: "主题", value: "完整可见" }],
        completeness: { complete: true, missing: [], uncertain: [] },
      },
      speech: { text: "准备提交", complete: false },
    },
  });
  assert.equal(controller.snapshot().approval?.buttonAvailable, true);
  const approve = await controller.handle(command("task-text-complete", "approve-text-complete", "approve", { approvalId: "approval-text-complete" }));
  assert.equal(approve.status, "applied");
  assert.deepEqual(decisions, ["approve"]);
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
  assert.equal(controller.snapshot().controlGeneration, 1);
  assert.equal(controller.snapshot().approval, undefined);
  assert.equal(seen, "改发给陈老师，改到下午");
});

test("Host-persisted initial text does not create a phone-only revision", async () => {
  const texts: string[] = [];
  const controller = new InteractionController("task-initial-text", {
    onUserText: ({ text }) => { texts.push(text); return texts.length === 1 ? { initial: true } : undefined; },
  });
  const initial = await controller.handle(command("task-initial-text", "initial-text", "text", { text: "只查官网安排" }));
  assert.equal(initial.status, "applied");
  assert.equal(controller.snapshot().revision, 0);
  assert.deepEqual(texts, ["只查官网安排"]);
  const revised = await controller.handle(command("task-initial-text", "real-revision", "text", { text: "改查下午场" }));
  assert.equal(revised.status, "applied");
  assert.equal(controller.snapshot().revision, 1);
  assert.deepEqual(texts, ["只查官网安排", "改查下午场"]);
});

test("an ordinary revision without a pending approval does not claim an old confirmation was invalidated", async () => {
  const controller = new InteractionController("task-ordinary-revision", { onUserText: () => undefined });
  const revised = await controller.handle(command("task-ordinary-revision", "ordinary-revision", "text", { text: "改查下午场" }));
  assert.equal(revised.status, "applied");
  assert.equal(revised.message, "已按你最新的要求继续。");
  assert.equal(controller.snapshot().latestNotice, "已按你最新的要求继续。");
  const event = controller.events().find((item) => item.type === "revision.changed");
  assert.equal((event?.data as { approvalInvalidated?: unknown } | undefined)?.approvalInvalidated, false);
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

test("terminal Host view without a replacement approval retires the old approval playback", () => {
  const controller = new InteractionController("task-terminal-retires-approval");
  controller.syncTaskView({ taskId: "task-terminal-retires-approval", status: "waiting_approval", revision: 0, controlGeneration: 0, pendingApproval: { approvalId: "approval-terminal", operationId: "operation-terminal", summary: "准备发送通知", speech: { text: "准备发送通知", complete: true } } });
  assert.equal(controller.snapshot().approval?.approvalId, "approval-terminal");
  assert.ok(controller.snapshot().playback);
  controller.syncTaskView({ taskId: "task-terminal-retires-approval", status: "completed", revision: 1, controlGeneration: 1, lastResult: { status: "verified", outcome: "succeeded", text: "已完成" } });
  assert.equal(controller.snapshot().approval, undefined);
  assert.equal(controller.snapshot().playback, undefined);
  assert.equal(controller.snapshot().result?.text, "已完成");
});

test("pending Host question requires a bound onset and answers through the Host lane", async () => {
  let answerInput: { text: string; questionId?: string; answer?: boolean; source: string } | undefined;
  const controller = new InteractionController("task-question", {
    onUserText: (input) => {
      answerInput = { text: input.text, questionId: input.questionId, answer: input.answer, source: input.source };
      return { answered: true };
    },
  });
  controller.syncTaskView({ taskId: "task-question", status: "waiting_user", revision: 0, controlGeneration: 0, pendingQuestion: { questionId: "question-1", question: "要查上午场还是下午场？" } });
  assert.equal(controller.snapshot().question?.question, "要查上午场还是下午场？");
  assert.equal(controller.snapshot().question?.questionId, "question-1");
  assert.equal(controller.snapshot().status, "waiting_user");

  const missingBinding = await controller.handle(command("task-question", "answer-missing-binding", "text", { text: "下午场" }));
  assert.equal(missingBinding.status, "rejected");
  assert.equal(answerInput, undefined);

  const onset = await controller.handle(command("task-question", "answer-onset", "speech_onset", {
    questionId: "question-1", revision: 0, controlGeneration: 0, utteranceId: "answer-utterance",
  }));
  assert.equal(onset.status, "accepted");
  const reply = await controller.handle(command("task-question", "answer-final", "speech_final", {
    questionId: "question-1", revision: 0, controlGeneration: 0, utteranceId: "answer-utterance", text: "下午场",
  }));
  assert.equal(reply.status, "applied");
  assert.deepEqual(answerInput, { text: "下午场", questionId: "question-1", answer: true, source: "speech" });
  assert.equal(controller.snapshot().question, undefined);
  // The phone advances its projection immediately, while the Host callback
  // persists the same revision and authoritative task facts.
  assert.equal(controller.snapshot().revision, 1);
  controller.syncTaskView({ taskId: "task-question", status: "active", revision: 1, controlGeneration: 1 });
  assert.equal(controller.snapshot().revision, 1);
});

test("late clarification answer cannot become a revision after the question is gone", async () => {
  let callbackCount = 0;
  const controller = new InteractionController("task-question-late", {
    onUserText: () => { callbackCount += 1; return { answered: true }; },
  });
  controller.syncTaskView({ taskId: "task-question-late", status: "waiting_user", revision: 0, controlGeneration: 0, pendingQuestion: { questionId: "question-late", question: "是否继续？" } });
  controller.syncTaskView({ taskId: "task-question-late", status: "active", revision: 1, controlGeneration: 0 });
  // A delayed waiting view from the old generation must not reopen the
  // question after the Host has already advanced the Task.
  controller.syncTaskView({ taskId: "task-question-late", status: "waiting_user", revision: 0, controlGeneration: 0, pendingQuestion: { questionId: "question-late", question: "旧问题" } });
  assert.equal(controller.snapshot().question, undefined);
  const late = await controller.handle(command("task-question-late", "late-answer", "text", {
    questionId: "question-late", revision: 0, controlGeneration: 0, text: "继续",
  }));
  assert.equal(late.status, "rejected");
  assert.equal(callbackCount, 0);
  assert.equal(controller.snapshot().revision, 1);
});

test("an explicit Host rejection of a bound answer is not reported as an unknown retry", async () => {
  const controller = new InteractionController("task-question-host-reject", {
    onUserText: () => ({ answered: false, rejected: true, reason: "CLARIFICATION_NOT_CURRENT" }),
  });
  controller.syncTaskView({ taskId: "task-question-host-reject", status: "waiting_user", revision: 0, controlGeneration: 0, pendingQuestion: { questionId: "question-host-reject", question: "是否继续？" } });
  const receipt = await controller.handle(command("task-question-host-reject", "host-reject", "text", {
    questionId: "question-host-reject", revision: 0, controlGeneration: 0, text: "继续",
  }));
  assert.equal(receipt.status, "rejected");
  assert.equal(receipt.message, "CLARIFICATION_NOT_CURRENT");
  assert.equal(controller.snapshot().question?.questionId, "question-host-reject");
});

test("verified Host result is preserved as a public result without private evidence", () => {
  const controller = new InteractionController("task-verified-result");
  controller.syncTaskView({ taskId: "task-verified-result", status: "succeeded", lastResult: { status: "verified", verified: true, text: "结果已核实" } });
  assert.equal(controller.snapshot().result?.verified, true);
  assert.equal(controller.snapshot().result?.text, "结果已核实");
  assert.equal(controller.snapshot().status, "completed");
});

test("Host cloud-document delivery marker is preserved only from the Host runtime", () => {
  const ready = new InteractionController("task-cloud-document-ready");
  ready.syncTaskView({
    taskId: "task-cloud-document-ready",
    status: "succeeded",
    lastResult: { outcome: "succeeded", text: "文件已验证可读取", source: "host-runtime", delivery: "cloud-document-ready" },
  });
  assert.equal(ready.snapshot().result?.delivery, "cloud-document-ready");

  const unavailable = new InteractionController("task-cloud-document-unavailable");
  unavailable.syncTaskView({
    taskId: "task-cloud-document-unavailable",
    status: "failed",
    lastResult: { outcome: "failed", text: "文件未完成核验", source: "host-runtime", delivery: "cloud-document-unavailable" },
  });
  assert.equal(unavailable.snapshot().result?.delivery, "cloud-document-unavailable");
});

test("model-provided cloud delivery text cannot forge a public delivery marker", () => {
  const controller = new InteractionController("task-cloud-document-untrusted");
  controller.syncTaskView({
    taskId: "task-cloud-document-untrusted",
    status: "succeeded",
    lastResult: { outcome: "succeeded", text: "文件已导出", delivery: "cloud-document-ready" },
  });
  assert.equal(controller.snapshot().result?.delivery, undefined);
});

test("partial Host result is visible without being reported as completed", () => {
  const controller = new InteractionController("task-partial-result");
  controller.syncTaskView({ taskId: "task-partial-result", status: "failed", lastResult: { outcome: "partial", text: "仍缺少一个字段" } });
  assert.equal(controller.snapshot().result?.outcome, "partial");
  assert.equal(controller.snapshot().status, "error");
});

test("a durable Task failure is visible on the phone instead of being mistaken for a stale pause reason", () => {
  const controller = new InteractionController("task-failed-result");
  controller.syncTaskView({
    taskId: "task-failed-result",
    status: "failed",
    lastResult: { outcome: "failed", text: "当前获准页面没有足够证据结案：verifiable_read_evidence_required", source: "task" },
  });
  assert.equal(controller.snapshot().status, "error");
  assert.equal(controller.snapshot().result?.outcome, "rejected");
  assert.match(controller.snapshot().result?.text ?? "", /没有足够证据结案/u);
});

test("standard model timeout category is projected as a short unfinished status", () => {
  const controller = new InteractionController("task-provider-timeout");
  controller.syncTaskView({
    taskId: "task-provider-timeout",
    status: "failed",
    lastResult: { outcome: "failed", text: "MODEL_TIMEOUT", category: "model_timeout", source: "host-runtime" },
  });
  assert.equal(controller.snapshot().status, "error");
  assert.equal(controller.snapshot().result?.text, "这次处理有点久，任务还没完成。");
  assert.doesNotMatch(controller.snapshot().result?.text ?? "", /MODEL_TIMEOUT|OpenAI|重试|提交/u);
});

test("standard model network category is projected without exposing transport details", () => {
  const controller = new InteractionController("task-provider-network");
  controller.syncTaskView({
    taskId: "task-provider-network",
    status: "failed",
    lastResult: { outcome: "failed", text: "OpenAI network request failed.", category: "model_network", source: "host-runtime" },
  });
  assert.equal(controller.snapshot().status, "error");
  assert.equal(controller.snapshot().result?.text, "连接没有恢复，任务已停下；已保留当前进展。");
  assert.doesNotMatch(controller.snapshot().result?.text ?? "", /OpenAI|https?:|API|key/iu);
});

test("public continuation and current progress project into one recap without exposing private facts", () => {
  const controller = new InteractionController("task-recap");
  controller.syncTaskView({
    taskId: "task-recap",
    status: "active",
    continuation: {
      latestAnswer: { summary: "上一项公开页面给出了周一开放时间。", sourceUrl: "https://example.test/visit?token=private" },
      latestProgress: "上一项公开结果已保留；当前任务没有继承旧授权。",
    },
  });
  assert.equal(controller.snapshot().recap?.previousAnswer, "上一项公开页面给出了周一开放时间。");
  assert.equal(controller.snapshot().recap?.sourceUrl, "https://example.test");
  assert.match(controller.snapshot().recap?.stage ?? "", /上一项公开结果已保留/u);

  assert.equal(controller.setProgress({ phase: "observing", text: "正在查看当前页面。", revision: 0, controlGeneration: 0 }), true);
  assert.equal(controller.snapshot().recap?.stage, "正在查看当前页面。");
  assert.equal("facts" in controller.snapshot().recap!, false);
});

test("a revision before approval invalidates the old voice answer", async () => {
  let now = 1_000;
  const controller = new InteractionController("task-revise-before-approval", { now: () => now, onUserText: () => undefined });
  controller.presentApproval(approval(0));
  const playback = controller.queuePlayback("请确认受控操作", "approval-1");
  controller.markPlaybackStarted(playback.playbackId);
  now = 1_100;
  controller.markPlaybackEnded(playback.playbackId);
  now = 1_200;
  const onset = await controller.handle(command("task-revise-before-approval", "onset-before-revise", "speech_onset", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "old-utterance" }));
  assert.equal(onset.status, "accepted");
  const revised = await controller.handle(command("task-revise-before-approval", "revise-before-approve", "text", { approvalId: "approval-1", text: "改成另一项公开测试要求" }));
  assert.equal(revised.status, "applied");
  const oldAnswer = await controller.handle(command("task-revise-before-approval", "old-answer", "speech_final", { approvalId: "approval-1", playbackId: playback.playbackId, utteranceId: "old-utterance", text: "同意" }));
  assert.equal(oldAnswer.status, "rejected");
});

test("pause, reconnect, and explicit resume keep the durable control generation", async () => {
  const controls: string[] = [];
  const controller = new InteractionController("task-mobile-reconnect", {
    requestControl: async (request) => { controls.push(request.kind); return { applied: true }; },
  });
  controller.setWorking();
  const paused = await controller.handle(command("task-mobile-reconnect", "pause-1", "urgent_stop"));
  assert.equal(paused.status, "applied");
  assert.equal(controller.snapshot().status, "paused");
  controller.setConnection("offline");
  const blockedResume = await controller.handle(command("task-mobile-reconnect", "resume-offline", "resume"));
  assert.equal(blockedResume.status, "rejected");
  controller.setConnection("connected");
  const resumed = await controller.handle(command("task-mobile-reconnect", "resume-online", "resume"));
  assert.equal(resumed.status, "applied");
  assert.deepEqual(controls, ["urgent_stop", "resume"]);
  assert.equal(controller.snapshot().controlGeneration, 2);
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

test("public progress is queryable without a model turn and stale generations cannot overwrite it", async () => {
  const controller = new InteractionController("task-progress");
  controller.setWorking();
  assert.equal(controller.setProgress({ phase: "observing", text: "正在查看当前页面。", revision: 0, controlGeneration: 0 }), true);
  assert.equal(controller.snapshot().progress?.phase, "observing");
  assert.equal(controller.snapshot().status, "working");
  const status = await controller.handle(command("task-progress", "status-progress", "status"));
  assert.equal(status.status, "accepted");
  assert.equal(status.message, "正在查看当前页面。");
  assert.equal(controller.setProgress({ phase: "paused", text: "旧暂停提示", revision: 0, controlGeneration: 1 }), false);
  assert.equal(controller.snapshot().progress?.text, "正在查看当前页面。");
  const idle = new InteractionController("task-progress-idle");
  assert.equal(idle.setProgress({ phase: "error", text: "提示不能改变任务状态", revision: 0, controlGeneration: 0 }), true);
  assert.equal(idle.snapshot().status, "idle");
});

test("observation notes use the notice event lane without replacing the fixed program progress", () => {
  const controller = new InteractionController("task-observation-notice");
  controller.setWorking();
  assert.equal(controller.setProgress({ phase: "thinking", text: "正在等待模型返回下一步。", revision: 0, controlGeneration: 0 }), true);
  const before = controller.snapshot();
  assert.equal(controller.setProgress({ phase: "observing", text: "当前页面已显示公开结果。", observationNote: true, revision: 0, controlGeneration: 0 }), true);
  const after = controller.snapshot();
  assert.deepEqual(after.progress, before.progress);
  const note = controller.events().at(-1);
  assert.equal(note?.type, "notice");
  assert.equal(note?.data.observationNote, true);
  assert.equal(note?.data.text, "当前页面已显示公开结果。");
});

test("cancelled terminal projection cannot regress to a paused clarification after reconnect", () => {
  const controller = new InteractionController("task-cancel-reconnect-race");
  controller.syncTaskView({
    taskId: "task-cancel-reconnect-race",
    status: "waiting_user",
    revision: 0,
    controlGeneration: 1,
    pendingQuestion: { questionId: "old-question", question: "旧问题" },
  });
  controller.syncTaskView({
    taskId: "task-cancel-reconnect-race",
    status: "cancelled",
    revision: 0,
    controlGeneration: 1,
    pendingQuestion: { questionId: "old-question", question: "旧问题" },
  });
  controller.setConnection("offline");
  controller.setConnection("connected");
  controller.syncTaskView({
    taskId: "task-cancel-reconnect-race",
    status: "paused",
    revision: 0,
    controlGeneration: 1,
    pendingQuestion: { questionId: "old-question", question: "旧问题" },
  });
  assert.equal(controller.snapshot().status, "cancelled");
  assert.equal(controller.snapshot().question, undefined);
  assert.equal(controller.snapshot().controlPending, false);
});

test("authoritative cancelled view recovers a speculative control generation and drops progress", () => {
  const controller = new InteractionController("task-cancel-terminal-recovery");
  controller.setWorking();
  assert.equal(controller.setProgress({ phase: "observing", text: "旧进度", revision: 0, controlGeneration: 0 }), true);
  controller.setConnection("reconnecting");
  controller.syncTaskView({
    taskId: "task-cancel-terminal-recovery",
    status: "paused",
    revision: 0,
    controlGeneration: 2,
  });
  assert.equal(controller.snapshot().controlPending, true);
  controller.syncTaskView({
    taskId: "task-cancel-terminal-recovery",
    status: "cancelled",
    revision: 0,
    controlGeneration: 1,
  });
  assert.equal(controller.snapshot().status, "cancelled");
  assert.equal(controller.snapshot().controlGeneration, 1);
  assert.equal(controller.snapshot().progress, undefined);
  assert.equal(controller.setProgress({ phase: "blocked", text: "迟到的旧进度", revision: 0, controlGeneration: 1 }), false);
  assert.equal(controller.snapshot().progress, undefined);
});
