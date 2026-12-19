#!/usr/bin/env node

/**
 * Offline phone-feedback contract checks.  No Host, model, microphone or
 * browser profile is used: this isolates the mobile scheduler's safety facts.
 */
import assert from "node:assert/strict";
import { MobileFeedback, MOBILE_FEEDBACK_PRIORITY } from "../../web/mobile-feedback.js";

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

function region() {
  return {
    textContent: "",
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

const synthesis = new FakeSynthesis();
const liveRegion = region();
const urgentRegion = region();
const events = [];
const feedback = new MobileFeedback({ liveRegion, urgentRegion, synthesis });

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

feedback.announce({ id: "stale", dedupeKey: "stale", text: "旧版本", taskId: "task-1", revision: 1, kind: "progress", onStarted: () => events.push("stale-start"), onInterrupted: () => events.push("stale-interrupted") });
feedback.invalidate({ taskId: "task-1", revision: 2 });
assert.ok(events.includes("stale-interrupted"), "revision change must cancel current stale feedback");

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

feedback.setMode("silent");
assert.equal(liveRegion.textContent, "", "silent mode must clear the live message");
assert.equal(urgentRegion.textContent, "", "silent mode must clear urgent live feedback");
assert.equal(liveRegion.attributes["aria-live"], "off");
assert.equal(urgentRegion.attributes["aria-live"], "off");

console.log(JSON.stringify({ ok: true, checks: ["priority-preemption", "dedupe", "late-callback-ignored", "stale-cancellation", "screen-reader-mode", "silent-mode"] }));
