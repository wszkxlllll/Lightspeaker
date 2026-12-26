import { MOBILE_FEEDBACK_PRIORITY } from "./mobile-feedback.js";

const PUBLIC_TARGET_TYPE_LABELS = Object.freeze({
  "mail-compose": "邮件编辑",
  mailbox: "邮箱",
  "record-form": "记录表单",
  form: "表单",
  control: "当前控件",
});

/**
 * Adapts public Host snapshots/events to the presentation scheduler.  It is
 * deliberately separate from app.js so polling, event de-duplication and
 * local control receipts do not grow into another task controller.
 */
export class MobileFeedbackPresenter {
  #scheduler;
  #state;
  #statusText;
  #setTaskStatus;
  #eventText;
  #latestPublic;
  #replayNonce = 0;
  #delegationReplayNonce = 0;

  constructor({ scheduler, state, statusText, setTaskStatus, eventText }) {
    this.#scheduler = scheduler;
    this.#state = state;
    this.#statusText = statusText;
    this.#setTaskStatus = setTaskStatus;
    this.#eventText = eventText;
  }

  enqueueSnapshot(snapshot) {
    const notice = this.#statusText(snapshot);
    const key = [snapshot.taskId, snapshot.revision, snapshot.controlGeneration, snapshot.status, snapshot.connection, snapshot.controlPending, snapshot.approval?.approvalId || "", snapshot.result?.text || "", notice].join("|");
    if (key === this.#state.lastFeedbackKey) return;
    this.#state.lastFeedbackKey = key;
    // Approval text has its own playback binding.  Announcing the snapshot as
    // a second queue item would make screen readers and app speech repeat it.
    if (snapshot.approval) return;
    // Ordinary progress remains visible in the page/timeline. Automatic
    // mobile speech is reserved for terminal results and explicit notes.
    const terminal = ["completed", "cancelled", "error"].includes(String(snapshot.status || "").toLocaleLowerCase());
    // Cancel/error snapshots may have no business result body, but their
    // terminal state is still user-relevant and must be announced after a
    // reconnect. Ordinary working snapshots remain silent here.
    if (!terminal || (!snapshot.result && !["cancelled", "error"].includes(String(snapshot.status || "").toLocaleLowerCase()))) return;
    const kind = "result";
    const priority = MOBILE_FEEDBACK_PRIORITY.result;
    this.#latestPublic = { text: notice, taskId: snapshot.taskId, revision: snapshot.revision, kind, priority };
    this.enqueue({
      id: `snapshot:${snapshot.taskId}:${snapshot.revision}:${snapshot.controlGeneration}:${snapshot.status}:${snapshot.connection}:${snapshot.controlPending}:${snapshot.result?.text || ""}`,
      text: notice,
      taskId: snapshot.taskId,
      revision: snapshot.revision,
      kind,
      priority,
      interrupt: priority >= MOBILE_FEEDBACK_PRIORITY.result,
      expiresAt: Date.now() + (priority >= MOBILE_FEEDBACK_PRIORITY.result ? 30_000 : 12_000),
    });
  }

  enqueueEvent(event) {
    if (!event || event.type.startsWith("playback.") || event.type.startsWith("speech.")) return;
    // The local command receipt is the canonical control utterance. The
    // requested event is still kept in the timeline, but speaking it before
    // the Host receipt would produce a speculative duplicate.
    if (event.type === "control.requested") return;
    if (event.type === "control.applied" && event.data?.kind === "speech_onset") return;
    // Approval text is spoken only by the playback item bound to this
    // approval. The controller also emits a notice carrying the same text;
    // forwarding both would read the confirmation twice.
    if (event.type === "notice" && event.data?.approvalId) return;
    const observationNote = event.type === "notice" && event.data?.observationNote === true;
    if (event.type === "notice" && !observationNote) return;
    if (observationNote && (
      !this.#state.snapshot
      || !["working", "waiting_verification"].includes(this.#state.snapshot.status)
      || this.#state.snapshot.controlPending
      || this.#state.snapshot.result
      || this.#state.snapshot.approval
      || event.revision !== this.#state.snapshot.revision
      || event.controlGeneration !== this.#state.snapshot.controlGeneration
    )) return;
    if (event.type === "result" && !["completed", "cancelled", "error"].includes(String(this.#state.snapshot?.status || "").toLocaleLowerCase())) return;
    if (event.type === "result" && this.#state.snapshot?.result?.text === String(event.data?.text || "")) return;
    const text = this.#eventText(event);
    if (!text || text === "状态已更新。") return;
    const priority = observationNote
      ? MOBILE_FEEDBACK_PRIORITY.observation
      : ["control.requested", "control.applied", "control.uncertain"].includes(event.type)
        ? MOBILE_FEEDBACK_PRIORITY.control
        : ["result", "decision.expired"].includes(event.type)
          ? MOBILE_FEEDBACK_PRIORITY.result
          : undefined;
    if (priority === undefined) return;
    if (observationNote) {
      // Observation notes are useful public facts for an explicit "重听",
      // while ordinary working/waiting text stays silent unless a control or
      // terminal result requires an announcement.
      this.#latestPublic = { text, taskId: event.taskId, revision: event.revision, kind: "observation", priority };
    }
    this.enqueue({
      id: `event:${event.sequence}`,
      text,
      taskId: event.taskId,
      revision: event.revision,
      kind: observationNote ? "observation" : event.type === "result" ? "result" : "control",
      priority,
      interrupt: ["control.requested", "control.applied", "control.uncertain", "result", "decision.expired"].includes(event.type),
      expiresAt: Date.now() + 15_000,
    });
  }

  enqueue({ id, text, taskId, revision, kind = "progress", priority, interrupt = false, expiresAt, dedupeKey, forceAnnouncement = false } = {}) {
    const value = String(text || "").trim();
    if (!value) return;
    this.#scheduler.announce({ id, dedupeKey: dedupeKey ?? `${taskId ?? ""}:${revision ?? ""}:${value}`, text: value, taskId, revision, kind, priority, interrupt, expiresAt, forceAnnouncement });
  }

  /**
   * Speak a pending delegation through the shared queue.  This is the only
   * presenter entry point that app.js needs for the new start-confirmation
   * surface.  The callbacks intentionally distinguish actual `onEnded` from
   * cancellation, synthesis failure, mute and screen-reader delivery.
   */
  playDelegation({ delegationId, text, taskId = this.#state.taskId, revision = this.#state.snapshot?.revision, replay = false, onStarted, onEnded, onInterrupted, onUnavailable } = {}) {
    const id = String(delegationId || "").trim();
    const speechText = delegationSpeechText(text);
    if (!id || !speechText) return undefined;
    const replayNonce = replay ? ++this.#delegationReplayNonce : undefined;
    const callbacks = {
      onStarted: (event) => onStarted?.({ ...event, delegationId: id, text: speechText }),
      onEnded: (event) => onEnded?.({ ...event, delegationId: id, text: speechText }),
      onInterrupted: (event) => onInterrupted?.({ ...event, delegationId: id, text: speechText }),
      onUnavailable: (event) => onUnavailable?.({ ...event, delegationId: id, text: speechText }),
    };
    return this.#scheduler.playDelegation({
      delegationId: id,
      replayNonce,
      text: speechText,
      taskId,
      revision,
      ...callbacks,
    });
  }

  replayDelegation(input = {}) {
    return this.playDelegation({ ...input, replay: true });
  }

  cancelDelegation(delegationId) {
    const id = String(delegationId || "").trim();
    if (!id) return false;
    return this.#scheduler.cancelByPrefix(`delegation:${id}`, { drain: false });
  }

  showControlReceipt(kind, status, message) {
    const normalized = String(status || "");
    this.#state.lastControlReceipt = { kind, status: normalized, at: Date.now() };
    const accepted = normalized === "accepted" || normalized === "applied";
    const snapshot = this.#state.snapshot;
    const cancellationSettled = kind === "cancel" && snapshot?.status === "cancelled" && snapshot.controlPending !== true;
    const pauseSettled = (kind === "pause" || kind === "urgent_stop")
      && snapshot?.status === "paused"
      && snapshot.controlPending !== true;
    const resumeSettled = kind === "resume"
      && snapshot?.status !== "paused"
      && snapshot?.controlPending !== true;
    let text;
    if (!accepted
      || (kind === "cancel" && !cancellationSettled)
      || ((kind === "pause" || kind === "urgent_stop") && !pauseSettled)
      || (kind === "resume" && !resumeSettled)) {
      text = kind === "resume"
        ? "电脑还没确认继续，任务先保持暂停。"
        : kind === "cancel"
          ? "取消请求已发出，但电脑还没确认；手机播报已停止，恢复后先核实当前状态。"
          : "暂停请求已发出，但电脑还没确认；手机播报已停止，恢复后先核实当前状态。";
    } else if (kind === "resume") {
      text = "任务已继续，电脑会播报新的进展。";
    } else if (kind === "speech_onset" && this.#state.snapshot?.status === "waiting_user") {
      const isSend = String(this.#state.snapshot?.approval?.target?.kind || "").toLocaleLowerCase() === "mail-compose";
      text = isSend ? "请说想改的地方。发送前还需要你手动确认。" : "请说想改的地方。最后请点按确认。";
    } else if (kind === "speech_onset") {
      text = "任务已暂停，现在可以说出新的要求。";
    } else if (kind === "cancel") {
      text = "任务已取消，电脑不会再继续操作。";
    } else {
      text = "任务已暂停，手机播报也停了。";
    }
    this.#setTaskStatus(message && !accepted ? `${text} ${message}` : text);
    this.enqueue({
      id: `control-receipt:${kind}:${normalized}:${this.#state.snapshot?.controlGeneration ?? ""}`,
      text,
      taskId: this.#state.taskId,
      revision: this.#state.snapshot?.revision,
      kind: "control",
      priority: MOBILE_FEEDBACK_PRIORITY.control,
      interrupt: true,
      expiresAt: Date.now() + 20_000,
    });
  }

  announceRecapProgress(snapshot) {
    const text = cleanFeedbackText(snapshot?.recap?.stage);
    if (!text || snapshot?.approval || snapshot?.controlPending) return;
    this.enqueue({
      id: `recap-progress:${snapshot.taskId}:${snapshot.revision}:${snapshot.controlGeneration}`,
      dedupeKey: `recap-progress:${snapshot.taskId}:${snapshot.revision}:${text}`,
      text,
      taskId: snapshot.taskId,
      revision: snapshot.revision,
      kind: "progress",
      priority: MOBILE_FEEDBACK_PRIORITY.progress,
      expiresAt: Date.now() + 12_000,
    });
  }

  announcePreviousAnswer(snapshot) {
    const rawAnswer = String(snapshot?.recap?.previousAnswer || "");
    const answer = cleanFeedbackText(rawAnswer);
    if (!answer || snapshot?.approval || snapshot?.controlPending) return;
    const text = answer;
    this.#latestPublic = { text, taskId: snapshot.taskId, revision: snapshot.revision, kind: "result", priority: MOBILE_FEEDBACK_PRIORITY.result };
    this.enqueue({
      id: `recap-answer:${snapshot.taskId}:${snapshot.revision}`,
      dedupeKey: `recap-answer:${snapshot.taskId}:${snapshot.revision}:${text}`,
      text,
      taskId: snapshot.taskId,
      revision: snapshot.revision,
      kind: "result",
      priority: MOBILE_FEEDBACK_PRIORITY.result,
      interrupt: true,
      expiresAt: Date.now() + 30_000,
    });
  }

  replayLatestPublic(taskId, revision) {
    const latest = this.#latestPublic;
    if (!latest || latest.taskId !== taskId || latest.revision !== revision) return false;
    // Date.now() can repeat when a speech recognizer emits two final callbacks
    // in the same millisecond.  Replays are deliberately separate utterances,
    // so keep a monotonic nonce and never let the scheduler's dedupe swallow
    // the second explicit request.
    const nonce = Math.max(Date.now(), this.#replayNonce + 1);
    this.#replayNonce = nonce;
    this.enqueue({
      ...latest,
      id: `replay:${taskId}:${revision}:${nonce}`,
      dedupeKey: `replay:${taskId}:${revision}:${nonce}`,
      interrupt: latest.kind === "result",
      forceAnnouncement: true,
      expiresAt: Date.now() + 30_000,
    });
    return true;
  }

  invalidateCurrentPlayback(reason = "stopped") {
    this.#state.lastPlaybackAnnouncedId = undefined;
    return this.#scheduler.stop(reason, { drain: false, discardQueued: true });
  }
}

export function publicApprovalTargetText(target) {
  const kind = String(target?.kind || "").trim();
  const kindLabel = PUBLIC_TARGET_TYPE_LABELS[kind.toLocaleLowerCase()] || "操作对象";
  const supplied = String(target?.displayName || "").trim();
  if (!supplied) return kindLabel;
  const withoutInternalKind = kind
    ? supplied.replace(new RegExp(`\\s*[（(]\\s*${escapeRegExp(kind)}\\s*[）)]`, "giu"), "").trim()
    : supplied;
  if (!withoutInternalKind || withoutInternalKind === kind || withoutInternalKind === kindLabel) return kindLabel;
  if (withoutInternalKind === kindLabel || withoutInternalKind.startsWith(`${kindLabel}（`)) return withoutInternalKind;
  return `${withoutInternalKind}（${kindLabel}）`;
}

export function taskHeadingText(snapshot) {
  if (!snapshot || snapshot.taskId === "default" || snapshot.status === "idle") return "你想查什么？";
  if (snapshot.status === "working" || snapshot.status === "waiting_verification") return "正在处理";
  if (snapshot.status === "waiting_user") return snapshot.approval ? "请核对这一步" : "请补充信息";
  if (snapshot.status === "paused") return "任务已暂停";
  if (snapshot.status === "completed") return "任务结果";
  if (snapshot.status === "cancelled" || snapshot.status === "error") return "任务已结束";
  return "你想查什么？";
}

/** Small, stateless projection for public recap actions. */
export function cleanFeedbackText(value) {
  return String(value || "")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/gu, "$1")
    .replace(/[*_`~]/gu, "")
    .replace(/^#{1,6}\s+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Keep the spoken recap short and declarative.  In particular, do not append
 * a standalone "确认" prompt: continuous recognition could hear the phone's
 * own voice and mistake it for the user's start command.  The visible card
 * carries the exact action wording and button.
 */
export function delegationSpeechText(value) {
  const cleaned = cleanFeedbackText(value);
  if (!cleaned) return "";
  const clipped = cleaned.length > 240 ? `${cleaned.slice(0, 239)}……` : cleaned;
  const body = clipped.replace(/[。！？!?]+$/gu, "");
  if (/^我已整理好这项委托[:：]/u.test(body)) return `${body}。`;
  return `我已整理好这项委托：${body}。`;
}

export function isLocalReplayCommand(value) {
  const normalized = String(value ?? "")
    .trim()
    .toLocaleLowerCase("zh-CN")
    .replace(/[\s，。！？、,.!?；;：:…“”‘’"'「」『』]/gu, "");
  return new Set(["重听", "再听一遍", "再听一次", "再念一遍", "再念一次", "重新听一遍", "重新听一次", "重新念一遍", "重新念一次"]).has(normalized);
}

export function replayPauseNotice(snapshot, receipt) {
  if (!snapshot || snapshot.approval || ["completed", "cancelled", "error"].includes(snapshot.status)) return "";
  if (receipt?.kind !== "speech_onset") return "";
  const accepted = receipt.status === "accepted" || receipt.status === "applied";
  if (!accepted) return "已重听当前内容；电脑暂停回执尚未确认。";
  if (snapshot.status === "paused") return "任务已暂停。已重听当前内容；点“继续任务”后接着办。";
  return "已重听当前内容；电脑暂停状态尚未同步。";
}

/**
 * Pure button-state projection for the one-shot approval controls.  Both
 * directions share one pending gate so a fast second tap cannot race the
 * first decision; the revise/stop controls remain outside this projection.
 */
export function decisionButtonsDisabled({ approval, controlPending = false, decisionSubmitting = false, pendingApprove = false, pendingReject = false, now = Date.now() } = {}) {
  const expired = Number.isFinite(approval?.expiresAt) && approval.expiresAt <= now;
  const pending = Boolean(decisionSubmitting || pendingApprove || pendingReject);
  return {
    pending,
    approve: approval?.buttonAvailable !== true || expired || controlPending || pending,
    reject: expired || controlPending || pending,
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
