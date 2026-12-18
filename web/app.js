const configuration = window.LIGHTSPEAKER_CONFIG || {};
const apiBase = String(configuration.apiBase || "").replace(/\/$/u, "");
const SESSION_KEY = "lightspeaker.phone.session.v1";
const TASK_KEY = "lightspeaker.phone.task.v1";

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
  pairingCard: document.querySelector("#pairingCard"),
  pairingProgress: document.querySelector("#pairingProgress"),
  pairDeviceName: document.querySelector("#pairDeviceName"),
  pairRetryButton: document.querySelector("#pairRetryButton"),
  taskCard: document.querySelector("#taskCard"),
  taskInput: document.querySelector("#taskInput"),
  taskForm: document.querySelector("#taskForm"),
  sendTaskButton: document.querySelector("#sendTaskButton"),
  micButton: document.querySelector("#micButton"),
  stopButton: document.querySelector("#stopButton"),
  resumeButton: document.querySelector("#resumeButton"),
  cancelButton: document.querySelector("#cancelButton"),
  newTaskButton: document.querySelector("#newTaskButton"),
  nextTaskButton: document.querySelector("#nextTaskButton"),
  taskStatus: document.querySelector("#taskStatus"),
  taskScope: document.querySelector("#taskScope"),
  taskScopeStatus: document.querySelector("#taskScopeStatus"),
  voiceStrip: document.querySelector("#voiceStrip"),
  voiceStatus: document.querySelector("#voiceStatus"),
  voiceDisclosure: document.querySelector("#voiceDisclosure"),
  transcriptBox: document.querySelector("#transcriptBox"),
  transcriptText: document.querySelector("#transcriptText"),
  approvalCard: document.querySelector("#approvalCard"),
  approvalTitle: document.querySelector("#approvalTitle"),
  approvalConsequence: document.querySelector("#approvalConsequence"),
  approvalFields: document.querySelector("#approvalFields"),
  approvalAvailability: document.querySelector("#approvalAvailability"),
  playbackRow: document.querySelector("#playbackRow"),
  playbackText: document.querySelector("#playbackText"),
  replayButton: document.querySelector("#replayButton"),
  approveButton: document.querySelector("#approveButton"),
  rejectButton: document.querySelector("#rejectButton"),
  resultCard: document.querySelector("#resultCard"),
  resultText: document.querySelector("#resultText"),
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
  taskId: sessionStorage.getItem(TASK_KEY) || "default",
  snapshot: undefined,
  lastSequence: 0,
  pollTimer: undefined,
  pairTimer: undefined,
  pairToken: new URLSearchParams(location.search).get("pair"),
  reconnectFailures: 0,
  voiceWanted: false,
  voiceDisclosureAccepted: false,
  voiceCapabilities: undefined,
  voiceMode: undefined,
  recognition: undefined,
  voiceActive: false,
  voiceSessionId: undefined,
  voiceEventCursor: 0,
  voiceChunkSequence: 0,
  voicePendingBytes: [],
  voiceUploadTail: Promise.resolve(),
  voiceCapture: undefined,
  pendingCommands: new Map(),
  pendingTask: false,
  utteranceId: undefined,
  voiceOnset: undefined,
  voiceOnsetPromise: undefined,
  playbackStarted: new Set(),
  lastPlaybackId: undefined,
  sending: false,
  taskStarting: false,
  scopeMode: "read",
  scopeLocked: false,
  scopeMaxEffect: "read",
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

class PhoneError extends Error {
  constructor(message, code, status) { super(message); this.code = code; this.status = status; }
}

function readSession() {
  try {
    const value = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return value && typeof value.sessionToken === "string" && typeof value.csrfToken === "string" ? value : undefined;
  } catch { return undefined; }
}

function saveSession(session) {
  state.session = session;
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function clearSession() {
  state.session = undefined;
  sessionStorage.removeItem(SESSION_KEY);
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
    throw new PhoneError("电脑服务暂时无法连接。请确认 Host 正在运行，并保持手机前台。", "HOST_UNREACHABLE", 0);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload?.error || {};
    throw new PhoneError(detail.message || "操作没有完成，请刷新当前状态后再试。", detail.code || "HTTP_ERROR", response.status);
  }
  return payload;
}

function setConnection(mode, text) {
  dom.connectionPill.dataset.state = mode;
  dom.connectionText.textContent = text;
}

function showNotice(message, tone = "warning") {
  if (!message) { dom.globalNotice.classList.add("hidden"); return; }
  dom.globalNotice.textContent = message;
  dom.globalNotice.dataset.tone = tone;
  dom.globalNotice.classList.remove("hidden");
}

function updatePendingAccessibility() {
  const busy = state.pendingCommands.size > 0;
  dom.taskForm.setAttribute("aria-busy", String(busy));
  dom.approvalCard.setAttribute("aria-busy", String(busy));
}

function setPairingProgress(message) {
  dom.pairingProgress.textContent = message;
  dom.pairingProgress.classList.toggle("hidden", !message);
}

function formatClock(timestamp) {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function statusText(snapshot) {
  if (!snapshot) return "已连接，等待你的委托。";
  if (snapshot.connection !== "connected") return "连接暂时中断；受保护操作已停下，恢复后会先同步当前状态。";
  if (snapshot.controlPending) return "正在请求电脑暂停，收到确认前不会继续提交。";
  if (snapshot.question?.question) return `电脑需要你补充：${snapshot.question.question}。请在上方输入答案并发送。`;
  if (snapshot.status === "working") return "电脑正在处理，随时可以说“等一下”或修改要求。";
  if (snapshot.status === "paused") return "已暂停后续操作。你可以修改要求，或等待电脑核对在途结果。";
  if (snapshot.status === "waiting_user") return "请听完当前确认内容，再批准、拒绝或说出修改。";
  if (snapshot.status === "completed") return "这项任务已有结果。需要下一项时，可以重新开始。";
  if (snapshot.status === "cancelled") return "当前任务已取消，没有继续派发。需要新任务时可以重新开始。";
  if (snapshot.status === "disconnected") return "手机与电脑暂时断开，旧确认不会自动恢复。";
  return "已连接，等待你的委托。";
}

const TASK_SCOPE_COPY = {
  read: "当前范围：只查看。电脑只能读取和整理信息。",
  draft: "当前范围：可编辑草稿。电脑不能提交或对外生效。",
  ask_before_commit: "当前范围：提交前问我。每次提交仍要展示确认单并由你决定。",
};

function taskScopeStatus(mode) {
  const limit = state.scopeMaxEffect === "commit" ? "提交前问我" : state.scopeMaxEffect === "draft" ? "可编辑草稿" : "只查看";
  return `${TASK_SCOPE_COPY[mode]} Host 可用上限：${limit}。`;
}

function selectedTaskScope() {
  const requested = dom.taskScope?.value === "draft" || dom.taskScope?.value === "ask_before_commit" ? dom.taskScope.value : "read";
  const rank = { read: 0, draft: 1, ask_before_commit: 2 };
  const maxRank = state.scopeMaxEffect === "commit" ? 2 : state.scopeMaxEffect === "draft" ? 1 : 0;
  const mode = rank[requested] <= maxRank ? requested : maxRank === 1 ? "draft" : "read";
  state.scopeMode = mode;
  return { mode, allowCommit: mode === "ask_before_commit", explicit: true };
}

function applyScopeCapability(scope) {
  const maxEffect = scope?.maxEffect === "commit" || scope?.allowCommit === true
    ? "commit"
    : scope?.maxEffect === "draft" ? "draft" : "read";
  state.scopeMaxEffect = maxEffect;
  if (!dom.taskScope) return;
  const rank = { read: 0, draft: 1, ask_before_commit: 2 };
  const maxRank = maxEffect === "commit" ? 2 : maxEffect === "draft" ? 1 : 0;
  [...dom.taskScope.options].forEach((option) => { option.disabled = rank[option.value] > maxRank; });
  if (rank[state.scopeMode] > maxRank) state.scopeMode = maxRank === 1 ? "draft" : "read";
  if (!state.scopeLocked) dom.taskScope.value = state.scopeMode;
}

function isInitialTaskInput() {
  return state.taskId === "default" || state.pendingTask;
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
    applyScopeCapability(saved);
    state.scopeLocked = true;
    dom.taskScope.value = mode;
    dom.taskScope.disabled = true;
    dom.taskScopeStatus.textContent = taskScopeStatus(mode);
    return;
  }
  const existingTask = snapshot && snapshot.taskId !== "default" && !state.pendingTask;
  if (existingTask) {
    state.scopeMode = "read";
    state.scopeLocked = true;
    dom.taskScope.value = "read";
    dom.taskScope.disabled = true;
    dom.taskScopeStatus.textContent = "电脑没有回报这项旧任务的权限范围，已安全降级为只查看；不会在手机端自行提权。";
    return;
  }
  state.scopeLocked = false;
  applyScopeCapability({ maxEffect: state.scopeMaxEffect, allowCommit: state.scopeMaxEffect === "commit" });
  dom.taskScope.disabled = false;
  dom.taskScope.value = state.scopeMode;
  dom.taskScopeStatus.textContent = taskScopeStatus(state.scopeMode);
}

function eventText(event) {
  const data = event.data || {};
  if (event.type === "control.requested") return "已发出暂停请求，正在阻止后续输入。";
  if (event.type === "control.applied") return "电脑确认已暂停后续操作。";
  if (event.type === "control.uncertain") return "暂停尚未确认，暂不允许提交。";
  if (event.type === "revision.changed") return "已采用最新要求，旧确认内容作废。";
  if (event.type === "decision.recorded") return data.kind === "approve" ? "已记录批准，正在做派发前复查。" : "已记录拒绝，没有向执行器派发。";
  if (event.type === "playback.queued") return "准备朗读新的确认内容。";
  if (event.type === "playback.started") return "开始朗读。";
  if (event.type === "playback.ended") return "确认内容已完整播放。";
  if (event.type === "playback.interrupted" || event.type === "playback.invalidated") return "这次朗读已停止，原确认不能直接使用。";
  if (event.type === "speech.onset") return "检测到你开始说话，已让出播报声音。";
  if (event.type === "speech.final") return `已收到语音：${String(data.text || "")}`;
  if (event.type === "result") return String(data.text || "任务结果已更新。");
  if (event.type === "connection.changed") return data.connection === "connected" ? "连接已恢复，正在同步。" : "连接状态发生变化。";
  if (event.type === "notice") return String(data.text || "");
  return "状态已更新。";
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
    dom.approvalCard.classList.add("hidden");
    if (dom.approvalAvailability) dom.approvalAvailability.textContent = "";
    dom.approvalCard.removeAttribute("data-speech-complete");
    dom.playbackRow.removeAttribute("data-state");
    return;
  }
  dom.approvalCard.classList.remove("hidden");
  dom.approvalTitle.textContent = approval.title || "确认这一步";
  dom.approvalConsequence.textContent = approval.consequence || "请核对这次操作的对象和后果。";
  if (dom.approvalAvailability) {
    dom.approvalAvailability.textContent = approval.buttonAvailable
      ? approval.speechComplete === true
        ? ""
        : "确认单文字内容完整；自动朗读证据不足时，仍可阅读后使用下方按钮决定。"
      : "确认单有内容未完整显示或仍待核实；批准按钮已关闭，请让电脑补齐内容，或先退出/修改。";
  }
  dom.approvalFields.replaceChildren();
  if (approval.target) {
    const target = document.createElement("div");
    target.className = "approval-field";
    const label = document.createElement("dt"); label.textContent = "对象";
    const value = document.createElement("dd"); value.textContent = `${approval.target.displayName || approval.target.kind}（${approval.target.kind}）`;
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
  const decisionPending = pendingCommandKind("approve") || pendingCommandKind("reject");
  dom.approveButton.disabled = !approval.buttonAvailable || state.snapshot?.controlPending || decisionPending;
  dom.rejectButton.disabled = state.snapshot?.controlPending || decisionPending;
  dom.replayButton.disabled = state.snapshot?.connection !== "connected" || pendingCommandKind("replay");
  if (!state.snapshot?.playback) dom.playbackText.textContent = "正在准备朗读……";
}

function updateApprovalPlaybackStatus(approval, playback) {
  if (!approval) return;
  const complete = approval.speechComplete === true;
  dom.approvalCard.dataset.speechComplete = String(complete);
  if (complete) {
    dom.playbackRow.removeAttribute("data-state");
    return;
  }
  dom.playbackRow.dataset.state = "incomplete";
  if (playback?.state === "ended") {
    dom.playbackText.textContent = "已播放，但这张确认单没有完整语音证据；请重听或阅读上方内容后再决定。";
  } else if (playback?.state === "started") {
    dom.playbackText.textContent = "正在朗读，完整语音证据尚未确认；请听完或重听。";
  } else {
    dom.playbackText.textContent = "语音内容尚未完整提供，完整语音证据未确认；请重听或阅读上方确认单。";
  }
}

function renderSnapshot(snapshot) {
  const priorApprovalId = state.snapshot?.approval?.approvalId;
  state.snapshot = snapshot;
  if (snapshot.connection === "offline") setConnection("offline", "等待重新连接");
  else if (snapshot.connection === "reconnecting") setConnection("reconnecting", "暂停尚未确认");
  else if (snapshot.connection === "connected") setConnection("connected", "已连接");
  dom.taskStatus.textContent = statusText(snapshot);
  renderTaskScope(snapshot);
  const canResume = snapshot.connection === "connected" && snapshot.status === "paused" && !snapshot.controlPending;
  dom.resumeButton.classList.toggle("hidden", !canResume);
  dom.resumeButton.disabled = !canResume;
  const canCancel = snapshot.taskId !== "default" && !["completed", "cancelled", "error"].includes(snapshot.status);
  dom.cancelButton.classList.toggle("hidden", !canCancel);
  const canStartNext = !state.taskStarting && ["idle", "completed", "cancelled", "error"].includes(snapshot.status);
  dom.newTaskButton.disabled = !canStartNext;
  dom.nextTaskButton.disabled = !canStartNext;
  if (snapshot.approval && snapshot.approval.approvalId !== priorApprovalId && document.activeElement === document.body) {
    dom.approvalTitle.tabIndex = -1;
    dom.approvalTitle.focus({ preventScroll: true });
  }
  if (snapshot.transcript?.text) {
    dom.transcriptBox.classList.remove("hidden");
    dom.transcriptText.textContent = snapshot.transcript.text;
  }
  renderApproval(snapshot.approval);
  if (snapshot.result) {
    dom.resultCard.classList.remove("hidden");
    dom.resultText.textContent = `${snapshot.result.verified === true ? "已核验结果：" : "任务结果："}${snapshot.result.text}`;
  }
  if (snapshot.playback) {
    state.lastPlaybackId = snapshot.playback.playbackId;
    dom.playbackText.textContent = snapshot.playback.state === "ended" ? "已完整播放。" : snapshot.playback.state === "started" ? "正在朗读……" : snapshot.playback.state === "invalidated" || snapshot.playback.state === "stopped" ? "朗读已停止。" : "准备朗读……";
    if (snapshot.playback.state === "queued" && !state.playbackStarted.has(snapshot.playback.playbackId)) void playPlayback(snapshot.playback);
  }
  updateApprovalPlaybackStatus(snapshot.approval, snapshot.playback);
  dom.syncText.textContent = `已同步 ${formatClock(Date.now())}`;
}

function applyPayload(payload) {
  if (payload?.snapshot?.taskId && payload.snapshot.taskId !== state.taskId) {
    state.taskId = payload.snapshot.taskId;
    state.pendingTask = false;
    sessionStorage.setItem(TASK_KEY, state.taskId);
  }
  if (payload?.snapshot) renderSnapshot(payload.snapshot);
  for (const event of payload?.events || []) {
    if (event.sequence <= state.lastSequence) continue;
    state.lastSequence = Math.max(state.lastSequence, event.sequence);
    addTimeline(event);
    if (event.type === "playback.queued") void playPlayback({ playbackId: event.data?.playbackId, text: event.data?.text, state: "queued" });
    if (event.type === "notice" && event.data?.text) dom.taskStatus.textContent = String(event.data.text);
  }
  if (payload?.snapshot?.eventSequence) state.lastSequence = Math.max(state.lastSequence, payload.snapshot.eventSequence);
}

async function markPlayback(action, playbackId) {
  if (!state.session || !playbackId) return;
  try {
    const payload = await requestJson("/api/phone/playback", { method: "POST", mutating: true, body: JSON.stringify({ taskId: state.taskId, action, playbackId }) });
    applyPayload(payload);
  } catch (error) {
    if (action === "ended") dom.playbackText.textContent = "播放回执未确认，请改用重听或按钮。";
  }
}

async function playPlayback(playback) {
  if (!playback?.playbackId || state.playbackStarted.has(playback.playbackId)) return;
  state.playbackStarted.add(playback.playbackId);
  state.lastPlaybackId = playback.playbackId;
  dom.playbackText.textContent = "正在准备朗读……";
  if ("speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined") {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(String(playback.text || ""));
    utterance.lang = "zh-CN";
    utterance.rate = 0.95;
    utterance.onstart = () => { dom.playbackText.textContent = "正在朗读……你仍然可以开口。"; void markPlayback("started", playback.playbackId); };
    utterance.onend = () => { dom.playbackText.textContent = "已完整播放。"; void markPlayback("ended", playback.playbackId); };
    utterance.onerror = () => { dom.playbackText.textContent = "没有完成播放，请使用重听或读屏。"; void markPlayback("interrupted", playback.playbackId); };
    window.speechSynthesis.speak(utterance);
  } else {
    // Visible text and aria-live remain usable when a browser lacks speech
    // synthesis. Do not report playback start/end: an accessible text fallback
    // is not evidence that the confirmation was heard, so voice approval stays
    // closed until a real audio adapter reports the bound playback events.
    dom.playbackText.textContent = "浏览器不支持自动朗读，请用读屏阅读上方内容。";
  }
}

function stopLocalPlayback() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  state.voiceMetrics.playbackStoppedAt = performance.now();
  if (state.voiceMetrics.onsetAt !== undefined) state.voiceMetrics.onsetToPlaybackStopMs = state.voiceMetrics.playbackStoppedAt - state.voiceMetrics.onsetAt;
  publishVoiceMetrics();
  if (state.lastPlaybackId) void markPlayback("interrupted", state.lastPlaybackId);
}

async function sendCommand(kind, extras = {}) {
  if (!state.session) { showNotice("手机还没有完成配对，请先打开电脑生成的配对链接。"); return undefined; }
  const durable = !["speech_partial"].includes(kind);
  const commandKey = durable ? commandKeyFor(state.taskId, kind, extras) : undefined;
  const prior = commandKey === undefined ? undefined : state.pendingCommands.get(commandKey);
  if (prior) {
    showNotice("上一条操作的回执还没有确认；手机会继续查询同一编号，不会重复提交。", "warning");
    return undefined;
  }
  const command = { commandId: crypto.randomUUID(), taskId: state.taskId, kind, ...extras };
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
    state.pendingCommands.set(commandKey, { commandId: command.commandId, taskId: state.taskId, command });
    updatePendingAccessibility();
  }
  try {
    const payload = await requestJson("/api/phone/commands", { method: "POST", mutating: true, body: JSON.stringify(command) });
    if (commandKey !== undefined) {
      state.pendingCommands.delete(commandKey);
      updatePendingAccessibility();
    }
    state.reconnectFailures = 0;
    setConnection("connected", "已连接");
    applyPayload(payload);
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
    if (commandAt !== undefined) {
      const responseAt = performance.now();
      state.voiceMetrics.pauseResponseAt = responseAt;
      state.voiceMetrics.pauseResponseLatencyMs = responseAt - commandAt;
      state.voiceMetrics.pauseReceiptStatus = error.status === 503 ? "outcome_unknown" : `http_${String(error.status || 0)}`;
      publishVoiceMetrics();
    }
    if (commandKey !== undefined && [400, 401, 404, 409].includes(error.status)) {
      state.pendingCommands.delete(commandKey);
      updatePendingAccessibility();
    }
    handleNetworkError(error);
    if (commandKey !== undefined && ![400, 401, 404, 409].includes(error.status)) {
      showNotice("命令收据尚未确认。连接恢复后会先查询同一编号，不会自动重发批准或提交。", "warning");
    }
    if (error.status === 401) await enterPairing("手机授权已失效，请重新配对。");
    return undefined;
  }
}

function pendingCommandKind(kind) {
  return [...state.pendingCommands.values()].some((pending) => pending.command?.kind === kind);
}

function commandKeyFor(taskId, kind, extras) {
  const stable = {};
  for (const key of ["approvalId", "questionId", "revision", "controlGeneration", "playbackId", "utteranceId", "text", "scope"]) {
    if (extras[key] !== undefined) stable[key] = extras[key];
  }
  return JSON.stringify({ taskId, kind, ...stable });
}

async function syncPendingReceipts() {
  if (!state.session || state.pendingCommands.size === 0) return;
  for (const [key, pending] of [...state.pendingCommands]) {
    try {
      const payload = await requestJson(`/api/phone/commands/${encodeURIComponent(pending.commandId)}?taskId=${encodeURIComponent(pending.taskId)}`);
      state.pendingCommands.delete(key);
      updatePendingAccessibility();
      applyPayload(payload);
    } catch (error) {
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
  try {
    await syncPendingReceipts();
    const payload = await requestJson(`/api/phone/state?taskId=${encodeURIComponent(state.taskId)}&after=${state.lastSequence}`);
    state.reconnectFailures = 0;
    setConnection("connected", "已连接");
    showNotice("");
    applyPayload(payload);
  } catch (error) {
    if (error.status === 404 && error.code === "TASK_NOT_FOUND") {
      state.reconnectFailures = 0;
      setConnection("connected", "已连接");
      dom.taskStatus.textContent = "已连接，等待你的委托。";
      showNotice("");
      return;
    }
    state.reconnectFailures += 1;
    handleNetworkError(error);
    if (error.status === 401) await enterPairing("手机授权已失效，请重新配对。");
  }
}

function handleNetworkError(error) {
  const mode = error?.status === 0 || state.reconnectFailures > 0 ? "reconnecting" : "offline";
  setConnection(mode, mode === "reconnecting" ? "正在重连" : "连接异常");
  if (state.reconnectFailures >= 2) showNotice(error?.message || "连接中断。受保护操作已暂停，恢复后先同步状态。");
}

async function submitTask(event) {
  event.preventDefault();
  if (state.sending) return;
  const text = dom.taskInput.value.trim();
  if (!text) { dom.taskInput.focus(); return; }
  state.sending = true;
  dom.sendTaskButton.disabled = true;
  await sendCommand("text", { text, ...currentQuestionCommandExtras(), ...(isInitialTaskInput() ? { scope: selectedTaskScope() } : {}) });
  state.sending = false;
  dom.sendTaskButton.disabled = false;
  dom.taskInput.focus();
}

async function approve() {
  const approval = state.snapshot?.approval;
  if (!approval) return;
  await sendCommand("approve", { approvalId: approval.approvalId, revision: approval.revision });
  dom.taskInput.focus();
}

async function reject() {
  const approval = state.snapshot?.approval;
  if (!approval) return;
  await sendCommand("reject", { approvalId: approval.approvalId, revision: approval.revision });
  dom.taskInput.focus();
}

async function replay() {
  const approval = state.snapshot?.approval;
  if (!approval) return;
  stopLocalPlayback();
  await sendCommand("replay", { approvalId: approval.approvalId, revision: approval.revision });
}

async function urgentStop() {
  if (pendingCommandKind("urgent_stop")) return;
  dom.stopButton.disabled = true;
  stopLocalPlayback();
  try {
    await sendCommand("urgent_stop", { revision: state.snapshot?.revision, controlGeneration: state.snapshot?.controlGeneration });
    setVoiceStatus("已请求暂停；收到电脑确认前不会继续提交。", "error");
  } finally {
    dom.stopButton.disabled = false;
  }
}

async function resumeTask() {
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.status !== "paused" || snapshot.connection !== "connected") return;
  if (pendingCommandKind("resume")) return;
  dom.resumeButton.disabled = true;
  try { await sendCommand("resume", { revision: snapshot.revision, controlGeneration: snapshot.controlGeneration }); }
  finally { dom.resumeButton.disabled = false; }
}

async function cancelTask() {
  const snapshot = state.snapshot;
  if (!snapshot || snapshot.taskId === "default" || ["completed", "cancelled", "error"].includes(snapshot.status)) return;
  if (typeof window.confirm === "function" && !window.confirm("确定取消当前任务吗？这会撤销当前确认并停止后续派发。")) return;
  if (pendingCommandKind("cancel")) return;
  dom.cancelButton.disabled = true;
  try { await sendCommand("cancel", { revision: snapshot.revision, controlGeneration: snapshot.controlGeneration }); }
  finally { dom.cancelButton.disabled = false; }
}

function setVoiceStatus(text, mode = "idle") {
  dom.voiceStatus.textContent = text;
  dom.voiceStrip.dataset.state = mode;
}

function updateVoiceDisclosure(capabilities) {
  if (!dom.voiceDisclosure) return;
  if (capabilities?.available) {
    const provider = String(capabilities.provider || "电脑配置的语音识别服务");
    dom.voiceDisclosure.textContent = `开启后，麦克风音频会分包发送到 ${provider} 进行当前任务转写；不想发送音频时，可以直接输入文字。`;
    return;
  }
  dom.voiceDisclosure.textContent = "电脑 Host 未配置可用的语音识别服务。若浏览器提供自身语音入口，音频将由浏览器的语音服务处理；不想发送音频时，可以直接输入文字。";
}

function confirmVoiceDestination() {
  if (state.voiceDisclosureAccepted) return true;
  const destination = state.voiceCapabilities?.available
    ? String(state.voiceCapabilities.provider || "电脑配置的语音识别服务")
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

function clearVoiceOnset() {
  state.utteranceId = undefined;
  state.voiceOnset = undefined;
  state.voiceOnsetPromise = undefined;
}

function voiceOnsetConfirmed() {
  return state.voiceOnset?.accepted === true
    && state.voiceOnset.utteranceId === state.utteranceId;
}

// A final transcript may update the visible transcript without becoming a
// voice decision. Never invent an utterance id after the microphone missed the
// onset event: the Host must have accepted this exact id first.
async function submitSpeechTranscript(text) {
  const onset = state.voiceOnset;
  const pendingOnset = state.voiceOnsetPromise;
  if (pendingOnset) await pendingOnset;
  if (state.voiceOnset !== onset || !voiceOnsetConfirmed()) {
    if (state.snapshot?.approval) {
      setVoiceStatus("这次语音没有确认有效的开始记录，未提交批准。请重听后再说，或使用按钮。", "error");
      showNotice("没有有效的语音开始记录，本次内容不能批准当前确认单。请重听后再说，或用按钮决定。", "warning");
    } else {
      setVoiceStatus("已转写，但没有确认语音开始；正在按普通文字委托处理。", "error");
      await sendCommand("text", { text, ...currentQuestionCommandExtras(), ...(isInitialTaskInput() ? { scope: selectedTaskScope() } : {}) });
    }
    clearVoiceOnset();
    return;
  }
  const approval = state.snapshot?.approval;
  const playback = state.snapshot?.playback;
  await sendCommand("speech_final", {
    utteranceId: onset.utteranceId,
    text,
    ...currentQuestionCommandExtras(),
    ...(isInitialTaskInput() ? { scope: selectedTaskScope() } : {}),
    ...(approval ? { approvalId: approval.approvalId, revision: approval.revision } : {}),
    ...(playback ? { playbackId: playback.playbackId } : {}),
  });
  clearVoiceOnset();
}

function onSpeechOnset() {
  if (state.voiceOnset !== undefined || state.voiceOnsetPromise !== undefined) return;
  const snapshot = state.snapshot;
  const approval = snapshot?.approval;
  const playback = snapshot?.playback;
  const utteranceId = crypto.randomUUID();
  const onset = { utteranceId, accepted: false };
  state.voiceOnset = onset;
  state.utteranceId = utteranceId;
  state.voiceMetrics.onsetAt = performance.now();
  state.voiceMetrics.uploadBacklogAtOnset = Math.max(0, state.voiceMetrics.chunksQueued - state.voiceMetrics.chunksSent);
  publishVoiceMetrics();
  stopLocalPlayback();
  const extras = { utteranceId, ...currentQuestionCommandExtras() };
  // Waiting after a complete playback is the one case where onset remains
  // bound to the approval; the Host otherwise invalidates old content.
  if (snapshot?.status === "waiting_user" && approval && playback?.state === "ended") Object.assign(extras, { approvalId: approval.approvalId, playbackId: playback.playbackId });
  const promise = sendCommand("speech_onset", extras).then((payload) => {
    if (state.voiceOnset !== onset) return false;
    const status = payload?.receipt?.status;
    onset.accepted = status === "accepted" || status === "applied";
    if (onset.accepted) setVoiceStatus("已记录本次说话开始，播报已让开。", "listening");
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

function startRecognition() {
  const Recognition = speechApi();
  if (!Recognition) {
    setVoiceStatus("此浏览器没有连续语音转写。请直接输入文字；不会伪造语音结果。", "error");
    showNotice("手机浏览器没有可用的连续语音识别。当前保留文字、读屏和按钮路径。");
    return false;
  }
  const recognition = new Recognition();
  state.voiceMode = "browser";
  state.recognition = recognition;
  recognition.lang = "zh-CN";
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.onstart = () => { state.voiceActive = true; dom.micButton.textContent = "关闭边播边听"; dom.micButton.setAttribute("aria-pressed", "true"); setVoiceStatus("正在收音；播报期间也可以开口。", "listening"); };
  recognition.onspeechstart = onSpeechOnset;
  recognition.onresult = (event) => {
    let interim = "";
    let finalText = "";
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      const text = result?.[0]?.transcript?.trim() || "";
      if (result.isFinal) finalText += text;
      else interim += text;
    }
    const visible = finalText || interim;
    if (visible) { dom.transcriptBox.classList.remove("hidden"); dom.transcriptText.textContent = visible; }
    if (interim && voiceOnsetConfirmed()) void sendCommand("speech_partial", { utteranceId: state.voiceOnset.utteranceId, text: interim, ...currentQuestionCommandExtras() });
    if (finalText) void submitSpeechTranscript(finalText);
  };
  recognition.onerror = (event) => {
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      state.voiceWanted = false;
      showNotice("浏览器没有授予麦克风或语音识别权限。请允许后重试，或直接输入文字。");
    }
    else if (event.error !== "aborted") showNotice("语音识别暂时中断，请重试或改用文字输入。");
    setVoiceStatus("语音不可用；文字入口仍可使用。", "error");
  };
  recognition.onend = () => {
    if (state.voiceWanted) {
      window.setTimeout(() => { if (state.voiceWanted && state.recognition === recognition) { try { recognition.start(); } catch { /* browser is still closing */ } } }, 220);
      return;
    }
    state.voiceActive = false;
    dom.micButton.textContent = "开启边播边听";
    dom.micButton.setAttribute("aria-pressed", "false");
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
  clearVoiceOnset();
  dom.micButton.textContent = "开启边播边听";
  dom.micButton.setAttribute("aria-pressed", "false");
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
  if (rms > .055 && !state.utteranceId) onSpeechOnset();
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
  if (!sessionId || (!state.voiceWanted && !force)) return;
  state.voiceMetrics.chunksQueued += 1;
  publishVoiceMetrics();
  state.voiceUploadTail = state.voiceUploadTail.then(async () => {
    const payload = await requestJson(`/api/voice/sessions/${encodeURIComponent(sessionId)}/chunks`, { method: "POST", mutating: true, body: JSON.stringify({ sequence, dataBase64: bytes, afterEventSequence: state.voiceEventCursor }) });
    state.voiceMetrics.chunksSent += 1;
    publishVoiceMetrics();
    applyVoiceSnapshot(payload);
  }).catch((error) => {
    setVoiceStatus(error.message || "语音上传中断，请改用文字。", "error");
    state.voiceWanted = false;
  });
}

async function startServerVoice() {
  if (!state.session || state.voiceActive) return false;
  try {
    const started = await requestJson("/api/voice/sessions", { method: "POST", mutating: true, body: JSON.stringify({ requestId: crypto.randomUUID() }) });
    state.voiceMode = "server";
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
    if (!state.voiceWanted) {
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
    dom.micButton.textContent = "结束语音委托";
    dom.micButton.setAttribute("aria-pressed", "true");
    setVoiceStatus(`${mode === "audio-worklet" ? "正在收音" : "正在收音（兼容采集）"}；每个音频分包发送前都会先检查插话。`, "listening");
    return true;
  } catch (error) {
    await cancelServerVoice();
    setVoiceStatus(error.message || "电脑端语音服务不可用，请改用文字。", "error");
    return false;
  }
}

async function finishServerVoice() {
  const sessionId = state.voiceSessionId;
  if (!sessionId) return;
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
  try {
    const finished = await requestJson(`/api/voice/sessions/${encodeURIComponent(sessionId)}/finish`, { method: "POST", mutating: true, body: JSON.stringify({ afterEventSequence: state.voiceEventCursor }) });
    applyVoiceSnapshot(finished);
    if (finished.transcript) await submitSpeechTranscript(finished.transcript);
  } catch (error) {
    setVoiceStatus(error.message || "没有得到完整转写，请改用文字。", "error");
  } finally {
    state.voiceSessionId = undefined;
    state.voiceEventCursor = 0;
    state.voiceChunkSequence = 0;
    state.voiceActive = false;
    clearVoiceOnset();
  }
}

async function cancelServerVoice() {
  state.voiceWanted = false;
  const sessionId = state.voiceSessionId;
  const capture = state.voiceCapture;
  state.voiceCapture = undefined;
  if (capture) {
    if (capture.mode === "audio-worklet" && capture.processor.port) capture.processor.port.onmessage = null;
    if (capture.mode !== "audio-worklet") capture.processor.onaudioprocess = null;
    try { capture.source.disconnect(); capture.processor.disconnect(); capture.silent.disconnect(); } catch { /* no-op */ }
    capture.stream.getTracks().forEach((track) => track.stop());
    await capture.context.close().catch(() => undefined);
  }
  state.voiceUploadTail = Promise.resolve();
  if (sessionId) await requestJson(`/api/voice/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: "POST", mutating: true, body: JSON.stringify({ afterEventSequence: state.voiceEventCursor }) }).catch(() => undefined);
  state.voiceSessionId = undefined;
  state.voiceEventCursor = 0;
  state.voiceChunkSequence = 0;
  state.voiceActive = false;
  clearVoiceOnset();
}

function toggleVoice() {
  if (state.voiceWanted) {
    state.voiceWanted = false;
    if (state.voiceMode === "server") void finishServerVoice();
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
  clearSession();
  state.scopeMode = "read";
  state.scopeLocked = false;
  state.scopeMaxEffect = "read";
  if (state.voiceMode === "server") void cancelServerVoice();
  else stopRecognition();
  dom.taskCard.classList.add("hidden");
  dom.approvalCard.classList.add("hidden");
  dom.resultCard.classList.add("hidden");
  dom.pairingCard.classList.remove("hidden");
  setConnection("offline", "需要配对");
  if (message) setPairingProgress(message);
  if (state.pairToken) await beginPairing(state.pairToken);
}

async function disconnectPhone() {
  if (!state.session) return enterPairing("这台手机尚未配对。");
  if (typeof window.confirm === "function" && !window.confirm("退出这台手机并撤销当前会话吗？当前任务会暂停，之后需要电脑重新批准。")) return;
  await requestJson("/api/phone/disconnect", { method: "POST", mutating: true, body: JSON.stringify({}) }).catch(() => undefined);
  sessionStorage.removeItem(TASK_KEY);
  state.taskId = "default";
  state.snapshot = undefined;
  await enterPairing("已退出这台手机；如需继续，请让电脑重新生成配对链接。");
}

async function beginPairing(token) {
  const deviceName = dom.pairDeviceName.value.trim() || `手机 · ${navigator.platform || "浏览器"}`;
  try {
    const request = await requestJson("/api/pairing/request", { method: "POST", body: JSON.stringify({ token, deviceName }) });
    const requestId = request.requestId;
    setPairingProgress("已把配对请求送到电脑。请在电脑上确认这台手机；本页面会自动等待。\n\n等待期间不会上传麦克风声音。", "info");
    clearInterval(state.pairTimer);
    state.pairTimer = window.setInterval(() => void pollPairing(requestId, token), 900);
    await pollPairing(requestId, token);
  } catch (error) {
    setPairingProgress(error.message || "配对链接无效，请让电脑生成新的链接。");
    showNotice(error.message || "配对没有完成。", "warning");
  }
}

async function pollPairing(requestId, token) {
  try {
    const status = await requestJson(`/api/pairing/requests/${encodeURIComponent(requestId)}?token=${encodeURIComponent(token)}`);
    if (status.status === "approved" && status.session) {
      clearInterval(state.pairTimer);
      saveSession(status.session);
      state.pairToken = undefined;
      history.replaceState({}, document.title, location.pathname);
      setPairingProgress("");
      await enterTaskView();
    } else if (status.status === "rejected" || status.status === "expired") {
      clearInterval(state.pairTimer);
      setPairingProgress(status.status === "expired" ? "配对链接已过期，请让电脑生成新的链接。" : "电脑拒绝了这次配对，请重新确认设备名称后再试。");
    }
  } catch (error) {
    if (error.status === 410 || error.status === 400) { clearInterval(state.pairTimer); setPairingProgress(error.message); }
  }
}

async function enterTaskView() {
  try {
    const bootstrap = await requestJson("/api/phone/bootstrap");
    if (bootstrap.pairingRequired) return enterPairing("手机授权已失效，请重新配对。");
    dom.pairingCard.classList.add("hidden");
    dom.taskCard.classList.remove("hidden");
    state.pendingTask = false;
    setConnection("connected", "已连接");
    state.voiceCapabilities = bootstrap.voice;
    applyScopeCapability(bootstrap.scope);
    state.voiceDisclosureAccepted = false;
    updateVoiceDisclosure(bootstrap.voice);
    if (!bootstrap.voice?.available) setVoiceStatus("电脑端没有配置语音识别；可以直接输入文字，或尝试浏览器自身语音入口。", "idle");
    await pollState();
    clearInterval(state.pollTimer);
    state.pollTimer = window.setInterval(() => void pollState(), 900);
  } catch (error) {
    handleNetworkError(error);
    if (error.status === 401) return enterPairing(error.message);
    showNotice(error.message || "电脑服务暂时不可用。", "warning");
  }
}

async function startNextTask() {
  if (state.taskStarting || state.pendingTask || (state.snapshot && !["idle", "completed", "cancelled", "error"].includes(state.snapshot.status))) {
    showNotice("当前任务还没有结束，请先继续、修改、暂停或等待结果。", "warning");
    return;
  }
  state.taskStarting = true;
  dom.newTaskButton.disabled = true;
  dom.nextTaskButton.disabled = true;
  try {
    const result = await requestJson("/api/phone/tasks/new", { method: "POST", mutating: true, body: JSON.stringify({ scope: selectedTaskScope() }) });
    if (result.taskId) {
      state.taskId = result.taskId;
      state.pendingTask = true;
      sessionStorage.setItem(TASK_KEY, state.taskId);
      state.lastSequence = 0;
      dom.timeline.replaceChildren();
      dom.resultCard.classList.add("hidden");
      applyPayload(result);
      dom.taskInput.value = "";
      dom.taskInput.focus();
      return;
    }
  } catch (error) {
    showNotice(error.message || "电脑端尚未准备好下一项任务。", "warning");
  } finally {
    state.taskStarting = false;
    if (!state.snapshot) {
      dom.newTaskButton.disabled = false;
      dom.nextTaskButton.disabled = false;
    }
  }
}

dom.taskForm.addEventListener("submit", submitTask);
dom.taskScope?.addEventListener("change", () => { state.scopeMode = selectedTaskScope().mode; if (dom.taskScopeStatus) dom.taskScopeStatus.textContent = taskScopeStatus(state.scopeMode); });
dom.approveButton.addEventListener("click", () => void approve());
dom.rejectButton.addEventListener("click", () => void reject());
dom.replayButton.addEventListener("click", () => void replay());
dom.stopButton.addEventListener("click", () => void urgentStop());
dom.resumeButton.addEventListener("click", () => void resumeTask());
dom.cancelButton.addEventListener("click", () => void cancelTask());
dom.micButton.addEventListener("click", toggleVoice);
dom.newTaskButton.addEventListener("click", () => void startNextTask());
dom.nextTaskButton.addEventListener("click", () => void startNextTask());
dom.pairRetryButton.addEventListener("click", () => state.pairToken ? void beginPairing(state.pairToken) : setPairingProgress("请从电脑生成的配对链接进入此页面。"));
dom.connectionHelpButton.addEventListener("click", () => showNotice("请确认电脑 Host 仍在运行、手机仍打开配对链接，并检查当前网络是否允许手机访问电脑。连接恢复后，手机会先同步状态；旧批准不会自动恢复。", "warning"));
dom.disconnectButton.addEventListener("click", () => void disconnectPhone());

if (!state.pairToken && !state.session) setPairingProgress("请从电脑上的一次性 HTTPS 配对链接进入此页。没有链接时，手机不能自行发现电脑。");
if (state.pairToken) void beginPairing(state.pairToken);
else if (state.session) void enterTaskView();
else setConnection("offline", "需要配对");

