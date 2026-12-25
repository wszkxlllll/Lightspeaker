#!/usr/bin/env node

/**
 * Offline phone-feedback contract checks.  No Host, model, microphone or
 * browser profile is used: this isolates the mobile scheduler's safety facts.
 */
import assert from "node:assert/strict";
import { MobileFeedback, MOBILE_FEEDBACK_PRIORITY } from "../../web/mobile-feedback.js";
import { delegationSpeechText } from "../../web/mobile-feedback-presenter.js";

globalThis.SpeechSynthesisUtterance = class FakeUtterance {
  constructor(text) { this.text = text; }
};

class FakeSynthesis {
  utterances = [];
  current;

  speak(utterance) {
    this.utterances.push(utterance);
    this.current = utterance;
    utterance.onstart?.();
  }

  cancel() {
    const current = this.current;
    this.current = undefined;
    current?.onerror?.();
  }
}

class SilentStartSynthesis extends FakeSynthesis {
  speak(utterance) {
    this.utterances.push(utterance);
    this.current = utterance;
  }
}

function region() {
  return {
    textContent: "",
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

function observableRegion() {
  let text = "";
  const writes = [];
  return {
    writes,
    attributes: {},
    get textContent() { return text; },
    set textContent(value) { writes.push(String(value)); text = String(value); },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

const synthesis = new FakeSynthesis();
const liveRegion = region();
const urgentRegion = region();
const events = [];
const feedback = new MobileFeedback({ liveRegion, urgentRegion, synthesis });

const unlockSynthesis = new FakeSynthesis();
const unlockFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: unlockSynthesis });
assert.equal(unlockFeedback.unlockAudio(), true, "a real user gesture can unlock the shared speech path");
assert.equal(unlockSynthesis.utterances.length, 1, "gesture unlock uses one silent probe on the shared speech path");

feedback.announce({ id: "progress-1", dedupeKey: "progress-1", text: "正在查询", taskId: "task-1", revision: 0, kind: "progress", onStarted: () => events.push("progress-start"), onEnded: () => events.push("progress-end"), onInterrupted: () => events.push("progress-interrupted") });
feedback.announce({ id: "progress-1-duplicate", dedupeKey: "progress-1", text: "正在查询", taskId: "task-1", revision: 0, kind: "progress" });
assert.equal(synthesis.utterances.length, 1, "duplicate progress must not create a second utterance");

const oldUtterance = synthesis.utterances[0];
feedback.announce({ id: "approval-1", dedupeKey: "approval-1", text: "请确认发送", taskId: "task-1", revision: 0, kind: "approval", priority: MOBILE_FEEDBACK_PRIORITY.approval, interrupt: true, onStarted: () => events.push("approval-start"), onEnded: () => events.push("approval-end"), onInterrupted: () => events.push("approval-interrupted") });
assert.deepEqual(events, ["progress-start", "progress-interrupted", "approval-start"], "approval must preempt ordinary progress");
oldUtterance.onend?.();
assert.deepEqual(events, ["progress-start", "progress-interrupted", "approval-start"], "late callback from stopped playback must be ignored");
synthesis.current.onend?.();
assert.deepEqual(events, ["progress-start", "progress-interrupted", "approval-start", "approval-end"], "current playback may finish once");

const observationSynthesis = new FakeSynthesis();
const observationEvents = [];
const observationFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: observationSynthesis });
observationFeedback.announce({ id: "observation-1", text: "当前桌面已准备好", taskId: "task-observation", revision: 0, kind: "observation", onStarted: () => observationEvents.push("observation-start"), onEnded: () => observationEvents.push("observation-end"), onInterrupted: () => observationEvents.push("observation-interrupted") });
observationFeedback.announce({ id: "observation-approval", text: "请看画面确认这一步", taskId: "task-observation", revision: 0, kind: "approval", priority: MOBILE_FEEDBACK_PRIORITY.approval, interrupt: true, onStarted: () => observationEvents.push("approval-start") });
assert.deepEqual(observationEvents, ["observation-start", "observation-interrupted", "approval-start"], "approval must immediately preempt the current observation");
assert.equal(observationSynthesis.utterances.length, 2, "approval starts without a delay behind the current observation");
assert.deepEqual(observationSynthesis.utterances[0].text, "当前桌面已准备好");
assert.deepEqual(observationSynthesis.utterances[1].text, "请看画面确认这一步");

const delegationSynthesis = new FakeSynthesis();
const delegationEvents = [];
const delegationFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: delegationSynthesis });
delegationFeedback.playDelegation({
  delegationId: "delegation-1",
  text: delegationSpeechText("打开日历查看下周安排"),
  taskId: "task-delegation",
  revision: 0,
  onStarted: () => delegationEvents.push("delegation-start"),
  onEnded: () => delegationEvents.push("delegation-end"),
  onInterrupted: ({ reason }) => delegationEvents.push(`delegation-${reason}`),
  onUnavailable: ({ reason }) => delegationEvents.push(`delegation-${reason}`),
});
assert.equal(delegationSynthesis.current.text, "我已整理好这项委托：打开日历查看下周安排。");
assert.deepEqual(delegationEvents, ["delegation-start"], "delegation playback starts through the shared queue");
const delegationUtterance = delegationSynthesis.current;
delegationFeedback.announce({ id: "delegation-approval", text: "请核对关键发送内容", taskId: "task-delegation", revision: 0, kind: "approval", priority: MOBILE_FEEDBACK_PRIORITY.approval, interrupt: true, onStarted: () => delegationEvents.push("approval-start") });
assert.deepEqual(delegationEvents, ["delegation-start", "delegation-preempted", "approval-start"], "key approval may preempt a delegation replay");
delegationUtterance.onend?.();
assert.equal(delegationEvents.includes("delegation-end"), false, "a preempted delegation cannot report playback completion");

const protectedApprovalSynthesis = new FakeSynthesis();
const protectedApprovalEvents = [];
const protectedApprovalFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: protectedApprovalSynthesis });
protectedApprovalFeedback.announce({ id: "protected-approval", text: "请确认发送", taskId: "task-protected", revision: 0, kind: "approval", priority: MOBILE_FEEDBACK_PRIORITY.approval, interrupt: true, onStarted: () => protectedApprovalEvents.push("approval-start"), onEnded: () => protectedApprovalEvents.push("approval-end") });
protectedApprovalFeedback.playDelegation({ delegationId: "delegation-queued", text: "我已整理好这项委托：查看日历。", taskId: "task-protected", revision: 0, onStarted: () => protectedApprovalEvents.push("delegation-start"), onEnded: () => protectedApprovalEvents.push("delegation-end") });
assert.deepEqual(protectedApprovalEvents, ["approval-start"], "delegation replay must not steal an active approval");
protectedApprovalSynthesis.current.onend?.();
assert.deepEqual(protectedApprovalEvents, ["approval-start", "approval-end", "delegation-start"], "queued delegation may speak only after approval ends");
protectedApprovalSynthesis.current.onend?.();
assert.deepEqual(protectedApprovalEvents, ["approval-start", "approval-end", "delegation-start", "delegation-end"]);

const cancellationSynthesis = new FakeSynthesis();
const cancellationEvents = [];
const cancellationFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: cancellationSynthesis });
cancellationFeedback.playDelegation({ delegationId: "delegation-cancel", text: "我已整理好这项委托：取消。", onEnded: () => cancellationEvents.push("end"), onInterrupted: ({ reason }) => cancellationEvents.push(reason) });
const cancellationUtterance = cancellationSynthesis.current;
cancellationFeedback.stop("cancelled", { drain: false, discardQueued: true });
cancellationUtterance.onend?.();
assert.deepEqual(cancellationEvents, ["cancelled"], "cancellation is not a successful delegation playback");

const failureSynthesis = new FakeSynthesis();
const failureEvents = [];
const failureFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: failureSynthesis });
failureFeedback.playDelegation({ delegationId: "delegation-failure", text: "我已整理好这项委托：查看日历。", onEnded: () => failureEvents.push("end"), onInterrupted: ({ reason }) => failureEvents.push(reason) });
failureSynthesis.current.onerror?.({ error: "not-allowed" });
assert.deepEqual(failureEvents, ["speech_error"], "speech failure is not a successful delegation playback");

for (const mode of ["silent", "screen-reader"]) {
  const unavailableSynthesis = new FakeSynthesis();
  const unavailableEvents = [];
  const unavailableFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: unavailableSynthesis, mode });
  unavailableFeedback.playDelegation({ delegationId: `delegation-${mode}`, text: "我已整理好这项委托：查看日历。", onEnded: () => unavailableEvents.push("end"), onUnavailable: ({ reason }) => unavailableEvents.push(reason) });
  assert.equal(unavailableEvents.length, 1, `${mode} reports one non-completion callback`);
  assert.notEqual(unavailableEvents[0], "end", `${mode} cannot report delegation playback completion`);
}

feedback.announce({ id: "stale", dedupeKey: "stale", text: "旧版本", taskId: "task-1", revision: 1, kind: "progress", onStarted: () => events.push("stale-start"), onInterrupted: () => events.push("stale-interrupted") });
feedback.invalidate({ taskId: "task-1", revision: 2 });
assert.ok(events.includes("stale-interrupted"), "revision change must cancel current stale feedback");

const coalesceSynthesis = new FakeSynthesis();
const coalesceFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: coalesceSynthesis });
coalesceFeedback.announce({ id: "coalesce-current", text: "当前旧进度", taskId: "task-coalesce", revision: 0, kind: "progress" });
coalesceFeedback.announce({ id: "coalesce-stale", text: "排队旧进度", taskId: "task-coalesce", revision: 0, kind: "progress" });
coalesceFeedback.announce({ id: "coalesce-latest", text: "最新进度", taskId: "task-coalesce", revision: 0, kind: "progress" });
coalesceSynthesis.utterances[0].onend?.();
assert.equal(coalesceSynthesis.utterances.at(-1).text, "最新进度", "same-revision progress must coalesce to the latest fact");

const urgentQueueSynthesis = new FakeSynthesis();
const urgentQueueFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: urgentQueueSynthesis });
urgentQueueFeedback.announce({ id: "urgent-current", text: "当前进度", taskId: "task-urgent", revision: 0, kind: "progress" });
urgentQueueFeedback.announce({ id: "urgent-stale", text: "不应在确认后播出的旧进度", taskId: "task-urgent", revision: 0, kind: "progress" });
urgentQueueFeedback.announce({ id: "urgent-approval", text: "请确认当前内容", taskId: "task-urgent", revision: 0, kind: "approval", priority: 100, interrupt: true });
urgentQueueSynthesis.current?.onend?.();
assert.equal(urgentQueueSynthesis.utterances.at(-1).text, "请确认当前内容", "urgent approval must not drain stale progress afterward");

feedback.setMode("screen-reader");
let unavailableReason;
feedback.announce({ id: "reader-progress-1", dedupeKey: "reader-progress-1", text: "正在读取旧进度", taskId: "task-1", revision: 2, kind: "progress" });
feedback.announce({ id: "reader-progress-2", dedupeKey: "reader-progress-2", text: "正在读取最新进度", taskId: "task-1", revision: 2, kind: "progress" });
feedback.announce({ id: "reader", dedupeKey: "reader", text: "请阅读确认单", taskId: "task-1", revision: 2, kind: "approval", onStarted: () => events.push("reader-start"), onUnavailable: ({ reason }) => { unavailableReason = reason; } });
assert.equal(liveRegion.textContent, "正在读取最新进度", "screen-reader mode must merge ordinary progress to the latest fact");
assert.equal(urgentRegion.textContent, "请阅读确认单", "urgent screen-reader feedback must remain in its own assertive region");
assert.equal(liveRegion.attributes["aria-live"], "polite");
assert.equal(urgentRegion.attributes["aria-live"], "assertive");
assert.equal(unavailableReason, "screen_reader_mode");
assert.equal(events.includes("reader-start"), false, "screen-reader mode must not claim an audio start");

const observationLive = region();
const observationUrgent = region();
const observationReader = new MobileFeedback({ liveRegion: observationLive, urgentRegion: observationUrgent, synthesis: new FakeSynthesis(), mode: "screen-reader" });
observationReader.announce({ id: "reader-old-progress", text: "刚才的普通进度", taskId: "task-observation-reader", revision: 0, kind: "progress", priority: MOBILE_FEEDBACK_PRIORITY.progress });
observationReader.announce({ id: "reader-observation", text: "当前页面已读到新事实", taskId: "task-observation-reader", revision: 0, kind: "observation", priority: MOBILE_FEEDBACK_PRIORITY.observation });
assert.equal(observationLive.textContent, "当前页面已读到新事实", "a newer same-task observation may replace stale ordinary progress in the live region");
observationReader.announce({ id: "reader-approval", text: "请看画面确认", taskId: "task-observation-reader", revision: 0, kind: "approval", priority: MOBILE_FEEDBACK_PRIORITY.approval, interrupt: true });
assert.equal(observationLive.textContent, "当前页面已读到新事实", "approval does not replace the live observation region");
assert.equal(observationUrgent.textContent, "请看画面确认", "approval remains in the assertive region");

const replayLive = observableRegion();
const replayUrgent = observableRegion();
const replayFeedback = new MobileFeedback({ liveRegion: replayLive, urgentRegion: replayUrgent, synthesis: new FakeSynthesis(), mode: "screen-reader" });
replayFeedback.announce({ id: "same-result-1", text: "同一条结果", taskId: "task-replay", revision: 0, kind: "result", priority: MOBILE_FEEDBACK_PRIORITY.result });
await Promise.resolve();
const writesBeforeReplay = replayUrgent.writes.length;
replayFeedback.announce({ id: "same-result-2", text: "同一条结果", taskId: "task-replay", revision: 0, kind: "result", priority: MOBILE_FEEDBACK_PRIORITY.result, forceAnnouncement: true });
await Promise.resolve();
assert.ok(replayUrgent.writes.length >= writesBeforeReplay + 2, "an explicit replay must re-enter a same-text live region");
assert.equal(replayUrgent.textContent, "同一条结果");

feedback.setMode("silent");
assert.equal(liveRegion.textContent, "", "silent mode must clear the live message");
assert.equal(urgentRegion.textContent, "", "silent mode must clear urgent live feedback");
assert.equal(liveRegion.attributes["aria-live"], "off");
assert.equal(urgentRegion.attributes["aria-live"], "off");

const queueSynthesis = new FakeSynthesis();
const queueFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: queueSynthesis });
queueFeedback.announce({ id: "queue-current", text: "当前播报", taskId: "task-queue", revision: 0 });
queueFeedback.announce({ id: "queue-stale", text: "不应在打断后继续播报", taskId: "task-queue", revision: 0 });
assert.equal(queueSynthesis.utterances.length, 1, "a second item waits behind the active utterance");
assert.equal(queueFeedback.stop("local_stop", { drain: false, discardQueued: true }), true);
assert.equal(queueSynthesis.utterances.length, 1, "local interruption must discard queued speech instead of draining it");
queueFeedback.announce({ id: "queue-replay", text: "重播当前结果", taskId: "task-queue", revision: 0 });
assert.equal(queueSynthesis.utterances.at(-1).text, "重播当前结果", "an explicit replay must not be swallowed by stale queue audio");

queueFeedback.stop("local_stop", { drain: false, discardQueued: true });
queueFeedback.announce({ id: "queue-replay", text: "重播当前结果", taskId: "task-queue", revision: 0 });
assert.equal(queueSynthesis.utterances.length, 3, "a stopped playback id remains replayable after local cancellation");

const errorSynthesis = new FakeSynthesis();
const errorEvents = [];
const errorFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: errorSynthesis });
errorFeedback.announce({ id: "error-item", text: "会失败的播报", onInterrupted: ({ reason, error }) => errorEvents.push({ reason, error }) });
errorFeedback.announce({ id: "error-queued", text: "错误后不应继续的播报" });
errorSynthesis.current?.onerror?.({ error: "not-allowed" });
assert.deepEqual(errorEvents, [{ reason: "speech_error", error: "not-allowed" }], "async synthesis errors must be surfaced as playback failures");
assert.equal(errorSynthesis.utterances.length, 1, "a synthesis failure must discard stale queued speech");

const timeoutSynthesis = new SilentStartSynthesis();
const timeoutEvents = [];
const timeoutFeedback = new MobileFeedback({ liveRegion: region(), urgentRegion: region(), synthesis: timeoutSynthesis, startTimeoutMs: 5 });
timeoutFeedback.announce({ id: "timeout-item", text: "没有起声的播报", onUnavailable: ({ reason }) => timeoutEvents.push(reason) });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.deepEqual(timeoutEvents, ["speech_start_timeout"], "a silent browser start must not remain queued forever");

console.log(JSON.stringify({ ok: true, checks: ["priority-preemption", "dedupe", "late-callback-ignored", "stale-cancellation", "delegation-playback-ended", "delegation-yields-to-approval", "approval-not-stolen-by-delegation", "delegation-cancel-failure-mute-reader", "same-revision-progress-coalescing", "urgent-progress-drain-prevention", "screen-reader-mode", "reader-observation-replaces-progress", "silent-mode", "gesture-unlock", "discard-stale-queue", "async-synthesis-error", "speech-start-timeout"] }));
