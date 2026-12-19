#!/usr/bin/env node

import assert from "node:assert/strict";
import { MobileFeedbackPresenter, isLocalReplayCommand, replayPauseNotice } from "../../web/mobile-feedback-presenter.js";

for (const text of ["重听", "重听。", "再听一遍", "再 听 一 遍！", "重新念一次"]) assert.equal(isLocalReplayCommand(text), true, text);
for (const text of ["把重听两个字发给他", "重听，改到明天", "重听重听", "再听"]) assert.equal(isLocalReplayCommand(text), false, text);

const announced = [];
const presenter = new MobileFeedbackPresenter({
  scheduler: { announce(value) { announced.push(value); }, stop() {} },
  state: { taskId: "task-replay", snapshot: undefined, lastFeedbackKey: undefined },
  statusText: (snapshot) => snapshot.progress.text,
  eventText: () => "",
  setTaskStatus() {},
});
presenter.enqueueSnapshot({ taskId: "task-replay", revision: 1, controlGeneration: 0, status: "working", connection: "connected", controlPending: false, progress: { text: "正在查看页面。" } });
assert.equal(presenter.replayLatestPublic("task-replay", 1), true);
assert.notEqual(announced[0].dedupeKey, announced[1].dedupeKey);
assert.equal(presenter.replayLatestPublic("other-task", 1), false);
presenter.announcePreviousAnswer({ taskId: "task-replay", revision: 1, controlPending: false, recap: { previousAnswer: "上一轮答案", sourceUrl: "https://example.test/public" } });
assert.equal(presenter.replayLatestPublic("task-replay", 1), true);
presenter.announcePreviousAnswer({ taskId: "task-replay", revision: 1, approval: { approvalId: "approval-1" }, recap: { previousAnswer: "旧答案" } });
assert.match(replayPauseNotice({ status: "paused" }, { kind: "speech_onset", status: "applied" }), /任务已暂停/u);
assert.match(replayPauseNotice({ status: "working" }, { kind: "speech_onset", status: "accepted" }), /尚未同步/u);
assert.match(replayPauseNotice({ status: "working" }, { kind: "speech_onset", status: "outcome_unknown" }), /尚未确认/u);
assert.equal(replayPauseNotice({ status: "waiting_user", approval: { approvalId: "approval-1" } }, { kind: "speech_onset", status: "applied" }), "");
console.log(JSON.stringify({ ok: true, checks: ["exact-local-command", "mixed-task-rejection", "replay-bypasses-dedupe", "approval-precedence"] }));
