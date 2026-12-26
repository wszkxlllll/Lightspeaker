import { MobileFeedback, normalizeFeedbackMode } from "./mobile-feedback.js";
import { MobileFeedbackPresenter, cleanFeedbackText, decisionButtonsDisabled, isLocalReplayCommand, publicApprovalTargetText, replayPauseNotice, taskHeadingText } from "./mobile-feedback-presenter.js";
import { classifyConfirmationTranscript, createConfirmationPhraseCapture } from "./voice-confirmation.js";

const configuration = window.LIGHTSPEAKER_CONFIG || {};
const apiBase = String(configuration.apiBase || "").replace(/\/$/u, "");
const storageNamespace = String(configuration.storageNamespace || apiBase || "loopback")
  .replace(/[^A-Za-z0-9._/-]/gu, "_")
  .replace(/^\/+|\/+$/gu, "") || "loopback";
const STORAGE_SUFFIX = `:${storageNamespace}`;
const SESSION_KEY = `lightspeaker.phone.session.v1${STORAGE_SUFFIX}`;
const TASK_KEY = `lightspeaker.phone.task.v1${STORAGE_SUFFIX}`;
const TERMINAL_TASKS_KEY = `lightspeaker.phone.terminal-tasks.v1${STORAGE_SUFFIX}`;
const FEEDBACK_MODE_KEY = `lightspeaker.phone.feedback-mode.v1${STORAGE_SUFFIX}`;
const VOICE_CONFIRMATION_KEY = `lightspeaker.phone.voice-confirmation.v1${STORAGE_SUFFIX}`;
// A positive value must be supplied by a separately verified deployment. The
// phone never treats a transcript as approval merely because speech playback
// happened to work in this browser.
const VOICE_APPROVAL_EVIDENCE = configuration.voiceApprovalEvidence === true;

// Keep the capture processor in the page bundle so the phone page does not
// need another static asset or a second server route. The worklet only sends
// synthesized PCM samples and their local RMS to the page; all network work,
// onset binding, and interruption decisions remain on the main thread.
const AUDIO_WORKLET_SOURCE = `
class LightspeakerCaptureProcessor extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (output) output.fill(0);
    if (!input || input.length === 0) return true;
    let energy = 0;
    for (let index = 0; index < input.length; index += 1) energy += input[index] * input[index];
    const samples = input.slice();
    this.port.postMessage({ type: "audio", rms: Math.sqrt(energy / input.length), samples }, [samples.buffer]);
    return true;
  }
}
registerProcessor("lightspeaker-capture", LightspeakerCaptureProcessor);
`;

const dom = {
  phoneApp: document.querySelector("#phoneApp"),
  pairingCard: document.querySelector("#pairingCard"),
  pairingProgress: document.querySelector("#pairingProgress"),
  pairDeviceName: document.querySelector("#pairDeviceName"),
  pairRetryButton: document.querySelector("#pairRetryButton"),
  taskCard: document.querySelector("#taskCard"),
  taskTitle: document.querySelector("#taskTitle"),
  settingsSummaryValue: document.querySelector(".settings-summary-value"),
  taskInput: document.querySelector("#taskInput"),
  taskForm: document.querySelector("#taskForm"),
  textEntry: document.querySelector("#textEntry"),
  followupToolbar: document.querySelector("#followupToolbar"),
  followupMicButton: document.querySelector("#followupMicButton"),
  followupMicButtonLabel: document.querySelector("#followupMicButtonLabel"),
  followupTextButton: document.querySelector("#followupTextButton"),
  sendTaskButton: document.querySelector("#sendTaskButton"),
  micButton: document.querySelector("#micButton"),
  micButtonLabel: document.querySelector("#micButtonLabel"),
  voiceAction: document.querySelector("#voiceAction"),
  stopButton: document.querySelector("#stopButton"),
  resumeButton: document.querySelector("#resumeButton"),
  cancelButton: document.querySelector("#cancelButton"),
  newTaskButton: document.querySelector("#newTaskButton"),
  newTaskButtonLabel: document.querySelector("#newTaskButtonLabel"),
  nextTaskButton: document.querySelector("#nextTaskButton"),
  taskStatus: document.querySelector("#taskStatus"),
  recapActions: document.querySelector("#recapActions"),
  recapSummary: document.querySelector("#recapSummary"),
  hearProgressButton: document.querySelector("#hearProgressButton"),
  replayPreviousButton: document.querySelector("#replayPreviousButton"),
  taskScope: document.querySelector("#taskScope"),
  taskScopeStatus: document.querySelector("#taskScopeStatus"),
  feedbackMode: document.querySelector("#feedbackMode"),
  feedbackModeStatus: document.querySelector("#feedbackModeStatus"),
  feedbackLiveRegion: document.querySelector("#feedbackLiveRegion"),
  feedbackUrgentRegion: document.querySelector("#feedbackUrgentRegion"),
  voiceStrip: document.querySelector("#voiceStrip"),
  voiceStatus: document.querySelector("#voiceStatus"),
  voiceDisclosure: document.querySelector("#voiceDisclosure"),
  voiceConfirmationEnabled: document.querySelector("#transcriptionConfirm") || document.querySelector("#voiceConfirmationEnabled"),
  voiceConfirmCard: document.querySelector("#delegationCard") || document.querySelector("#voiceConfirmCard"),
  voiceConfirmText: document.querySelector("#delegationDraft") || document.querySelector("#voiceConfirmText"),
  voiceConfirmStatus: document.querySelector("#delegationStatus") || document.querySelector("#voiceConfirmStatus"),
  voiceConfirmPlaybackStatus: document.querySelector("#delegationPlaybackStatus"),
  voiceConfirmStateLabel: document.querySelector("#delegationStateLabel"),
  voiceConfirmReplayButton: document.querySelector("#delegationReplayButton") || document.querySelector("#voiceConfirmReplayButton"),
  voiceConfirmStartButton: document.querySelector("#delegationConfirmButton") || document.querySelector("#voiceConfirmStartButton"),
  voiceConfirmRedoButton: document.querySelector("#delegationRespeakButton") || document.querySelector("#voiceConfirmRedoButton"),
  voiceConfirmCancelButton: document.querySelector("#delegationCancelButton") || document.querySelector("#voiceConfirmCancelButton"),
  startBackend: document.querySelector("#startBackend"),
  startBackendSetting: document.querySelector("#startBackendSetting"),
  startBackendHelp: document.querySelector("#startBackendHelp"),
  cloudTaskOptions: document.querySelector("#cloudTaskOptions"),
  cloudTaskStatus: document.querySelector("#cloudTaskStatus"),
  cloudDocument: document.querySelector("#cloudDocument"),
  cloudMaterialField: document.querySelector("#cloudMaterialField"),
  cloudMaterial: document.querySelector("#cloudMaterial"),
  cloudMaterialStatus: document.querySelector("#cloudMaterialStatus"),
  cloudMaterialClear: document.querySelector("#cloudMaterialClear"),
  transcriptBox: document.querySelector("#transcriptBox"),
  transcriptText: document.querySelector("#transcriptText"),
  approvalCard: document.querySelector("#approvalCard"),
  approvalTitle: document.querySelector("#approvalTitle"),
  approvalConsequence: document.querySelector("#approvalConsequence"),
  approvalFields: document.querySelector("#approvalFields"),
  approvalImageFigure: document.querySelector("#approvalImageFigure"),
  approvalImageLabel: document.querySelector("#approvalImageLabel"),
  approvalImageButton: document.querySelector("#approvalImageButton"),
  approvalImage: document.querySelector("#approvalImage"),
  approvalImageStatus: document.querySelector("#approvalImageStatus"),
  approvalAvailability: document.querySelector("#approvalAvailability"),
  playbackRow: document.querySelector("#playbackRow"),
  playbackText: document.querySelector("#playbackText"),
  replayButton: document.querySelector("#replayButton"),
  stopPlaybackButton: document.querySelector("#stopPlaybackButton"),
  approvalReviseButton: document.querySelector("#approvalReviseButton"),
  approveButton: document.querySelector("#approveButton"),
  rejectButton: document.querySelector("#rejectButton"),
  resultCard: document.querySelector("#resultCard"),
  resultTitle: document.querySelector("#resultTitle"),
  resultText: document.querySelector("#resultText"),
  resultSource: document.querySelector("#resultSource"),
  resultSourceLink: document.querySelector("#resultSourceLink"),
  resultSourceLinkText: document.querySelector("#resultSourceLinkText"),
  resultReplayButton: document.querySelector("#resultReplayButton"),
  resultHandoff: document.querySelector("#resultHandoff"),
  cloudDelivery: document.querySelector("#cloudDelivery"),
  savedMethods: document.querySelector("#savedMethods"),
  timeline: document.querySelector("#timeline"),
  syncText: document.querySelector("#syncText"),
  connectionPill: document.querySelector("#connectionPill"),
  connectionText: document.querySelector("#connectionText"),
  globalNotice: document.querySelector("#globalNotice"),
  connectionHelpButton: document.querySelector("#connectionHelpButton"),
  disconnectButton: document.querySelector("#disconnectButton"),
};

const state = {
  session: readSession(),
  sessionGeneration: 0,
  taskId: sessionStorage.getItem(TASK_KEY) || "default",
  snapshot: undefined,
  terminalTasks: readTerminalTaskMarkers(),
  lastSequence: 0,
  pollTimer: undefined,
  pairTimer: undefined,
  pairToken: new URLSearchParams(location.search).get("pair"),
  pairingGeneration: 0,
  reconnectFailures: 0,
  voiceWanted: false,
  voiceDisclosureAccepted: false,
  voiceCapabilities: undefined,
  voiceMode: undefined,
  recognition: undefined,
  voiceActive: false,
  // A server voice finish is still in flight after the capture has stopped.
  // Keep this separate from voiceWanted so a second tap cannot start a new
  // session while the old transcript is being uploaded or submitted.
  voiceFinishing: false,
  voiceSessionId: undefined,
  voiceEventCursor: 0,
  voiceChunkSequence: 0,
  voicePendingBytes: [],
  voiceUploadTail: Promise.resolve(),
  voiceCapture: undefined,
  pendingCommands: new Map(),
  pendingTask: false,
  decisionSubmitting: undefined,
  voiceFinalInFlight: false,
  voiceFinalQueue: [],
  voiceFinalSequence: 0,
  voiceFinalSeen: new Set(),
  voiceFinalEpoch: 0,
  voiceFinalDrainPromise: undefined,
  voiceCapturePurpose: "task",
  voiceConfirmationEnabled: readVoiceConfirmationEnabled(),
  voiceConfirmation: undefined,
  voiceConfirmationGeneration: 0,
  voiceConfirmationTimer: undefined,
  voiceConfirmationSilenceTimer: undefined,
  voiceConfirmationSpeechStarted: false,
  voiceConfirmationLastSpeechAt: undefined,
  startBackend: "auto",
  startBackendOptions: [],
  startBackendLocked: false,
  cloudBackendAvailable: false,
  cloudDocumentAvailable: false,
  cloudMaterialAvailable: false,
  cloudBackendReason: "",
  cloudDocumentRequested: false,
  cloudDocumentTaskId: undefined,
  cloudDocumentProbe: new Map(),
  cloudDocumentProbeRequests: new Map(),
  cloudMaterial: undefined,
  cloudMaterialError: "",
  voiceUtteranceGeneration: 0,
  voiceOnsetQueue: [],
  utteranceId: undefined,
  voiceOnset: undefined,
  voiceOnsetPromise: undefined,
  lastPlaybackId: undefined,
  sending: false,
  taskStarting: false,
  taskStartFailureNotice: undefined,
  feedbackMode: normalizeFeedbackMode(sessionStorage.getItem(FEEDBACK_MODE_KEY) || "app"),
  lastFeedbackKey: undefined,
  lastPlaybackAnnouncedId: undefined,
  approvalExpiryTimer: undefined,
  approvalFieldsKey: undefined,
  approvalImageKey: undefined,
  approvalImageLoadedKey: undefined,
  approvalImageFailedKey: undefined,
  approvalImageLoading: false,
  pairingDeviceName: undefined,
  lastControlReceipt: undefined,
  scopeMode: "read",
  scopeLocked: false,
  scopeMaxEffect: "read",
  // Keep the Host's system ceiling separate from the selected ceiling of the
  // currently rendered task.  A completed read-only task must not make the
  // next task permanently read-only when the Host still allows commit.
  scopeSystemMaxEffect: "read",
  followupComposerOpen: false,
  voiceMetrics: {
    source: new URLSearchParams(location.search).get("voiceSource") === "synthetic" ? "synthetic" : "microphone",
    latencyBoundary: "同一页面 performance.now 的检测回调到本机停播调用间隔；不是用户感知延迟，也不与 Host 时钟相减",
    onsetAt: undefined,
    playbackStoppedAt: undefined,
    pauseCommandAt: undefined,
    pauseResponseAt: undefined,
    pauseResponseLatencyMs: undefined,
    pauseReceiptStatus: undefined,
    pauseReceiptAt: undefined,
    finalTranscriptAt: undefined,
    onsetToPlaybackStopMs: undefined,
    pauseAckLatencyMs: undefined,
    captureMode: undefined,
    chunksQueued: 0,
    chunksSent: 0,
    uploadBacklogAtOnset: 0,
  },
};

function publishVoiceMetrics() {
  // Local-only diagnostics for product verification. No transcript or audio
  // is included, and all latency deltas use this page's performance clock.
  window.__LIGHTSPEAKER_VOICE_METRICS__ = { ...state.voiceMetrics };
}

publishVoiceMetrics();

const feedback = new MobileFeedback({
  liveRegion: dom.feedbackLiveRegion,
  urgentRegion: dom.feedbackUrgentRegion,
  mode: state.feedbackMode,
  onModeChange(mode) {
    state.feedbackMode = mode;
    state.lastFeedbackKey = undefined;
    state.lastPlaybackAnnouncedId = undefined;
    sessionStorage.setItem(FEEDBACK_MODE_KEY, mode);
    if (dom.feedbackMode) dom.feedbackMode.value = mode;
    if (dom.feedbackModeStatus) {
      dom.feedbackModeStatus.textContent = mode === "app"
        ? "当前由应用朗读进度。"
        : mode === "screen-reader" ? "当前只更新读屏提示，不使用应用声音。" : "当前为安静模式，只显示文字。";
    }
    updateSettingsSummary();
  },
});
if (dom.feedbackMode) dom.feedbackMode.value = state.feedbackMode;
if (dom.feedbackModeStatus) {
  dom.feedbackModeStatus.textContent = state.feedbackMode === "app"
    ? "当前由应用朗读进度。"
    : state.feedbackMode === "screen-reader" ? "当前只更新读屏提示，不使用应用声音。" : "当前为安静模式，只显示文字。";
}

class PhoneError extends Error {
  constructor(message, code, status) { super(message); this.code = code; this.status = status; }
}

function readSession() {
  try {
    const value = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return value && typeof value.sessionToken === "string" && typeof value.csrfToken === "string" ? value : undefined;
  } catch { return undefined; }
}

function terminalStatus(status) {
  return status === "completed" || status === "cancelled" || status === "error";
}

function readTerminalTaskMarkers() {
  try {
    const value = JSON.parse(sessionStorage.getItem(TERMINAL_TASKS_KEY) || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const markers = {};
    for (const [key, marker] of Object.entries(value)) {
      if (!marker || typeof marker !== "object" || Array.isArray(marker)) continue;
      if (typeof marker.taskId !== "string" || !terminalStatus(marker.status)) continue;
      markers[key] = {
        taskId: marker.taskId,
        status: marker.status,
        ...(Number.isSafeInteger(marker.revision) ? { revision: marker.revision } : {}),
        ...(Number.isSafeInteger(marker.controlGeneration) ? { controlGeneration: marker.controlGeneration } : {}),
      };
    }
    return markers;
  } catch { return {}; }
}

function terminalTaskMarkerKey(taskId, session = state.session) {
  const deviceId = typeof session?.deviceId === "string" ? session.deviceId : "anonymous";
  return `${deviceId}:${taskId}`;
}

function persistTerminalTaskMarkers() {
  try { sessionStorage.setItem(TERMINAL_TASKS_KEY, JSON.stringify(state.terminalTasks)); } catch { /* storage is optional */ }
}

function terminalSnapshotProjection(snapshot, status) {
  return {
    ...snapshot,
    status,
    controlPending: false,
    question: undefined,
    approval: undefined,
    playback: undefined,
    progress: undefined,
    latestNotice: status === "cancelled"
      ? "任务已取消，电脑不会再继续操作。"
      : snapshot.latestNotice,
  };
}

function rememberTerminalTask(snapshot) {
  if (!snapshot || !terminalStatus(snapshot.status) || typeof snapshot.taskId !== "string") return;
  const key = terminalTaskMarkerKey(snapshot.taskId);
  const existing = state.terminalTasks[key];
  if (existing && existing.status !== snapshot.status) return;
  state.terminalTasks[key] = {
    taskId: snapshot.taskId,
    status: snapshot.status,
    ...(Number.isSafeInteger(snapshot.revision) ? { revision: snapshot.revision } : {}),
    ...(Number.isSafeInteger(snapshot.controlGeneration) ? { controlGeneration: snapshot.controlGeneration } : {}),
  };
  const keys = Object.keys(state.terminalTasks);
  if (keys.length > 64) delete state.terminalTasks[keys[0]];
  persistTerminalTaskMarkers();
}

function guardTerminalSnapshot(snapshot) {
  if (!snapshot || typeof snapshot.taskId !== "string") return snapshot;
  if (terminalStatus(snapshot.status)) {
    const existing = state.terminalTasks[terminalTaskMarkerKey(snapshot.taskId)];
    if (existing && existing.status !== snapshot.status) return terminalSnapshotProjection(snapshot, existing.status);
    rememberTerminalTask(snapshot);
    return terminalSnapshotProjection(snapshot, snapshot.status);
  }
  const marker = state.terminalTasks[terminalTaskMarkerKey(snapshot.taskId)];
  if (!marker || marker.taskId !== snapshot.taskId) return snapshot;
  // A refresh may briefly return the old paused/clarification projection while
  // the Host reconnects. Keep the terminal fact already observed for this
  // exact task/device and discard controls that could reopen it.
  return terminalSnapshotProjection(snapshot, marker.status);
}

function staleSnapshotForCurrentTask(snapshot) {
  const prior = state.snapshot;
  if (!snapshot || !prior || snapshot.taskId !== prior.taskId || terminalStatus(snapshot.status)) return false;
  const nextSequence = Number(snapshot.eventSequence);
  const priorSequence = Number(prior.eventSequence);
  if (Number.isSafeInteger(nextSequence) && Number.isSafeInteger(priorSequence) && nextSequence < priorSequence) return true;
  const nextRevision = Number(snapshot.revision);
  const priorRevision = Number(prior.revision);
  if (Number.isSafeInteger(nextRevision) && Number.isSafeInteger(priorRevision) && nextRevision < priorRevision) return true;
  const nextGeneration = Number(snapshot.controlGeneration);
  const priorGeneration = Number(prior.controlGeneration);
  return Number.isSafeInteger(nextGeneration)
    && Number.isSafeInteger(priorGeneration)
    && nextGeneration < priorGeneration;
}

function readVoiceConfirmationEnabled() {
  const stored = sessionStorage.getItem(VOICE_CONFIRMATION_KEY);
  if (stored === "true") return true;
  if (stored === "false") return false;
  return configuration.voiceTranscriptConfirmation !== false;
}

function setVoiceConfirmationEnabled(enabled) {
  state.voiceConfirmationEnabled = enabled === true;
  sessionStorage.setItem(VOICE_CONFIRMATION_KEY, String(state.voiceConfirmationEnabled));
  if (dom.voiceConfirmationEnabled) dom.voiceConfirmationEnabled.checked = state.voiceConfirmationEnabled;
  if (!state.voiceConfirmationEnabled && state.voiceConfirmation) cancelVoiceTranscriptConfirmation("已关闭转写后确认；这次未发送本地稿。", { notice: false });
  updateSettingsSummary();
}

function saveSession(session) {
  state.sessionGeneration += 1;
  state.session = session;
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function clearSession() {
  state.sessionGeneration += 1;
  state.session = undefined;
  sessionStorage.removeItem(SESSION_KEY);
}

function isCurrentSessionGeneration(generation) {
  return generation === state.sessionGeneration;
}

function url(path) { return `${apiBase}${path}`; }

async function requestJson(path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("Accept", "application/json");
  if (options.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (state.session?.sessionToken) headers.set("Authorization", `Bearer ${state.session.sessionToken}`);
  if (options.mutating && state.session?.csrfToken) headers.set("X-CSRF-Token", state.session.csrfToken);
  let response;
  try {
    response = await fetch(url(path), { ...options, headers, credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new PhoneError("电脑服务暂时无法连接。请确认电脑端仍在运行，并保持手机页面在前台。", "HOST_UNREACHABLE", 0);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.error || {};
    throw new PhoneError(detail.message || "操作没有完成，请刷新当前状态后再试。", detail.code || "HTTP_ERROR", response.status);
  }
  return payload;
}

async function requestBytes(path) {
  const headers = new Headers();
  headers.set("Accept", "application/vnd.openxmlformats-officedocument.wordprocessingml.document, application/octet-stream");
  if (state.session?.sessionToken) headers.set("Authorization", `Bearer ${state.session.sessionToken}`);
  let response;
  try {
    response = await fetch(url(path), { method: "GET", headers, credentials: "same-origin", cache: "no-store" });
  } catch {
    throw new PhoneError("电脑服务暂时无法连接，文档没有下载。", "HOST_UNREACHABLE", 0);
  }
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new PhoneError(detail?.error?.message || "文档下载没有完成，请稍后重试。", detail?.error?.code || "DOCUMENT_DOWNLOAD_FAILED", response.status);
  }
  const blob = await response.blob();
  return { blob, contentDisposition: response.headers.get("Content-Disposition") || "" };
}

function setConnection(mode, text) {
  const nextMode = String(mode || "offline");
  const nextText = String(text || "");
  if (dom.connectionPill.dataset.state !== nextMode) dom.connectionPill.dataset.state = nextMode;
  if (dom.connectionText.textContent !== nextText) dom.connectionText.textContent = nextText;
  if (dom.phoneApp && dom.phoneApp.dataset.connection !== nextMode) dom.phoneApp.dataset.connection = nextMode;
}

function applyPhoneView(view) {
  const normalized = view === "approval" || view === "result" || view === "task" ? view : "pairing";
  if (dom.phoneApp) dom.phoneApp.dataset.view = normalized;
  const pairing = normalized === "pairing";
  const approval = normalized === "approval";
  const result = normalized === "result";
  dom.pairingCard.classList.toggle("hidden", !pairing);
  dom.taskCard.classList.toggle("hidden", pairing || approval);
  dom.voiceAction.classList.toggle("hidden", !(!pairing && !approval && !result));
  dom.voiceDisclosure.classList.toggle("hidden", !(!pairing && !approval && !result));
  dom.followupToolbar.classList.toggle("hidden", !result);
  dom.voiceStrip.classList.toggle("hidden", pairing || approval || (result && !state.voiceActive));
  dom.voiceConfirmCard?.classList?.toggle?.("hidden", !state.voiceConfirmation || pairing || approval);
  if (normalized !== "result") state.followupComposerOpen = false;
  const revisionOpen = approval && dom.phoneApp?.dataset.revising === "true";
  const formOpen = !pairing && (!approval || revisionOpen) && (!result || state.followupComposerOpen);
  dom.taskForm.classList.toggle("hidden", !formOpen);
  dom.taskForm.dataset.revision = String(revisionOpen);
  if (!result) {
    dom.followupTextButton.setAttribute("aria-expanded", "false");
    dom.followupTextButton.textContent = "键盘输入";
  }
  dom.disconnectButton.classList.toggle("hidden", pairing || !state.session);
}

function showNotice(message, tone = "warning") {
  if (!message) { dom.globalNotice.classList.add("hidden"); return; }
  if (dom.globalNotice.textContent !== String(message)) dom.globalNotice.textContent = message;
  if (dom.globalNotice.dataset.tone !== tone) dom.globalNotice.dataset.tone = tone;
  dom.globalNotice.classList.remove("hidden");
}

function updatePendingAccessibility() {
  const busy = hasInFlightPendingCommand();
  dom.taskForm.setAttribute("aria-busy", String(busy));
  dom.approvalCard.setAttribute("aria-busy", String(busy));
}

function hasInFlightPendingCommand() {
  return [...state.pendingCommands.values()].some((pending) => pending.inFlight === true);
}

function settlePendingCommand(commandKey) {
  if (commandKey === undefined) return;
  const pending = state.pendingCommands.get(commandKey);
  if (!pending || pending.inFlight !== true) return;
  state.pendingCommands.set(commandKey, { ...pending, inFlight: false });
  updatePendingAccessibility();
}

function markUnknownPendingCommand(commandKey) {
  if (commandKey === undefined) return;
  const pending = state.pendingCommands.get(commandKey);
  if (!pending) return;
  state.pendingCommands.set(commandKey, { ...pending, inFlight: false, unknown: true });
  updatePendingAccessibility();
}

function unknownPendingCommand(kind) {
  for (const [key, pending] of state.pendingCommands) {
    if (pending.taskId === state.taskId && pending.inFlight !== true && pending.unknown === true && pending.command?.kind === kind) {
      return { key, pending };
    }
  }
  return undefined;
}

function unknownInitialTaskCommand() {
  return [...state.pendingCommands.values()].find((pending) => pending.taskId === "default"
    && pending.inFlight !== true
    && pending.unknown === true
    && (pending.command?.kind === "text" || pending.command?.kind === "speech_final"));
}

function setPairingProgress(message) {
  const next = String(message || "");
  if (dom.pairingProgress.textContent !== next) dom.pairingProgress.textContent = next;
  dom.pairingProgress.classList.toggle("hidden", !next);
}

function setTextIfChanged(element, text) {
  if (!element) return;
  const next = String(text ?? "");
  if (element.textContent !== next) element.textContent = next;
}

function formatClock(timestamp) {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function statusText(snapshot) {
  if (!snapshot) return "已连接，等待你的委托。";
  if (snapshot.status === "cancelled") return "任务已取消，电脑不会再继续操作。需要新任务时可以重新开始。";
  if (snapshot.connection !== "connected") return "连接暂时中断，无法确认电脑是否停下；恢复后先核实当前状态。";
  if (snapshot.controlPending) {
    if (snapshot.status === "paused" && unknownPendingCommand("resume")) return "电脑还没确认继续，任务先保持暂停。";
    const pendingNotice = typeof snapshot.latestNotice === "string" ? snapshot.latestNotice.trim() : "";
    return pendingNotice || "正在请求电脑暂停，收到确认前不会继续提交。";
  }
  if (typeof snapshot.progress?.text === "string" && snapshot.progress.text.trim()) {
    const text = snapshot.progress.text.trim();
    const reason = typeof snapshot.progress.waitingReason === "string" && snapshot.progress.waitingReason.trim()
      ? ` ${snapshot.progress.waitingReason.trim()}`
      : "";
    return reason && text.includes(reason.trim()) ? text : `${text}${reason}`;
  }
  if (snapshot.result?.text) return resultAnnouncementText(snapshot);
  if (typeof snapshot.latestNotice === "string" && snapshot.latestNotice.trim()) return snapshot.latestNotice.trim();
  if (snapshot.question?.question) return `电脑需要你补充：${snapshot.question.question}。请在上方输入答案并发送。`;
  if (snapshot.status === "working") return "电脑正在处理，可以随时说“等一下”或改要求。";
  if (snapshot.status === "paused") return "任务已暂停，没确认的操作不会继续。你可以修改要求，或者等电脑核对在途结果。";
  if (snapshot.status === "waiting_user") return "请听完当前确认内容，再批准、拒绝或说出修改。";
  if (snapshot.status === "completed") return "这项任务已有结果。需要下一项时，可以重新开始。";
  if (snapshot.status === "cancelled") return "任务已取消，电脑不会再继续操作。需要新任务时可以重新开始。";
  if (snapshot.status === "error") return "任务失败，电脑没有完成这项委托。可以查看发生了什么，或开始新任务。";
  if (snapshot.status === "disconnected") return "手机与电脑暂时断开，旧确认不会自动恢复。";
  return "已连接，等待你的委托。";
}

function publicSourceUrl(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value);
    if (!/^https?:$/u.test(parsed.protocol) || parsed.username || parsed.password) return undefined;
    // Host supplies a public source projection.  Still strip query/hash here
    // so private search terms or opaque fragments never reach the phone view.
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function publicSourceOrigin(value) {
  const source = publicSourceUrl(value);
  if (!source) return undefined;
  try { return new URL(source).origin; } catch { return undefined; }
}

function resultAnnouncementText(snapshot) {
  // Host publishes this marker only after DOCX export and byte verification;
  // it is the single spoken delivery-ready source. cloud-delivery.js remains
  // visual/download-only so metadata refreshes cannot create a second utterance.
  if (snapshot?.result?.delivery === "cloud-document-ready") return "Word 文档已准备好，可以在结果页下载。";
  const prefix = snapshot.result.verified === true ? "已核验结果：" : "任务结果：";
  return `${prefix}${resultBodyText(snapshot.result)}`;
}

function resultBodyText(result) {
  return cleanFeedbackText(result?.text);
}

function setTaskStatus(text) {
  const next = String(text || "");
  if (dom.taskStatus.textContent !== next) dom.taskStatus.textContent = next;
}

const feedbackPresenter = new MobileFeedbackPresenter({
  scheduler: feedback,
  state,
  statusText,
  setTaskStatus,
  eventText,
});

let recapProjection;
let recapLoading;

async function loadRecapProjection() {
  if (recapProjection !== undefined) return recapProjection;
  recapLoading ??= import("./mobile-recap.js").then(({ MobileRecapProjection }) => {
    recapProjection = new MobileRecapProjection({
      root: dom.recapActions,
      progressButton: dom.hearProgressButton,
      previousButton: dom.replayPreviousButton,
      summary: dom.recapSummary,
      onProgress: () => { feedback.unlockAudio(); try { feedbackPresenter.announceRecapProgress(state.snapshot); } catch { /* optional recap */ } },
      onPrevious: () => { feedback.unlockAudio(); try { feedbackPresenter.announcePreviousAnswer(state.snapshot); } catch { /* optional recap */ } },
    });
    return recapProjection;
  }).catch(() => { recapProjection = null; return null; });
  return recapLoading;
}

void loadRecapProjection();

function renderRecap(snapshot) {
  if (recapProjection?.render) {
    try { recapProjection.render(snapshot); } catch { /* optional recap must not block the task page */ }
  } else if (recapProjection === undefined) {
    void loadRecapProjection().then((projection) => { try { projection?.render(snapshot); } catch { /* optional recap */ } });
  }
}

let resultHandoff;
let resultHandoffLoading;
let resultHandoffBinding;
let resultHandoffKey;

async function updateResultHandoff(snapshot) {
  if (!dom.resultHandoff || resultHandoff === false) return;
  if (resultHandoff === undefined) {
    resultHandoffLoading ??= import("./result-handoff.js").then((module) => {
      resultHandoff = typeof module.createResultHandoff === "function"
        ? module.createResultHandoff({ root: dom.resultHandoff })
        : false;
    }).catch(() => { resultHandoff = false; });
    await resultHandoffLoading;
    if (!resultHandoff || resultHandoff === false) return;
  }
  if (state.snapshot?.taskId !== snapshot?.taskId || state.snapshot?.revision !== snapshot?.revision) return;
  const result = snapshot?.result;
  const key = [snapshot?.taskId || "", snapshot?.revision ?? "", result?.text || "", result?.sourceUrl || ""].join("|");
  if (key !== resultHandoffKey) {
    resultHandoffBinding = resultHandoff.bind();
    resultHandoffKey = key;
  }
  const eligible = snapshot?.status === "completed"
    && snapshot?.connection === "connected"
    && snapshot?.approval === undefined
    && snapshot?.controlPending !== true
    && result?.outcome === "succeeded"
    && result?.verified !== false
    && typeof result?.text === "string"
    && typeof result?.sourceUrl === "string";
  if (eligible) {
    resultHandoff.render({ outcome: result.outcome, verified: result.verified, text: result.text, sourceUrl: result.sourceUrl, status: snapshot.status }, resultHandoffBinding);
  } else {
    resultHandoff.clear(resultHandoffBinding);
  }
}

let cloudDelivery;
let cloudDeliveryLoading;

async function loadCloudDelivery() {
  if (cloudDelivery !== undefined) return cloudDelivery;
  cloudDeliveryLoading ??= import("./cloud-delivery.js").then((module) => {
    cloudDelivery = typeof module.createCloudDelivery === "function"
      ? module.createCloudDelivery({
        root: dom.cloudDelivery,
        requestInfo: requestCloudDocumentInfo,
        download: async (taskId) => requestBytes(`/api/phone/tasks/${encodeURIComponent(taskId)}/document`),
      })
      : false;
  }).catch(() => { cloudDelivery = false; });
  await cloudDeliveryLoading;
  return cloudDelivery;
}

async function requestCloudDocumentInfo(taskId) {
  const pending = state.cloudDocumentProbeRequests.get(taskId);
  if (pending) return pending;
  let request;
  request = (async () => {
    try {
      const info = await requestJson(`/api/phone/tasks/${encodeURIComponent(taskId)}/document/info`);
      state.cloudDocumentProbe.set(taskId, info);
      return info;
    } catch (error) {
      if (error?.status === 404 || error?.code === "CLOUD_DOCUMENT_NOT_READY" || error?.code === "CLOUD_DOCUMENT_UNAVAILABLE") {
        const prior = state.cloudDocumentProbe.get(taskId);
        state.cloudDocumentProbe.set(taskId, {
          status: "not-ready",
          checkedAt: Date.now(),
          attempts: prior?.status === "not-ready" ? prior.attempts + 1 : 1,
        });
        return undefined;
      }
      throw error;
    } finally {
      if (state.cloudDocumentProbeRequests.get(taskId) === request) state.cloudDocumentProbeRequests.delete(taskId);
    }
  })();
  state.cloudDocumentProbeRequests.set(taskId, request);
  return request;
}

function isCloudDocumentTask(snapshot = state.snapshot) {
  if (!snapshot) return false;
  const result = snapshot.result;
  const delivery = result?.delivery;
  return (state.cloudDocumentRequested === true && state.cloudDocumentTaskId === snapshot.taskId)
    || result?.cloudDocument === true
    || delivery === "cloud-document-ready"
    || delivery === "cloud-document-unavailable"
    || (result?.document && typeof result.document === "object")
    || (snapshot.document && typeof snapshot.document === "object");
}

async function updateCloudDelivery(snapshot) {
  if (!dom.cloudDelivery) return;
  if (state.snapshot?.taskId !== snapshot?.taskId || state.snapshot?.revision !== snapshot?.revision) return;
  if (!isCloudDocumentTask(snapshot)) {
    // Do not even load the cloud handoff module for ordinary local/web tasks.
    cloudDelivery?.clear?.();
    return;
  }
  const delivery = await loadCloudDelivery();
  if (!delivery || delivery === false) return;
  if (state.snapshot?.taskId !== snapshot?.taskId || state.snapshot?.revision !== snapshot?.revision) return;
  let eligible = true;
  let prefetchedMetadata;
  if (snapshot?.status === "completed" && snapshot?.taskId) {
    const probe = state.cloudDocumentProbe.get(snapshot.taskId);
    if (probe && probe.status === "not-ready") {
      const age = Date.now() - probe.checkedAt;
      if (probe.attempts >= 3 || age < 2_000) {
        delivery.clear();
        return;
      }
    }
    if (probe && typeof probe === "object" && probe.status !== "not-ready") {
      prefetchedMetadata = probe;
      eligible = true;
    } else if (probe !== true) {
      try {
        const info = await requestCloudDocumentInfo(snapshot.taskId);
        if (!info) {
          delivery.clear();
          return;
        }
        state.cloudDocumentProbe.set(snapshot.taskId, info);
        prefetchedMetadata = info;
        state.cloudDocumentRequested = true;
        state.cloudDocumentTaskId = snapshot.taskId;
        eligible = true;
      } catch {
        delivery.clear();
        return;
      }
    } else eligible = true;
  }
  if (!eligible) {
    delivery.clear();
    return;
  }
  const currentProbe = state.cloudDocumentProbe.get(snapshot.taskId);
  if (currentProbe?.status === "not-ready") {
    const age = Date.now() - currentProbe.checkedAt;
    if (currentProbe.attempts >= 3 || age < 2_000) return;
    delivery.clear();
  }
  await delivery.render(snapshot, { isCloudDocumentTask: eligible, metadata: prefetchedMetadata });
}

function clearCloudDelivery() {
  cloudDelivery?.clear?.();
}

let savedMethods;
let savedMethodsLoading;

async function loadSavedMethods() {
  const root = dom.savedMethods || dom.resultHandoff;
  if (!root) return false;
  if (savedMethods !== undefined) return savedMethods;
  savedMethodsLoading ??= import("./saved-methods.js").then((module) => {
    savedMethods = typeof module.createSavedMethods === "function"
      ? module.createSavedMethods({ root, applyToDraft: applySavedMethodToDraft })
      : false;
  }).catch(() => { savedMethods = false; }).finally(() => { savedMethodsLoading = undefined; });
  await savedMethodsLoading;
  return savedMethods;
}

async function applySavedMethodToDraft(payload) {
  const snapshot = state.snapshot;
  const sourceOrigin = publicSourceOrigin(snapshot?.result?.sourceUrl);
  if (snapshot?.status !== "completed"
    || snapshot?.result?.outcome !== "succeeded"
    || snapshot?.result?.verified === false
    || !sourceOrigin
    || payload?.origin !== sourceOrigin) throw new Error("saved method is no longer eligible");
  const started = await startNextTask({ focus: false });
  if (!started) throw new Error("next read-only task was not created");
  dom.taskInput.value = String(payload?.text || "").trim();
  dom.taskInput.focus();
}

async function updateSavedMethods(snapshot) {
  if (!dom.savedMethods && !dom.resultHandoff) return;
  const result = snapshot?.result;
  const sourceOrigin = publicSourceOrigin(result?.sourceUrl);
  const eligible = snapshot?.status === "completed"
    && snapshot?.approval === undefined
    && snapshot?.controlPending !== true
    && result?.outcome === "succeeded"
    && result?.verified !== false
    && snapshot?.scope?.maxEffect === "read"
    && typeof sourceOrigin === "string"
    && typeof state.session?.deviceId === "string"
    && typeof state.session?.sessionId === "string";
  if (!eligible && savedMethods === undefined) return;
  const methods = await loadSavedMethods();
  if (!methods || methods === false) return;
  if (state.snapshot?.taskId !== snapshot?.taskId || state.snapshot?.revision !== snapshot?.revision) return;
  if (!eligible) {
    dom.savedMethods?.classList.add("hidden");
    methods.setSnapshot({ snapshot: undefined, session: state.session });
    return;
  }
  const applied = methods.setSnapshot({ snapshot, session: state.session });
  dom.savedMethods?.classList.toggle("hidden", applied?.ok !== true);
}

function invalidateResultHandoff() {
  if (resultHandoff && resultHandoff !== false) resultHandoff.invalidate(resultHandoffBinding);
  savedMethods?.clearSession?.("silent");
  dom.savedMethods?.classList.add("hidden");
  if (dom.savedMethods) dom.savedMethods.open = false;
  resultHandoffBinding = undefined;
  resultHandoffKey = undefined;
}

function focusApprovalCard() {
  if (!dom.approvalTitle || dom.approvalCard.classList.contains("hidden")) return;
  dom.approvalTitle.tabIndex = -1;
  dom.approvalTitle.scrollIntoView?.({ block: "start" });
  dom.approvalTitle.focus({ preventScroll: true });
}

function focusTaskHeading() {
  if (!dom.taskTitle || dom.taskCard.classList.contains("hidden")) return false;
  dom.taskTitle.tabIndex = -1;
  dom.taskTitle.focus({ preventScroll: true });
  return document.activeElement === dom.taskTitle;
}

function focusResultHeading() {
  if (!dom.resultCard || dom.resultCard.classList.contains("hidden")) return false;
  dom.resultTitle?.setAttribute("tabindex", "-1");
  dom.resultTitle?.focus?.({ preventScroll: true });
  return document.activeElement === dom.resultTitle;
}

function focusPairingHeading() {
  const heading = document.querySelector("#pairingTitle");
  if (!heading || dom.pairingCard.classList.contains("hidden")) return false;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  return document.activeElement === heading;
}

function focusAfterDecision() {
  if (state.snapshot?.approval && !dom.approvalCard.classList.contains("hidden")) {
    focusApprovalCard();
    return;
  }
  if (focusResultHeading()) return;
  if (state.snapshot?.status === "paused" && !dom.resumeButton.classList.contains("hidden") && !dom.resumeButton.disabled) {
    dom.resumeButton.focus();
    return;
  }
  if (focusTaskHeading()) return;
  focusPairingHeading();
}

function isTerminalSnapshot(snapshot = state.snapshot) {
  return Boolean(snapshot && terminalStatus(snapshot.status));
}

function canStartReadOnlyTask(snapshot = state.snapshot) {
  return Boolean(snapshot
    && snapshot.status === "waiting_verification"
    && snapshot.canStartReadOnlyTask === true);
}

function canStartAnotherTask(snapshot = state.snapshot) {
  return !state.taskStarting && Boolean(snapshot) && (snapshot.status === "idle" || isTerminalSnapshot(snapshot) || canStartReadOnlyTask(snapshot));
}

const TASK_SCOPE_COPY = {
  read: "当前范围：只查看。电脑只能读取和整理信息。",
  draft: "当前范围：可编辑草稿。电脑不能提交或对外生效。",
  ask_before_commit: "当前范围：提交前问我。每次提交仍要展示确认单并由你决定。",
};

const TASK_SCOPE_LABELS = { read: "只查看", draft: "可编辑草稿", ask_before_commit: "提交前问我" };
const FEEDBACK_MODE_LABELS = { app: "应用朗读", "screen-reader": "读屏朗读", silent: "只显示文字" };

function voiceConfirmationScopeLabel(confirmation) {
  const mode = confirmation?.draft?.commandExtras?.scope?.mode || state.scopeMode || "read";
  return TASK_SCOPE_LABELS[mode] || TASK_SCOPE_LABELS.read;
}

function updateSettingsSummary() {
  if (!dom.settingsSummaryValue) return;
  const scope = TASK_SCOPE_LABELS[dom.taskScope?.value] || TASK_SCOPE_LABELS.read;
  const feedbackMode = normalizeFeedbackMode(dom.feedbackMode?.value || state.feedbackMode);
  const confirmation = state.voiceConfirmationEnabled ? "语音转写后确认" : "语音直接发送";
  const backendLabels = { auto: "自动选择", edge: "网页", cua: "本机桌面", e2b: "云电脑" };
  const backend = state.startBackendOptions.length > 0 ? ` · 起始：${backendLabels[state.startBackend] || "自动选择"}` : "";
  dom.settingsSummaryValue.textContent = `${scope} · ${FEEDBACK_MODE_LABELS[feedbackMode]} · ${confirmation}${backend}`;
  if (dom.voiceConfirmationEnabled) {
    dom.voiceConfirmationEnabled.checked = state.voiceConfirmationEnabled;
    const status = document.querySelector("#transcriptionConfirmStatus");
    if (status) status.textContent = state.voiceConfirmationEnabled ? "已开启：先核对待开始委托。" : "已关闭：转写会直接开始普通委托。";
  }
}

function taskScopeStatus(mode) {
  const limit = state.scopeMaxEffect === "commit" ? "提交前问我" : state.scopeMaxEffect === "draft" ? "可编辑草稿" : "只查看";
  return `${TASK_SCOPE_COPY[mode]} 本次可用上限：${limit}。`;
}

function selectedTaskScope() {
  const requested = dom.taskScope?.value === "draft" || dom.taskScope?.value === "ask_before_commit" ? dom.taskScope.value : "read";
  const rank = { read: 0, draft: 1, ask_before_commit: 2 };
  const maxRank = state.scopeMaxEffect === "commit" ? 2 : state.scopeMaxEffect === "draft" ? 1 : 0;
  const mode = rank[requested] <= maxRank ? requested : maxRank === 1 ? "draft" : "read";
  state.scopeMode = mode;
  return { mode, allowCommit: mode === "ask_before_commit", explicit: true };
}

const START_BACKEND_VALUES = new Set(["auto", "edge", "cua", "e2b"]);

function normalizeStartBackend(value) {
  const normalized = String(value || "auto").toLocaleLowerCase("en-US");
  if (normalized === "cloud" || normalized === "cloud-computer" || normalized === "e2b-desktop") return "e2b";
  return START_BACKEND_VALUES.has(normalized) ? normalized : "auto";
}

function selectedStartBackend({ terminalFollowup = false } = {}) {
  if (terminalFollowup) return "auto";
  return normalizeStartBackend(dom.startBackend?.value || state.startBackend);
}

const CLOUD_MATERIAL_MAX_BYTES = 128 * 1024;

function clearCloudMaterial() {
  state.cloudMaterial = undefined;
  state.cloudMaterialError = "";
  if (dom.cloudMaterial) dom.cloudMaterial.value = "";
  if (dom.cloudMaterialStatus) {
    dom.cloudMaterialStatus.textContent = "尚未选择参考材料。";
    delete dom.cloudMaterialStatus.dataset.tone;
  }
  dom.cloudMaterialClear?.classList?.add?.("hidden");
}

function clearCloudSelection() {
  state.cloudDocumentRequested = false;
  state.cloudDocumentTaskId = undefined;
  if (dom.cloudDocument) dom.cloudDocument.checked = false;
  dom.cloudMaterialField?.classList?.add?.("hidden");
  clearCloudMaterial();
  updateCloudTaskUi();
}

async function readCloudMaterial(file) {
  if (!file) {
    clearCloudMaterial();
    updateCloudTaskUi();
    return true;
  }
  if (!/\.txt$/iu.test(file.name || "") || (file.type && file.type !== "text/plain" && file.type !== "text/plain;charset=utf-8")) {
    state.cloudMaterialError = "参考材料只能是一份 .txt 文本文件。";
    clearCloudMaterial();
    state.cloudMaterialError = "参考材料只能是一份 .txt 文本文件。";
    if (dom.cloudMaterialStatus) {
      dom.cloudMaterialStatus.textContent = state.cloudMaterialError;
      dom.cloudMaterialStatus.dataset.tone = "error";
    }
    return false;
  }
  if (file.size > CLOUD_MATERIAL_MAX_BYTES) {
    state.cloudMaterialError = "参考材料过大，请选择不超过 128 KB 的小型 UTF-8 .txt 文件。";
    clearCloudMaterial();
    state.cloudMaterialError = "参考材料过大，请选择不超过 128 KB 的小型 UTF-8 .txt 文件。";
    if (dom.cloudMaterialStatus) {
      dom.cloudMaterialStatus.textContent = state.cloudMaterialError;
      dom.cloudMaterialStatus.dataset.tone = "error";
    }
    return false;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\u0000")) throw new Error("NUL");
    state.cloudMaterial = { filename: String(file.name || "参考材料.txt"), mimeType: "text/plain; charset=utf-8", text };
    state.cloudMaterialError = "";
    if (dom.cloudMaterialStatus) {
      dom.cloudMaterialStatus.textContent = `已选择 ${state.cloudMaterial.filename}（${formatMaterialBytes(bytes.byteLength)}）。发送时会标明“以下为参考材料”，不会整份朗读。`;
      delete dom.cloudMaterialStatus.dataset.tone;
    }
    dom.cloudMaterialClear?.classList?.remove?.("hidden");
    return true;
  } catch {
    state.cloudMaterialError = "参考材料不是可读取的 UTF-8 文本，未随任务发送。";
    clearCloudMaterial();
    state.cloudMaterialError = "参考材料不是可读取的 UTF-8 文本，未随任务发送。";
    if (dom.cloudMaterialStatus) {
      dom.cloudMaterialStatus.textContent = state.cloudMaterialError;
      dom.cloudMaterialStatus.dataset.tone = "error";
    }
    return false;
  }
}

function formatMaterialBytes(size) {
  if (size < 1024) return `${size} B`;
  return `${(size / 1024).toFixed(size >= 10 * 1024 ? 0 : 1)} KB`;
}

function cloudInitialCommandExtras({ notify = true } = {}) {
  if (selectedStartBackend() !== "e2b") return {};
  if (!state.cloudBackendAvailable) {
    if (notify) showNotice(state.cloudBackendReason || "当前还不能使用云电脑，未发送这项委托。", "warning");
    return undefined;
  }
  const documentRequested = dom.cloudDocument?.checked === true;
  state.cloudDocumentRequested = documentRequested;
  if (documentRequested && !state.cloudDocumentAvailable) {
    if (notify) showNotice("当前还不能生成云端文档，未发送这项文档任务。", "warning");
    return undefined;
  }
  if (documentRequested && dom.taskScope?.value === "read") {
    updateCloudTaskUi();
    if (notify) showNotice("生成文档需要至少“可编辑草稿”权限，请先在设置中选择。", "warning");
    return undefined;
  }
  if (state.cloudMaterialError) {
    if (notify) showNotice(state.cloudMaterialError, "warning");
    return undefined;
  }
  return {
    startBackend: "e2b",
    ...(documentRequested ? { cloudDocument: true } : {}),
    ...(documentRequested && state.cloudMaterialAvailable && state.cloudMaterial ? {
      referenceMaterial: {
        label: "以下为参考材料",
        filename: state.cloudMaterial.filename,
        mimeType: state.cloudMaterial.mimeType,
        text: state.cloudMaterial.text,
      },
    } : {}),
  };
}

function applyStartBackendCapabilities(capabilities) {
  const options = Array.isArray(capabilities?.startBackends)
    ? capabilities.startBackends.map(normalizeStartBackend).filter((value, index, values) => values.indexOf(value) === index)
    : [];
  state.startBackendOptions = options;
  const cloudInfo = capabilities?.cloudComputer ?? capabilities?.cloud ?? capabilities?.cloudDocument ?? capabilities?.e2b;
  const explicitCloudUnavailable = cloudInfo && typeof cloudInfo === "object" && cloudInfo.available === false;
  state.cloudBackendAvailable = options.includes("e2b");
  state.cloudDocumentAvailable = state.cloudBackendAvailable
    && Boolean(cloudInfo && typeof cloudInfo === "object")
    && !explicitCloudUnavailable;
  state.cloudMaterialAvailable = state.cloudDocumentAvailable && cloudInfo?.materials === true;
  state.cloudBackendReason = typeof cloudInfo?.reason === "string" && cloudInfo.reason.trim()
    ? cloudInfo.reason.trim()
    : state.cloudBackendAvailable ? "" : "当前还没有配置云电脑，请先完成配置后再选择。";
  if (!dom.startBackendSetting || !dom.startBackend) return;
  dom.startBackendSetting.classList.toggle("hidden", options.length === 0);
  [...dom.startBackend.options].forEach((option) => {
    option.disabled = options.length > 0 && !options.includes(normalizeStartBackend(option.value));
  });
  const cloudOption = [...dom.startBackend.options].find((option) => normalizeStartBackend(option.value) === "e2b");
  if (cloudOption) {
    cloudOption.disabled = !state.cloudBackendAvailable;
    cloudOption.textContent = state.cloudBackendAvailable ? "云电脑" : "云电脑（未配置）";
  }
  const selectableOptions = options.filter((value) => value !== "e2b" || state.cloudBackendAvailable);
  const preferred = selectableOptions.includes(normalizeStartBackend(state.startBackend)) ? normalizeStartBackend(state.startBackend) : selectableOptions.includes("auto") ? "auto" : selectableOptions[0] || "auto";
  state.startBackend = preferred;
  dom.startBackend.value = preferred;
  dom.startBackend.disabled = state.startBackendLocked;
  if (dom.startBackendHelp) {
    dom.startBackendHelp.textContent = state.cloudBackendAvailable
      ? "自动选择最合适的入口；云电脑只在你明确选择时启用，不会替代网页或本机桌面。"
      : state.cloudBackendReason || "自动选择最合适的入口；本机操作会使用当前桌面截图。云电脑当前不可用。";
  }
  updateCloudTaskUi();
}

function lockStartBackend(locked) {
  state.startBackendLocked = locked === true;
  if (dom.startBackend) dom.startBackend.disabled = state.startBackendLocked;
  updateCloudTaskUi();
}

function updateCloudTaskUi() {
  if (!dom.cloudTaskOptions || !dom.startBackend) return;
  const selected = selectedStartBackend();
  const visible = selected === "e2b" && state.cloudBackendAvailable && !state.startBackendLocked && isInitialTaskInput();
  dom.cloudTaskOptions.classList.toggle("hidden", !visible);
  if (!visible) return;
  const documentRequested = dom.cloudDocument?.checked === true;
  state.cloudDocumentRequested = documentRequested;
  if (dom.cloudDocument) dom.cloudDocument.disabled = state.startBackendLocked || !state.cloudDocumentAvailable;
  const draftSelected = dom.taskScope?.value === "draft" || dom.taskScope?.value === "ask_before_commit";
  if (dom.cloudTaskStatus) {
    if (documentRequested && !state.cloudDocumentAvailable) {
      dom.cloudTaskStatus.textContent = "当前还不能生成可下载文档；云电脑普通任务仍可使用。";
      dom.cloudTaskStatus.dataset.tone = "error";
    } else if (documentRequested && !draftSelected) {
      dom.cloudTaskStatus.textContent = "请先选择“可编辑草稿”或“提交前问我”，才能生成文档。";
      dom.cloudTaskStatus.dataset.tone = "error";
    } else if (documentRequested) {
      dom.cloudTaskStatus.textContent = "已选择生成 Word 文档；任务完成后会在结果页显示准备状态。";
      dom.cloudTaskStatus.dataset.tone = "ready";
    } else {
      dom.cloudTaskStatus.textContent = state.cloudDocumentAvailable
        ? "云电脑可以做普通任务；需要文档时请单独勾选下面的选项。"
        : "云电脑可以做普通任务；当前还不能生成文档。";
      delete dom.cloudTaskStatus.dataset.tone;
    }
  }
  dom.cloudMaterialField?.classList.toggle("hidden", !documentRequested || !state.cloudMaterialAvailable);
}

function applyScopeCapability(scope, { updateSystem = false } = {}) {
  const maxEffect = scope?.maxEffect === "commit" || scope?.allowCommit === true
    ? "commit"
    : scope?.maxEffect === "draft" ? "draft" : "read";
  state.scopeMaxEffect = maxEffect;
  if (updateSystem) state.scopeSystemMaxEffect = maxEffect;
  if (!dom.taskScope) return;
  const rank = { read: 0, draft: 1, ask_before_commit: 2 };
  const maxRank = maxEffect === "commit" ? 2 : maxEffect === "draft" ? 1 : 0;
  [...dom.taskScope.options].forEach((option) => { option.disabled = rank[option.value] > maxRank; });
  if (rank[state.scopeMode] > maxRank) state.scopeMode = maxRank === 1 ? "draft" : "read";
  if (!state.scopeLocked) dom.taskScope.value = state.scopeMode;
}

function isInitialTaskInput() {
  // A /tasks/new reservation is still waiting for its first command even if
  // that command was rejected and the local pending gate has been released
  // for polling/retry. Keep the explicit scope on the next attempt.
  return state.taskId === "default" || state.pendingTask || state.taskId.startsWith("pending-");
}

// A clarification answer is valid only for the exact Host question and task
// generation currently rendered on this phone.  The Host still rechecks these
// facts; this helper merely keeps text and voice commands bound across a
// reconnect instead of silently turning an answer into a new requirement.
function currentQuestionCommandExtras() {
  const question = state.snapshot?.question;
  if (!question?.questionId) return {};
  return {
    questionId: question.questionId,
    revision: question.revision,
    controlGeneration: question.controlGeneration,
  };
}

function renderTaskScope(snapshot) {
  if (!dom.taskScope) return;
  const saved = snapshot?.scope;
  if (saved) {
    const mode = saved.mode === "draft" || saved.mode === "ask_before_commit" || saved.mode === "read"
      ? saved.mode
      : saved.maxEffect === "draft" ? "draft" : saved.maxEffect === "commit" || saved.allowCommit === true ? "ask_before_commit" : "read";
    state.scopeMode = mode;
    // The saved scope is this task's immutable selection, not the Host-wide
    // ceiling for the next task.  Do not let a read-only task poison the next
    // task's available choices.
    applyScopeCapability(saved, { updateSystem: false });
    state.scopeLocked = true;
    dom.taskScope.value = mode;
    dom.taskScope.disabled = true;
    setTextIfChanged(dom.taskScopeStatus, taskScopeStatus(mode));
    updateSettingsSummary();
    return;
  }
  const existingTask = snapshot && snapshot.taskId !== "default" && !state.pendingTask;
  if (existingTask) {
    state.scopeMode = "read";
    applyScopeCapability({ maxEffect: "read", allowCommit: false });
    state.scopeLocked = true;
    dom.taskScope.value = "read";
    dom.taskScope.disabled = true;
    setTextIfChanged(dom.taskScopeStatus, "电脑没有回报这项旧任务的权限范围，已安全降级为只查看；不会在手机端自行提权。");
    updateSettingsSummary();
    return;
  }
  state.scopeLocked = false;
  const availableMaxEffect = state.scopeSystemMaxEffect || state.scopeMaxEffect;
  applyScopeCapability({ maxEffect: availableMaxEffect, allowCommit: availableMaxEffect === "commit" });
  dom.taskScope.disabled = false;
  dom.taskScope.value = state.scopeMode;
  setTextIfChanged(dom.taskScopeStatus, taskScopeStatus(state.scopeMode));
  updateSettingsSummary();
}

function eventText(event) {
  const data = event.data || {};
  if (event.type === "control.requested") return data.kind === "resume" ? "正在恢复任务。" : "正在暂停电脑操作。";
  if (event.type === "control.applied") return data.kind === "resume"
    ? "任务已继续，电脑会播报新的进展。"
    : data.kind === "cancel"
      ? "任务已取消，电脑不会再继续操作。"
      : "任务已暂停，手机播报也停了。";
  if (event.type === "control.uncertain") return data.kind === "resume"
    ? "电脑还没确认继续，任务先保持暂停。"
    : data.kind === "cancel"
      ? "取消请求已发出，但电脑还没确认；手机播报已停止，恢复后先核实当前状态。"
      : "暂停请求已发出，但电脑还没确认；手机播报已停止，恢复后先核实当前状态。";
  if (event.type === "revision.changed") return data.approvalInvalidated === true
    ? "已按你最新的要求继续，之前的确认作废。"
    : "已按你最新的要求继续。";
  if (event.type === "decision.recorded") return data.kind === "approve" ? "已记录你的选择，电脑正在最后核对。" : "你拒绝了这次操作，没有发出去。";
  if (event.type === "playback.queued") return "准备读出确认内容。";
  if (event.type === "playback.started") return "正在读出确认内容。";
  if (event.type === "playback.ended") return "确认内容已经读完。";
  if (event.type === "playback.interrupted" || event.type === "playback.invalidated") return "刚才的确认没读完，不能直接使用。";
  if (event.type === "speech.onset") return "听到你开始说话了，播报已停。";
  if (event.type === "speech.final") return `已收到你的话：${String(data.text || "")}`;
  if (event.type === "agent.model.waiting") return event.data?.reminder === true ? "我还在处理，已完成的步骤会保留。" : "我还在处理，请稍等。";
  if (event.type === "agent.model.recovery") return event.data?.category === "model_network" ? "连接有点慢，我会接着做。" : "处理有点久，我会继续一次。";
  if (event.type === "result") return String(data.text || "任务结果已更新。");
  if (event.type === "connection.changed") return data.connection === "connected" ? "连接已恢复，正在同步。" : "连接状态发生变化。";
  if (event.type === "notice") return String(data.text || "");
  return "状态已更新。";
}

function approvalFieldsKey(approval) {
  return JSON.stringify({
    target: approval?.target ? publicApprovalTargetText(approval.target) : "",
    fields: (approval?.fields || []).map((field) => ({ label: field.label, value: field.value, changed: Boolean(field.changed) })),
    differences: (approval?.differences || []).map((difference) => ({ kind: difference.kind, label: difference.label, before: difference.before, after: difference.after })),
    consequences: (approval?.consequences || []).map((consequence) => ({ label: consequence.label, value: consequence.value, requiresSeparateDecision: Boolean(consequence.requiresSeparateDecision) })),
  });
}

const APPROVAL_IMAGE_LABEL = "请求确认时的画面";

function approvalImageKey(approval) {
  if (!approval?.screenImage?.available || !state.snapshot) return undefined;
  return [state.taskId, approval.approvalId, approval.revision ?? state.snapshot.revision, state.snapshot.controlGeneration].join(":");
}

function clearApprovalImage() {
  state.approvalImageKey = undefined;
  state.approvalImageLoadedKey = undefined;
  state.approvalImageFailedKey = undefined;
  state.approvalImageLoading = false;
  if (dom.approvalImageFigure) dom.approvalImageFigure.classList.add("hidden");
  if (dom.approvalImageButton) {
    dom.approvalImageButton.classList.remove("hidden");
    dom.approvalImageButton.setAttribute("aria-expanded", "false");
  }
  if (dom.approvalImage) {
    dom.approvalImage.removeAttribute("src");
    dom.approvalImage.classList.remove("hidden");
  }
  setTextIfChanged(dom.approvalImageLabel, APPROVAL_IMAGE_LABEL);
  setTextIfChanged(dom.approvalImageStatus, "");
}

function isCurrentApprovalImage(key) {
  return key !== undefined && key === state.approvalImageKey && approvalImageKey(state.snapshot?.approval) === key;
}

async function loadApprovalImage(approval, key) {
  if (!key || state.approvalImageLoading || state.approvalImageLoadedKey === key || state.approvalImageFailedKey === key) return;
  state.approvalImageLoading = true;
  if (dom.approvalImageFigure) dom.approvalImageFigure.classList.remove("hidden");
  if (dom.approvalImageButton) dom.approvalImageButton.classList.add("hidden");
  setTextIfChanged(dom.approvalImageLabel, APPROVAL_IMAGE_LABEL);
  setTextIfChanged(dom.approvalImageStatus, "正在加载请求确认时的画面……");
  try {
    const snapshot = state.snapshot;
    if (!snapshot || !isCurrentApprovalImage(key)) return;
    const query = new URLSearchParams({
      taskId: state.taskId,
      approvalId: approval.approvalId,
      revision: String(approval.revision ?? snapshot.revision),
      controlGeneration: String(snapshot.controlGeneration),
    });
    const payload = await requestJson(`/api/phone/approval-image?${query.toString()}`);
    if (!isCurrentApprovalImage(key)) return;
    const mediaType = payload?.mediaType;
    const dataBase64 = payload?.dataBase64;
    if (mediaType !== "image/jpeg" || typeof dataBase64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/u.test(dataBase64) || dataBase64.length === 0 || dataBase64.length > 2_000_000) throw new Error("invalid-approval-image");
    const source = `data:${mediaType};base64,${dataBase64}`;
    dom.approvalImage.onload = () => {
      if (!isCurrentApprovalImage(key)) return;
      state.approvalImageLoadedKey = key;
      state.approvalImageLoading = false;
      dom.approvalImageButton?.classList.remove("hidden");
      setTextIfChanged(dom.approvalImageStatus, APPROVAL_IMAGE_LABEL);
    };
    dom.approvalImage.onerror = () => {
      if (!isCurrentApprovalImage(key)) return;
      state.approvalImageFailedKey = key;
      state.approvalImageLoading = false;
      dom.approvalImageButton?.classList.add("hidden");
      setTextIfChanged(dom.approvalImageStatus, "截图暂时不可用；不影响确认按钮。");
      dom.approvalImage.removeAttribute("src");
    };
    dom.approvalImage.src = source;
    // Memory-test DOMs do not implement image loading; the successful source
    // is still held only by the current card and is cleared on any stale view.
    if (typeof dom.approvalImage.complete === "boolean" && dom.approvalImage.complete) dom.approvalImage.onload?.();
  } catch {
    if (isCurrentApprovalImage(key)) {
      state.approvalImageFailedKey = key;
      state.approvalImageLoading = false;
      dom.approvalImageButton?.classList.add("hidden");
      setTextIfChanged(dom.approvalImageStatus, "截图暂时不可用；不影响确认按钮。");
    }
  } finally {
    // Keep the key in-flight until the image element reports load/error. This
    // prevents an SSE snapshot repaint from starting a second private fetch
    // while the browser is still decoding the current data URL.
    if (state.approvalImageKey === key && (state.approvalImageLoadedKey === key || state.approvalImageFailedKey === key)) state.approvalImageLoading = false;
  }
}

function syncApprovalImage(approval) {
  if (approval && Number.isFinite(approval.expiresAt) && approval.expiresAt <= Date.now()) {
    clearApprovalImage();
    return;
  }
  const key = approvalImageKey(approval);
  if (!key) {
    clearApprovalImage();
    return;
  }
  if (state.approvalImageKey !== key) {
    clearApprovalImage();
    state.approvalImageKey = key;
    if (dom.approvalImageFigure) dom.approvalImageFigure.classList.remove("hidden");
  }
  void loadApprovalImage(approval, key);
}

function addTimeline(event) {
  if (!event || !Number.isSafeInteger(event.sequence)) return;
  if (dom.timeline.querySelector(`[data-sequence="${event.sequence}"]`)) return;
  const item = document.createElement("li");
  item.dataset.sequence = String(event.sequence);
  const time = document.createElement("span");
  time.className = "timeline-time";
  time.textContent = formatClock(event.at);
  item.append(time, document.createTextNode(eventText(event)));
  dom.timeline.prepend(item);
  while (dom.timeline.children.length > 12) dom.timeline.lastElementChild?.remove();
}

function renderApproval(approval) {
  if (!approval) {
    if (dom.phoneApp) dom.phoneApp.dataset.revising = "false";
    dom.approvalCard.classList.add("hidden");
    setTextIfChanged(dom.approvalAvailability, "");
    dom.approvalCard.removeAttribute("data-speech-complete");
    dom.playbackRow.removeAttribute("data-state");
    dom.playbackRow.classList.add("hidden");
    dom.stopPlaybackButton.disabled = true;
    state.approvalFieldsKey = undefined;
    clearApprovalImage();
    clearTimeout(state.approvalExpiryTimer);
    state.approvalExpiryTimer = undefined;
    return;
  }
  syncApprovalImage(approval);
  dom.approvalCard.classList.remove("hidden");
  dom.playbackRow.classList.toggle("hidden", !state.snapshot?.playback);
   setTextIfChanged(dom.approvalTitle, approval.title || "确认这一步");
   setTextIfChanged(dom.approvalConsequence, approval.consequence || "请核对这次操作的对象和后果。");
  const expired = Number.isFinite(approval.expiresAt) && approval.expiresAt <= Date.now();
  const buttonAvailable = approval.buttonAvailable === true && !expired;
  const voiceAvailable = VOICE_APPROVAL_EVIDENCE && approval.voiceAvailable === true && !expired;
  const decisionButtons = decisionButtonsDisabled({
    approval,
    controlPending: state.snapshot?.controlPending,
    decisionSubmitting: state.decisionSubmitting,
    pendingApprove: pendingCommandKind("approve"),
    pendingReject: pendingCommandKind("reject"),
  });
  const decisionPending = decisionButtons.pending;
  if (dom.approvalAvailability) {
    let availability = expired
      ? "这张确认单已过期，不能再批准；请等待电脑生成最新内容。"
      : buttonAvailable
        ? voiceAvailable
          ? "内容已准备好；请读完或重听，然后选择拒绝或批准。"
          : "内容已准备好；请读完或重听，然后选择拒绝或批准。"
        : "内容还不完整，暂时不能批准；请等待电脑补齐后再决定。";
    if (decisionPending) availability = "正在处理刚才的选择，暂时不能再点确认或拒绝；可以改口或等结果。";
    setTextIfChanged(dom.approvalAvailability, availability);
  }
  const nextFieldsKey = approvalFieldsKey(approval);
  if (state.approvalFieldsKey !== nextFieldsKey) {
    state.approvalFieldsKey = nextFieldsKey;
    dom.approvalFields.replaceChildren();
    if (approval.target) {
      const target = document.createElement("div");
      target.className = "approval-field";
      const label = document.createElement("dt"); label.textContent = "对象";
      const value = document.createElement("dd"); value.textContent = publicApprovalTargetText(approval.target);
      target.append(label, value);
      dom.approvalFields.append(target);
    }
    for (const field of approval.fields || []) {
      const row = document.createElement("div");
      row.className = "approval-field";
      row.dataset.changed = String(Boolean(field.changed));
      const label = document.createElement("dt"); label.textContent = field.label;
      const value = document.createElement("dd"); value.textContent = field.value;
      row.append(label, value);
      dom.approvalFields.append(row);
    }
    for (const difference of approval.differences || []) {
      if (difference.kind === "unchanged") continue;
      const row = document.createElement("div"); row.className = "approval-field"; row.dataset.changed = "true";
      const label = document.createElement("dt"); label.textContent = `变化 · ${difference.label}`;
      const value = document.createElement("dd"); value.textContent = `${difference.before || "无"} → ${difference.after || "无"}`;
      row.append(label, value); dom.approvalFields.append(row);
    }
    for (const consequence of approval.consequences || []) {
      const row = document.createElement("div"); row.className = "approval-field";
      const label = document.createElement("dt"); label.textContent = `后果 · ${consequence.label}`;
      const value = document.createElement("dd"); value.textContent = `${consequence.value}${consequence.requiresSeparateDecision ? "（需要另行确认）" : ""}`;
      row.append(label, value); dom.approvalFields.append(row);
    }
  }
  // Only the structured review target can identify a send operation. Field
  // labels such as "主题" or "正文" also occur in records and calendars.
  const isSendAction = String(approval.target?.kind || "").toLocaleLowerCase() === "mail-compose";
  dom.rejectButton.textContent = isSendAction ? "不发送" : "不执行";
  dom.approveButton.textContent = isSendAction ? "确认发送" : "确认执行";
  dom.rejectButton.setAttribute("aria-label", `${dom.rejectButton.textContent}当前确认单`);
  dom.approveButton.setAttribute("aria-label", `${dom.approveButton.textContent}当前确认单`);
  dom.approveButton.disabled = decisionButtons.approve;
  dom.rejectButton.disabled = decisionButtons.reject;
  dom.replayButton.disabled = state.snapshot?.connection !== "connected" || pendingCommandKind("replay");
  dom.stopPlaybackButton.disabled = !feedback.hasAudioOutput()
    || (state.snapshot?.playback?.state !== "started" && state.snapshot?.playback?.state !== "queued");
  if (!state.snapshot?.playback) setTextIfChanged(dom.playbackText, "正在准备朗读……");
  clearTimeout(state.approvalExpiryTimer);
  if (!expired && Number.isFinite(approval.expiresAt)) {
    state.approvalExpiryTimer = window.setTimeout(() => {
      if (state.snapshot?.approval?.approvalId === approval.approvalId) {
        clearApprovalImage();
        feedbackPresenter.invalidateCurrentPlayback("approval_expired");
        renderApproval(state.snapshot.approval);
        feedbackPresenter.enqueue({ id: `approval-expired:${approval.approvalId}`, text: "确认单已过期，不能批准。", taskId: state.taskId, revision: state.snapshot.revision, kind: "control", interrupt: true });
      }
    }, Math.max(0, approval.expiresAt - Date.now()) + 10);
  }
}

function updateApprovalPlaybackStatus(approval, playback) {
  if (!approval) return;
  const complete = approval.speechComplete === true;
  dom.approvalCard.dataset.speechComplete = String(complete);
  if (complete) {
    dom.playbackRow.removeAttribute("data-state");
    return;
  }
  if (state.feedbackMode === "screen-reader") {
    dom.playbackRow.dataset.state = "screen-reader";
    setTextIfChanged(dom.playbackText, "确认内容已交给读屏；请读完页面内容后使用拒绝或确认按钮。");
    return;
  }
  dom.playbackRow.dataset.state = "incomplete";
  if (playback?.state === "ended") {
    setTextIfChanged(dom.playbackText, "刚才已经播放过，但确认内容没有读完整。请重听或直接看上面的内容，再决定。");
  } else if (playback?.state === "started") {
    setTextIfChanged(dom.playbackText, "正在朗读；请听完或重听。");
  } else {
    setTextIfChanged(dom.playbackText, "确认内容还没完整读出来。请重听或直接看上面的确认单。");
  }
}

function renderSnapshot(snapshot) {
  if (staleSnapshotForCurrentTask(snapshot)) return;
  snapshot = guardTerminalSnapshot(snapshot);
  if (!snapshot) return;
  const priorSnapshot = state.snapshot;
  const priorApprovalId = state.snapshot?.approval?.approvalId;
  state.snapshot = snapshot;
  if (state.voiceConfirmation && (snapshot.approval || !voiceConfirmationContextMatches(state.voiceConfirmation))) {
    cancelVoiceTranscriptConfirmation("任务状态已变化，旧的待开始委托未发送。", { notice: false });
  }
  if (dom.taskTitle) dom.taskTitle.textContent = taskHeadingText(snapshot);
  const view = snapshot.approval ? "approval" : snapshot.result ? "result" : "task";
  if (dom.phoneApp) dom.phoneApp.dataset.taskState = snapshot.status || "idle";
  if (view === "approval" && priorApprovalId !== snapshot.approval?.approvalId) {
    if (dom.phoneApp) dom.phoneApp.dataset.revising = "false";
    if (dom.textEntry) dom.textEntry.open = false;
  }
  applyPhoneView(view);
  if (priorSnapshot?.playback?.playbackId && priorSnapshot.playback.playbackId !== snapshot.playback?.playbackId) {
    feedback.cancelByPrefix(`playback:${priorSnapshot.playback.playbackId}`, { drain: false });
  }
  feedback.invalidate({
    taskId: snapshot.taskId,
    revision: snapshot.revision,
    keepIds: snapshot.playback?.playbackId ? [`playback:${snapshot.playback.playbackId}`] : [],
  });
  if (snapshot.connection === "offline") setConnection("offline", "等待重新连接");
  else if (snapshot.connection === "reconnecting") setConnection("reconnecting", "暂停还没确认");
  else if (snapshot.connection === "connected") setConnection("connected", "已连接");
  setTaskStatus(statusText(snapshot));
  renderRecap(snapshot);
  void updateResultHandoff(snapshot).catch(() => undefined);
  void updateCloudDelivery(snapshot).catch(() => undefined);
  void updateSavedMethods(snapshot).catch(() => undefined);
  try { feedbackPresenter.enqueueSnapshot(snapshot); } catch { state.lastFeedbackKey = undefined; }
  renderTaskScope(snapshot);
  updateCloudTaskUi();
  if (canStartReadOnlyTask(snapshot)) {
    state.scopeMode = "read";
    state.scopeLocked = true;
    if (dom.taskScope) {
      dom.taskScope.value = "read";
      dom.taskScope.disabled = true;
    }
    setTextIfChanged(dom.taskScopeStatus, "上一项写入仍在核验；新任务只允许独立只读查询，不会自动重发旧操作。");
    updateSettingsSummary();
  }
  const canResume = snapshot.connection === "connected"
    && snapshot.status === "paused"
    && (!snapshot.controlPending || unknownPendingCommand("resume") !== undefined);
  dom.resumeButton.classList.toggle("hidden", !canResume);
  dom.resumeButton.disabled = !canResume;
  const unknownPause = unknownPendingCommand("urgent_stop");
  const pauseBusy = pendingCommandKind("urgent_stop")
    || (snapshot.controlPending === true && !unknownPause);
  // Ending the task is the escape hatch when a pause request is still in
  // flight.  Only a cancel already in flight (or a durable cancel pending
  // receipt) disables the button; an earlier pause must not strand the user.
  const unknownCancel = unknownPendingCommand("cancel");
  const cancelBusy = pendingCommandKind("cancel")
    || (snapshot.controlPending === true && state.lastControlReceipt?.kind === "cancel" && !unknownCancel);
  const canPause = snapshot.taskId !== "default"
    && snapshot.connection === "connected"
    && !terminalStatus(snapshot.status)
    && snapshot.status !== "paused"
    && !pauseBusy;
  dom.stopButton.disabled = !canPause;
  dom.stopButton.setAttribute("aria-busy", String(pauseBusy));
  const canCancel = snapshot.taskId !== "default"
    && snapshot.connection === "connected"
    && !terminalStatus(snapshot.status);
  dom.cancelButton.classList.toggle("hidden", !canCancel);
  dom.cancelButton.disabled = !canCancel || cancelBusy;
  dom.cancelButton.setAttribute("aria-busy", String(cancelBusy));
  const canStartNext = canStartAnotherTask(snapshot);
  dom.newTaskButton.disabled = !canStartNext;
  dom.nextTaskButton.disabled = !canStartNext;
  const readOnlyEscape = canStartReadOnlyTask(snapshot);
  const nextTaskLabel = readOnlyEscape ? "继续查询（只读）" : "开始下一项任务";
  dom.newTaskButton.setAttribute("aria-label", nextTaskLabel);
  dom.newTaskButton.setAttribute("title", nextTaskLabel);
  dom.newTaskButton.classList.toggle("has-label", readOnlyEscape);
  if (dom.newTaskButtonLabel) dom.newTaskButtonLabel.textContent = nextTaskLabel;
  dom.nextTaskButton.textContent = nextTaskLabel;
  dom.sendTaskButton.disabled = state.taskStarting || state.sending;
  syncVoiceButtonInteractivity();
  // Polls from the previous utterance must not paint over live ASR text.
  const recording = state.voiceActive || state.voiceFinishing || state.voiceWanted;
  if (snapshot.transcript?.text && !recording && !state.voiceConfirmation) {
    dom.transcriptBox.classList.remove("hidden");
    dom.transcriptText.textContent = snapshot.transcript.text;
  } else if (snapshot.status === "paused" && !recording && priorSnapshot?.status !== "paused") {
    dom.transcriptBox.classList.add("hidden");
    dom.transcriptText.textContent = "";
  }
  renderApproval(snapshot.approval);
  applyPhoneView(view);
  if (snapshot.approval && snapshot.approval.approvalId !== priorApprovalId
    && (document.activeElement === document.body || state.sending || !dom.taskInput.value.trim())) focusApprovalCard();
  if (snapshot.result) {
    dom.resultCard.classList.remove("hidden");
    dom.resultReplayButton.disabled = snapshot.connection !== "connected";
    const source = publicSourceUrl(snapshot.result.sourceUrl);
    dom.resultText.textContent = resultAnnouncementText(snapshot);
    if (source) {
      dom.resultSource.classList.remove("hidden");
      setTextIfChanged(dom.resultSourceLinkText || dom.resultSourceLink, source);
      dom.resultSourceLink.href = source;
    } else {
      dom.resultSource.classList.add("hidden");
      setTextIfChanged(dom.resultSourceLinkText || dom.resultSourceLink, "");
      dom.resultSourceLink.removeAttribute("href");
    }
  } else {
    dom.resultCard.classList.add("hidden");
    dom.resultReplayButton.disabled = true;
    dom.resultSource.classList.add("hidden");
    setTextIfChanged(dom.resultSourceLinkText || dom.resultSourceLink, "");
    dom.resultSourceLink.removeAttribute("href");
  }
  if (snapshot.playback) {
    dom.playbackRow.classList.remove("hidden");
    state.lastPlaybackId = snapshot.playback.playbackId;
    const incompleteApproval = snapshot.approval && snapshot.approval.speechComplete !== true;
    if (!incompleteApproval) {
      setTextIfChanged(dom.playbackText, snapshot.playback.state === "ended" ? "确认内容已经读完。" : snapshot.playback.state === "started" ? "正在朗读……" : snapshot.playback.state === "invalidated" || snapshot.playback.state === "stopped" ? "朗读已停止。" : "准备朗读……");
    }
    if (snapshot.playback.state === "queued" && state.lastPlaybackAnnouncedId !== snapshot.playback.playbackId) void playPlayback(snapshot.playback);
    if (snapshot.playback.state === "stopped" || snapshot.playback.state === "invalidated") {
      feedback.cancelByPrefix(`playback:${snapshot.playback.playbackId}`, { drain: false });
    }
  }
  updateApprovalPlaybackStatus(snapshot.approval, snapshot.playback);
  dom.syncText.textContent = `已同步 ${formatClock(Date.now())}`;
}

function applyPayload(payload) {
  if (payload?.snapshot?.taskId && payload.snapshot.taskId !== state.taskId) {
    const materializingInitialTask = state.taskId === "default" || state.pendingTask;
    resetVoiceForTaskSwitch();
    if (!materializingInitialTask) {
      state.cloudDocumentRequested = false;
      state.cloudDocumentTaskId = undefined;
      clearCloudMaterial();
    }
    state.taskId = payload.snapshot.taskId;
    if (materializingInitialTask && state.cloudDocumentRequested === true) {
      // The first command is sent against the temporary `default` slot. Bind
      // the document handoff to the Host-issued canonical task id before any
      // metadata request, including a reconnect that only returns this snapshot.
      state.cloudDocumentTaskId = payload.snapshot.taskId;
    }
    state.pendingTask = false;
    sessionStorage.setItem(TASK_KEY, state.taskId);
  }
  if (payload?.snapshot) renderSnapshot(payload.snapshot);
  for (const event of payload?.events || []) {
    if (event.sequence <= state.lastSequence) continue;
    state.lastSequence = Math.max(state.lastSequence, event.sequence);
    addTimeline(event);
    feedbackPresenter.enqueueEvent(event);
    if (event.type === "playback.queued") void playPlayback({ playbackId: event.data?.playbackId, text: event.data?.text, state: "queued" });
    if (event.type === "notice" && event.data?.text && event.data?.observationNote !== true) setTaskStatus(String(event.data.text));
  }
  if (payload?.snapshot?.eventSequence) state.lastSequence = Math.max(state.lastSequence, payload.snapshot.eventSequence);
}

function resetVoiceForTaskSwitch() {
  if (state.voiceConfirmation) cancelVoiceTranscriptConfirmation("任务已变化，未发送旧的待开始委托。", { notice: false });
  state.voiceFinalEpoch += 1;
  state.voiceFinalQueue = [];
  state.voiceFinalSeen.clear();
  if (state.voiceMode === "server" && state.voiceSessionId) void cancelServerVoice();
  else if (state.voiceWanted || state.voiceActive || state.recognition) stopRecognition();
  else clearVoiceOnset();
  dom.transcriptBox?.classList?.add?.("hidden");
  if (dom.transcriptText) dom.transcriptText.textContent = "";
}

async function markPlayback(action, playbackId) {
  if (!state.session || !playbackId) return;
  const sessionGeneration = state.sessionGeneration;
  const taskId = state.taskId;
  try {
    const payload = await requestJson("/api/phone/playback", { method: "POST", mutating: true, body: JSON.stringify({ taskId: state.taskId, action, playbackId }) });
    if (!isCurrentSessionGeneration(sessionGeneration) || state.taskId !== taskId || state.pendingTask) return;
    applyPayload(payload);
  } catch (error) {
    if (action === "ended") setTextIfChanged(dom.playbackText, "播放回执未确认，请改用重听或按钮。");
  }
}

async function playPlayback(playback) {
  if (!playback?.playbackId || state.lastPlaybackAnnouncedId === playback.playbackId) return;
  state.lastPlaybackAnnouncedId = playback.playbackId;
  state.lastPlaybackId = playback.playbackId;
  setTextIfChanged(dom.playbackText, "正在准备朗读……");
  feedback.playPlayback({
    playbackId: playback.playbackId,
    text: String(playback.text || ""),
    taskId: state.taskId,
    revision: Number.isSafeInteger(playback.revision) ? playback.revision : state.snapshot?.revision,
    onStarted: () => {
      setTextIfChanged(dom.playbackText, "正在朗读……你仍然可以开口。");
      dom.stopPlaybackButton.disabled = false;
      void markPlayback("started", playback.playbackId);
    },
    onEnded: () => {
      setTextIfChanged(dom.playbackText, "确认内容已经读完。");
      dom.stopPlaybackButton.disabled = true;
      void markPlayback("ended", playback.playbackId);
    },
    onInterrupted: ({ reason }) => {
      setTextIfChanged(dom.playbackText, reason === "preempted"
        ? "播报已让出给更重要的提示。"
        : reason === "speech_error"
          ? "手机朗读失败；请看确认内容、重听或使用按钮。"
          : "已在手机停止播报；电脑暂停回执另行显示。");
      dom.stopPlaybackButton.disabled = true;
      void markPlayback("interrupted", playback.playbackId);
    },
    onUnavailable: ({ reason }) => {
      dom.stopPlaybackButton.disabled = true;
      setTextIfChanged(dom.playbackText, reason === "silent_mode"
        ? "安静模式未播放；请看确认内容后使用按钮。"
        : reason === "screen_reader_mode"
          ? "已交给读屏；请看确认内容后使用按钮。"
          : reason === "speech_start_timeout"
            ? "浏览器没有开始朗读；请重听或看确认内容后使用按钮。"
            : reason === "speech_synthesis_error"
              ? "浏览器朗读失败；请重听或看确认内容后使用按钮。"
              : "浏览器不支持自动朗读，请用读屏看确认内容后使用按钮。");
      if (["speech_start_timeout", "speech_synthesis_error", "speech_synthesis_unavailable"].includes(reason)) {
        void markPlayback("interrupted", playback.playbackId);
      }
    },
  });
}

function stopLocalPlayback() {
  const stopped = feedbackPresenter.invalidateCurrentPlayback("local_stop");
  if (stopped) setTextIfChanged(dom.playbackText, "已在手机停止播报；电脑任务是否暂停要看下方回执。");
  state.voiceMetrics.playbackStoppedAt = performance.now();
  if (state.voiceMetrics.onsetAt !== undefined) state.voiceMetrics.onsetToPlaybackStopMs = state.voiceMetrics.playbackStoppedAt - state.voiceMetrics.onsetAt;
  publishVoiceMetrics();
  return stopped;
}

async function sendCommand(kind, extras = {}) {
  if (!state.session) { showNotice("手机还没有完成配对，请先打开电脑生成的配对链接。"); return undefined; }
  if ((kind === "text" || kind === "speech_final") && state.taskId === "default" && unknownInitialTaskCommand()) {
    showNotice("上一条新任务命令的回执还没有确认；正在查询同一条命令，不会重复创建任务。", "warning");
    void pollState();
    return undefined;
  }
  const sessionGeneration = state.sessionGeneration;
  const durable = !["speech_partial"].includes(kind);
  const commandKey = durable ? commandKeyFor(state.taskId, kind, extras) : undefined;
  const prior = commandKey === undefined ? undefined : state.pendingCommands.get(commandKey);
  if (prior) {
    showNotice("上一条操作的回执还没有确认；手机会继续查询同一编号，不会重复提交。", "warning");
    return undefined;
  }
  const command = { commandId: crypto.randomUUID(), taskId: state.taskId, kind, ...extras };
  const initialTaskCommand = (kind === "text" || kind === "speech_final")
    && (command.taskId === "default" || state.pendingTask);
  const controlCommand = kind === "pause" || kind === "urgent_stop" || kind === "speech_onset";
  const commandAt = controlCommand ? performance.now() : undefined;
  if (commandAt !== undefined) {
    state.voiceMetrics.pauseCommandAt = commandAt;
    state.voiceMetrics.pauseResponseAt = undefined;
    state.voiceMetrics.pauseResponseLatencyMs = undefined;
    state.voiceMetrics.pauseReceiptStatus = undefined;
    state.voiceMetrics.pauseReceiptAt = undefined;
    state.voiceMetrics.pauseAckLatencyMs = undefined;
    publishVoiceMetrics();
  }
  if (commandKey !== undefined) {
    state.pendingCommands.set(commandKey, { commandId: command.commandId, taskId: state.taskId, command, inFlight: true });
    updatePendingAccessibility();
  }
  try {
    const payload = await requestJson("/api/phone/commands", { method: "POST", mutating: true, body: JSON.stringify(command) });
    if (!isCurrentSessionGeneration(sessionGeneration)) {
      settlePendingCommand(commandKey);
      return undefined;
    }
    if (commandKey !== undefined) {
      if (payload?.receipt?.status === "outcome_unknown") markUnknownPendingCommand(commandKey);
      else {
        state.pendingCommands.delete(commandKey);
        updatePendingAccessibility();
      }
    }
    state.reconnectFailures = 0;
    setConnection("connected", "已连接");
    if (initialTaskCommand) state.taskStartFailureNotice = undefined;
    if (!canApplyTaskPayload(command, payload)) return undefined;
    applyPayload(payload);
    if (["pause", "urgent_stop", "speech_onset", "cancel", "resume"].includes(kind)) {
      feedbackPresenter.showControlReceipt(kind, payload?.receipt?.status, payload?.receipt?.message);
    }
    if (commandAt !== undefined && payload?.receipt?.status) {
      const responseAt = performance.now();
      state.voiceMetrics.pauseResponseAt = responseAt;
      state.voiceMetrics.pauseResponseLatencyMs = responseAt - commandAt;
      state.voiceMetrics.pauseReceiptStatus = payload.receipt.status;
      if (payload.receipt.status === "accepted" || payload.receipt.status === "applied") {
      const receiptAt = performance.now();
      state.voiceMetrics.pauseReceiptAt = receiptAt;
      state.voiceMetrics.pauseAckLatencyMs = receiptAt - commandAt;
      }
      publishVoiceMetrics();
    }
    return payload;
  } catch (error) {
    if (!isCurrentSessionGeneration(sessionGeneration)) {
      settlePendingCommand(commandKey);
      return undefined;
    }
    if (state.taskId !== command.taskId) {
      if (commandKey !== undefined) {
        state.pendingCommands.delete(commandKey);
        updatePendingAccessibility();
      }
      return undefined;
    }
    if (initialTaskCommand) {
      // The local draft must not suppress state polling after a rejected first
      // command.  A 5xx still leaves the command in the receipt outbox, while
      // a 4xx/409 means no new task was materialized; both need the page to
      // leave the artificial pending-task state so the user can see/retry.
      state.pendingTask = false;
    }
    if (commandAt !== undefined) {
      const responseAt = performance.now();
      state.voiceMetrics.pauseResponseAt = responseAt;
      state.voiceMetrics.pauseResponseLatencyMs = responseAt - commandAt;
      state.voiceMetrics.pauseReceiptStatus = error.status === 503 ? "outcome_unknown" : `http_${String(error.status || 0)}`;
      publishVoiceMetrics();
    }
    if (["pause", "urgent_stop", "speech_onset", "cancel", "resume"].includes(kind)) {
      feedbackPresenter.showControlReceipt(kind, error.status === 503 ? "outcome_unknown" : `http_${String(error.status || 0)}`, error.message);
    }
    if (commandKey !== undefined && error.status === 503) {
      markUnknownPendingCommand(commandKey);
    } else if (commandKey !== undefined && [400, 401, 404, 409].includes(error.status)) {
      state.pendingCommands.delete(commandKey);
      updatePendingAccessibility();
    } else {
      // Keep an unknown receipt for later audit/query, but it is no longer the
      // POST request that must block a task switch.  The server remains the
      // authority for whether a new task may actually be created.
      settlePendingCommand(commandKey);
    }
    if (error.status === 0 || error.status >= 500) handleNetworkError(error);
    else if (error.status !== 401) setConnection("connected", "已连接");
    if (kind === "text" || kind === "speech_final") {
      const unknown = error.status === 0 || error.status >= 500;
      const notice = unknown
        ? "委托回执尚未确认；连接恢复后会先核实，不会自动重发。"
        : `这项委托没有开始：${error.message || "电脑没有接受这项委托。"}`;
      if (initialTaskCommand) state.taskStartFailureNotice = notice;
      setTaskStatus(notice);
      if (kind === "speech_final") setVoiceStatus(unknown
        ? "语音委托回执尚未确认；恢复后先核实，手机不会自动重发。"
        : "电脑没有确认这项语音委托；本次没有自动重发。", "error");
    }
    if (commandKey !== undefined && ![400, 401, 404, 409].includes(error.status)) {
      showNotice("命令收据尚未确认。连接恢复后会先查询同一编号，不会自动重发批准或提交。", "warning");
    } else if (error.status !== 401) {
      showNotice(error.message || "手机端操作没有完成，请稍后查看状态。", "warning");
    }
    if (error.status === 401) await enterPairing("手机授权已失效，请重新配对。");
    return undefined;
  }
}

function pendingCommandKind(kind) {
  return [...state.pendingCommands.values()].some((pending) => pending.inFlight === true && pending.command?.kind === kind);
}

function commandKeyFor(taskId, kind, extras) {
  const stable = {};
  for (const key of ["approvalId", "questionId", "revision", "controlGeneration", "playbackId", "utteranceId", "text", "scope", "startBackend"]) {
    if (extras[key] !== undefined) stable[key] = extras[key];
  }
  return JSON.stringify({ taskId, kind, ...stable });
}

async function syncPendingReceipts(sessionGeneration = state.sessionGeneration) {
  if (!state.session || state.pendingCommands.size === 0) return;
  for (const [key, pending] of [...state.pendingCommands]) {
    if (!isCurrentSessionGeneration(sessionGeneration)) return;
    if (state.taskId !== pending.taskId) {
      state.pendingCommands.delete(key);
      updatePendingAccessibility();
      continue;
    }
    // Do not race the original POST.  A receipt lookup is only for a command
    // whose POST already ended without a confirmed outcome.
    if (pending.inFlight === true) continue;
    try {
      const payload = await requestJson(`/api/phone/commands/${encodeURIComponent(pending.commandId)}?taskId=${encodeURIComponent(pending.taskId)}`);
      if (!isCurrentSessionGeneration(sessionGeneration)) return;
      if (state.pendingCommands.get(key)?.commandId !== pending.commandId) continue;
      if (payload?.receipt?.status === "outcome_unknown") markUnknownPendingCommand(key);
      else {
        state.pendingCommands.delete(key);
        updatePendingAccessibility();
      }
      if (!canApplyTaskPayload(pending.command, payload)) continue;
      applyPayload(payload);
    } catch (error) {
      if (!isCurrentSessionGeneration(sessionGeneration)) return;
      if (error.status === 401) { await enterPairing("手机授权已失效，请重新配对。"); return; }
      // 404 means the Host has not retained a receipt for this command. Keep
      // the same id in the outbox; a reconnect never silently creates a new
      // approval or replays a protected action.
    }
  }
}

function applyVoiceSnapshot(payload) {
  if (!payload) return;
  state.voiceEventCursor = Math.max(state.voiceEventCursor, Number(payload.eventCursor) || 0);
  for (const envelope of payload.events || []) {
    const event = envelope?.event;
    if (!event) continue;
    if (event.type === "transcript_updated" && event.segment?.text) {
      dom.transcriptBox.classList.remove("hidden");
      dom.transcriptText.textContent = String(event.segment.text);
      setVoiceStatus(event.segment.state === "final" ? "已收到完整转写，请检查内容。" : "正在转写……", "listening");
      if (event.segment.state === "final") {
        state.voiceMetrics.finalTranscriptAt = performance.now();
        publishVoiceMetrics();
      }
    }
  }
}

async function pollState() {
  if (!state.session || state.pendingTask) return;
  const sessionGeneration = state.sessionGeneration;
  const requestedTaskId = state.taskId;
  try {
    await syncPendingReceipts(sessionGeneration);
    if (!isCurrentSessionGeneration(sessionGeneration) || state.pendingTask || state.taskId !== requestedTaskId) return;
    const payload = await requestJson(`/api/phone/state?taskId=${encodeURIComponent(state.taskId)}&after=${state.lastSequence}`);
    if (!isCurrentSessionGeneration(sessionGeneration) || state.pendingTask || state.taskId !== requestedTaskId) return;
    if (payload?.snapshot?.taskId && payload.snapshot.taskId !== requestedTaskId) return;
    state.reconnectFailures = 0;
    setConnection("connected", "已连接");
    showNotice("");
    applyPayload(payload);
  } catch (error) {
    if (!isCurrentSessionGeneration(sessionGeneration) || state.pendingTask || state.taskId !== requestedTaskId) return;
    if (error.status === 404 && error.code === "TASK_NOT_FOUND") {
      state.reconnectFailures = 0;
      setConnection("connected", "已连接");
      if (state.taskStartFailureNotice) return;
      setTaskStatus("已连接，等待你的委托。");
      showNotice("");
      return;
    }
    state.reconnectFailures += 1;
    handleNetworkError(error);
    if (error.status === 401) await enterPairing("手机授权已失效，请重新配对。");
  }
}

function canApplyTaskPayload(command, payload) {
  if (!command || state.taskId !== command.taskId) return false;
  const responseTaskId = payload?.snapshot?.taskId;
  if (!responseTaskId || responseTaskId === command.taskId) return true;
  const createsCanonicalTask = command.kind === "text" || command.kind === "speech_final";
  if (!createsCanonicalTask) return false;
  // The first bootstrap often has no default snapshot at all (the default
  // slot is a command entry point, not a durable task).  Keep the current
  // task-id binding, but accept the canonical Host id for the three normal
  // transitions that can create a task: default, pending reservation, and a
  // terminal follow-up.
  return command.taskId === "default" || state.pendingTask || isTerminalSnapshot(state.snapshot);
}

function handleNetworkError(error) {
  const mode = error?.status === 0 || state.reconnectFailures > 0 ? "reconnecting" : "offline";
  setConnection(mode, mode === "reconnecting" ? "正在重连" : "连接异常");
  savedMethods?.clearSession?.("silent");
  dom.savedMethods?.classList.add("hidden");
  if (dom.savedMethods) dom.savedMethods.open = false;
  if (state.reconnectFailures >= 2) showNotice(error?.message || "连接中断。受保护操作已暂停，恢复后先同步状态。");
}

async function submitTask(event) {
  event.preventDefault();
  // The submit action is a real user gesture.  Unlocking here lets a later
  // approval/result playback start after the model round trip on browsers
  // that otherwise reject asynchronous speech synthesis.
  feedback.unlockAudio();
  if (state.sending || state.taskStarting) return;
  if (state.voiceConfirmation) cancelVoiceTranscriptConfirmation("已放弃待开始语音委托，改用文字输入。", { notice: false });
  const text = dom.taskInput.value.trim();
  if (!text) { dom.taskInput.focus(); return; }
  const initialTask = isInitialTaskInput();
  const cloudExtras = initialTask ? cloudInitialCommandExtras() : {};
  if (cloudExtras === undefined) return;
  const cloudDocumentSelected = initialTask && cloudExtras.cloudDocument === true;
  state.sending = true;
  dom.sendTaskButton.disabled = true;
  // A local new-task draft keeps the old terminal snapshot out of the
  // follow-up branch. Its first command must carry the newly selected scope;
  // only a direct follow-up on the still-terminal task is forced read-only.
  const terminalFollowup = isTerminalSnapshot() && !initialTask;
  // A terminal task is continued by PhoneApi itself.  Send the text to the
  // old task id without its old scope, approval, or question binding; Host
  // creates a fresh read-only follow-up and returns its new task id.  The
  // explicit “下一项任务” button remains the separate scoped-task path.
  const textPayload = await sendCommand("text", {
    text,
    ...(terminalFollowup ? {} : currentQuestionCommandExtras()),
    ...(terminalFollowup ? { startBackend: "auto" } : !initialTask ? {} : { scope: selectedTaskScope(), startBackend: selectedStartBackend(), ...cloudExtras }),
  });
  if (initialTask && textPayload) {
    if (cloudDocumentSelected) state.cloudDocumentTaskId = state.taskId;
    lockStartBackend(true);
    if (cloudDocumentSelected && state.snapshot?.result) void updateCloudDelivery(state.snapshot).catch(() => undefined);
  }
  state.sending = false;
  dom.sendTaskButton.disabled = false;
  if (state.snapshot?.approval) focusApprovalCard();
  else dom.taskInput.focus();
}

async function approve() {
  const approval = state.snapshot?.approval;
  if (!approval || state.decisionSubmitting || pendingCommandKind("approve") || pendingCommandKind("reject")) return;
  state.decisionSubmitting = "approve";
  renderApproval(approval);
  try {
    await sendCommand("approve", { approvalId: approval.approvalId, revision: approval.revision });
  } finally {
    state.decisionSubmitting = undefined;
    if (state.snapshot?.approval) renderApproval(state.snapshot.approval);
    focusAfterDecision();
  }
}

async function reject() {
  const approval = state.snapshot?.approval;
  if (!approval || state.decisionSubmitting || pendingCommandKind("approve") || pendingCommandKind("reject")) return;
  state.decisionSubmitting = "reject";
  renderApproval(approval);
  try {
    await sendCommand("reject", { approvalId: approval.approvalId, revision: approval.revision });
  } finally {
    state.decisionSubmitting = undefined;
    if (state.snapshot?.approval) renderApproval(state.snapshot.approval);
    focusAfterDecision();
  }
}

async function replay() {
  feedback.unlockAudio();
  await replayCurrentPublicContent();
}

async function replayCurrentPublicContent() {
  const applyPauseNotice = () => {
    const notice = replayPauseNotice(state.snapshot, state.lastControlReceipt);
    if (notice) setTaskStatus(notice);
  };
  const approval = state.snapshot?.approval;
  if (approval) {
    stopLocalPlayback();
    await sendCommand("replay", { approvalId: approval.approvalId, revision: approval.revision });
    return true;
  }
  stopLocalPlayback();
  if (feedbackPresenter.replayLatestPublic(state.taskId, state.snapshot?.revision)) {
    applyPauseNotice();
    return true;
  }
  setTaskStatus("当前没有可重听的进度或结果。");
  setVoiceStatus("当前没有可重听内容。", "idle");
  return false;
}

function stopPlaybackOnly() {
  if (stopLocalPlayback()) {
    setTaskStatus("手机已停止播报；电脑任务没有因此暂停。需要暂停电脑时，请使用“立即暂停”。");
    setVoiceStatus("只停止了手机播报；电脑仍按原状态运行。", "idle");
  }
}

function reviseFromApproval() {
  if (state.snapshot?.approval) {
    if (dom.phoneApp) dom.phoneApp.dataset.revising = "true";
    if (dom.textEntry) dom.textEntry.open = true;
    applyPhoneView("approval");
    setTaskStatus("请输入新的要求；发送后这张确认单会失效，电脑重新核对。");
    dom.taskInput.focus();
    dom.taskInput.scrollIntoView?.({ block: "center" });
  }
}

async function urgentStop() {
  if (pendingCommandKind("urgent_stop")) return;
  const unknown = unknownPendingCommand("urgent_stop");
  if (unknown) {
    // A retry is only created by this explicit button click.  Keep the first
    // command queryable until now; never resend it from polling or recovery.
    state.pendingCommands.delete(unknown.key);
    updatePendingAccessibility();
  }
  dom.stopButton.disabled = true;
  stopLocalPlayback();
  let payload;
  try {
    payload = await sendCommand("urgent_stop", { revision: state.snapshot?.revision, controlGeneration: state.snapshot?.controlGeneration });
    const paused = (payload?.receipt?.status === "accepted" || payload?.receipt?.status === "applied")
      && state.snapshot?.status === "paused"
      && state.snapshot?.controlPending !== true;
    setVoiceStatus(paused
      ? "任务已暂停；手机播报也停了。"
      : "手机播报已停止，但电脑还没确认暂停。", "error");
  } finally {
    // An outcome_unknown/error has no authoritative snapshot. Re-rendering
    // the old active snapshot here would erase the pending/connection notice;
    // the normal receipt/state poll owns the eventual authoritative repaint.
    if (payload && state.snapshot) renderSnapshot(state.snapshot);
    else dom.stopButton.disabled = false;
  }
}

async function resumeTask() {
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.status !== "paused" || snapshot.connection !== "connected") return;
  if (pendingCommandKind("resume")) return;
  const unknown = unknownPendingCommand("resume");
  if (unknown) {
    // A retry is an explicit user action. Keep the old command id for receipt
    // lookup until this point, then issue one fresh id; never auto-resend it.
    state.pendingCommands.delete(unknown.key);
    updatePendingAccessibility();
  }
  dom.resumeButton.disabled = true;
  try { await sendCommand("resume", { revision: snapshot.revision, controlGeneration: snapshot.controlGeneration }); }
  finally { dom.resumeButton.disabled = false; }
}

async function cancelTask() {
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.taskId === "default" || ["completed", "cancelled", "error"].includes(snapshot.status)) return;
  if (typeof window.confirm === "function" && !window.confirm("确定取消当前任务吗？这会撤销当前确认，电脑不会再继续操作。")) return;
  if (pendingCommandKind("cancel")) return;
  const unknown = unknownPendingCommand("cancel");
  if (unknown) {
    // Explicit user retry only; an outcome_unknown receipt is never replayed
    // automatically and remains auditable until this click.
    state.pendingCommands.delete(unknown.key);
    updatePendingAccessibility();
  }
  dom.cancelButton.disabled = true;
  let payload;
  try { payload = await sendCommand("cancel", { revision: snapshot.revision, controlGeneration: snapshot.controlGeneration }); }
  finally {
    // Keep the unknown/error receipt and any explicit offline banner visible
    // until a later command-receipt or state poll supplies the real outcome.
    if (payload && state.snapshot) renderSnapshot(state.snapshot);
    else dom.cancelButton.disabled = false;
  }
}

function setVoiceStatus(text, mode = "idle") {
  setTextIfChanged(dom.voiceStatus, text);
  if (dom.voiceStrip.dataset.state !== mode) dom.voiceStrip.dataset.state = mode;
  if (dom.voiceAction && dom.voiceAction.dataset.state !== mode) dom.voiceAction.dataset.state = mode;
  if (dom.phoneApp?.dataset.view === "result") dom.voiceStrip.classList.toggle("hidden", mode === "idle");
}

function setVoiceButtonLabel(text) {
  if (dom.micButtonLabel) dom.micButtonLabel.textContent = text;
  dom.micButton?.setAttribute("aria-label", text);
  if (dom.followupMicButtonLabel) dom.followupMicButtonLabel.textContent = text === "点按说话" ? "说话" : text;
  dom.followupMicButton?.setAttribute("aria-label", text === "点按说话" ? "说话：开始语音追问" : `说话：${text}`);
}

function setVoiceButtonPressed(pressed) {
  const value = String(Boolean(pressed));
  dom.micButton.setAttribute("aria-pressed", value);
  dom.followupMicButton?.setAttribute("aria-pressed", value);
}

function syncVoiceButtonInteractivity() {
  const disabled = state.taskStarting || state.voiceFinishing;
  const busy = String(Boolean(state.voiceFinishing));
  if (dom.micButton) {
    dom.micButton.disabled = disabled;
    dom.micButton.setAttribute("aria-busy", busy);
  }
  if (dom.followupMicButton) {
    dom.followupMicButton.disabled = disabled;
    dom.followupMicButton.setAttribute("aria-busy", busy);
  }
}

function beginServerVoiceFinishUi() {
  state.voiceFinishing = true;
  setVoiceButtonLabel("正在结束语音委托…");
  // Returning to the idle icon immediately is intentional: capture has
  // stopped, while the final upload/transcription is still being reconciled.
  setVoiceButtonPressed(false);
  syncVoiceButtonInteractivity();
  setVoiceStatus("正在结束语音委托，等待最终转写……", "listening");
}

function finishServerVoiceUi({ announceIdle = true } = {}) {
  state.voiceFinishing = false;
  setVoiceButtonLabel("点按说话");
  setVoiceButtonPressed(false);
  syncVoiceButtonInteractivity();
  if (announceIdle) setVoiceStatus("麦克风已关闭。你也可以直接输入文字。", "idle");
}

function updateVoiceDisclosure(capabilities) {
  if (!dom.voiceDisclosure) return;
  if (capabilities?.available) {
    const provider = String(capabilities.provider || "当前语音识别服务");
    dom.voiceDisclosure.textContent = `开启后，手机麦克风音频会发送到${provider}进行本次转写；不想发送音频时，可以直接输入文字。`;
    return;
  }
  dom.voiceDisclosure.textContent = "当前没有配置语音识别服务。若浏览器提供语音入口，音频会由浏览器的语音服务处理；不想发送音频时，可以直接输入文字。";
}

function confirmVoiceDestination() {
  if (state.voiceDisclosureAccepted) return true;
  const destination = state.voiceCapabilities?.available
    ? String(state.voiceCapabilities.provider || "当前语音识别服务")
    : "浏览器的语音识别服务";
  const message = `开启语音会把本次麦克风音频分包发送到${destination}，用于当前任务的转写；不想发送音频可以直接输入文字。是否开启？`;
  if (typeof window.confirm === "function" && !window.confirm(message)) {
    setVoiceStatus("未开启语音；文字入口仍可用。", "idle");
    return false;
  }
  state.voiceDisclosureAccepted = true;
  return true;
}

function speechApi() { return window.SpeechRecognition || window.webkitSpeechRecognition; }

function currentVoiceContext() {
  return {
    taskId: state.taskId,
    revision: state.snapshot?.revision,
    controlGeneration: state.snapshot?.controlGeneration,
  };
}

function voiceContextMatches(context) {
  if (!context) return true;
  if (context.taskId !== undefined && context.taskId !== state.taskId) return false;
  if (context.revision !== undefined && context.revision !== state.snapshot?.revision) return false;
  if (context.controlGeneration !== undefined && context.controlGeneration !== state.snapshot?.controlGeneration) return false;
  return true;
}

function voiceRecordMatches(record, onset) {
  if (record?.epoch !== undefined && record.epoch !== state.voiceFinalEpoch) return false;
  return voiceContextMatches(onset?.context || record?.context);
}

function reportStaleVoiceUtterance(sequence) {
  setVoiceStatus(`第${sequence}句语音对应的任务已经变化，未提交；请按当前状态重新说。`, "error");
  showNotice("这句语音开始后任务状态已经变化，未把它送到新的任务或确认单。请按当前状态重新说。", "warning");
}

function clearVoiceOnset(onset) {
  if (onset === undefined) {
    state.voiceFinalEpoch += 1;
    state.utteranceId = undefined;
    state.voiceOnset = undefined;
    state.voiceOnsetPromise = undefined;
    state.voiceOnsetQueue = [];
    return;
  }
  if (state.voiceOnset === onset) {
    state.utteranceId = undefined;
    state.voiceOnset = undefined;
    state.voiceOnsetPromise = undefined;
  }
  state.voiceOnsetQueue = state.voiceOnsetQueue.filter((item) => item !== onset);
}

function voiceOnsetConfirmed() {
  return state.voiceOnset?.accepted === true
    && state.voiceOnset.utteranceId === state.utteranceId;
}

function nextVoiceOnsetForFinal() {
  if (state.voiceOnset && !state.voiceOnset.finalQueued) return state.voiceOnset;
  return state.voiceOnsetQueue.find((onset) => !onset.finalQueued);
}

function voiceConfirmationContextMatches(confirmation) {
  if (!confirmation || state.voiceConfirmation !== confirmation) return false;
  if (confirmation.sessionGeneration !== state.sessionGeneration) return false;
  if (confirmation.context?.taskId !== state.taskId) return false;
  if (confirmation.context?.revision !== undefined && confirmation.context.revision !== state.snapshot?.revision) return false;
  if (confirmation.context?.controlGeneration !== undefined && confirmation.context.controlGeneration !== state.snapshot?.controlGeneration) return false;
  if (confirmation.scopeKey !== undefined && confirmation.scopeKey !== voiceScopeKey()) return false;
  return true;
}

function voiceScopeKey() {
  if (!isInitialTaskInput()) return "";
  const scope = selectedTaskScope();
  return JSON.stringify({ mode: scope.mode, allowCommit: scope.allowCommit });
}

function voiceFinalCommandExtras(onset) {
  const initial = onset?.initialTask === true || (!onset?.terminalFollowup && isInitialTaskInput());
  const terminalFollowup = onset?.terminalFollowup === true || (!initial && isTerminalSnapshot());
  const revisionOnly = onset?.revisionOnly === true;
  const approval = state.snapshot?.approval;
  const playback = state.snapshot?.playback;
  const cloudExtras = !revisionOnly && initial ? cloudInitialCommandExtras({ notify: false }) : {};
  if (cloudExtras === undefined) return undefined;
  return {
    ...(onset?.correction ? { revision: onset.context.revision, controlGeneration: onset.context.controlGeneration } : {}),
    ...(revisionOnly ? {} : currentQuestionCommandExtras()),
    ...(revisionOnly || !initial ? {} : { scope: selectedTaskScope(), startBackend: selectedStartBackend(), ...cloudExtras }),
    ...(terminalFollowup ? { startBackend: "auto" } : {}),
    ...(!revisionOnly && approval ? { approvalId: approval.approvalId, revision: approval.revision } : {}),
    ...(!revisionOnly && playback ? { playbackId: playback.playbackId } : {}),
  };
}

function setVoiceConfirmationUi(confirmation, status, mode = confirmation?.phase || "awaiting-confirmation") {
  if (!confirmation) {
    dom.voiceConfirmCard?.classList?.add?.("hidden");
    return;
  }
  dom.voiceConfirmCard?.classList?.remove?.("hidden");
  const visualState = mode === "reading" ? "playing" : mode === "listening" || mode === "submitting" ? "starting" : mode === "error" ? "error" : "ready";
  if (dom.voiceConfirmCard?.dataset) dom.voiceConfirmCard.dataset.state = visualState;
  setTextIfChanged(dom.voiceConfirmText, confirmation.draft.text);
  setTextIfChanged(dom.voiceConfirmStatus, status);
  const phaseLabel = mode === "listening" ? "正在听确认" : mode === "reading" ? "正在复述" : mode === "submitting" ? "正在开始" : "等待确认";
  setTextIfChanged(dom.voiceConfirmStateLabel, `${phaseLabel} · 本项权限：${voiceConfirmationScopeLabel(confirmation)}`);
  if (dom.voiceConfirmPlaybackStatus && mode !== "reading") setTextIfChanged(dom.voiceConfirmPlaybackStatus, mode === "listening" ? "复述已结束；可以说“确认”。" : "可以重听这段委托。")
  const busy = mode === "submitting";
  if (dom.voiceConfirmStartButton) dom.voiceConfirmStartButton.disabled = busy;
  if (dom.voiceConfirmRedoButton) dom.voiceConfirmRedoButton.disabled = busy;
  if (dom.voiceConfirmReplayButton) dom.voiceConfirmReplayButton.disabled = busy;
  if (dom.voiceConfirmCancelButton) dom.voiceConfirmCancelButton.disabled = busy;
}

function clearVoiceConfirmationTimers() {
  clearTimeout(state.voiceConfirmationTimer);
  clearTimeout(state.voiceConfirmationSilenceTimer);
  state.voiceConfirmationTimer = undefined;
  state.voiceConfirmationSilenceTimer = undefined;
}

async function stopVoiceConfirmationCapture() {
  clearTimeout(state.voiceConfirmationSilenceTimer);
  state.voiceConfirmationSilenceTimer = undefined;
  if (state.voiceCapturePurpose !== "confirmation") return;
  if (state.voiceMode === "server" && state.voiceSessionId) await cancelServerVoice();
  else if (state.voiceMode === "browser" || state.voiceMode === "browser-confirmation") stopRecognition();
  state.voiceCapturePurpose = "task";
}

function finishVoiceConfirmationWithMessage(message, { notice = false } = {}) {
  const confirmation = state.voiceConfirmation;
  if (!confirmation) return;
  clearVoiceConfirmationTimers();
  confirmation.phase = "cancelled";
  confirmation.readbackId = undefined;
  state.voiceConfirmationGeneration += 1;
  void stopVoiceConfirmationCapture();
  feedbackPresenter.cancelDelegation?.(confirmation.delegationId);
  state.voiceConfirmation = undefined;
  lockStartBackend(false);
  applyPhoneView(state.snapshot?.approval ? "approval" : state.snapshot?.result ? "result" : "task");
  setTextIfChanged(dom.voiceConfirmText, "");
  if (message) setVoiceStatus(message, "idle");
  if (notice) showNotice(message, "warning");
}

function cancelVoiceTranscriptConfirmation(message = "已取消这次语音委托，未发送委托内容。", options = {}) {
  finishVoiceConfirmationWithMessage(message, options);
}

async function cancelVoiceTranscriptConfirmationAndWait(message = "已取消这次语音委托，未发送委托内容。", options = {}) {
  const confirmation = state.voiceConfirmation;
  if (!confirmation) return;
  clearVoiceConfirmationTimers();
  confirmation.phase = "cancelled";
  confirmation.readbackId = undefined;
  state.voiceConfirmationGeneration += 1;
  feedbackPresenter.cancelDelegation?.(confirmation.delegationId);
  await stopVoiceConfirmationCapture();
  if (state.voiceConfirmation !== confirmation) return;
  state.voiceConfirmation = undefined;
  lockStartBackend(false);
  applyPhoneView(state.snapshot?.approval ? "approval" : state.snapshot?.result ? "result" : "task");
  setTextIfChanged(dom.voiceConfirmText, "");
  if (message) setVoiceStatus(message, "idle");
  if (options.notice) showNotice(message, "warning");
}

function confirmationBoundaryExpired(confirmation) {
  if (!voiceConfirmationContextMatches(confirmation)) return;
  confirmation.boundary?.timeout(Date.now());
  void stopVoiceConfirmationCapture();
  confirmation.phase = "awaiting_button";
  setVoiceConfirmationUi(confirmation, "自动听确认已超时；委托仍未发送。请点“确认开始”、重听或重新说。", "awaiting-confirmation");
  setVoiceStatus("确认等待已超时；原委托仍保留，未发送。", "error");
}

function onVoiceConfirmationOnset() {
  const confirmation = state.voiceConfirmation;
  if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase !== "listening") return;
  const result = confirmation.boundary?.onSpeechOnset(Date.now());
  if (result?.status === "listening") {
    confirmation.confirmationSpeechStarted = true;
    setVoiceConfirmationUi(confirmation, "我在听，请只说“确认”。", "listening");
  }
}

function handleVoiceConfirmationTranscript(text) {
  const confirmation = state.voiceConfirmation;
  if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase !== "listening") return;
  const result = confirmation.boundary?.onFinalTranscript(String(text || ""), { final: true, at: Date.now() });
  if (!result || result.status === "waiting") return;
  if (result.status === "confirmed") {
    void confirmVoiceTranscriptDraft({ fromVoice: true });
    return;
  }
  if (result.status === "timeout") {
    confirmationBoundaryExpired(confirmation);
    return;
  }
  // A noise segment, an empty ASR final, or a first phrase other than the
  // exact standalone “确认” rejects only that utterance.  The boundary has
  // returned to its armed phase; keep the same deadline and start a fresh
  // capture so a later real “确认” can still be heard without replaying the
  // delegation or weakening the phrase classifier.
  void restartVoiceConfirmationListening(confirmation);
}

async function restartVoiceConfirmationListening(confirmation) {
  if (!voiceConfirmationContextMatches(confirmation)) return false;
  const remaining = Number(confirmation.boundary?.remainingMs?.(Date.now()) ?? 0);
  if (!Number.isFinite(remaining) || remaining <= 0) {
    confirmationBoundaryExpired(confirmation);
    return false;
  }
  confirmation.restarting = true;
  confirmation.phase = "restarting";
  clearTimeout(state.voiceConfirmationTimer);
  state.voiceConfirmationTimer = undefined;
  state.voiceWanted = false;
  await stopVoiceConfirmationCapture();
  if (!voiceConfirmationContextMatches(confirmation) || confirmation.restarting !== true) return false;
  const started = beginVoiceConfirmationListening(confirmation);
  confirmation.restarting = false;
  if (started && voiceConfirmationContextMatches(confirmation)) {
    setVoiceConfirmationUi(confirmation, "没有听到单独的“确认”；正在重新听，请再说一次“确认”。", "listening");
    setVoiceStatus("没有听到单独的“确认”；正在重新听。", "listening");
  }
  return started;
}

function beginVoiceConfirmationListening(confirmation) {
  if (!voiceConfirmationContextMatches(confirmation)) return false;
  confirmation.phase = "listening";
  if (!confirmation.boundary) {
    confirmation.boundary = createConfirmationPhraseCapture({ playbackEndedAt: Date.now(), quietWindowMs: 450 });
  }
  const remaining = Number(confirmation.boundary.remainingMs?.(Date.now()) ?? 0);
  if (!Number.isFinite(remaining) || remaining <= 0) {
    confirmationBoundaryExpired(confirmation);
    return false;
  }
  clearTimeout(state.voiceConfirmationTimer);
  state.voiceConfirmationTimer = window.setTimeout(() => confirmationBoundaryExpired(confirmation), remaining + 20);
  setVoiceConfirmationUi(confirmation, "复述已结束；正在听你说“确认”。", "listening");
  state.voiceConfirmationSpeechStarted = false;
  if (state.voiceCapabilities?.available && navigator.mediaDevices?.getUserMedia) {
    state.voiceWanted = true;
    state.voiceCapturePurpose = "confirmation";
    void startServerVoice({ purpose: "confirmation" }).then((started) => {
      if (!started && voiceConfirmationContextMatches(confirmation)) {
        confirmation.phase = "awaiting_button";
        state.voiceCapturePurpose = "task";
        setVoiceConfirmationUi(confirmation, "浏览器或语音服务没有开启自动确认；请点“确认开始”，或重新说。", "awaiting-confirmation");
      }
    });
    return true;
  }
  state.voiceWanted = true;
  state.voiceCapturePurpose = "confirmation";
  if (startRecognition({ purpose: "confirmation" })) return true;
  state.voiceCapturePurpose = "task";
  state.voiceWanted = false;
  confirmation.phase = "awaiting_button";
  setVoiceConfirmationUi(confirmation, "当前浏览器不能自动听确认；请点“确认开始”，或改用文字。", "awaiting-confirmation");
  return false;
}

async function replayVoiceTranscriptDraft() {
  const confirmation = state.voiceConfirmation;
  if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase === "submitting" || confirmation.replayInFlight || confirmation.restarting) return;
  confirmation.replayInFlight = true;
  clearTimeout(state.voiceConfirmationTimer);
  confirmation.phase = "reading";
  // Explicitly replaying the delegation is a new readback window.  Noise or
  // a rejected phrase within one window reuses its boundary instead.
  confirmation.boundary = undefined;
  confirmation.readbackId = undefined;
  feedbackPresenter.cancelDelegation?.(confirmation.delegationId);
  setVoiceConfirmationUi(confirmation, "正在停止上一轮确认收音，然后复述委托。", "reading");
  await stopVoiceConfirmationCapture();
  if (!voiceConfirmationContextMatches(confirmation)) return;
  confirmation.replayInFlight = false;
  const id = `voice-confirmation:${confirmation.generation}`;
  confirmation.replayCount += 1;
  confirmation.readbackId = id;
  if (dom.voiceConfirmPlaybackStatus) setTextIfChanged(dom.voiceConfirmPlaybackStatus, "正在复述委托……");
  setVoiceConfirmationUi(confirmation, "请听清这段委托。复述结束后会自动听“确认”。", "reading");
  const playbackId = feedbackPresenter.playDelegation?.({
    delegationId: id,
    text: confirmation.draft.text,
    taskId: confirmation.context.taskId,
    revision: confirmation.context.revision,
    replay: confirmation.replayCount > 1,
    onStarted: () => {
      if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase !== "reading" || confirmation.readbackId !== id) return;
      if (dom.voiceConfirmPlaybackStatus) setTextIfChanged(dom.voiceConfirmPlaybackStatus, "正在复述委托……");
    },
    onEnded: () => {
      if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase !== "reading" || confirmation.readbackId !== id) return;
      if (dom.voiceConfirmPlaybackStatus) setTextIfChanged(dom.voiceConfirmPlaybackStatus, "复述结束，正在听“确认”。");
      beginVoiceConfirmationListening(confirmation);
    },
    onUnavailable: ({ reason }) => {
      if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase !== "reading" || confirmation.readbackId !== id) return;
      if (reason === "silent_mode" || reason === "screen_reader_mode") {
        confirmation.phase = "awaiting_button";
        if (dom.voiceConfirmPlaybackStatus) setTextIfChanged(dom.voiceConfirmPlaybackStatus, "当前不使用应用外放；请看文字或用按钮确认，避免读屏回声被当成确认。");
        setVoiceConfirmationUi(confirmation, "当前不使用应用外放；请点“确认开始”、重听或重新说。", "awaiting-confirmation");
        return;
      }
      if (dom.voiceConfirmPlaybackStatus) setTextIfChanged(dom.voiceConfirmPlaybackStatus, "浏览器未能自动朗读；请看文字或用按钮确认。");
      beginVoiceConfirmationListening(confirmation);
    },
    onInterrupted: () => {
      if (!voiceConfirmationContextMatches(confirmation) || confirmation.phase !== "reading" || confirmation.readbackId !== id) return;
      setVoiceConfirmationUi(confirmation, "复述没有完整结束。请点“重听”或使用按钮。", "awaiting-confirmation");
    },
  });
  if (!playbackId) {
    if (dom.voiceConfirmPlaybackStatus) setTextIfChanged(dom.voiceConfirmPlaybackStatus, "浏览器没有可用的朗读回调；请看文字或用按钮确认。");
    beginVoiceConfirmationListening(confirmation);
  }
}

function holdVoiceTranscriptForConfirmation(value, onset) {
  if (state.voiceConfirmation) return true;
  const commandExtras = voiceFinalCommandExtras(onset);
  if (commandExtras === undefined) {
    setVoiceStatus("云电脑任务的选择或参考材料还没有满足条件，未发送语音委托。", "error");
    showNotice("请先完成云电脑文档选择和权限提示，再重新说这项委托。", "warning");
    return false;
  }
  const confirmation = {
    generation: ++state.voiceConfirmationGeneration,
    delegationId: `voice-confirmation:${state.voiceConfirmationGeneration}`,
    sessionGeneration: state.sessionGeneration,
    context: currentVoiceContext(),
    scopeKey: onset?.initialTask === true || isInitialTaskInput() ? voiceScopeKey() : undefined,
    phase: "reading",
    replayCount: 0,
    readbackId: undefined,
    boundary: undefined,
    draft: { text: value, utteranceId: onset.utteranceId, commandExtras },
  };
  state.voiceConfirmation = confirmation;
  lockStartBackend(true);
  if (state.voiceMode === "browser" && state.recognition) stopRecognition();
  dom.transcriptBox?.classList?.remove?.("hidden");
  setTextIfChanged(dom.transcriptText, value);
  setVoiceConfirmationUi(confirmation, "已形成待开始委托，正在为你复述。", "reading");
  applyPhoneView(state.snapshot?.result ? "result" : "task");
  replayVoiceTranscriptDraft();
  return true;
}

async function confirmVoiceTranscriptDraft({ fromVoice = false } = {}) {
  const confirmation = state.voiceConfirmation;
  if (!voiceConfirmationContextMatches(confirmation)
    || confirmation.phase === "submitting"
    || confirmation.phase === "sent"
    || confirmation.replayInFlight
    || confirmation.restarting) return false;
  confirmation.actionInFlight = true;
  confirmation.phase = "submitting";
  setVoiceConfirmationUi(confirmation, fromVoice ? "已听到“确认”，正在开始这项委托。" : "正在开始这项委托。", "submitting");
  feedbackPresenter.cancelDelegation?.(confirmation.delegationId);
  await stopVoiceConfirmationCapture();
  if (!voiceConfirmationContextMatches(confirmation)) return false;
  clearTimeout(state.voiceConfirmationTimer);
  const { text, utteranceId, commandExtras } = confirmation.draft;
  if (!commandExtras) {
    finishVoiceConfirmationWithMessage("云电脑任务的选择或参考材料还没有满足条件，未发送委托。", { notice: true });
    return false;
  }
  const payload = await sendCommand("speech_final", { utteranceId, text, ...commandExtras });
  confirmation.phase = "sent";
  state.voiceConfirmation = undefined;
  if (payload && commandExtras.cloudDocument === true) state.cloudDocumentTaskId = state.taskId;
  lockStartBackend(true);
  if (payload && commandExtras.cloudDocument === true && state.snapshot?.result) void updateCloudDelivery(state.snapshot).catch(() => undefined);
  applyPhoneView(state.snapshot?.approval ? "approval" : state.snapshot?.result ? "result" : "task");
  if (payload) setVoiceStatus("已确认，委托开始执行。后续发送、付款或删除仍会单独询问。", "listening");
  else if (unknownPendingCommand("speech_final")) {
    setVoiceStatus("确认命令回执尚未确认；恢复后先核实，手机不会自动重发。", "error");
  } else {
    setVoiceStatus("电脑没有确认这项委托开始；本次没有自动重发。", "error");
  }
  return true;
}

function queueSpeechTranscript(text, onset = nextVoiceOnsetForFinal()) {
  const value = String(text ?? "").trim();
  if (!value) return;
  // Once a local delegation draft exists, late callbacks from the old
  // recognizer are never allowed to enter the normal task queue. The
  // confirmation listener has its own final-text handler.
  if (state.voiceConfirmation) return;
  if (onset) {
    const dedupeKey = `${onset.utteranceId}:${value}`;
    if (state.voiceFinalSeen.has(dedupeKey)) return;
    state.voiceFinalSeen.add(dedupeKey);
    if (state.voiceFinalSeen.size > 256) state.voiceFinalSeen.delete(state.voiceFinalSeen.values().next().value);
    if (onset.finalQueued) {
      setVoiceStatus("这句语音没有新的开始记录，未重复提交；请等当前语句处理完再说。", "error");
      return;
    }
    onset.finalQueued = true;
  }
  if (state.voiceConfirmationEnabled
    && onset
    && !state.voiceConfirmation
    && (onset.initialTask === true || onset.terminalFollowup === true || isInitialTaskInput() || isTerminalSnapshot())) {
    if (classifyConfirmationTranscript(value, { final: true }).status === "confirmed") {
      clearVoiceOnset(onset);
      setVoiceStatus("“确认”只用于核对已经复述的委托；请先说完整的委托内容。", "error");
      showNotice("这句只有“确认”，没有形成新的委托，也没有发送或批准任何操作。请重新说完整要求。", "warning");
      return;
    }
    holdVoiceTranscriptForConfirmation(value, onset);
    return;
  }
  state.voiceFinalQueue.push({
    sequence: ++state.voiceFinalSequence,
    text: value,
    onset,
    epoch: state.voiceFinalEpoch,
    context: onset?.context || currentVoiceContext(),
  });
  void drainVoiceFinalQueue();
}

async function drainVoiceFinalQueue() {
  if (state.voiceFinalDrainPromise) return state.voiceFinalDrainPromise;
  // The first server transcript can go to readback without entering this
  // queue. Never cache an already resolved empty drain: it would swallow the
  // next correction for the remainder of the phone session.
  if (!state.voiceFinalQueue.length) return;
  let drainPromise;
  drainPromise = (async () => {
    state.voiceFinalInFlight = true;
    try {
      while (state.voiceFinalQueue.length > 0) {
        const record = state.voiceFinalQueue.shift();
        if (!record) continue;
        try {
          await submitSpeechTranscript(record.text, record);
        } catch {
          setVoiceStatus("这句语音处理失败，未提交；请重新说或改用文字。", "error");
          showNotice("语音处理没有完成，未把这句内容送出。可以重新说，或改用文字输入。", "warning");
        }
      }
    } finally {
      state.voiceFinalInFlight = false;
      if (state.voiceFinalDrainPromise === drainPromise) state.voiceFinalDrainPromise = undefined;
    }
  })();
  state.voiceFinalDrainPromise = drainPromise;
  return drainPromise;
}

// A final transcript may update the visible transcript without becoming a
// voice decision. Never invent an utterance id after the microphone missed the
// onset event: the Host must have accepted this exact id first. Final results
// are serialized by their onset/sequence, rather than being dropped while a
// previous network receipt is pending.
async function submitSpeechTranscript(text, record = {}) {
  const value = String(text ?? "").trim();
  if (!value) return;
  const onset = record.onset;
  if (!voiceRecordMatches(record, onset)) {
    if (record?.epoch === state.voiceFinalEpoch) reportStaleVoiceUtterance(record.sequence || "");
    clearVoiceOnset(onset);
    return;
  }
  if (isLocalReplayCommand(value)) {
    if (onset) clearVoiceOnset(onset);
    await replayCurrentPublicContent();
    return;
  }
  const pendingOnset = onset?.promise || (state.voiceOnset === onset ? state.voiceOnsetPromise : undefined);
  if (pendingOnset) await pendingOnset;
  if (onset?.queued && !onset.accepted && !onset.deferred) {
    const accepted = await acceptQueuedVoiceOnset(onset);
    if (!accepted) {
      if (!voiceContextMatches(onset.context)) reportStaleVoiceUtterance(record.sequence || "");
      else {
        setVoiceStatus("没有确认下一句语音的开始，未提交；请重新说。", "error");
        showNotice("下一句语音没有得到开始回执，未提交到当前任务。请重新说。", "warning");
      }
      clearVoiceOnset(onset);
      return;
    }
  }
  if (onset?.deferred) {
    const accepted = await sendDeferredSpeechOnset(onset);
    if (!accepted) {
      setVoiceStatus("电脑没有确认改口开始，未提交新的要求。", "error");
      clearVoiceOnset(onset);
      return;
    }
  }
  if (!voiceRecordMatches(record, onset)) {
    if (record?.epoch === state.voiceFinalEpoch) reportStaleVoiceUtterance(record.sequence || "");
    clearVoiceOnset(onset);
    return;
  }
  if (onset?.revisionOnly && !onset.accepted) {
    setVoiceStatus("旧确认未能安全作废，未提交这次改口；请使用文字或按钮。", "error");
    showNotice("电脑没有确认旧确认已作废，本次语音没有提交新的要求。", "warning");
    clearVoiceOnset(onset);
    return;
  }
  if (onset && !onset.accepted) {
    if (state.snapshot?.approval) {
      setVoiceStatus("这次语音没有确认有效的开始记录，未提交批准。请重听后再说，或使用按钮。", "error");
      showNotice("没有有效的语音开始记录，本次内容不能批准当前确认单。请重听后再说，或用按钮决定。", "warning");
    } else {
      setVoiceStatus("没有确认本次说话开始，未提交这句语音；请重新说。", "error");
    }
    clearVoiceOnset(onset);
    return;
  }
  if (!onset && state.snapshot?.approval) {
    setVoiceStatus("这次语音没有确认有效的开始记录，未提交批准。请重听后再说，或使用按钮。", "error");
    showNotice("没有有效的语音开始记录，本次内容不能批准当前确认单。请重听后再说，或用按钮决定。", "warning");
    return;
  }
  const approval = state.snapshot?.approval;
  const playback = state.snapshot?.playback;
  const revisionOnly = onset?.revisionOnly === true;
  if (!revisionOnly && approval && !(VOICE_APPROVAL_EVIDENCE && approval.voiceAvailable === true)) {
    setVoiceStatus("当前确认单不接受语音批准；请用按钮决定，或用改口控件输入新要求。", "error");
    showNotice("当前部署没有经过语音批准端到端验收，转写不会批准这张确认单。请用批准/拒绝按钮，或点击“改口或补充要求”输入新的要求。", "warning");
    clearVoiceOnset(onset);
    return;
  }
  if (!onset) {
    setVoiceStatus("已转写，但没有确认语音开始；未提交这句语音，请重新说。", "error");
    return;
  }
  const initialTask = onset.initialTask === true || isInitialTaskInput();
  const commandExtras = voiceFinalCommandExtras(onset);
  if (commandExtras === undefined) {
    setVoiceStatus("云电脑任务的选择或参考材料还没有满足条件，未发送语音委托。", "error");
    showNotice("请先完成云电脑文档选择和权限提示，再重新说这项委托。", "warning");
    clearVoiceOnset(onset);
    return;
  }
  const payload = await sendCommand("speech_final", { utteranceId: onset.utteranceId, text: value, ...commandExtras });
  if (onset.correction && state.taskId === onset.context.taskId) {
    const accepted = payload?.receipt?.status === "applied" && state.snapshot?.revision > onset.context.revision;
    setVoiceStatus(accepted ? "已收到改口，正在按新的要求继续。" : "改口尚未确认，请查看当前任务状态。", accepted ? "listening" : "error");
  }
  if (initialTask && payload) {
    if (commandExtras.cloudDocument === true) state.cloudDocumentTaskId = state.taskId;
    lockStartBackend(true);
    if (commandExtras.cloudDocument === true && state.snapshot?.result) void updateCloudDelivery(state.snapshot).catch(() => undefined);
  }
  clearVoiceOnset(onset);
}

async function sendDeferredSpeechOnset(onset) {
  if (!onset?.deferred || onset.accepted) return onset?.accepted === true;
  if (!voiceContextMatches(onset.context)) return false;
  const promise = sendCommand("speech_onset", { utteranceId: onset.utteranceId }).then((payload) => {
    const status = payload?.receipt?.status;
    onset.accepted = status === "accepted" || status === "applied";
    if (onset.accepted) {
      onset.context = currentVoiceContext();
      setVoiceStatus("旧要求已停下，请说新的要求。", "listening");
    }
    return onset.accepted;
  }).catch(() => false);
  onset.promise = promise;
  if (state.voiceOnset === onset) state.voiceOnsetPromise = promise;
  const accepted = await promise;
  if (state.voiceOnsetPromise === promise) state.voiceOnsetPromise = undefined;
  return accepted;
}

async function acceptQueuedVoiceOnset(onset) {
  if (!onset?.queued || onset.accepted) return onset?.accepted === true;
  if (!voiceContextMatches(onset.context)) return false;
  const snapshot = state.snapshot;
  const approval = snapshot?.approval;
  const revisionOnly = onset.revisionOnly === true;
  const extras = revisionOnly ? { utteranceId: onset.utteranceId } : { utteranceId: onset.utteranceId, ...currentQuestionCommandExtras() };
  if (!revisionOnly && snapshot?.status === "waiting_user" && approval && snapshot.playback?.state === "ended") {
    Object.assign(extras, { approvalId: approval.approvalId, playbackId: snapshot.playback.playbackId });
  }
  const promise = sendCommand("speech_onset", extras).then((payload) => {
    const status = payload?.receipt?.status;
    onset.accepted = status === "accepted" || status === "applied";
    if (onset.accepted) onset.context = currentVoiceContext();
    return onset.accepted;
  }).catch(() => false);
  onset.promise = promise;
  const accepted = await promise;
  return accepted;
}

function createQueuedVoiceOnset(snapshot) {
  const approval = snapshot?.approval;
  const utteranceId = crypto.randomUUID();
  state.voiceUtteranceGeneration += 1;
  if (state.taskId === "default" || state.pendingTask) {
    return { utteranceId, accepted: true, initialTask: true, queued: true, context: currentVoiceContext() };
  }
  if (isTerminalSnapshot(snapshot)) {
    return { utteranceId, accepted: true, queued: true, terminalFollowup: true, context: currentVoiceContext() };
  }
  const deferred = Boolean(approval && !VOICE_APPROVAL_EVIDENCE);
  const revisionOnly = snapshot?.status === "waiting_user" && approval && !VOICE_APPROVAL_EVIDENCE;
  return {
    utteranceId,
    accepted: false,
    queued: true,
    context: currentVoiceContext(),
    ...(revisionOnly ? { revisionOnly: true } : {}),
    ...(deferred ? { deferred: true } : {}),
  };
}

function onSpeechOnset() {
  const snapshot = state.snapshot;
  if (state.voiceFinalInFlight || state.voiceOnset !== undefined || state.voiceOnsetPromise !== undefined || state.voiceOnsetQueue.length > 0) {
    if (state.voiceFinalInFlight || state.voiceFinalQueue.length > 0 || state.voiceOnsetQueue.length > 0) {
      const queued = createQueuedVoiceOnset(snapshot);
      state.voiceOnsetQueue.push(queued);
      state.voiceMetrics.onsetAt = performance.now();
      state.voiceMetrics.uploadBacklogAtOnset = Math.max(0, state.voiceMetrics.chunksQueued - state.voiceMetrics.chunksSent);
      publishVoiceMetrics();
      stopLocalPlayback();
      setVoiceStatus("已记录下一次发言，上一句完成后按顺序处理。", "listening");
    }
    return;
  }
  const approval = snapshot?.approval;
  const playback = snapshot?.playback;
  if (state.taskId === "default" || state.pendingTask) {
    const utteranceId = crypto.randomUUID();
    state.voiceUtteranceGeneration += 1;
    state.voiceOnset = { utteranceId, accepted: true, initialTask: true, context: currentVoiceContext() };
    state.utteranceId = utteranceId;
    state.voiceMetrics.onsetAt = performance.now();
    state.voiceMetrics.uploadBacklogAtOnset = Math.max(0, state.voiceMetrics.chunksQueued - state.voiceMetrics.chunksSent);
    publishVoiceMetrics();
    stopLocalPlayback();
    setVoiceStatus("正在听取新的语音委托。", "listening");
    return;
  }
  // A durable pause already stopped the old execution turn.  Speaking now is
  // a correction to this same task, not another pause control request.  If we
  // sent `speech_onset` here, Host would route it through applyControl again,
  // leaving the task paused and the later final transcript unbound.
  if (snapshot?.status === "paused" && snapshot.connection === "connected" && snapshot.controlPending !== true) {
    const utteranceId = crypto.randomUUID();
    state.voiceUtteranceGeneration += 1;
    state.voiceOnset = { utteranceId, accepted: true, correction: true, context: currentVoiceContext() };
    state.utteranceId = utteranceId;
    state.voiceMetrics.onsetAt = performance.now();
    state.voiceMetrics.uploadBacklogAtOnset = Math.max(0, state.voiceMetrics.chunksQueued - state.voiceMetrics.chunksSent);
    publishVoiceMetrics();
    stopLocalPlayback();
    setVoiceStatus("任务仍保持暂停；正在听你对原要求的改口。", "listening");
    return;
  }
  if (isTerminalSnapshot(snapshot)) {
    const utteranceId = crypto.randomUUID();
    state.voiceUtteranceGeneration += 1;
    state.voiceOnset = { utteranceId, accepted: true, terminalFollowup: true, context: currentVoiceContext() };
    state.utteranceId = utteranceId;
    state.voiceMetrics.onsetAt = performance.now();
    state.voiceMetrics.uploadBacklogAtOnset = Math.max(0, state.voiceMetrics.chunksQueued - state.voiceMetrics.chunksSent);
    publishVoiceMetrics();
    stopLocalPlayback();
    setVoiceStatus("上一项已结束；这次语音会作为新的只读追问发送。", "listening");
    return;
  }
  const utteranceId = crypto.randomUUID();
  state.voiceUtteranceGeneration += 1;
  const deferReplaySafeOnset = Boolean(approval && !VOICE_APPROVAL_EVIDENCE);
  const revisionOnly = snapshot?.status === "waiting_user" && approval && !VOICE_APPROVAL_EVIDENCE;
  const onset = { utteranceId, accepted: false, context: currentVoiceContext(), ...(revisionOnly ? { revisionOnly: true } : {}), ...(deferReplaySafeOnset ? { deferred: true } : {}) };
  state.voiceOnset = onset;
  state.utteranceId = utteranceId;
  state.voiceMetrics.onsetAt = performance.now();
  state.voiceMetrics.uploadBacklogAtOnset = Math.max(0, state.voiceMetrics.chunksQueued - state.voiceMetrics.chunksSent);
  publishVoiceMetrics();
  stopLocalPlayback();
  if (deferReplaySafeOnset) {
    setVoiceStatus("已检测到说话；如果是“重听”，不会改变确认单。", "listening");
    return;
  }
  const extras = revisionOnly ? { utteranceId } : { utteranceId, ...currentQuestionCommandExtras() };
  // Only a verified voice-decision deployment binds a post-playback onset to
  // the approval.  Button-only deployments deliberately omit that binding so
  // Host invalidates the old card before the transcript becomes a revision.
  if (!revisionOnly && snapshot?.status === "waiting_user" && approval && playback?.state === "ended") Object.assign(extras, { approvalId: approval.approvalId, playbackId: playback.playbackId });
  const promise = sendCommand("speech_onset", extras).then((payload) => {
    if (state.voiceOnset !== onset) return false;
    const status = payload?.receipt?.status;
    onset.accepted = status === "accepted" || status === "applied";
    if (onset.accepted) {
      onset.context = currentVoiceContext();
      setVoiceStatus(onset.revisionOnly ? "旧确认已作废，正在听新的改口要求。" : "已记录本次说话开始，播报已让开。", "listening");
    }
    else setVoiceStatus("没有确认本次说话开始；语音不能批准当前确认单。", "error");
    return onset.accepted;
  }).catch(() => false);
  state.voiceOnsetPromise = promise;
  void promise.then((accepted) => {
    if (!accepted && state.voiceOnset === onset) {
      state.voiceOnset = undefined;
      state.utteranceId = undefined;
    }
  }).finally(() => {
    if (state.voiceOnsetPromise === promise) state.voiceOnsetPromise = undefined;
  });
  setVoiceStatus("已检测到说话开始，正在绑定本次发言。", "listening");
}

function startRecognition({ purpose = "task" } = {}) {
  const Recognition = speechApi();
  if (!Recognition) {
    setVoiceStatus("此浏览器没有连续语音转写。请直接输入文字；不会伪造语音结果。", "error");
    showNotice("手机浏览器没有可用的连续语音识别。当前保留文字、读屏和按钮路径。");
    return false;
  }
  const recognition = new Recognition();
  const confirmationCapture = purpose === "confirmation";
  state.voiceMode = confirmationCapture ? "browser-confirmation" : "browser";
  state.voiceCapturePurpose = purpose;
  state.recognition = recognition;
  recognition.lang = "zh-CN";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.onstart = () => {
    state.voiceActive = true;
    state.voiceFinishing = false;
    syncVoiceButtonInteractivity();
    if (confirmationCapture) setVoiceStatus("正在听你说“确认”。", "listening");
    else {
      setVoiceButtonLabel("关闭边播边听");
      setVoiceButtonPressed(true);
      setVoiceStatus("正在收音；播报期间也可以开口。", "listening");
    }
  };
  recognition.onspeechstart = confirmationCapture ? onVoiceConfirmationOnset : onSpeechOnset;
  recognition.onresult = (event) => {
    if (state.recognition !== recognition) return;
    let interim = "";
    let finalText = "";
    let hasFinal = false;
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      const text = result?.[0]?.transcript?.trim() || "";
      if (result.isFinal) {
        hasFinal = true;
        finalText += text;
      }
      else interim += text;
    }
    const visible = finalText || interim;
    if (visible) {
      if (confirmationCapture) setVoiceConfirmationUi(state.voiceConfirmation, `听到：${visible}`, "listening");
      else { dom.transcriptBox.classList.remove("hidden"); dom.transcriptText.textContent = visible; }
    }
    if (confirmationCapture) {
      // An empty/whitespace final is still a settled ASR segment.  Feed it to
      // the bounded confirmation gate so the capture can restart for a fresh
      // onset instead of silently waiting on a dead recognizer.
      if (hasFinal) handleVoiceConfirmationTranscript(finalText);
      return;
    }
    if (hasFinal && !finalText) {
      if (state.snapshot?.status === "paused") {
        setVoiceStatus("没有得到完整转写；原任务仍保持暂停。可以重新说，或改用文字输入。", "error");
      } else {
        setVoiceStatus("没有得到完整转写；这句没有提交。可以重新说，或改用文字输入。", "error");
      }
      clearVoiceOnset();
      return;
    }
    if (interim && !state.voiceFinalInFlight && state.voiceOnsetQueue.length === 0 && voiceOnsetConfirmed()) {
      void sendCommand("speech_partial", { utteranceId: state.voiceOnset.utteranceId, text: interim, ...currentQuestionCommandExtras() });
    }
    if (finalText) queueSpeechTranscript(finalText);
  };
  recognition.onerror = (event) => {
    // A recognizer error makes any onset/partial transcript unusable.  Do not
    // let a late final callback reuse the old approval or task generation.
    if (state.recognition !== recognition) return;
    if (!confirmationCapture) clearVoiceOnset();
    if (!confirmationCapture && event.error !== "aborted") state.voiceWanted = false;
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      state.voiceWanted = false;
      showNotice("浏览器没有授予麦克风或语音识别权限。请允许后重试，或直接输入文字。");
    }
    else if (event.error !== "aborted") showNotice("语音识别暂时中断，请重试或改用文字输入。");
    if (confirmationCapture && state.voiceConfirmation) {
      state.voiceWanted = false;
      state.voiceActive = false;
      state.voiceCapturePurpose = "task";
      clearTimeout(state.voiceConfirmationTimer);
      state.voiceConfirmationTimer = undefined;
      state.voiceConfirmation.phase = "awaiting_button";
      setVoiceConfirmationUi(state.voiceConfirmation, "浏览器没有听到确认；请点“确认开始”，或重新播放后再试。", "awaiting-confirmation");
    } else {
      state.voiceFinishing = false;
      setVoiceButtonLabel("点按说话");
      setVoiceButtonPressed(false);
      syncVoiceButtonInteractivity();
      setVoiceStatus("语音不可用；文字入口仍可使用。", "error");
    }
  };
  recognition.onend = () => {
    if (state.recognition !== recognition) return;
    if (confirmationCapture) {
      if (state.voiceWanted && state.recognition === recognition && state.voiceConfirmation?.phase === "listening") {
        window.setTimeout(() => {
          if (state.voiceWanted && state.recognition === recognition && state.voiceConfirmation?.phase === "listening") {
            try { recognition.start(); } catch { /* browser is still closing */ }
          }
        }, 220);
        return;
      }
      state.voiceActive = false;
      state.voiceCapturePurpose = "task";
      if (state.voiceConfirmation?.phase === "listening") {
        clearTimeout(state.voiceConfirmationTimer);
        state.voiceConfirmationTimer = undefined;
        state.voiceConfirmation.phase = "awaiting_button";
        setVoiceConfirmationUi(state.voiceConfirmation, "自动听音已结束；请点“确认开始”，或重听后再说。", "awaiting-confirmation");
      }
      return;
    }
    if (state.voiceWanted) {
      window.setTimeout(() => { if (state.voiceWanted && state.recognition === recognition) { try { recognition.start(); } catch { /* browser is still closing */ } } }, 220);
      return;
    }
    state.voiceActive = false;
    state.voiceCapturePurpose = "task";
    setVoiceButtonLabel("开启边播边听");
    setVoiceButtonPressed(false);
    state.voiceFinishing = false;
    syncVoiceButtonInteractivity();
    setVoiceStatus("麦克风已关闭。你也可以直接输入文字。", "idle");
  };
  try { recognition.start(); return true; } catch { setVoiceStatus("无法启动语音识别，请改用文字。", "error"); return false; }
}

function stopRecognition() {
  state.voiceWanted = false;
  const recognition = state.recognition;
  state.recognition = undefined;
  if (recognition) { try { recognition.stop(); } catch { try { recognition.abort(); } catch { /* no-op */ } } }
  state.voiceActive = false;
  state.voiceCapturePurpose = "task";
  state.voiceFinishing = false;
  clearVoiceOnset();
  setVoiceButtonLabel("开启边播边听");
  setVoiceButtonPressed(false);
  syncVoiceButtonInteractivity();
  setVoiceStatus("麦克风已关闭。你也可以直接输入文字。", "idle");
}

function downsamplePcm16(input, inputRate) {
  const step = Math.max(1, inputRate / 16_000);
  const output = [];
  for (let position = 0; position < input.length; position += step) {
    const index = Math.floor(position);
    const fraction = position - index;
    const left = input[index] || 0;
    const right = input[index + 1] ?? left;
    const value = Math.max(-1, Math.min(1, left + (right - left) * fraction));
    output.push(value < 0 ? Math.round(value * 32768) : Math.round(value * 32767));
  }
  return output;
}

function processCapturedAudio(input, inputRate, capture, reportedRms) {
  if (!state.voiceWanted || state.voiceCapture !== capture || !input?.length) return;
  let rms = Number.isFinite(reportedRms) ? reportedRms : 0;
  if (!Number.isFinite(reportedRms)) {
    let energy = 0;
    for (const sample of input) energy += sample * sample;
    rms = Math.sqrt(energy / Math.max(1, input.length));
  }
  // Detect the onset before appending or uploading another audio block. This
  // keeps interruption control independent from a queued upload backlog.
  if (state.voiceCapturePurpose === "confirmation") {
    if (rms > .055) {
      onVoiceConfirmationOnset();
      clearTimeout(state.voiceConfirmationSilenceTimer);
      state.voiceConfirmationSilenceTimer = undefined;
      if (state.voiceConfirmation?.phase === "listening") {
        state.voiceConfirmationSpeechStarted = true;
        state.voiceConfirmationLastSpeechAt = Date.now();
      }
    } else if (state.voiceConfirmationSpeechStarted && !state.voiceConfirmationSilenceTimer) {
      state.voiceConfirmationSilenceTimer = window.setTimeout(() => {
        state.voiceConfirmationSilenceTimer = undefined;
        if (state.voiceCapturePurpose !== "confirmation" || !state.voiceConfirmation || state.voiceConfirmation.phase !== "listening") return;
        state.voiceWanted = false;
        void finishServerVoice();
      }, 700);
    }
  } else if (rms > .055 && !state.utteranceId) onSpeechOnset();
  const pcm = downsamplePcm16(input, inputRate);
  capture.pendingSamples.push(...pcm);
  while (capture.pendingSamples.length >= 1_600) queueServerVoiceChunk(capture.pendingSamples.splice(0, 1_600));
}

function pcm16Base64(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary);
}

function queueServerVoiceChunk(samples, force = false) {
  const bytes = pcm16Base64(samples);
  const sequence = state.voiceChunkSequence++;
  const sessionId = state.voiceSessionId;
  const sessionGeneration = state.sessionGeneration;
  if (!sessionId || (!state.voiceWanted && !force)) return;
  state.voiceMetrics.chunksQueued += 1;
  publishVoiceMetrics();
  state.voiceUploadTail = state.voiceUploadTail.then(async () => {
    const payload = await requestJson(`/api/voice/sessions/${encodeURIComponent(sessionId)}/chunks`, { method: "POST", mutating: true, body: JSON.stringify({ sequence, dataBase64: bytes, afterEventSequence: state.voiceEventCursor }) });
    if (!isCurrentSessionGeneration(sessionGeneration) || state.voiceSessionId !== sessionId) return;
    state.voiceMetrics.chunksSent += 1;
    publishVoiceMetrics();
    applyVoiceSnapshot(payload);
  }).catch((error) => {
    if (state.voiceSessionId !== sessionId) return;
    setVoiceStatus(error.message || "语音上传中断，请改用文字。", "error");
    state.voiceWanted = false;
  });
}

async function startServerVoice({ purpose = "task" } = {}) {
  if (!state.session || state.voiceActive) return false;
  const sessionGeneration = state.sessionGeneration;
  try {
    const started = await requestJson("/api/voice/sessions", { method: "POST", mutating: true, body: JSON.stringify({ requestId: crypto.randomUUID() }) });
    if (!isCurrentSessionGeneration(sessionGeneration)) return false;
    state.voiceMode = "server";
    state.voiceCapturePurpose = purpose;
    state.voiceSessionId = started.sessionId;
    clearVoiceOnset();
    state.voiceEventCursor = started.eventCursor || 0;
    state.voiceChunkSequence = 0;
    state.voicePendingBytes = [];
    state.voiceMetrics.onsetAt = undefined;
    state.voiceMetrics.playbackStoppedAt = undefined;
    state.voiceMetrics.pauseCommandAt = undefined;
    state.voiceMetrics.pauseResponseAt = undefined;
    state.voiceMetrics.pauseResponseLatencyMs = undefined;
    state.voiceMetrics.pauseReceiptStatus = undefined;
    state.voiceMetrics.pauseReceiptAt = undefined;
    state.voiceMetrics.finalTranscriptAt = undefined;
    state.voiceMetrics.onsetToPlaybackStopMs = undefined;
    state.voiceMetrics.pauseAckLatencyMs = undefined;
    state.voiceMetrics.captureMode = undefined;
    state.voiceMetrics.chunksQueued = 0;
    state.voiceMetrics.chunksSent = 0;
    state.voiceMetrics.uploadBacklogAtOnset = 0;
    publishVoiceMetrics();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    if (!isCurrentSessionGeneration(sessionGeneration) || !state.voiceWanted) {
      stream.getTracks().forEach((track) => track.stop());
      return false;
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) throw new Error("当前浏览器没有 Web Audio 支持。");
    const context = new AudioContextClass();
    const source = context.createMediaStreamSource(stream);
    const silent = context.createGain();
    silent.gain.value = 0;
    let processor;
    let mode = "audio-worklet";
    if (context.audioWorklet && typeof window.AudioWorkletNode === "function") {
      const workletUrl = URL.createObjectURL(new Blob([AUDIO_WORKLET_SOURCE], { type: "application/javascript" }));
      try {
        await context.audioWorklet.addModule(workletUrl);
        processor = new window.AudioWorkletNode(context, "lightspeaker-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          outputChannelCount: [1],
        });
      } catch {
        mode = "script-processor-fallback";
      } finally {
        URL.revokeObjectURL(workletUrl);
      }
    } else {
      mode = "script-processor-fallback";
    }
    if (!processor) processor = context.createScriptProcessor(2048, 1, 1);
    const capture = { stream, context, source, processor, silent, pendingSamples: [], mode };
    source.connect(processor);
    processor.connect(silent);
    silent.connect(context.destination);
    state.voiceCapture = capture;
    if (mode === "audio-worklet") {
      processor.port.onmessage = (event) => {
        if (event.data?.type === "audio") processCapturedAudio(event.data.samples, context.sampleRate, capture, event.data.rms);
      };
    } else {
      processor.onaudioprocess = (event) => processCapturedAudio(event.inputBuffer.getChannelData(0), context.sampleRate, capture);
    }
    state.voiceMetrics.captureMode = mode;
    publishVoiceMetrics();
    await context.resume();
    state.voiceActive = true;
    state.voiceFinishing = false;
    syncVoiceButtonInteractivity();
    if (purpose === "confirmation") {
      setVoiceStatus("正在听你说“确认”。", "listening");
    } else {
      setVoiceButtonLabel("结束语音委托");
      setVoiceButtonPressed(true);
      setVoiceStatus(`${mode === "audio-worklet" ? "正在收音" : "正在收音（兼容采集）"}；每个音频分包发送前都会先检查插话。`, "listening");
    }
    return true;
  } catch (error) {
    await cancelServerVoice();
    setVoiceStatus(error.message || "语音服务不可用，请改用文字。", "error");
    return false;
  }
}

async function finishServerVoice() {
  const sessionId = state.voiceSessionId;
  const sessionGeneration = state.sessionGeneration;
  const capturePurpose = state.voiceCapturePurpose;
  if (!sessionId) return;
  const taskCapture = capturePurpose === "task";
  const isCorrection = taskCapture && state.voiceOnset?.correction === true;
  if (taskCapture) {
    state.voiceWanted = false;
    beginServerVoiceFinishUi();
  }
  const capture = state.voiceCapture;
  state.voiceCapture = undefined;
  if (capture) {
    if (capture.mode === "audio-worklet" && capture.processor.port) capture.processor.port.onmessage = null;
    if (capture.mode !== "audio-worklet") capture.processor.onaudioprocess = null;
    try { capture.source.disconnect(); capture.processor.disconnect(); capture.silent.disconnect(); } catch { /* graph may already be closed */ }
    capture.stream.getTracks().forEach((track) => track.stop());
    await capture.context.close().catch(() => undefined);
    if (capture.pendingSamples.length) queueServerVoiceChunk(capture.pendingSamples.splice(0), true);
  }
  await state.voiceUploadTail;
  let finishFailed = false;
  try {
    const finished = await requestJson(`/api/voice/sessions/${encodeURIComponent(sessionId)}/finish`, { method: "POST", mutating: true, body: JSON.stringify({ afterEventSequence: state.voiceEventCursor }) });
    if (!isCurrentSessionGeneration(sessionGeneration) || state.voiceSessionId !== sessionId) return;
    applyVoiceSnapshot(finished);
    if (taskCapture) setVoiceStatus("已收到完整转写，正在完成本次语音委托……", "listening");
    if (capturePurpose === "confirmation") {
      // This session is a one-shot confirmation listener. Its final text is
      // never sent through speech_final or the ordinary task transcript path.
      state.voiceSessionId = undefined;
      state.voiceEventCursor = 0;
      state.voiceChunkSequence = 0;
      state.voiceActive = false;
      state.voiceWanted = false;
      state.voiceCapturePurpose = "task";
      clearTimeout(state.voiceConfirmationTimer);
      state.voiceConfirmationTimer = undefined;
      if (finished.transcript) handleVoiceConfirmationTranscript(finished.transcript);
      else if (state.voiceConfirmation) {
        void restartVoiceConfirmationListening(state.voiceConfirmation);
      }
    } else if (finished.transcript) {
      queueSpeechTranscript(finished.transcript);
      await drainVoiceFinalQueue();
    } else if (taskCapture) {
      clearVoiceOnset();
      setVoiceStatus(state.snapshot?.status === "paused"
        ? "没有得到完整转写；原任务仍保持暂停。可以重新说，或改用文字输入。"
        : "没有得到完整转写；这句没有提交。可以重新说，或改用文字输入。", "error");
    }
  } catch (error) {
    finishFailed = true;
    if (capturePurpose === "confirmation" && state.voiceConfirmation) {
      clearTimeout(state.voiceConfirmationTimer);
      state.voiceConfirmationTimer = undefined;
      state.voiceConfirmation.phase = "awaiting_button";
      setVoiceConfirmationUi(state.voiceConfirmation, "自动确认没有完成；请点“确认开始”，或重新播放后再试。", "awaiting-confirmation");
    } else setVoiceStatus(error.message || "没有得到完整转写，请改用文字。", "error");
  } finally {
    if (taskCapture && isCurrentSessionGeneration(sessionGeneration) && state.voiceSessionId === sessionId) {
      finishServerVoiceUi({ announceIdle: false });
    }
    if (state.voiceSessionId !== sessionId) return;
    state.voiceSessionId = undefined;
    state.voiceEventCursor = 0;
    state.voiceChunkSequence = 0;
    state.voiceActive = false;
    state.voiceCapturePurpose = "task";
    clearVoiceOnset();
    if (taskCapture && !isCorrection && !state.voiceConfirmation && !finishFailed) setVoiceStatus("麦克风已关闭。你也可以直接输入文字。", "idle");
  }
}

async function cancelServerVoice() {
  state.voiceWanted = false;
  const sessionId = state.voiceSessionId;
  const capturePurpose = state.voiceCapturePurpose;
  const capture = state.voiceCapture;
  if (state.voiceSessionId === sessionId) state.voiceCapture = undefined;
  if (capture) {
    if (capture.mode === "audio-worklet" && capture.processor.port) capture.processor.port.onmessage = null;
    if (capture.mode !== "audio-worklet") capture.processor.onaudioprocess = null;
    try { capture.source.disconnect(); capture.processor.disconnect(); capture.silent.disconnect(); } catch { /* no-op */ }
    capture.stream.getTracks().forEach((track) => track.stop());
    await capture.context.close().catch(() => undefined);
  }
  state.voiceUploadTail = Promise.resolve();
  if (sessionId) await requestJson(`/api/voice/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: "POST", mutating: true, body: JSON.stringify({ afterEventSequence: state.voiceEventCursor }) }).catch(() => undefined);
  if (state.voiceSessionId !== sessionId) return;
  state.voiceSessionId = undefined;
  state.voiceEventCursor = 0;
  state.voiceChunkSequence = 0;
  state.voiceActive = false;
  state.voiceCapturePurpose = "task";
  clearVoiceOnset();
  if (capturePurpose === "task") finishServerVoiceUi();
}

function toggleVoice() {
  feedback.unlockAudio();
  if (state.voiceFinishing) return;
  if (state.voiceConfirmation) {
    setVoiceStatus("请先处理待开始委托：确认、重新说、重听或取消。", "listening");
    return;
  }
  if (state.voiceWanted) {
    state.voiceWanted = false;
    if (state.voiceMode === "server") {
      if (state.voiceCapturePurpose === "task") beginServerVoiceFinishUi();
      void finishServerVoice();
    }
    else stopRecognition();
    return;
  }
  if (!window.isSecureContext && !["localhost", "127.0.0.1"].includes(location.hostname)) {
    setVoiceStatus("语音需要 HTTPS 安全页面；请使用电脑生成的手机链接。", "error");
    showNotice("浏览器不会在普通 HTTP 页面授予麦克风。请使用 HTTPS 配对链接；本应用不会自动安装证书。");
    return;
  }
  if (!confirmVoiceDestination()) return;
  state.voiceWanted = true;
  if (state.voiceCapabilities?.available) {
    void startServerVoice().then((started) => { if (!started) state.voiceWanted = false; });
  } else if (!startRecognition()) state.voiceWanted = false;
}

async function enterPairing(message) {
  if (state.voiceConfirmation) cancelVoiceTranscriptConfirmation("连接已变化，未发送待开始委托。", { notice: false });
  clearInterval(state.pollTimer);
  clearInterval(state.pairTimer);
  state.pollTimer = undefined;
  state.pairTimer = undefined;
  state.pairingGeneration += 1;
  clearSession();
  sessionStorage.removeItem(TASK_KEY);
  state.terminalTasks = {};
  sessionStorage.removeItem(TERMINAL_TASKS_KEY);
  state.taskId = "default";
  state.snapshot = undefined;
  state.pendingTask = false;
  state.taskStartFailureNotice = undefined;
  state.lastSequence = 0;
  state.pendingCommands.clear();
  updatePendingAccessibility();
  state.decisionSubmitting = undefined;
  state.sending = false;
  state.lastPlaybackId = undefined;
  state.lastControlReceipt = undefined;
  state.voiceDisclosureAccepted = false;
  state.voiceFinalQueue = [];
  state.voiceFinalSeen.clear();
  state.voicePendingBytes = [];
  state.voiceFinalEpoch += 1;
  state.voiceOnsetQueue = [];
  state.utteranceId = undefined;
  state.voiceOnset = undefined;
  state.voiceOnsetPromise = undefined;
  state.reconnectFailures = 0;
  if (dom.taskTitle) dom.taskTitle.textContent = taskHeadingText(undefined);
  dom.taskInput.value = "";
  dom.transcriptBox.classList.add("hidden");
  setTextIfChanged(dom.transcriptText, "");
  dom.timeline.replaceChildren();
  renderRecap(undefined);
  invalidateResultHandoff();
  feedback.clear();
  clearTimeout(state.approvalExpiryTimer);
  state.approvalExpiryTimer = undefined;
  state.lastFeedbackKey = undefined;
  state.lastPlaybackAnnouncedId = undefined;
  state.scopeMode = "read";
  state.scopeLocked = false;
  state.scopeMaxEffect = "read";
  state.scopeSystemMaxEffect = "read";
  state.pairingDeviceName = undefined;
  if (state.voiceMode === "server") void cancelServerVoice();
  else stopRecognition();
  state.followupComposerOpen = false;
  if (dom.phoneApp) dom.phoneApp.dataset.revising = "false";
  applyPhoneView("pairing");
  renderApproval(undefined);
  dom.resultCard.classList.add("hidden");
  setConnection("offline", "需要配对");
  if (message) setPairingProgress(message);
  if (state.pairToken) await beginPairing(state.pairToken);
}

async function disconnectPhone() {
  if (!state.session) return enterPairing("这台手机尚未配对。");
  if (typeof window.confirm === "function" && !window.confirm("退出这台手机并撤销当前会话吗？当前任务会暂停，之后需要电脑重新批准。")) return;
  try {
    await requestJson("/api/phone/disconnect", { method: "POST", mutating: true, body: JSON.stringify({}) });
  } catch (error) {
    if (error?.status === 401) {
      sessionStorage.removeItem(TASK_KEY);
      state.taskId = "default";
      state.snapshot = undefined;
      return enterPairing("电脑已撤销这台手机的授权；如需继续，请让电脑重新生成配对链接。");
    }
    showNotice("没有收到电脑撤销授权的确认；当前会话仍保留，请先保持连接并重试，不能把这次请求当作已退出。", "warning");
    return;
  }
  sessionStorage.removeItem(TASK_KEY);
  state.taskId = "default";
  state.snapshot = undefined;
  renderRecap(undefined);
  invalidateResultHandoff();
  await enterPairing("已退出这台手机；如需继续，请让电脑重新生成配对链接。");
}

async function beginPairing(token) {
  const deviceName = dom.pairDeviceName.value.trim() || `手机 · ${navigator.platform || "浏览器"}`;
  state.pairingDeviceName = deviceName;
  const pairingGeneration = ++state.pairingGeneration;
  try {
    const request = await requestJson("/api/pairing/request", { method: "POST", body: JSON.stringify({ token, deviceName }) });
    if (pairingGeneration !== state.pairingGeneration || state.pairToken !== token) return;
    const requestId = request.requestId;
    setPairingProgress(`已把“${deviceName}”配对请求送到电脑。请确认电脑上显示的手机名称与此一致后再批准；本页面会自动等待。\n\n等待期间不会上传麦克风声音。`);
    clearInterval(state.pairTimer);
    state.pairTimer = window.setInterval(() => void pollPairing(requestId, token, pairingGeneration), 900);
    await pollPairing(requestId, token, pairingGeneration);
  } catch (error) {
    setPairingProgress(error.message || "配对链接无效，请让电脑生成新的链接。");
    showNotice(error.message || "配对没有完成。", "warning");
  }
}

async function pollPairing(requestId, token, pairingGeneration = state.pairingGeneration) {
  if (pairingGeneration !== state.pairingGeneration) return;
  try {
    const status = await requestJson(`/api/pairing/requests/${encodeURIComponent(requestId)}?token=${encodeURIComponent(token)}`);
    if (pairingGeneration !== state.pairingGeneration) return;
    if (status.status === "approved" && status.session) {
      clearInterval(state.pairTimer);
      saveSession(status.session);
      state.pairToken = undefined;
      history.replaceState({}, document.title, location.pathname);
      setPairingProgress("");
      await enterTaskView();
    } else if (status.status === "rejected" || status.status === "expired") {
      clearInterval(state.pairTimer);
      const device = state.pairingDeviceName ? `“${state.pairingDeviceName}”` : "这台手机";
      setPairingProgress(status.status === "expired" ? `配对链接已过期（提交的设备：${device}），请让电脑生成新的链接。` : `电脑拒绝了${device}的配对，请重新确认设备名称后再试。`);
    }
  } catch (error) {
    if (error.status === 410 || error.status === 400) { clearInterval(state.pairTimer); setPairingProgress(error.message); }
  }
}

async function enterTaskView() {
  const sessionGeneration = state.sessionGeneration;
  try {
    const bootstrap = await requestJson("/api/phone/bootstrap");
    if (!isCurrentSessionGeneration(sessionGeneration)) return;
    if (bootstrap.pairingRequired) return enterPairing("手机授权已失效，请重新配对。");
    applyPhoneView("task");
    state.pendingTask = false;
    setConnection("connected", "已连接");
    state.voiceCapabilities = bootstrap.voice;
    applyStartBackendCapabilities(bootstrap);
    applyScopeCapability(bootstrap.scope, { updateSystem: true });
    updateCloudTaskUi();
    state.voiceDisclosureAccepted = false;
    updateVoiceDisclosure(bootstrap.voice);
    if (!bootstrap.voice?.available) setVoiceStatus("当前没有配置语音识别；可以直接输入文字，或尝试浏览器自身语音入口。", "idle");
    await pollState();
    clearInterval(state.pollTimer);
    state.pollTimer = window.setInterval(() => void pollState(), 900);
  } catch (error) {
    handleNetworkError(error);
    if (error.status === 401) return enterPairing(error.message);
    showNotice(error.message || "电脑服务暂时不可用。", "warning");
  }
}

async function startNextTask({ focus = true } = {}) {
  feedback.unlockAudio();
  if (state.taskStarting || state.pendingTask || !canStartAnotherTask(state.snapshot)) {
    showNotice(canStartReadOnlyTask(state.snapshot)
      ? "正在准备独立的只读查询；旧操作仍保留核验，不会自动重发。"
      : "当前任务还没有结束，请先继续、修改、暂停或等待结果。", "warning");
    return false;
  }
  if (state.sending
    || hasInFlightPendingCommand()
    || state.voiceFinalInFlight
    || state.voiceFinalQueue.length > 0
    || state.voiceOnsetQueue.length > 0
    || state.voiceOnsetPromise !== undefined
    || state.voiceWanted
    || state.voiceCapture !== undefined
    || state.voiceFinishing) {
    showNotice("当前输入、命令回执或语音仍在处理中；完成后再切换，不会把旧内容送到新任务。", "warning");
    return false;
  }
  if (state.voiceConfirmation) {
    showNotice("待开始语音委托尚未处理；请确认、重新说或取消后再开始新任务。", "warning");
    return false;
  }
  // A new task never inherits the previous task's scope or approval.  Saved
  // public methods only fill this ordinary read-only input; they never grant
  // draft/commit capability.
  const readOnlyEscape = canStartReadOnlyTask(state.snapshot);
  state.taskStartFailureNotice = undefined;
  state.scopeMode = "read";
  state.startBackend = "auto";
  if (dom.startBackend) dom.startBackend.value = "auto";
  lockStartBackend(false);
  clearCloudSelection();
  state.scopeLocked = readOnlyEscape;
  const availableMaxEffect = state.scopeSystemMaxEffect || state.scopeMaxEffect;
  applyScopeCapability(readOnlyEscape
    ? { maxEffect: "read", allowCommit: false }
    : { maxEffect: availableMaxEffect, allowCommit: availableMaxEffect === "commit" });
  if (dom.taskScope) {
    dom.taskScope.disabled = readOnlyEscape;
    dom.taskScope.value = state.scopeMode;
    setTextIfChanged(dom.taskScopeStatus, readOnlyEscape
      ? "上一项写入仍在核验；本项固定为只读。"
      : taskScopeStatus(state.scopeMode));
  }
  // Do not reserve a pending Host task before the user chooses the new
  // task's permission. PhoneApi intentionally locks a reservation's scope;
  // reserving the default read scope here would make a later
  // "提交前问我" selection fail with TASK_SCOPE_CONFLICT. Keep the draft
  // local and let the first text/speech command materialize it atomically
  // with the selected scope. Existing/started tasks still use their durable
  // scope and cannot be widened from this page.
  const deferNewTaskCreation = isTerminalSnapshot(state.snapshot)
    || (state.taskId === "default" && state.snapshot?.status === "idle");
  if (deferNewTaskCreation) {
    resetVoiceForTaskSwitch();
    state.taskId = "default";
    state.pendingTask = true;
    sessionStorage.setItem(TASK_KEY, state.taskId);
    state.lastSequence = 0;
    feedback.clear();
    state.lastFeedbackKey = undefined;
    state.lastPlaybackAnnouncedId = undefined;
    dom.timeline.replaceChildren();
    const draftSnapshot = {
      taskId: "default",
      status: "idle",
      connection: "connected",
      revision: 0,
      controlGeneration: 0,
      controlPending: false,
      eventSequence: 0,
      ...(readOnlyEscape ? { scope: { mode: "read", maxEffect: "read", allowCommit: false, explicit: true } } : {}),
    };
    state.taskStarting = false;
    renderSnapshot(draftSnapshot);
    setTaskStatus(readOnlyEscape ? "本项固定为只读；请输入新的查询要求。" : "请选择本项权限后，输入新的委托要求。" );
    dom.taskInput.value = "";
    if (focus) dom.taskInput.focus();
    return true;
  }
  state.taskStarting = true;
  dom.newTaskButton.disabled = true;
  dom.nextTaskButton.disabled = true;
  dom.sendTaskButton.disabled = true;
  syncVoiceButtonInteractivity();
  setTaskStatus(readOnlyEscape ? "正在准备独立只读查询，旧操作仍保留核验。" : "正在准备下一项任务。");
  try {
    const result = await requestJson("/api/phone/tasks/new", { method: "POST", mutating: true, body: JSON.stringify({ scope: selectedTaskScope() }) });
    if (result.taskId) {
      resetVoiceForTaskSwitch();
      state.taskId = result.taskId;
      state.pendingTask = true;
      sessionStorage.setItem(TASK_KEY, state.taskId);
      state.lastSequence = 0;
      feedback.clear();
      state.lastFeedbackKey = undefined;
      state.lastPlaybackAnnouncedId = undefined;
      dom.timeline.replaceChildren();
      dom.resultCard.classList.add("hidden");
      applyPayload(result);
      dom.taskInput.value = "";
      if (focus) dom.taskInput.focus();
      return true;
    }
  } catch (error) {
    showNotice(error.message || "电脑端尚未准备好下一项任务。", "warning");
  } finally {
    state.taskStarting = false;
    dom.sendTaskButton.disabled = state.sending;
    syncVoiceButtonInteractivity();
    if (!state.snapshot) {
      dom.newTaskButton.disabled = false;
      dom.nextTaskButton.disabled = false;
    }
  }
  return false;
}

dom.taskForm.addEventListener("submit", submitTask);
dom.taskScope?.addEventListener("change", () => {
  if (state.voiceConfirmation) {
    setTextIfChanged(dom.taskScopeStatus, "待开始委托正在确认；请先确认、重新说或取消。权限改变不会带入旧委托。");
    cancelVoiceTranscriptConfirmation("权限范围已变化，旧的待开始委托未发送。", { notice: true });
    return;
  }
  state.scopeMode = selectedTaskScope().mode;
  setTextIfChanged(dom.taskScopeStatus, taskScopeStatus(state.scopeMode));
  updateCloudTaskUi();
  updateSettingsSummary();
});
dom.approveButton.addEventListener("click", () => void approve());
dom.rejectButton.addEventListener("click", () => void reject());
dom.replayButton.addEventListener("click", () => void replay());
dom.stopPlaybackButton.addEventListener("click", stopPlaybackOnly);
dom.approvalImageButton?.addEventListener("click", () => {
  const expanded = !dom.approvalImageFigure?.classList.contains("is-expanded");
  dom.approvalImageButton.setAttribute("aria-expanded", String(expanded));
  dom.approvalImageFigure?.classList.toggle("is-expanded", expanded);
});
dom.approvalReviseButton.addEventListener("click", reviseFromApproval);
dom.stopButton.addEventListener("click", () => void urgentStop());
dom.resumeButton.addEventListener("click", () => void resumeTask());
dom.cancelButton.addEventListener("click", () => void cancelTask());
dom.micButton.addEventListener("click", toggleVoice);
dom.followupMicButton?.addEventListener("click", toggleVoice);
dom.voiceConfirmationEnabled?.addEventListener("change", () => setVoiceConfirmationEnabled(dom.voiceConfirmationEnabled.checked));
dom.voiceConfirmStartButton?.addEventListener("click", () => void confirmVoiceTranscriptDraft());
dom.voiceConfirmRedoButton?.addEventListener("click", async () => {
  if (!state.voiceConfirmation) return;
  await cancelVoiceTranscriptConfirmationAndWait("正在重新收取新的委托。", { notice: false });
  feedback.unlockAudio();
  state.voiceWanted = true;
  if (state.voiceCapabilities?.available) void startServerVoice({ purpose: "task" }).then((started) => { if (!started) state.voiceWanted = false; });
  else if (!startRecognition()) state.voiceWanted = false;
});
dom.voiceConfirmReplayButton?.addEventListener("click", () => {
  feedback.unlockAudio();
  replayVoiceTranscriptDraft();
});
dom.voiceConfirmCancelButton?.addEventListener("click", () => cancelVoiceTranscriptConfirmation());
dom.startBackend?.addEventListener("change", () => {
  if (state.startBackendLocked) {
    dom.startBackend.value = state.startBackend;
    return;
  }
  state.startBackend = selectedStartBackend();
  if (state.startBackend !== "e2b") clearCloudSelection();
  updateCloudTaskUi();
  updateSettingsSummary();
});
dom.cloudDocument?.addEventListener("change", () => {
  state.cloudDocumentRequested = dom.cloudDocument.checked === true;
  if (!state.cloudDocumentRequested) clearCloudMaterial();
  updateCloudTaskUi();
});
dom.cloudMaterial?.addEventListener("change", () => {
  void readCloudMaterial(dom.cloudMaterial.files?.[0]);
});
dom.cloudMaterialClear?.addEventListener("click", () => {
  clearCloudMaterial();
  updateCloudTaskUi();
});
dom.followupTextButton?.addEventListener("click", () => {
  state.followupComposerOpen = !state.followupComposerOpen;
  dom.followupTextButton.setAttribute("aria-expanded", String(state.followupComposerOpen));
  dom.followupTextButton.textContent = state.followupComposerOpen ? "收起键盘" : "键盘输入";
  applyPhoneView("result");
  if (state.followupComposerOpen) {
    dom.textEntry.open = true;
    dom.taskInput.focus();
  }
});
dom.feedbackMode?.addEventListener("change", () => { feedback.setMode(normalizeFeedbackMode(dom.feedbackMode.value)); updateSettingsSummary(); });
dom.newTaskButton.addEventListener("click", () => void startNextTask());
dom.nextTaskButton.addEventListener("click", () => void startNextTask());
dom.resultReplayButton?.addEventListener("click", () => void replayCurrentPublicContent());
dom.pairRetryButton.addEventListener("click", () => state.pairToken ? void beginPairing(state.pairToken) : setPairingProgress("请从电脑生成的配对链接进入此页面。"));
dom.connectionHelpButton.addEventListener("click", () => showNotice("请确认电脑端仍在运行、手机仍打开配对链接，并检查当前网络是否允许手机访问电脑。连接恢复后，手机会先同步状态；旧批准不会自动恢复。", "warning"));
dom.disconnectButton.addEventListener("click", () => void disconnectPhone());

applyPhoneView(state.session ? "task" : "pairing");
updateSettingsSummary();
if (state.pairToken) void beginPairing(state.pairToken);
else if (state.session) void enterTaskView();
else setConnection("offline", "需要配对");

