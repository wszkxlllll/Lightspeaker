#!/usr/bin/env node

import assert from "node:assert/strict";
import test from "node:test";
import {
  CONFIRMATION_PHRASE,
  classifyConfirmationTranscript,
  createConfirmationPhraseCapture,
  normalizeConfirmationTranscript,
} from "../../web/voice-confirmation.js";

test("normalizes only ASR boundary formatting and keeps words intact", () => {
  assert.equal(normalizeConfirmationTranscript("  确认。\u200b"), CONFIRMATION_PHRASE);
  assert.equal(normalizeConfirmationTranscript("确认什么"), "确认什么");
  assert.equal(normalizeConfirmationTranscript("我确认"), "我确认");
  assert.equal(normalizeConfirmationTranscript("确认，然后"), "确认,然后");
});

test("only an exact final transcript is confirmable", () => {
  assert.deepEqual(classifyConfirmationTranscript("确认", { final: true }), { status: "confirmed", phrase: "确认" });
  assert.equal(classifyConfirmationTranscript("确认", { final: false }).status, "waiting");
  for (const text of ["不确认", "确认什么", "我确认", "背景里说确认", "确认一下", "确认确认"]) {
    assert.equal(classifyConfirmationTranscript(text, { final: true }).status, "ignored", text);
    assert.equal(classifyConfirmationTranscript(text, { final: true }).reason, "phrase_mismatch", text);
  }
});

test("fresh onset is required and residual audio is ignored during the quiet window", () => {
  let at = 1_000;
  const capture = createConfirmationPhraseCapture({ now: () => at, playbackEndedAt: at, quietWindowMs: 400, timeoutMs: 2_000 });
  assert.equal(capture.onSpeechOnset(1_200).reason, "residual_audio");
  assert.equal(capture.onFinalTranscript("确认", { final: true, at: 1_250 }).status, "ignored");
  assert.equal(capture.getState().phase, "waiting_quiet");

  at = 1_401;
  assert.equal(capture.onSpeechOnset().status, "listening");
  assert.equal(capture.onFinalTranscript("确认", { final: false }).status, "waiting");
  assert.equal(capture.onFinalTranscript("确认。", { final: true }).status, "confirmed");
  assert.equal(capture.getState().phase, "confirmed");
});

test("a final transcript without a fresh onset cannot approve anything", () => {
  const capture = createConfirmationPhraseCapture({ playbackEndedAt: 0, quietWindowMs: 0, timeoutMs: 1_000, now: () => 100 });
  assert.equal(capture.onFinalTranscript("确认", { final: true, at: 100 }).reason, "no_fresh_onset");
  assert.equal(capture.getState().phase, "armed");
});

test("mismatch is terminal for the one-shot capture and late callbacks stay inert", () => {
  const capture = createConfirmationPhraseCapture({ playbackEndedAt: 0, quietWindowMs: 0, timeoutMs: 1_000, now: () => 100 });
  assert.equal(capture.onSpeechOnset(1).status, "listening");
  const rejected = capture.onFinalTranscript("确认什么", { final: true, at: 2 });
  assert.deepEqual(rejected, { status: "ignored", reason: "phrase_mismatch", onsetAt: 1, settledAt: 2 });
  assert.deepEqual(capture.onFinalTranscript("确认", { final: true, at: 3 }), rejected);
  assert.equal(capture.getState().phase, "ignored");
});

test("timeout is finite and cancellation releases the boundary", () => {
  let at = 0;
  const capture = createConfirmationPhraseCapture({ now: () => at, playbackEndedAt: 0, quietWindowMs: 100, timeoutMs: 200 });
  assert.equal(capture.timeout(299).status, "waiting");
  assert.equal(capture.isExpired(300), true);
  assert.equal(capture.timeout(300).status, "timeout");
  assert.equal(capture.remainingMs(301), 0);

  at = 0;
  const cancelled = createConfirmationPhraseCapture({ now: () => at, playbackEndedAt: 0, quietWindowMs: 0, timeoutMs: 100 });
  assert.equal(cancelled.cancel("user_cancelled").status, "cancelled");
  assert.equal(cancelled.onSpeechOnset(1).status, "cancelled");
});

console.log(JSON.stringify({ ok: true, checks: 6, offline: true, browserStarted: false, externalServices: false }));
