/**
 * One confirmation per delegation, with multiple chances to be heard.
 *
 * This module deliberately does not know about tasks, approvals, commands, or
 * the microphone transport.  The caller feeds it a speech onset and the final
 * transcript from either the Qwen session or the browser fallback.  Only one
 * exact final utterance can settle the gate.  In particular, a partial result,
 * a transcript without a fresh onset, or words that merely contain “确认” are
 * never a confirmation decision.
 */

export const CONFIRMATION_PHRASE = "确认";
export const DEFAULT_CONFIRMATION_QUIET_MS = 450;
export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 12_000;

const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/gu;
const TRAILING_PUNCTUATION = /[。！？!?.；;，,、]$/u;

function finiteAt(value, fallback) {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function nonNegativeMs(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function positiveMs(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function freezeResult(result) {
  return Object.freeze({ ...result });
}

/**
 * Remove ASR formatting that can surround one short sentence, while keeping
 * every word.  This intentionally does not remove internal punctuation or
 * arbitrary filler: “确认什么” and “我确认” must remain different phrases.
 */
export function normalizeConfirmationTranscript(value) {
  if (typeof value !== "string") return "";
  let text = value.normalize("NFKC").replace(ZERO_WIDTH, "").trim();
  while (text && TRAILING_PUNCTUATION.test(text.at(-1))) text = text.slice(0, -1).trim();
  // Some recognizers add a word boundary between the two characters.
  return /^确\s+认$/u.test(text) ? CONFIRMATION_PHRASE : text;
}

/**
 * Classify one ASR result without accepting interim text as a decision.
 */
export function classifyConfirmationTranscript(value, { final = false } = {}) {
  if (final !== true) return freezeResult({ status: "waiting", reason: "not_final" });
  const normalized = normalizeConfirmationTranscript(value);
  if (normalized === CONFIRMATION_PHRASE) return freezeResult({ status: "confirmed", phrase: CONFIRMATION_PHRASE });
  return freezeResult({ status: "ignored", reason: normalized ? "phrase_mismatch" : "empty" });
}

/**
 * One bounded window for fresh utterances following the readback.
 *
 * `playbackEndedAt` is the local timestamp at which the委托/复述 finished.
 * A fresh speech onset is ignored until `quietWindowMs` has elapsed.  The
 * caller should stop the underlying capture and call `cancel()` or
 * `timeout()` when the returned boundary settles; this object never owns a
 * stream, network request, or task command.
 */
export function createConfirmationPhraseCapture({
  now = () => Date.now(),
  playbackEndedAt,
  quietWindowMs = DEFAULT_CONFIRMATION_QUIET_MS,
  timeoutMs = DEFAULT_CONFIRMATION_TIMEOUT_MS,
} = {}) {
  const clock = typeof now === "function" ? now : () => Date.now();
  const createdAt = finiteAt(playbackEndedAt, clock());
  const quietMs = nonNegativeMs(quietWindowMs, DEFAULT_CONFIRMATION_QUIET_MS);
  const waitMs = positiveMs(timeoutMs, DEFAULT_CONFIRMATION_TIMEOUT_MS);
  const readyAt = createdAt + quietMs;
  const deadline = readyAt + waitMs;
  let phase = quietMs > 0 ? "waiting_quiet" : "armed";
  let onsetAt;
  let outcome;

  const terminal = () => phase === "confirmed" || phase === "timed_out" || phase === "cancelled";
  const currentTime = (at) => finiteAt(at, clock());
  const waiting = (reason, at) => freezeResult({ status: "waiting", reason, readyAt, deadline, remainingMs: Math.max(0, deadline - currentTime(at)) });

  const timeout = (at) => {
    if (terminal()) return outcome;
    const timestamp = currentTime(at);
    if (timestamp < deadline) return waiting("before_deadline", timestamp);
    phase = "timed_out";
    outcome = freezeResult({ status: "timeout", reason: "no_confirmation", readyAt, deadline });
    return outcome;
  };

  const cancel = (reason = "cancelled") => {
    if (terminal()) return outcome;
    phase = "cancelled";
    outcome = freezeResult({ status: "cancelled", reason: String(reason || "cancelled") });
    return outcome;
  };

  const onSpeechOnset = (at) => {
    if (terminal()) return outcome;
    const timestamp = currentTime(at);
    if (timestamp >= deadline) return timeout(timestamp);
    if (timestamp < readyAt) return waiting("residual_audio", timestamp);
    if (phase === "listening") return waiting("duplicate_onset", timestamp);
    phase = "listening";
    onsetAt = timestamp;
    return freezeResult({ status: "listening", onsetAt, readyAt, deadline });
  };

  const onFinalTranscript = (value, { final = false, at } = {}) => {
    if (terminal()) return outcome;
    if (final !== true) return waiting("not_final", at);
    const timestamp = currentTime(at);
    if (timestamp >= deadline) return timeout(timestamp);
    // A final transcript is only eligible after a fresh onset accepted beyond
    // the residual-audio quiet window.  This blocks late callbacks from the
    //委托 playback or from the ordinary always-on microphone session.
    if (phase !== "listening" || onsetAt === undefined) {
      return freezeResult({ status: "ignored", reason: phase === "waiting_quiet" ? "residual_audio" : "no_fresh_onset" });
    }
    const classified = classifyConfirmationTranscript(value, { final: true });
    const segment = freezeResult({ ...classified, onsetAt, settledAt: timestamp });
    if (classified.status !== "confirmed") {
      // Reject just this utterance. Never carry an onset over to a late
      // transcript, or extend the deadline because of background noise.
      phase = "armed";
      onsetAt = undefined;
      return segment;
    }
    phase = "confirmed";
    outcome = segment;
    return outcome;
  };

  return Object.freeze({
    onSpeechOnset,
    onFinalTranscript,
    timeout,
    cancel,
    isExpired(at) {
      return !terminal() && currentTime(at) >= deadline;
    },
    remainingMs(at) {
      return terminal() ? 0 : Math.max(0, deadline - currentTime(at));
    },
    getState() {
      return Object.freeze({ phase, readyAt, deadline, onsetAt, outcome });
    },
  });
}
