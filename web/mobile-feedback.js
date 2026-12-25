/**
 * Small, browser-only feedback scheduler for the phone page.
 *
 * It owns only presentation facts: priority, deduplication, expiry and local
 * speech callbacks.  It never creates a task command or decides whether a
 * user action is safe.  Approval playback uses the same scheduler but keeps
 * its Host playback id in the callbacks supplied by app.js.
 */

const MODES = new Set(["app", "screen-reader", "silent"]);
// Delegation confirmation is a user-facing start gate, not a business
// approval.  It may take over ordinary progress, but it must always yield to
// control/result/approval speech and never make an approval less audible.
const PRIORITY = { observation: 5, progress: 10, notice: 20, delegation: 60, control: 70, result: 80, approval: 100 };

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
  #liveGeneration = 0;
  #nextSequence = 0;
  #known = new Map();
  #liveItem;
  #urgentItem;
  #onModeChange;
  #startTimeoutMs;

  constructor({
    liveRegion,
    urgentRegion,
    synthesis = globalThis.speechSynthesis,
    mode = "app",
    onModeChange = () => undefined,
    startTimeoutMs = 3_000,
  } = {}) {
    this.#liveRegion = liveRegion;
    this.#urgentRegion = urgentRegion;
    this.#synthesis = synthesis;
    this.#mode = normalizeFeedbackMode(mode);
    this.#onModeChange = onModeChange;
    this.#startTimeoutMs = Number.isFinite(startTimeoutMs) && startTimeoutMs > 0 ? startTimeoutMs : 3_000;
    this.#applyLiveRegionMode();
  }

  get mode() { return this.#mode; }

  hasAudioOutput() {
    return this.#mode === "app"
      && this.#synthesis !== undefined
      && typeof this.#synthesis.speak === "function"
      && typeof this.#synthesis.cancel === "function"
      && typeof globalThis.SpeechSynthesisUtterance !== "undefined";
  }

  /**
   * Give browsers that gate speech synthesis behind a user gesture one
   * explicit unlock point.  The probe is silent and immediately cancelled;
   * it does not claim that a real utterance was heard.  Callers invoke this
   * from a button/submit handler, before any asynchronous task work starts.
   */
  unlockAudio() {
    if (!this.hasAudioOutput()) return false;
    try {
      // Do not cancel a real utterance while it is playing.  It already came
      // through the browser's current audio path, and the next user gesture
      // can unlock future playback without stealing the current item.
      if (this.#current) return true;
      const probe = new globalThis.SpeechSynthesisUtterance("");
      probe.volume = 0;
      this.#synthesis.speak(probe);
      this.#synthesis.cancel();
      return true;
    } catch {
      return false;
    }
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
      forceAnnouncement: input.forceAnnouncement === true,
      sequence: this.#nextSequence,
    };
    this.#nextSequence += 1;
    this.#known.set(dedupeKey, item.id);
    if (this.#known.size > 512) this.#known.delete(this.#known.keys().next().value);
    // A progress stream is a moving fact, not a playlist.  Keep the sentence
    // currently being spoken intact, but replace any waiting progress from
    // the same task/revision with the newest fact.  Also clear waiting
    // progress when an urgent item preempts playback; otherwise an old status
    // could speak after the current approval/result has finished.
    if (item.kind === "progress") this.#discardQueuedProgress(item.taskId, item.revision);
    if (item.kind === "observation") this.#discardQueuedObservation(item.taskId, item.revision);
    if (item.interrupt) this.#discardQueuedProgress(item.taskId, item.revision);
    if (!item.interrupt
      && (item.kind === "progress" || item.kind === "notice")
      && this.#current?.item.kind === "observation"
      && item.priority > this.#current.item.priority) {
      // A fixed program state may take over a low-priority observation, but
      // ordinary progress items never preempt one another.
      this.stop("preempted_by_program_progress", { drain: false });
    }
    if (item.interrupt && this.#current && item.priority >= this.#current.item.priority) {
      this.stop("preempted", { drain: false });
    }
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

  /**
   * Queue the short replay of a pending user delegation on the same speech
   * path as approval/result feedback.  `onEnded` is the only successful
   * completion signal; interruption, synthesis failure, silent mode and
   * screen-reader mode use their respective non-completion callbacks.
   *
   * `replayNonce` is optional but lets an explicit "重听" request create a
   * fresh utterance while the text and delegation id stay unchanged.
   */
  playDelegation(input = {}) {
    const delegationId = String(input.delegationId ?? "").trim();
    if (!delegationId) return undefined;
    const replayNonce = input.replayNonce === undefined ? "" : `:${String(input.replayNonce)}`;
    return this.announce({
      ...input,
      id: `delegation:${delegationId}${replayNonce}`,
      dedupeKey: input.dedupeKey ?? `delegation:${delegationId}${replayNonce}`,
      kind: "delegation",
      priority: PRIORITY.delegation,
      // This can preempt low-priority progress, but the priority comparison
      // below prevents it from interrupting a key approval already speaking.
      interrupt: true,
      expiresAt: input.expiresAt ?? Date.now() + 60_000,
    });
  }

  stop(reason = "user", { drain = true, discardQueued = false } = {}) {
    const current = this.#current;
    const hadQueued = this.#queue.length > 0;
    if (discardQueued) this.#discardQueued();
    if (!current) return discardQueued && hadQueued;
    this.#generation += 1;
    if (discardQueued) this.#known.delete(current.item.dedupeKey);
    this.#current = undefined;
    this.#clearStartTimer(current);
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

  cancelByPrefix(prefix, { drain = true } = {}) {
    const wanted = String(prefix);
    const kept = [];
    let removed = false;
    for (const item of this.#queue) {
      if (item.id.startsWith(wanted)) {
        this.#known.delete(item.dedupeKey);
        removed = true;
      } else kept.push(item);
    }
    this.#queue = kept;
    if (this.#current?.item.id.startsWith(wanted)) {
      removed = this.stop("cancelled", { drain, discardQueued: false }) || removed;
    } else if (drain && removed) {
      this.#drain();
    }
    return removed;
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
        this.#known.delete(item.dedupeKey);
        this.#discardQueued();
        item.onUnavailable?.({ reason, id: item.id });
        return;
      }
      const token = ++this.#generation;
      const utterance = new globalThis.SpeechSynthesisUtterance(item.text);
      utterance.lang = "zh-CN";
      utterance.rate = 0.95;
      const current = { item, token, utterance, startTimer: undefined };
      this.#current = current;
      current.startTimer = globalThis.setTimeout(() => {
        if (!this.#isCurrent(item.id, token)) return;
        this.#current = undefined;
        this.#known.delete(item.dedupeKey);
        try { this.#synthesis?.cancel?.(); } catch { /* browser may already be idle */ }
        this.#discardQueued();
        item.onUnavailable?.({ reason: "speech_start_timeout", id: item.id });
      }, this.#startTimeoutMs);
      utterance.onstart = () => {
        if (!this.#isCurrent(item.id, token)) return;
        this.#clearStartTimer(current);
        item.onStarted?.({ id: item.id });
      };
      utterance.onend = () => {
        if (!this.#isCurrent(item.id, token)) return;
        this.#clearStartTimer(current);
        this.#current = undefined;
        item.onEnded?.({ id: item.id });
        this.#drain();
      };
      utterance.onerror = (event) => {
        if (!this.#isCurrent(item.id, token)) return;
        this.#clearStartTimer(current);
        this.#current = undefined;
        this.#known.delete(item.dedupeKey);
        this.#discardQueued();
        item.onInterrupted?.({ reason: "speech_error", error: event?.error, id: item.id });
      };
      try {
        this.#synthesis.speak(utterance);
      } catch {
        if (this.#isCurrent(item.id, token)) {
          this.#clearStartTimer(current);
          this.#current = undefined;
          this.#known.delete(item.dedupeKey);
          this.#discardQueued();
          item.onUnavailable?.({ reason: "speech_synthesis_error", id: item.id });
        }
      }
      return;
    }
  }

  #isCurrent(id, token) {
    return this.#current?.item.id === id && this.#current.token === token;
  }

  #clearStartTimer(current) {
    if (current?.startTimer === undefined) return;
    globalThis.clearTimeout(current.startTimer);
    current.startTimer = undefined;
  }

  #discardQueued() {
    for (const item of this.#queue) this.#known.delete(item.dedupeKey);
    this.#queue = [];
  }

  #discardQueuedProgress(taskId, revision) {
    const keep = [];
    for (const item of this.#queue) {
      const sameTask = taskId === undefined || item.taskId === taskId;
      const sameRevision = revision === undefined || item.revision === revision;
      if ((item.kind === "progress" || item.kind === "observation") && sameTask && sameRevision) this.#known.delete(item.dedupeKey);
      else keep.push(item);
    }
    this.#queue = keep;
  }

  #discardQueuedObservation(taskId, revision) {
    const keep = [];
    for (const item of this.#queue) {
      const sameTask = taskId === undefined || item.taskId === taskId;
      const sameRevision = revision === undefined || item.revision === revision;
      if (item.kind === "observation" && sameTask && sameRevision) this.#known.delete(item.dedupeKey);
      else keep.push(item);
    }
    this.#queue = keep;
  }

  #applyLiveRegionMode() {
    if (this.#liveRegion) this.#liveRegion.setAttribute("aria-live", this.#mode === "screen-reader" ? "polite" : "off");
    if (this.#urgentRegion) this.#urgentRegion.setAttribute("aria-live", this.#mode === "screen-reader" ? "assertive" : "off");
  }

  #setLiveText(text, item, { force = false } = {}) {
    if (!this.#liveRegion || (this.#mode !== "screen-reader" && text)) return;
    if (this.#liveRegion.textContent === text) {
      if (force && text) {
        const token = ++this.#liveGeneration;
        this.#liveRegion.textContent = "";
        const restore = () => {
          if (token !== this.#liveGeneration || this.#mode !== "screen-reader") return;
          this.#liveRegion.textContent = text;
          this.#liveItem = item;
        };
        if (typeof globalThis.queueMicrotask === "function") globalThis.queueMicrotask(restore);
        else Promise.resolve().then(restore);
        return;
      }
      if (item) this.#liveItem = item;
      if (!text) {
        this.#liveGeneration += 1;
        this.#liveItem = undefined;
      }
      return;
    }
    this.#liveGeneration += 1;
    this.#liveRegion.textContent = text;
    this.#liveItem = item;
    if (!text) this.#liveItem = undefined;
  }

  #setUrgentText(text, item, { force = false } = {}) {
    if (!this.#urgentRegion || (this.#mode !== "screen-reader" && text)) return;
    if (this.#urgentRegion.textContent === text) {
      if (force && text) {
        const token = ++this.#liveGeneration;
        this.#urgentRegion.textContent = "";
        const restore = () => {
          if (token !== this.#liveGeneration || this.#mode !== "screen-reader") return;
          this.#urgentRegion.textContent = text;
          this.#urgentItem = item;
        };
        if (typeof globalThis.queueMicrotask === "function") globalThis.queueMicrotask(restore);
        else Promise.resolve().then(restore);
        return;
      }
      if (item) this.#urgentItem = item;
      if (!text) {
        this.#liveGeneration += 1;
        this.#urgentItem = undefined;
      }
      return;
    }
    this.#liveGeneration += 1;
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
      else if (!latestProgress || item.priority > latestProgress.priority || item.priority === latestProgress.priority && item.sequence > latestProgress.sequence) latestProgress = item;
      item.onUnavailable?.({ reason: "screen_reader_mode", id: item.id });
    }
    // Progress is deliberately coalesced to the newest fact.  The live
    // region is left populated; no fixed delay guesses how fast a screen
    // reader speaks, and urgent feedback has its own assertive region.
    const currentLive = this.#liveItem;
    const observationReplacesProgress = latestProgress?.kind === "observation"
      && currentLive?.kind === "progress"
      && latestProgress.taskId === currentLive.taskId
      && latestProgress.revision === currentLive.revision
      && latestProgress.sequence > currentLive.sequence;
    if (latestProgress !== undefined && (currentLive === undefined
      || latestProgress.priority > currentLive.priority
      || latestProgress.priority === currentLive.priority && latestProgress.sequence > currentLive.sequence
      || observationReplacesProgress)) {
      this.#setLiveText(latestProgress.text, latestProgress, { force: latestProgress.forceAnnouncement === true });
    }
    if (urgentItems.length > 0) {
      urgentItems.sort((left, right) => left.sequence - right.sequence);
      this.#setUrgentText(urgentItems.map((item) => item.text).join("；"), urgentItems.at(-1), { force: urgentItems.some((item) => item.forceAnnouncement) });
    }
  }
}

export { PRIORITY as MOBILE_FEEDBACK_PRIORITY };
