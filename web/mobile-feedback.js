/**
 * Small, browser-only feedback scheduler for the phone page.
 *
 * It owns only presentation facts: priority, deduplication, expiry and local
 * speech callbacks.  It never creates a task command or decides whether a
 * user action is safe.  Approval playback uses the same scheduler but keeps
 * its Host playback id in the callbacks supplied by app.js.
 */

const MODES = new Set(["app", "screen-reader", "silent"]);
const PRIORITY = { progress: 10, notice: 20, control: 70, result: 80, approval: 100 };

export function normalizeFeedbackMode(value) {
  return MODES.has(value) ? value : "app";
}

export class MobileFeedback {
  #liveRegion;
  #urgentRegion;
  #synthesis;
  #mode;
  #queue = [];
  #current;
  #generation = 0;
  #nextSequence = 0;
  #known = new Map();
  #liveItem;
  #urgentItem;
  #onModeChange;

  constructor({ liveRegion, urgentRegion, synthesis = globalThis.speechSynthesis, mode = "app", onModeChange = () => undefined } = {}) {
    this.#liveRegion = liveRegion;
    this.#urgentRegion = urgentRegion;
    this.#synthesis = synthesis;
    this.#mode = normalizeFeedbackMode(mode);
    this.#onModeChange = onModeChange;
    this.#applyLiveRegionMode();
  }

  get mode() { return this.#mode; }

  hasAudioOutput() {
    return this.#mode === "app"
      && this.#synthesis !== undefined
      && typeof this.#synthesis.cancel === "function"
      && typeof globalThis.SpeechSynthesisUtterance !== "undefined";
  }

  setMode(mode) {
    const normalized = normalizeFeedbackMode(mode);
    if (normalized === this.#mode) {
      this.#applyLiveRegionMode();
      return;
    }
    this.stop("feedback_mode_changed", { drain: false });
    this.#queue = [];
    this.#known.clear();
    this.#mode = normalized;
    this.#applyLiveRegionMode();
    this.#setLiveText("");
    this.#setUrgentText("");
    this.#onModeChange(normalized);
  }

  announce(input = {}) {
    const text = String(input.text ?? "").trim();
    if (!text) return undefined;
    const dedupeKey = String(input.dedupeKey ?? input.id ?? text);
    if (this.#known.has(dedupeKey)) return this.#known.get(dedupeKey);
    const item = {
      id: String(input.id ?? `feedback-${++this.#nextSequence}`),
      dedupeKey,
      text,
      taskId: input.taskId,
      revision: Number.isSafeInteger(input.revision) ? input.revision : undefined,
      priority: Number.isFinite(input.priority) ? input.priority : PRIORITY[input.kind] ?? PRIORITY.progress,
      kind: input.kind ?? "progress",
      interrupt: input.interrupt === true,
      expiresAt: Number.isFinite(input.expiresAt) ? input.expiresAt : Date.now() + 20_000,
      onStarted: typeof input.onStarted === "function" ? input.onStarted : undefined,
      onEnded: typeof input.onEnded === "function" ? input.onEnded : undefined,
      onInterrupted: typeof input.onInterrupted === "function" ? input.onInterrupted : undefined,
      onUnavailable: typeof input.onUnavailable === "function" ? input.onUnavailable : undefined,
      sequence: this.#nextSequence,
    };
    this.#nextSequence += 1;
    this.#known.set(dedupeKey, item.id);
    if (this.#known.size > 512) this.#known.delete(this.#known.keys().next().value);
    if (item.interrupt && this.#current && item.priority >= this.#current.item.priority) this.stop("preempted", { drain: false });
    this.#queue.push(item);
    this.#queue.sort((left, right) => right.priority - left.priority || left.sequence - right.sequence);
    this.#drain();
    return item.id;
  }

  playPlayback(input = {}) {
    const playbackId = String(input.playbackId ?? "").trim();
    if (!playbackId) return undefined;
    return this.announce({
      ...input,
      id: `playback:${playbackId}`,
      dedupeKey: `playback:${playbackId}`,
      kind: "approval",
      priority: PRIORITY.approval,
      interrupt: true,
      expiresAt: input.expiresAt ?? Date.now() + 5 * 60_000,
    });
  }

  stop(reason = "user", { drain = true } = {}) {
    const current = this.#current;
    if (!current) return false;
    this.#generation += 1;
    this.#current = undefined;
    try { this.#synthesis?.cancel?.(); } catch { /* local playback is already stopping */ }
    current.item.onInterrupted?.({ reason, id: current.item.id });
    if (drain) this.#drain();
    return true;
  }

  clear() {
    this.stop("cleared", { drain: false });
    this.#queue = [];
    this.#known.clear();
    this.#setLiveText("");
    this.#setUrgentText("");
  }

  invalidate({ taskId, revision, keepIds = [] } = {}) {
    const keep = new Set(keepIds.map((value) => String(value)));
    const valid = (item) => {
      if (keep.has(item.id)) return true;
      if (taskId !== undefined && item.taskId !== undefined && item.taskId !== taskId) return false;
      if (revision !== undefined && item.revision !== undefined && item.revision !== revision) return false;
      return true;
    };
    this.#queue = this.#queue.filter((item) => valid(item));
    if (this.#liveItem && !valid(this.#liveItem)) this.#setLiveText("");
    if (this.#urgentItem && !valid(this.#urgentItem)) this.#setUrgentText("");
    if (this.#current && !valid(this.#current.item)) this.stop("stale_feedback");
  }

  cancelByPrefix(prefix) {
    const wanted = String(prefix);
    this.#queue = this.#queue.filter((item) => !item.id.startsWith(wanted));
    if (this.#current?.item.id.startsWith(wanted)) this.stop("cancelled");
  }

  #drain() {
    if (this.#current) return;
    if (this.#mode === "screen-reader") {
      this.#drainScreenReader();
      return;
    }
    while (this.#queue.length > 0) {
      const item = this.#queue.shift();
      if (!item || item.expiresAt <= Date.now()) {
        if (item) this.#known.delete(item.dedupeKey);
        continue;
      }
      if (this.#mode === "silent") {
        item.onUnavailable?.({ reason: "silent_mode", id: item.id });
        continue;
      }
      if (!this.hasAudioOutput()) {
        const reason = "speech_synthesis_unavailable";
        item.onUnavailable?.({ reason, id: item.id });
        if (this.#queue.length > 0) globalThis.setTimeout(() => this.#drain(), 0);
        return;
      }
      const token = ++this.#generation;
      const utterance = new globalThis.SpeechSynthesisUtterance(item.text);
      utterance.lang = "zh-CN";
      utterance.rate = 0.95;
      this.#current = { item, token, utterance };
      utterance.onstart = () => {
        if (!this.#isCurrent(item.id, token)) return;
        item.onStarted?.({ id: item.id });
      };
      utterance.onend = () => {
        if (!this.#isCurrent(item.id, token)) return;
        this.#current = undefined;
        item.onEnded?.({ id: item.id });
        this.#drain();
      };
      utterance.onerror = () => {
        if (!this.#isCurrent(item.id, token)) return;
        this.#current = undefined;
        item.onInterrupted?.({ reason: "speech_error", id: item.id });
        this.#drain();
      };
      try {
        this.#synthesis.speak(utterance);
      } catch {
        if (this.#isCurrent(item.id, token)) {
          this.#current = undefined;
          item.onUnavailable?.({ reason: "speech_synthesis_error", id: item.id });
          this.#drain();
        }
      }
      return;
    }
  }

  #isCurrent(id, token) {
    return this.#current?.item.id === id && this.#current.token === token;
  }

  #applyLiveRegionMode() {
    if (this.#liveRegion) this.#liveRegion.setAttribute("aria-live", this.#mode === "screen-reader" ? "polite" : "off");
    if (this.#urgentRegion) this.#urgentRegion.setAttribute("aria-live", this.#mode === "screen-reader" ? "assertive" : "off");
  }

  #setLiveText(text, item) {
    if (!this.#liveRegion || (this.#mode !== "screen-reader" && text)) return;
    if (this.#liveRegion.textContent === text) {
      if (item) this.#liveItem = item;
      if (!text) this.#liveItem = undefined;
      return;
    }
    this.#liveRegion.textContent = text;
    this.#liveItem = item;
    if (!text) this.#liveItem = undefined;
  }

  #setUrgentText(text, item) {
    if (!this.#urgentRegion || (this.#mode !== "screen-reader" && text)) return;
    if (this.#urgentRegion.textContent === text) {
      if (item) this.#urgentItem = item;
      if (!text) this.#urgentItem = undefined;
      return;
    }
    this.#urgentRegion.textContent = text;
    this.#urgentItem = item;
    if (!text) this.#urgentItem = undefined;
  }

  #drainScreenReader() {
    let latestProgress;
    const urgentItems = [];
    while (this.#queue.length > 0) {
      const item = this.#queue.shift();
      if (!item || item.expiresAt <= Date.now()) {
        if (item) this.#known.delete(item.dedupeKey);
        continue;
      }
      if (item.priority >= PRIORITY.control) urgentItems.push(item);
      else if (!latestProgress || item.sequence > latestProgress.sequence) latestProgress = item;
      item.onUnavailable?.({ reason: "screen_reader_mode", id: item.id });
    }
    // Progress is deliberately coalesced to the newest fact.  The live
    // region is left populated; no fixed delay guesses how fast a screen
    // reader speaks, and urgent feedback has its own assertive region.
    if (latestProgress !== undefined) this.#setLiveText(latestProgress.text, latestProgress);
    if (urgentItems.length > 0) {
      urgentItems.sort((left, right) => left.sequence - right.sequence);
      this.#setUrgentText(urgentItems.map((item) => item.text).join("；"), urgentItems.at(-1));
    }
  }
}

export { PRIORITY as MOBILE_FEEDBACK_PRIORITY };
