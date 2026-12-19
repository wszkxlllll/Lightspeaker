/**
 * Narrow, browser-only handoff for the phone result card.
 *
 * The Host/UI owns task state.  This module receives one already-projected
 * public result and an opaque binding token; it never reads global state,
 * session/local storage, task identifiers, approval drafts, or private
 * evidence.  A caller must create a fresh token with `bind()` when the person,
 * task, or current result version changes:
 *
 *   const handoff = createResultHandoff({ root: document.querySelector("#resultHandoff") });
 *   let binding = handoff.bind();
 *   handoff.render({
 *     text: result.text,
 *     sourceUrl: result.sourceUrl,
 *     outcome: result.outcome,
 *   }, binding);
 *
 * A late callback carrying an older token is ignored.  Only the two buttons
 * created here perform local save or system share, so neither operation is
 * automatic.  The file is a plain UTF-8 `.txt` memo; no cloud file or upload
 * is created.
 */

const FILE_NAME = "lightspeaker-result.txt";
const SHARE_TITLE = "光语者公开结果";
let handoffInstanceSequence = 0;

const INVALID_MESSAGES = Object.freeze({
  missing: "当前结果尚未准备好，暂不能保存或分享。",
  text: "当前结果没有可保存的公开文字，暂不能保存或分享。",
  source: "当前结果没有可核验的公开来源，暂不能保存或分享。",
  verified: "当前结果已明确标记为未核验，暂不能保存或分享。",
  outcome: "当前公开结果不允许保存或分享。",
});

/**
 * Keep the source projection public and useful without carrying query values
 * (which may contain private search terms or opaque server data).
 */
export function publicSourceUrl(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (!/^https?:$/u.test(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname) return undefined;
    const hostname = parsed.hostname.toLowerCase();
    if (isPrivateHostname(hostname)) return undefined;
    parsed.search = "";
    parsed.hash = "";
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function isPrivateHostname(hostname) {
  const normalized = hostname.replace(/^\[|\]$/gu, "");
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".local") || normalized.endsWith(".internal") || normalized === "::1") return true;
  const octets = normalized.split(".");
  if (octets.length !== 4 || octets.some((part) => !/^\d+$/u.test(part))) return false;
  const numbers = octets.map((part) => Number(part));
  if (numbers.some((part) => part < 0 || part > 255)) return true;
  return numbers[0] === 10
    || numbers[0] === 127
    || (numbers[0] === 172 && numbers[1] >= 16 && numbers[1] <= 31)
    || (numbers[0] === 192 && numbers[1] === 168)
    || (numbers[0] === 169 && numbers[1] === 254)
    || (numbers[0] === 0);
}

/**
 * Whitelist only the current public result text and source.  The upstream
 * presenter decides whether the result is eligible; this module only rejects
 * an explicitly non-successful outcome and never evaluates approval state.
 */
export function normalizePublicResult(input) {
  if (!input || typeof input !== "object") return { ok: false, reason: "missing", message: INVALID_MESSAGES.missing };
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) return { ok: false, reason: "text", message: INVALID_MESSAGES.text };
  const sourceUrl = publicSourceUrl(input.sourceUrl);
  if (!sourceUrl) return { ok: false, reason: "source", message: INVALID_MESSAGES.source };
  if (input.verified === false) return { ok: false, reason: "verified", message: INVALID_MESSAGES.verified };

  const outcome = typeof input.outcome === "string" ? input.outcome.trim().toLowerCase() : "";
  if (outcome && outcome !== "succeeded") return { ok: false, reason: "outcome", message: INVALID_MESSAGES.outcome };

  return { ok: true, value: { text, sourceUrl } };
}

export function formatResultMemo(result) {
  return `${result.text}\n\n来源：${result.sourceUrl}\n`;
}

function setHidden(element, hidden) {
  if (!element) return;
  element.hidden = hidden;
  element.classList?.toggle?.("hidden", hidden);
}

function setAttribute(element, name, value) {
  element?.setAttribute?.(name, value);
}

function hasFunction(value, name) {
  return value !== null && value !== undefined && typeof value[name] === "function";
}

function cancellationError(error) {
  const name = typeof error?.name === "string" ? error.name : "";
  const message = typeof error?.message === "string" ? error.message : "";
  return /abort|cancel|取消/iu.test(`${name} ${message}`);
}

function resolveRoot(root, ownerDocument) {
  if (typeof root !== "string") return root ?? null;
  return ownerDocument?.querySelector?.(root) ?? null;
}

/**
 * Build the optional handoff controls inside `root`.
 *
 * `onStatus` receives only `{ kind, message }`; it never receives the result,
 * URL, binding token, or any other task data.  The returned object is safe to
 * create even when the optional root, Blob API, or navigator.share is absent.
 */
export function createResultHandoff({
  root,
  document: ownerDocument = globalThis.document,
  navigator: ownerNavigator = globalThis.navigator,
  urlApi = globalThis.URL,
  Blob: BlobConstructor = globalThis.Blob,
  onStatus = () => undefined,
} = {}) {
  const rootElement = resolveRoot(root, ownerDocument);
  const canCreateBlob = typeof BlobConstructor === "function";
  const canCreateObjectUrl = hasFunction(urlApi, "createObjectURL");
  const canSave = canCreateBlob && canCreateObjectUrl && Boolean(ownerDocument?.createElement);
  const canShare = hasFunction(ownerNavigator, "share");
  let disposed = false;
  let currentToken = null;
  let currentResult;
  let generation = 0;
  let ui;
  const titleId = `result-handoff-title-${++handoffInstanceSequence}`;

  const report = (kind, message) => {
    if (ui?.status && ui.status.textContent !== message) ui.status.textContent = message;
    try { onStatus({ kind, message }); } catch { /* status consumers are advisory */ }
  };

  const setActionsVisible = (visible) => {
    setHidden(ui?.saveButton, !visible || !canSave);
    setHidden(ui?.shareButton, !visible || !canShare);
  };

  const hideSection = () => setHidden(ui?.section, true);

  const showSection = () => setHidden(ui?.section, false);

  const buildUi = () => {
    if (!rootElement || !ownerDocument?.createElement || ui) return;
    try {
      const section = ownerDocument.createElement("section");
      section.className = "result-handoff";
      setAttribute(section, "data-result-handoff", "true");
      setAttribute(section, "aria-labelledby", titleId);

      const title = ownerDocument.createElement("h3");
      title.className = "result-handoff-title";
      title.textContent = "带走这份公开结果";
      setAttribute(title, "id", titleId);
      setAttribute(title, "data-result-handoff-title", "true");

      const note = ownerDocument.createElement("p");
      note.className = "result-handoff-note";
      note.textContent = "保存到本地；分享由你选择，可随时取消。";
      setAttribute(note, "data-result-handoff-note", "true");

      const details = ownerDocument.createElement("details");
      details.className = "result-handoff-details";
      setAttribute(details, "data-result-handoff-details", "true");
      const detailsSummary = ownerDocument.createElement("summary");
      detailsSummary.textContent = "说明";
      const detailsText = ownerDocument.createElement("p");
      setAttribute(detailsText, "data-result-handoff-details-text", "true");
      detailsText.textContent = canShare
        ? "保存会下载当前公开结果到本地文件；分享会打开系统选择器，发送前由你选择，随时可以取消。"
        : "保存会下载当前公开结果到本地文件；此浏览器没有系统分享功能。";
      details.appendChild(detailsSummary);
      details.appendChild(detailsText);

      const actions = ownerDocument.createElement("div");
      actions.className = "result-handoff-actions";
      const saveButton = ownerDocument.createElement("button");
      saveButton.type = "button";
      saveButton.className = "button button-secondary";
      saveButton.textContent = "保存备忘";
      setAttribute(saveButton, "data-result-handoff-save", "true");
      setAttribute(saveButton, "aria-label", "保存备忘：保存公开结果到本地文件");

      const shareButton = ownerDocument.createElement("button");
      shareButton.type = "button";
      shareButton.className = "button button-secondary";
      shareButton.textContent = "分享";
      setAttribute(shareButton, "data-result-handoff-share", "true");
      setAttribute(shareButton, "aria-label", "分享：打开分享选择器");

      const status = ownerDocument.createElement("p");
      status.className = "result-handoff-status";
      setAttribute(status, "role", "status");
      setAttribute(status, "aria-live", "polite");
      setAttribute(status, "aria-atomic", "true");
      setAttribute(status, "data-result-handoff-status", "true");

      actions.appendChild(saveButton);
      actions.appendChild(shareButton);
      section.appendChild(title);
      section.appendChild(note);
      section.appendChild(details);
      section.appendChild(actions);
      section.appendChild(status);
      rootElement.appendChild(section);
      ui = { section, note, details, saveButton, shareButton, status };
      saveButton.addEventListener?.("click", () => { void saveCurrent(currentToken); });
      shareButton.addEventListener?.("click", () => { void shareCurrent(currentToken); });
      setActionsVisible(false);
      hideSection();
    } catch {
      // A malformed optional root must not break the existing task page.
      ui = undefined;
    }
  };

  const clearRenderedResult = ({ keepStatus = false } = {}) => {
    currentResult = undefined;
    setActionsVisible(false);
    if (ui?.status && !keepStatus) ui.status.textContent = "";
    hideSection();
  };

  async function saveCurrent(token) {
    if (!token || token !== currentToken) return { ok: false, reason: "stale_binding" };
    if (!currentResult) {
      report("save-unavailable", INVALID_MESSAGES.missing);
      return { ok: false, reason: "missing" };
    }
    if (!canSave) {
      report("save-unavailable", "此浏览器无法创建本地备忘文件，原任务结果仍可查看。");
      return { ok: false, reason: "unsupported" };
    }
    let objectUrl;
    let anchor;
    try {
      const blob = new BlobConstructor([formatResultMemo(currentResult)], { type: "text/plain;charset=utf-8" });
      objectUrl = urlApi.createObjectURL(blob);
      anchor = ownerDocument.createElement("a");
      anchor.href = objectUrl;
      anchor.download = FILE_NAME;
      setAttribute(anchor, "download", FILE_NAME);
      setAttribute(anchor, "data-result-handoff-download", "true");
      const parent = ownerDocument.body ?? rootElement;
      if (!parent?.appendChild || !hasFunction(anchor, "click")) throw new Error("download_unavailable");
      parent.appendChild(anchor);
      anchor.click();
      report("save-requested", "已开始下载，请在下载区查看。");
      return { ok: true, reason: "save-requested" };
    } catch {
      report("save-failed", "保存未完成；公开结果仍可查看。");
      return { ok: false, reason: "save-failed" };
    } finally {
      try { if (anchor?.parentNode) anchor.parentNode.removeChild(anchor); } catch { /* best effort cleanup */ }
      try { if (objectUrl && hasFunction(urlApi, "revokeObjectURL")) urlApi.revokeObjectURL(objectUrl); } catch { /* best effort cleanup */ }
    }
  }

  async function shareCurrent(token) {
    if (!token || token !== currentToken) return { ok: false, reason: "stale_binding" };
    if (!currentResult) {
      report("share-unavailable", INVALID_MESSAGES.missing);
      return { ok: false, reason: "missing" };
    }
    if (!canShare) {
      report("share-unavailable", "此浏览器没有分享功能；仍可保存到本地。");
      return { ok: false, reason: "unsupported" };
    }
    report("share-opening", "正在打开分享选择器；请确认去向。");
    try {
      await ownerNavigator.share({ title: SHARE_TITLE, text: currentResult.text, url: currentResult.sourceUrl });
      if (token !== currentToken) return { ok: false, reason: "stale_binding" };
      report("share-requested", "分享已交给系统处理。");
      return { ok: true, reason: "share-requested" };
    } catch (error) {
      if (token !== currentToken) return { ok: false, reason: "stale_binding" };
      const cancelled = cancellationError(error);
      report(cancelled ? "share-cancelled" : "share-failed", cancelled ? "已取消分享。" : "分享未完成。");
      return { ok: false, cancelled, reason: cancelled ? "cancelled" : "share-failed" };
    }
  }

  buildUi();

  const api = {
    /** Start a new current-version binding and remove all old action entries. */
    bind() {
      if (disposed) return undefined;
      generation += 1;
      currentToken = Object.freeze({});
      clearRenderedResult();
      return currentToken;
    },

    /** Render one already-projected result for exactly the current binding. */
    render(input, token = currentToken) {
      if (disposed || !token || token !== currentToken) return { ok: false, reason: "stale_binding" };
      const normalized = normalizePublicResult(input);
      if (!normalized.ok) {
        clearRenderedResult();
        showSection();
        report("result-unavailable", normalized.message);
        return { ok: false, reason: normalized.reason };
      }
      currentResult = normalized.value;
      showSection();
      setActionsVisible(true);
      report("ready", canShare ? "公开结果已准备好，可保存或分享。" : "公开结果已准备好，可保存到本地。");
      return { ok: true, canSave, canShare };
    },

    /** Clear the current visible result while retaining the binding token. */
    clear(token = currentToken) {
      if (disposed || !token || token !== currentToken) return { ok: false, reason: "stale_binding" };
      clearRenderedResult();
      return { ok: true };
    },

    /** Invalidate this version; old callbacks can no longer render or act. */
    invalidate(token = currentToken) {
      if (disposed || (token !== undefined && token !== currentToken)) return { ok: false, reason: "stale_binding" };
      generation += 1;
      currentToken = null;
      clearRenderedResult({ keepStatus: true });
      showSection();
      report("invalidated", "当前结果已失效，不能保存或分享。");
      return { ok: true };
    },

    destroy() {
      if (disposed) return;
      disposed = true;
      currentToken = null;
      currentResult = undefined;
      if (ui?.section?.parentNode) ui.section.parentNode.removeChild(ui.section);
      ui = undefined;
    },

    getState() {
      return {
        bound: currentToken !== null && !disposed,
        available: currentResult !== undefined,
        canSave: Boolean(currentResult && canSave),
        canShare: Boolean(currentResult && canShare),
        generation,
      };
    },
  };

  return api;
}
