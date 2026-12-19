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
    const kind = snapshot.result ? "result" : snapshot.controlPending ? "control" : "progress";
    const priority = snapshot.result ? MOBILE_FEEDBACK_PRIORITY.result : snapshot.controlPending ? MOBILE_FEEDBACK_PRIORITY.control : MOBILE_FEEDBACK_PRIORITY.progress;
    if (kind === "result" || kind === "progress") this.#latestPublic = { text: notice, taskId: snapshot.taskId, revision: snapshot.revision, kind, priority };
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
    // Approval text is spoken only by the playback item bound to this
    // approval. The controller also emits a notice carrying the same text;
    // forwarding both would read the confirmation twice.
    if (event.type === "notice" && event.data?.approvalId) return;
    if (event.type === "result" && this.#state.snapshot?.result?.text === String(event.data?.text || "")) return;
    const text = this.#eventText(event);
    if (!text || text === "状态已更新。") return;
    const priority = event.type === "notice"
      ? MOBILE_FEEDBACK_PRIORITY.notice
      : ["control.requested", "control.applied", "control.uncertain", "connection.changed"].includes(event.type)
        ? MOBILE_FEEDBACK_PRIORITY.control
        : ["result", "decision.recorded", "decision.expired", "revision.changed"].includes(event.type)
          ? MOBILE_FEEDBACK_PRIORITY.result
          : MOBILE_FEEDBACK_PRIORITY.progress;
    this.enqueue({
      id: `event:${event.sequence}`,
      text,
      taskId: event.taskId,
      revision: event.revision,
      kind: event.type === "notice" ? "notice" : event.type === "result" ? "result" : event.type.startsWith("control.") ? "control" : "progress",
      priority,
      interrupt: ["control.requested", "control.applied", "control.uncertain", "result", "decision.recorded", "decision.expired"].includes(event.type),
      expiresAt: Date.now() + 15_000,
    });
  }

  enqueue({ id, text, taskId, revision, kind = "progress", priority, interrupt = false, expiresAt, dedupeKey, forceAnnouncement = false } = {}) {
    const value = String(text || "").trim();
    if (!value) return;
    this.#scheduler.announce({ id, dedupeKey: dedupeKey ?? `${taskId ?? ""}:${revision ?? ""}:${value}`, text: value, taskId, revision, kind, priority, interrupt, expiresAt, forceAnnouncement });
  }

  showControlReceipt(kind, status, message) {
    const normalized = String(status || "");
    this.#state.lastControlReceipt = { kind, status: normalized, at: Date.now() };
    const accepted = normalized === "accepted" || normalized === "applied";
    let text;
    if (!accepted) {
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
    const answer = cleanFeedbackText(snapshot?.recap?.previousAnswer);
    if (!answer || snapshot?.approval || snapshot?.controlPending) return;
    const source = publicSourceLabel(snapshot?.recap?.sourceUrl);
    const text = source ? `${answer} 来源：${source}` : answer;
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

function publicSourceLabel(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch { return ""; }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
