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

  function clear() {
    currentKey = "";
    currentMetadata = undefined;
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
    // Prepare the authenticated bytes before painting the link. A tap then
    // triggers the browser's native download without an async popup.
    void prepareDocument(view, metadata);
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
    if (!requestInfo || view.loading || !snapshot?.taskId) return;
    view.loading = true;
    setStatus(view.status, "正在读取云端文档状态……", "pending");
    try {
      const response = await requestInfo(snapshot.taskId);
      if (!root.contains(view.actions)) return;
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
      view.loading = false;
    }
  }

  async function prepareDocument(view, metadata) {
    if (!download || !metadata?.filename || !view.snapshot?.taskId) return;
    const isCurrent = () => metadata === currentMetadata && root.contains(view.actions);
    view.actions.replaceChildren();
    setStatus(view.status, "正在读取文档……", "pending");
    try {
      const result = await download(view.snapshot.taskId);
      if (!isCurrent()) return;
      const blob = result?.blob;
      if (!blob || blob.size === 0) throw new Error("empty document");
      const expected = metadata.size;
      if (Number.isSafeInteger(expected) && expected !== blob.size) {
        throw new Error("document size mismatch");
      }
      revokeObjectUrl();
      currentObjectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = currentObjectUrl;
      anchor.download = metadata.filename;
      anchor.rel = "noopener";
      anchor.className = "button button-primary cloud-download-button cloud-download-link";
      anchor.textContent = "下载文档";
      anchor.setAttribute("aria-label", `下载云电脑文档：${metadata.filename}`);
      view.actions.append(anchor);
      let fallback;
      anchor.addEventListener("click", (event) => {
        if (!isCurrent()) { event.preventDefault(); return; }
        setStatus(view.status, "已准备下载文档，请在浏览器下载记录中查看。" + (fallback ? "若没有记录，可用系统分享保存。" : ""), "ready");
        if (fallback && !fallback.isConnected) view.actions.append(fallback);
      });
      // The original tap's activation may have expired while fetching bytes.
      // Share only a File on a fresh user gesture, never an authenticated URL.
      let file;
      if (typeof navigator.share === "function" && typeof File === "function") {
        try {
          const candidate = new File([blob], metadata.filename, { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
          if (typeof navigator.canShare === "function" && navigator.canShare({ files: [candidate] })) file = candidate;
        } catch { /* Retain a normal download link on unsupported browsers. */ }
      }
      if (file) {
        const share = document.createElement("button");
        share.className = "text-button cloud-file-share";
        share.type = "button";
        share.textContent = "没下载成功？用系统分享保存";
        share.addEventListener("click", async () => {
          if (!isCurrent() || share.disabled) return;
          share.disabled = true;
          try {
            await navigator.share({ files: [file] });
            if (isCurrent()) setStatus(view.status, "已交给系统处理。请到刚才选择的位置查看文件。", "ready");
          } catch (error) {
            if (isCurrent()) setStatus(view.status, error?.name === "AbortError"
              ? "已取消分享，可重新选择保存位置。"
              : "浏览器未能打开系统分享，请尝试浏览器下载。", "warning");
          } finally { share.disabled = false; }
        });
        fallback = share;
      }
      setStatus(view.status, "文档已收取，点一下即可下载。", "ready");
    } catch {
      if (!isCurrent()) return;
      setStatus(view.status, "云端文档已收取，手机尚未取回完整文件。请重试。", "error");
      addRefreshButton(view, "重新读取文档");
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
