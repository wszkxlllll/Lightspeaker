#!/usr/bin/env node

import assert from "node:assert/strict";
import { MobileFeedbackPresenter, decisionButtonsDisabled, isLocalReplayCommand, publicApprovalTargetText, replayPauseNotice, taskHeadingText } from "../../web/mobile-feedback-presenter.js";

for (const text of ["重听", "重听。", "再听一遍", "再 听 一 遍！", "重新念一次"]) assert.equal(isLocalReplayCommand(text), true, text);
for (const text of ["把重听两个字发给他", "重听，改到明天", "重听重听", "再听"]) assert.equal(isLocalReplayCommand(text), false, text);
assert.equal(publicApprovalTargetText({ kind: "mail-compose", displayName: "隔离联系人（mail-compose）" }), "隔离联系人（邮件编辑）");
assert.equal(publicApprovalTargetText({ kind: "record-form" }), "记录表单");
assert.equal(publicApprovalTargetText({ kind: "unknown-internal", displayName: "对象（unknown-internal）" }), "对象（操作对象）");
assert.equal(taskHeadingText({ taskId: "task-ui", status: "working" }), "正在处理");
assert.equal(taskHeadingText({ taskId: "default", status: "working" }), "你想查什么？");
assert.equal(taskHeadingText({ taskId: "task-ui", status: "waiting_user", approval: {} }), "请核对这一步");

const announced = [];
const presenterState = { taskId: "task-replay", snapshot: undefined, lastFeedbackKey: undefined };
const presenter = new MobileFeedbackPresenter({
  scheduler: { announce(value) { announced.push(value); }, stop() {} },
  state: presenterState,
  statusText: (snapshot) => snapshot.progress.text,
  eventText: (event) => String(event.data?.text || ""),
  setTaskStatus() {},
});
presenter.enqueueSnapshot({ taskId: "task-replay", revision: 1, controlGeneration: 0, status: "working", connection: "connected", controlPending: false, progress: { text: "正在查看页面。" } });
assert.equal(announced.length, 0, "ordinary working progress is visible but must not auto-speak");
assert.equal(presenter.replayLatestPublic("task-replay", 1), false, "generic working progress is not a replayable observation");
presenterState.snapshot = { taskId: "task-replay", status: "working", revision: 1, controlGeneration: 0, controlPending: false };
presenter.enqueueEvent({ sequence: 1, type: "notice", taskId: "task-replay", revision: 1, controlGeneration: 0, data: { observationNote: true, text: "当前聊天对象和草稿已读到。" } });
assert.equal(announced.length, 1, "a model observation note remains audible once");
assert.equal(presenter.replayLatestPublic("task-replay", 1), true);
assert.notEqual(announced[0].dedupeKey, announced[1].dedupeKey);
assert.equal(announced[1].forceAnnouncement, true, "an explicit replay must force a same-text screen-reader announcement");
assert.equal(presenter.replayLatestPublic("task-replay", 1), true);
assert.notEqual(announced[1].dedupeKey, announced[2].dedupeKey, "rapid explicit replays must not share a timestamp dedupe key");
assert.equal(presenter.replayLatestPublic("other-task", 1), false);
presenterState.snapshot = { taskId: "task-replay", status: "waiting_verification", revision: 1, controlGeneration: 0, controlPending: false };
const beforeVerificationObservation = announced.length;
presenter.enqueueEvent({ sequence: 2, type: "notice", taskId: "task-replay", revision: 1, controlGeneration: 0, data: { observationNote: true, text: "正在查证上一项操作后的当前页面。" } });
assert.equal(announced.length, beforeVerificationObservation + 1, "a fresh read-only observation remains audible while a write result is awaiting verification");
assert.equal(presenter.replayLatestPublic("task-replay", 1), true, "the fresh verification observation remains explicitly replayable");
presenterState.snapshot = { status: "waiting_user", approval: { target: { kind: "mail-compose" } }, revision: 1 };
presenter.showControlReceipt("speech_onset", "applied");
assert.equal(announced.at(-1).text, "请说想改的地方。发送前还需要你手动确认。", "send approval uses a plain manual-confirmation prompt");
presenterState.snapshot = { status: "waiting_user", approval: { target: { kind: "record-form" } }, revision: 1 };
presenter.showControlReceipt("speech_onset", "applied");
assert.equal(announced.at(-1).text, "请说想改的地方。最后请点按确认。", "non-send approval uses a generic confirmation prompt");
presenter.showControlReceipt("pause", "outcome_unknown");
assert.match(announced.at(-1).text, /暂停请求已发出/u);
presenter.showControlReceipt("cancel", "outcome_unknown");
assert.match(announced.at(-1).text, /取消请求已发出/u);
const beforeApprovalNotice = announced.length;
presenterState.snapshot = { status: "waiting_user", approval: { approvalId: "approval-notice", target: { kind: "mail-compose" } }, revision: 1 };
presenter.enqueueEvent({ sequence: 100, type: "notice", taskId: "task-replay", revision: 1, data: { approvalId: "approval-notice", text: "完整确认内容" } });
presenter.enqueueEvent({ sequence: 101, type: "playback.queued", taskId: "task-replay", revision: 1, data: { approvalId: "approval-notice", playbackId: "playback-notice", text: "完整确认内容" } });
assert.equal(announced.length, beforeApprovalNotice, "approval notice and playback event must not create a second app announcement");
presenter.announcePreviousAnswer({ taskId: "task-replay", revision: 1, controlPending: false, recap: { previousAnswer: "上一轮答案", sourceUrl: "https://example.test/public" } });
assert.equal(announced.at(-1).text, "上一轮答案", "recap reads the answer without auto-appending its source URL");
assert.equal(presenter.replayLatestPublic("task-replay", 1), true);
presenter.announcePreviousAnswer({ taskId: "task-replay", revision: 1, controlPending: false, recap: { previousAnswer: "上一轮答案。来源：官网页面。", sourceUrl: "https://example.test/public" } });
assert.equal(announced.at(-1).text, "上一轮答案。来源：官网页面。", "recap preserves any source already in the answer without appending a URL");
presenter.announcePreviousAnswer({ taskId: "task-replay", revision: 1, approval: { approvalId: "approval-1" }, recap: { previousAnswer: "旧答案" } });
assert.match(replayPauseNotice({ status: "paused" }, { kind: "speech_onset", status: "applied" }), /任务已暂停/u);
assert.match(replayPauseNotice({ status: "working" }, { kind: "speech_onset", status: "accepted" }), /尚未同步/u);
assert.match(replayPauseNotice({ status: "working" }, { kind: "speech_onset", status: "outcome_unknown" }), /尚未确认/u);
assert.equal(replayPauseNotice({ status: "waiting_user", approval: { approvalId: "approval-1" } }, { kind: "speech_onset", status: "applied" }), "");
const completeApproval = { buttonAvailable: true, expiresAt: 10_000 };
assert.deepEqual(decisionButtonsDisabled({ approval: completeApproval, now: 1_000, pendingApprove: true }), { pending: true, approve: true, reject: true }, "approve pending must lock both decision buttons");
assert.deepEqual(decisionButtonsDisabled({ approval: completeApproval, now: 1_000 }), { pending: false, approve: false, reject: false }, "both decision buttons restore after the receipt clears");
assert.equal(decisionButtonsDisabled({ approval: completeApproval, now: 11_000 }).approve, true, "expired approval cannot be approved");
assert.equal(decisionButtonsDisabled({ approval: completeApproval, now: 11_000 }).reject, true, "expired approval cannot be rejected");
console.log(JSON.stringify({ ok: true, checks: ["exact-local-command", "mixed-task-rejection", "replay-bypasses-dedupe", "fresh-observation-replay", "waiting-verification-observation", "plain-confirmation-prompts", "uncertain-control-wording", "approval-notice-playback-dedupe", "recap-source-dedupe", "public-target-label", "task-heading-state", "approval-precedence", "paired-decision-button-lock"] }));
