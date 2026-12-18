const dom = {
  connection: document.querySelector("#manageConnection"),
  connectionText: document.querySelector("#manageConnectionText"),
  newChallenge: document.querySelector("#newChallengeButton"),
  challengeResult: document.querySelector("#challengeResult"),
  challengeCode: document.querySelector("#challengeCode"),
  challengeUrl: document.querySelector("#challengeUrl"),
  challengeExpiry: document.querySelector("#challengeExpiry"),
  copyChallenge: document.querySelector("#copyChallengeButton"),
  refresh: document.querySelector("#refreshRequestsButton"),
  requestsMessage: document.querySelector("#requestsMessage"),
  requestList: document.querySelector("#requestList"),
  devicesMessage: document.querySelector("#devicesMessage"),
  deviceList: document.querySelector("#deviceList"),
  refreshDevices: document.querySelector("#refreshDevicesButton"),
};

let currentChallenge;

async function request(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { Accept: "application/json", ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) }, cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || body?.message || body?.error || `HTTP ${response.status}`);
  return body;
}

function setConnection(connected, message) {
  dom.connection.dataset.state = connected ? "connected" : "offline";
  dom.connectionText.textContent = message;
}

function formatExpiry(value) {
  return value ? `有效期至 ${new Date(value).toLocaleString("zh-CN")}` : "";
}

async function createChallenge() {
  dom.newChallenge.disabled = true;
  try {
    currentChallenge = await request("/api/pairing/challenge");
    dom.challengeResult.classList.remove("hidden");
    dom.challengeCode.textContent = currentChallenge.code || "——";
    dom.challengeUrl.value = currentChallenge.pairingUrl || "";
    dom.challengeExpiry.textContent = formatExpiry(currentChallenge.expiresAt);
    setConnection(true, "Host 已连接");
  } catch (error) {
    setConnection(false, "配对接口不可用");
    dom.challengeExpiry.textContent = `没有生成链接：${error.message}。请确认在电脑 Host 上打开本页。`;
  } finally { dom.newChallenge.disabled = false; }
}

async function refreshRequests() {
  try {
    const result = await request("/api/pairing/sessions");
    const pending = result.pending || [];
    dom.requestList.replaceChildren();
    dom.requestsMessage.textContent = pending.length ? `有 ${pending.length} 台手机等待确认。` : "还没有新的配对请求。";
    for (const item of pending) renderRequest(item);
    renderDevices(result.devices || []);
    setConnection(true, "Host 已连接");
  } catch (error) {
    setConnection(false, "配对接口不可用");
    dom.requestsMessage.textContent = `无法读取请求：${error.message}`;
  }
}

function renderDevices(devices) {
  dom.deviceList.replaceChildren();
  dom.devicesMessage.textContent = devices.length ? `已有 ${devices.length} 台手机获得控制权。锁屏超时只会暂停任务；要彻底退出，请在这里撤权。` : "还没有已授权手机。";
  for (const item of devices) {
    const row = document.createElement("article");
    row.className = "request-row";
    const detail = document.createElement("div");
    const title = document.createElement("strong"); title.textContent = item.deviceName || "未命名手机";
    const meta = document.createElement("p"); meta.className = "help-text"; meta.textContent = `最近连接 ${new Date(item.lastSeenAt).toLocaleTimeString("zh-CN")} · 会话到期 ${new Date(item.expiresAt).toLocaleString("zh-CN")}`;
    detail.append(title, meta);
    const revoke = document.createElement("button"); revoke.className = "button button-danger"; revoke.type = "button"; revoke.textContent = "撤销设备";
    revoke.addEventListener("click", () => void revokeDevice(item));
    row.append(detail, revoke);
    dom.deviceList.append(row);
  }
}

async function revokeDevice(item) {
  if (!window.confirm(`确定撤销“${item.deviceName || "这台手机"}”的控制权吗？当前任务会暂停，手机需要重新配对。`)) return;
  try {
    await request(`/api/pairing/sessions/${encodeURIComponent(item.sessionId)}`, { method: "POST", body: JSON.stringify({ action: "revoke" }) });
    await refreshRequests();
  } catch (error) { dom.devicesMessage.textContent = `撤权没有完成：${error.message}`; }
}

function renderRequest(item) {
  const row = document.createElement("article");
  row.className = "request-row";
  const detail = document.createElement("div");
  const title = document.createElement("strong"); title.textContent = item.deviceName || "未命名手机";
  const meta = document.createElement("p"); meta.className = "help-text"; meta.textContent = `请求于 ${new Date(item.createdAt).toLocaleTimeString("zh-CN")} · 过期 ${new Date(item.expiresAt).toLocaleTimeString("zh-CN")}`;
  detail.append(title, meta);
  const actions = document.createElement("div"); actions.className = "request-actions";
  const reject = document.createElement("button"); reject.className = "button button-danger"; reject.type = "button"; reject.textContent = "拒绝";
  const approve = document.createElement("button"); approve.className = "button button-primary"; approve.type = "button"; approve.textContent = "允许这台手机";
  reject.addEventListener("click", () => void decide(item.requestId, "reject"));
  approve.addEventListener("click", () => void decide(item.requestId, "approve"));
  actions.append(reject, approve);
  row.append(detail, actions);
  dom.requestList.append(row);
}

async function decide(requestId, action) {
  try {
    await request(`/api/pairing/requests/${encodeURIComponent(requestId)}`, { method: "POST", body: JSON.stringify({ action }) });
    await refreshRequests();
  } catch (error) { dom.requestsMessage.textContent = `操作没有完成：${error.message}`; }
}

dom.newChallenge.addEventListener("click", () => void createChallenge());
dom.refresh.addEventListener("click", () => void refreshRequests());
dom.refreshDevices.addEventListener("click", () => void refreshRequests());
dom.copyChallenge.addEventListener("click", async () => {
  if (!dom.challengeUrl.value) return;
  try { await navigator.clipboard.writeText(dom.challengeUrl.value); dom.copyChallenge.textContent = "已复制"; window.setTimeout(() => { dom.copyChallenge.textContent = "复制"; }, 1_500); }
  catch { dom.challengeUrl.select(); document.execCommand("copy"); }
});

void refreshRequests();
window.setInterval(() => void refreshRequests(), 1_500);
