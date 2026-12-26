const READY_STATES = new Set(["ready", "available", "collected", "complete", "completed", "succeeded"]);
const PENDING_STATES = new Set(["queued", "starting", "running", "processing", "uploading", "collecting", "pending"]);
const FAILED_STATES = new Set(["failed", "error", "unavailable", "expired"]);

/**
 * Render the separately-authorized cloud document handoff.
 *
 * The task result is the source of truth for whether a document was requested;
 * this module only fetches public metadata and bytes for the current task. It
 * never turns a GUI result or a screenshot into a file claim.
 */
export function createCloudDelivery({ root, requestInfo, download }) {
  if (!root) return { render() {}, clear() {} };
  let currentKey = "";
  let currentMetadata;
  let currentObjectUrl;
  let loading = false;

  function clear() {
    currentKey = "";
    currentMetadata = undefined;
    loading = false;
    revokeObjectUrl();
    root.replaceChildren();
    root.classList.add("hidden");
  }

  function revokeObjectUrl() {
    if (currentObjectUrl && typeof URL?.revokeObjectURL === "function") {
      try { URL.revokeObjectURL(currentObjectUrl); } catch { /* optional cleanup */ }
    }
    currentObjectUrl = undefined;
  }

  function renderShell(snapshot) {
    root.classList.remove("hidden");
    root.replaceChildren();
    const heading = document.createElement("h3");
    heading.className = "cloud-delivery-title";
    heading.textContent = "云电脑文档";
    const note = document.createElement("p");
    note.className = "cloud-delivery-note";
    note.textContent = "文档准备好后，手机会显示下载入口。文件只在当前配对会话的保留时间内可取回。";
    const status = document.createElement("p");
    status.className = "cloud-delivery-status";
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    const details = document.createElement("dl");
    details.className = "cloud-delivery-details";
    const actions = document.createElement("div");
    actions.className = "cloud-delivery-actions";
    root.append(heading, note, status, details, actions);
    return { status, details, actions, snapshot };
  }

  function setStatus(element, text, tone = "") {
    element.textContent = text;
    if (tone) element.dataset.tone = tone;
    else delete element.dataset.tone;
  }

  function addDetail(details, label, value) {
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = value;
    details.append(term, description);
  }

  function renderMetadata(view, metadata) {
    view.details.replaceChildren();
    view.actions.replaceChildren();
    currentMetadata = metadata;
    const filename = metadata?.filename || "未命名 DOCX";
    const size = Number.isSafeInteger(metadata?.size) && metadata.size >= 0 ? metadata.size : undefined;
    addDetail(view.details, "文件", filename);
    if (size !== undefined) addDetail(view.details, "大小", formatBytes(size));
    const status = metadata?.status;
    if (FAILED_STATES.has(status)) {
      setStatus(view.status, "这次没有可下载的文档，原任务结果仍在。你可以稍后重试。", "error");
      return;
    }
    if (metadata.expiresAt) addDetail(view.details, "可下载至", formatExpiry(metadata.expiresAt));
    if (!metadata?.available || !filename || size === undefined) {
      setStatus(view.status, PENDING_STATES.has(status)
        ? "文档还在准备中，完成后再下载。"
        : "文档还在准备中，完成后再下载。", "pending");
      addRefreshButton(view, "刷新文档状态");
      return;
    }
    if (!READY_STATES.has(status) && status !== undefined) {
      setStatus(view.status, "文档还在准备中，完成后再下载。", "pending");
      addRefreshButton(view, "刷新文档状态");
      return;
    }
    setStatus(view.status, "文档已收取，可以下载到手机。", "ready");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button button-primary cloud-download-button";
    button.textContent = "下载文档";
    button.setAttribute("aria-label", `下载云电脑文档：${filename}`);
    button.addEventListener("click", () => void downloadDocument(view, button));
    view.actions.append(button);
  }

  function addRefreshButton(view, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "text-button cloud-refresh-button";
    button.textContent = label;
    button.addEventListener("click", () => void refresh(view.snapshot, view));
    view.actions.append(button);
  }

  async function refresh(snapshot, view = renderShell(snapshot)) {
    if (!requestInfo || loading || !snapshot?.taskId) return;
    loading = true;
    setStatus(view.status, "正在读取云端文档状态……", "pending");
    try {
      const response = await requestInfo(snapshot.taskId);
      if (!response) {
        setStatus(view.status, "暂时没有可取回的文档。原任务结果仍在，可以稍后再试。", "error");
        addRefreshButton(view, "重新读取文档状态");
        return;
      }
      const metadata = normalizeMetadata(response?.document ?? response);
      renderMetadata(view, metadata);
    } catch {
      setStatus(view.status, "暂时无法读取文档状态。请稍后再试，原任务不会重复执行。", "error");
      addRefreshButton(view, "重新读取文档状态");
    } finally {
      loading = false;
    }
  }

  async function downloadDocument(view, button) {
    if (!download || !currentMetadata?.filename || !view.snapshot?.taskId || button.disabled) return;
    button.disabled = true;
    setStatus(view.status, "正在读取文档……", "pending");
    try {
      const result = await download(view.snapshot.taskId);
      const blob = result?.blob;
      if (!blob || blob.size === 0) throw new Error("empty document");
      const expected = currentMetadata.size;
      if (Number.isSafeInteger(expected) && expected !== blob.size) {
        throw new Error("document size mismatch");
      }
      revokeObjectUrl();
      currentObjectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = currentObjectUrl;
      anchor.download = currentMetadata.filename;
      anchor.target = "_blank";
      anchor.rel = "noopener";
      anchor.className = "cloud-download-link";
      anchor.textContent = "再次下载文档";
      anchor.setAttribute("aria-label", `再次下载云电脑文档：${currentMetadata.filename}`);
      anchor.addEventListener("click", () => setStatus(view.status, "已准备下载文档；若 Safari 打开预览，请在预览中使用分享或下载。", "ready"));
      view.actions.replaceChildren(anchor);
      setStatus(view.status, `已读取 ${formatBytes(blob.size)}，可以保存到手机。`, "ready");
      // Keep an explicit link in the UI for Safari, while attempting the
      // gesture-preserving download once. The link remains if the browser
      // chooses a preview instead of a download shelf.
      anchor.click();
    } catch {
      setStatus(view.status, "文档没有完整取回，暂不能下载。请稍后重试。", "error");
      button.disabled = false;
    }
  }

  async function render(snapshot, { isCloudDocumentTask = false, metadata: prefetchedMetadata } = {}) {
    const result = snapshot?.result;
    const embedded = normalizeMetadata(result?.document ?? result?.artifact ?? snapshot?.document ?? prefetchedMetadata);
    const eligible = isCloudDocumentTask === true || result?.cloudDocument === true || embedded !== undefined;
    if (!eligible || snapshot?.status !== "completed" || !snapshot?.taskId) {
      clear();
      return;
    }
    const key = `${snapshot.taskId}:${snapshot.revision ?? ""}:${JSON.stringify(embedded ?? {})}`;
    if (key === currentKey) return;
    currentKey = key;
    revokeObjectUrl();
    const view = renderShell(snapshot);
    if (embedded) renderMetadata(view, embedded);
    else await refresh(snapshot, view);
  }

  return { render, clear };
}

function normalizeMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value;
  const filename = typeof raw.filename === "string" && raw.filename.trim()
    ? raw.filename.trim()
    : typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined;
  const rawSize = raw.size;
  const size = Number.isSafeInteger(rawSize) && rawSize >= 0
    ? rawSize
    : typeof rawSize === "string" && /^\d+$/u.test(rawSize) ? Number(rawSize) : undefined;
  const status = typeof raw.status === "string" ? raw.status.toLocaleLowerCase("en-US") : undefined;
  const expiresAt = Number.isSafeInteger(raw.expiresAt) && raw.expiresAt > 0
    ? raw.expiresAt
    : typeof raw.expiresAt === "string" && /^\d+$/u.test(raw.expiresAt) ? Number(raw.expiresAt) : undefined;
  const available = raw.available === true
    || raw.ready === true
    || READY_STATES.has(status)
    || (typeof raw.documentId === "string" && filename !== undefined && size !== undefined);
  return {
    ...(typeof raw.documentId === "string" && raw.documentId.trim() ? { documentId: raw.documentId.trim() } : {}),
    ...(filename === undefined ? {} : { filename }),
    ...(size === undefined ? {} : { size }),
    ...(status === undefined ? {} : { status }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    available,
  };
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 0) return "未知大小";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(value >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

function formatExpiry(timestamp) {
  try {
    return new Date(timestamp).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return "当前配对会话内";
  }
}
