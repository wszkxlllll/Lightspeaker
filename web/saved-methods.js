/**
 * Optional, browser-only "saved public method" handoff.
 *
 * This module is deliberately a small session-scoped UI store, not a Skill,
 * task loop, model tool, or permission store.  The Host must provide an
 * explicit eligibility record before this module renders a save/apply action:
 *
 *   methods.setSnapshot({
 *     snapshot: phoneSnapshot,
 *     session: pairedPhoneSession,
 *   });
 *
 * `phoneSnapshot` is the existing public phone snapshot: it must be a
 * completed successful read-only result with `result.sourceUrl` and `scope`.
 * `pairedPhoneSession` is the existing authenticated session object with
 * `deviceId` and `sessionId`; the session token is never copied or exposed.
 *
 * The module stores only the user's explicit public title and steps.  It does
 * not store the previous request, answer, URL query string, private fields,
 * browser/control references, approvals, receipts, or authorization.  Saved
 * methods live in this module instance only and are cleared when the pairing
 * session changes or the caller invokes clearSession()/destroy().
 */

const MAX_TITLE_LENGTH = 160;
const MAX_STEP_LENGTH = 240;
const MAX_STEPS = 8;
const MAX_METHODS_PER_SOURCE = 12;
const PRIVATE_OR_BINDING_PATTERN = /(?:password|passwd|passcode|token|secret|api[_ -]?key|authorization|cookie|csrf|credential|密码|口令|令牌|密钥|授权|审批|批准|approval|operation|receipt|control|selector|xpath|css\s*[:=]|data-testid|https?:\/\/|www\.|\?|&|#|\b(?:x|y)\s*[:=]|\b\d{6,}\b|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/iu;

const INVALID_MESSAGES = Object.freeze({
  missing: "当前结果还没有可保存的公开做法。",
  outcome: "只有当前成功的只读结果可以记住做法。",
  scope: "电脑没有明确回报只查看范围，已隐藏常用做法。",
  readOnly: "当前任务不是只查看范围，不能把它保存为公开做法。",
  source: "当前结果没有可核验的公开来源，已隐藏常用做法。",
  origin: "公开来源必须是没有查询串的 HTTPS/HTTP 地址。",
  pairing: "当前配对设备或页面会话不可确认，不能保存做法。",
  title: "请填写一个不含具体答案或私人信息的公开目标。",
  steps: "请至少填写一个不含具体值、控件引用或授权信息的公开步骤。",
  confirmation: "保存前请确认目标和步骤是公开内容，不含原任务值、答案或授权信息。",
  unavailable: "当前没有可用的只读权限，不能把做法放入任务草稿。",
});

function hasFunction(value, name) {
  return value !== null && value !== undefined && typeof value[name] === "function";
}

function resolveRoot(root, ownerDocument) {
  if (typeof root !== "string") return root ?? null;
  return ownerDocument?.querySelector?.(root) ?? null;
}

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLength);
}

function opaqueId(value, label) {
  const cleaned = cleanText(value, 180);
  return cleaned ? cleaned : undefined;
}

function isPrivateHostname(hostname) {
  const normalized = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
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
    || numbers[0] === 0;
}

/** Keep only the public origin of the existing result.sourceUrl projection. */
export function normalizePublicOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    if (!/^https?:$/u.test(parsed.protocol) || parsed.username || parsed.password || !parsed.hostname) return undefined;
    // The existing phone snapshot may still carry a full source URL. Query
    // and hash are discarded here; neither can enter the saved card.
    if (isPrivateHostname(parsed.hostname)) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function bindingKey(pairing) {
  const deviceId = opaqueId(pairing?.deviceId, "deviceId");
  const sessionId = opaqueId(pairing?.sessionId, "sessionId");
  if (!deviceId || !sessionId) return undefined;
  return `${deviceId}\u0000${sessionId}`;
}

function normalizeSnapshotInput(input) {
  if (!input || typeof input !== "object") return { ok: false, reason: "missing", message: INVALID_MESSAGES.missing };
  const snapshot = input.snapshot;
  const session = input.session;
  if (!snapshot || typeof snapshot !== "object") return { ok: false, reason: "missing", message: INVALID_MESSAGES.missing };
  const result = snapshot.result;
  if (
    snapshot.status !== "completed"
    || snapshot.approval !== undefined
    || snapshot.controlPending === true
    || !result
    || typeof result !== "object"
    || result.outcome !== "succeeded"
    || result.verified === false
  ) return { ok: false, reason: "outcome", message: INVALID_MESSAGES.outcome };

  const scope = snapshot.scope;
  if (!scope || typeof scope !== "object") return { ok: false, reason: "scope", message: INVALID_MESSAGES.scope };
  const maxEffect = scope.maxEffect ?? (scope.mode === "read" ? "read" : undefined);
  if (maxEffect === undefined) return { ok: false, reason: "scope", message: INVALID_MESSAGES.scope };
  if (maxEffect !== "read" || scope.allowCommit === true) return { ok: false, reason: "readOnly", message: INVALID_MESSAGES.readOnly };

  const origin = normalizePublicOrigin(result.sourceUrl);
  if (!result.sourceUrl) return { ok: false, reason: "source", message: INVALID_MESSAGES.source };
  if (!origin) return { ok: false, reason: "origin", message: INVALID_MESSAGES.origin };

  const pairKey = bindingKey(session);
  if (!pairKey) return { ok: false, reason: "pairing", message: INVALID_MESSAGES.pairing };
  return { ok: true, value: { origin, pairKey } };
}

function containsPrivateOrBindingText(value) {
  return PRIVATE_OR_BINDING_PATTERN.test(value);
}

function normalizeStep(value, { allowEmpty = false } = {}) {
  const text = cleanText(value, MAX_STEP_LENGTH);
  if (!text && allowEmpty) return "";
  if (!text || containsPrivateOrBindingText(text)) return undefined;
  return text;
}

function parseStepInput(value) {
  if (Array.isArray(value)) return value.map((item) => cleanText(item, MAX_STEP_LENGTH));
  if (typeof value !== "string") return [];
  return value.split(/\r?\n/gu).map((item) => cleanText(item, MAX_STEP_LENGTH));
}

function normalizeDraft(input) {
  if (!input || typeof input !== "object") return { ok: false, reason: "title", message: INVALID_MESSAGES.title };
  const title = cleanText(input.title, MAX_TITLE_LENGTH);
  if (!title || containsPrivateOrBindingText(title)) return { ok: false, reason: "title", message: INVALID_MESSAGES.title };
  const steps = [];
  for (const raw of parseStepInput(input.steps)) {
    if (!raw) continue;
    const step = normalizeStep(raw);
    if (!step) return { ok: false, reason: "steps", message: INVALID_MESSAGES.steps };
    steps.push(step);
    if (steps.length >= MAX_STEPS) break;
  }
  if (!steps.length) return { ok: false, reason: "steps", message: INVALID_MESSAGES.steps };
  if (input.confirmPublic !== true) return { ok: false, reason: "confirmation", message: INVALID_MESSAGES.confirmation };
  return { ok: true, value: { title, steps } };
}

function cloneMethod(method) {
  return { methodId: method.methodId, origin: method.origin, title: method.title, steps: [...method.steps] };
}

function newMethodId() {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `method-${uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
}

function setHidden(element, hidden) {
  if (!element) return;
  element.hidden = hidden;
  element.classList?.toggle?.("hidden", hidden);
}

function setAttribute(element, name, value) {
  element?.setAttribute?.(name, value);
}

/**
 * Mount an optional public-method panel.  No panel or storage is created when
 * the supplied root is absent; callers may dynamically import this module only
 * on the result page.
 */
export function createSavedMethods({
  root,
  document: ownerDocument = globalThis.document,
  applyToDraft,
  onStatus = () => undefined,
} = {}) {
  const rootElement = resolveRoot(root, ownerDocument);
  const canCreateUi = Boolean(rootElement && ownerDocument?.createElement);
  const methods = new Map();
  let disposed = false;
  let current;
  let currentMethodId;
  let renderedListKey;
  let ui;

  const report = (kind, message) => {
    if (ui?.status && ui.status.textContent !== message) ui.status.textContent = message;
    try { onStatus({ kind, message }); } catch { /* presentation is advisory */ }
  };

  const sourceMethods = () => {
    if (!current) return [];
    return [...methods.values()]
      .filter((method) => method.pairKey === current.pairKey && method.origin === current.origin)
      .map(cloneMethod);
  };

  const methodEntry = (methodId) => {
    if (!current || typeof methodId !== "string") return undefined;
    const method = methods.get(`${current.pairKey}\u0000${current.origin}\u0000${methodId}`);
    return method?.pairKey === current.pairKey && method.origin === current.origin ? method : undefined;
  };

  // The caller's explicit callback is the only apply capability.  This module
  // never derives a write/submit permission from the read-only snapshot.
  const canApply = () => typeof applyToDraft === "function";

  const clearEditor = () => {
    setHidden(ui?.editor, true);
    if (ui?.titleInput) ui.titleInput.value = "";
    if (ui?.stepsInput) ui.stepsInput.value = "";
    if (ui?.confirmInput) ui.confirmInput.checked = false;
    currentMethodId = undefined;
  };

  const renderList = () => {
    if (!ui?.list || !ownerDocument?.createElement) return;
    const values = sourceMethods();
    const nextKey = JSON.stringify(values);
    if (nextKey === renderedListKey) return;
    renderedListKey = nextKey;
    ui.list.replaceChildren?.();
    setHidden(ui.list, values.length === 0);
    for (const method of values) {
      const item = ownerDocument.createElement("article");
      item.className = "saved-method-entry";
      setAttribute(item, "data-saved-method-id", method.methodId);
      const heading = ownerDocument.createElement("h4");
      heading.className = "saved-method-entry-title";
      heading.textContent = method.title;
      const steps = ownerDocument.createElement("ol");
      steps.className = "saved-method-entry-steps";
      for (const text of method.steps) {
        const step = ownerDocument.createElement("li");
        step.textContent = text;
        steps.appendChild(step);
      }
      const actions = ownerDocument.createElement("div");
      actions.className = "saved-method-entry-actions";
      if (canApply()) {
        const applyButton = ownerDocument.createElement("button");
        applyButton.type = "button";
        applyButton.className = "button button-primary";
        applyButton.textContent = "用于下一项任务";
        setAttribute(applyButton, "data-saved-method-apply", method.methodId);
        applyButton.addEventListener?.("click", () => openApplyEditor(method.methodId));
        actions.appendChild(applyButton);
      }
      const editButton = ownerDocument.createElement("button");
      editButton.type = "button";
      editButton.className = "button button-secondary";
      editButton.textContent = "编辑";
      setAttribute(editButton, "data-saved-method-edit", method.methodId);
      editButton.addEventListener?.("click", () => openSaveEditor(method.methodId));
      const deleteButton = ownerDocument.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "text-button";
      deleteButton.textContent = "删除";
      setAttribute(deleteButton, "data-saved-method-delete", method.methodId);
      deleteButton.addEventListener?.("click", () => removeMethod(method.methodId));
      actions.append(editButton, deleteButton);
      item.append(heading, steps, actions);
      ui.list.appendChild(item);
    }
  };

  const buildUi = () => {
    if (!canCreateUi || ui) return;
    try {
      const section = ownerDocument.createElement("section");
      section.className = "result-handoff saved-methods";
      setAttribute(section, "data-saved-methods", "true");
      const title = ownerDocument.createElement("h3");
      title.className = "result-handoff-title";
      title.textContent = "常用做法";
      const note = ownerDocument.createElement("p");
      note.className = "result-handoff-note";
      note.textContent = "只保存你确认的公开目标和步骤；不会保存原问题、答案、控件、授权或查询串。下次仍要按当前页面重新核对。";
      const saveButton = ownerDocument.createElement("button");
      saveButton.type = "button";
      saveButton.className = "button button-secondary";
      saveButton.textContent = "记住这次做法";
      setAttribute(saveButton, "data-saved-method-save", "true");
      const editor = ownerDocument.createElement("div");
      editor.className = "saved-method-editor";
      setHidden(editor, true);
      const titleLabel = ownerDocument.createElement("label");
      titleLabel.textContent = "公开目标";
      const titleInput = ownerDocument.createElement("input");
      titleInput.type = "text";
      titleInput.maxLength = MAX_TITLE_LENGTH;
      titleInput.placeholder = "例如：查公开营业时间";
      titleLabel.appendChild(titleInput);
      const stepsLabel = ownerDocument.createElement("label");
      stepsLabel.textContent = "可复用步骤（每行一步）";
      const stepsInput = ownerDocument.createElement("textarea");
      stepsInput.rows = 3;
      stepsInput.maxLength = MAX_STEP_LENGTH * MAX_STEPS;
      stepsInput.placeholder = "例如：打开公开的营业时间页面\n读取当前页面的闭馆日";
      stepsLabel.appendChild(stepsInput);
      const confirmLabel = ownerDocument.createElement("label");
      const confirmInput = ownerDocument.createElement("input");
      confirmInput.type = "checkbox";
      confirmLabel.append(confirmInput, ownerDocument.createTextNode("我确认目标和步骤是公开内容，不含原任务值、答案或授权信息。"));
      const editorActions = ownerDocument.createElement("div");
      editorActions.className = "saved-method-editor-actions";
      const saveEditorButton = ownerDocument.createElement("button");
      saveEditorButton.type = "button";
      saveEditorButton.className = "button button-primary";
      saveEditorButton.textContent = "保存公开做法";
      const cancelButton = ownerDocument.createElement("button");
      cancelButton.type = "button";
      cancelButton.className = "button button-secondary";
      cancelButton.textContent = "取消";
      editorActions.append(saveEditorButton, cancelButton);
      editor.append(titleLabel, stepsLabel, confirmLabel, editorActions);
      const list = ownerDocument.createElement("div");
      list.className = "saved-method-list";
      setHidden(list, true);
      const applyEditor = ownerDocument.createElement("div");
      applyEditor.className = "saved-method-apply-editor";
      setHidden(applyEditor, true);
      const applyLabel = ownerDocument.createElement("label");
      applyLabel.textContent = "本次目标（放入草稿前请自己编辑）";
      const applyInput = ownerDocument.createElement("input");
      applyInput.type = "text";
      applyInput.placeholder = "例如：查下周一是否开放";
      applyLabel.appendChild(applyInput);
      const applyActions = ownerDocument.createElement("div");
      applyActions.className = "saved-method-editor-actions";
      const applyButton = ownerDocument.createElement("button");
      applyButton.type = "button";
      applyButton.className = "button button-primary";
      applyButton.textContent = "放入任务草稿";
      const applyCancelButton = ownerDocument.createElement("button");
      applyCancelButton.type = "button";
      applyCancelButton.className = "button button-secondary";
      applyCancelButton.textContent = "取消";
      applyActions.append(applyButton, applyCancelButton);
      applyEditor.append(applyLabel, applyActions);
      const status = ownerDocument.createElement("p");
      status.className = "result-handoff-status";
      setAttribute(status, "role", "status");
      setAttribute(status, "aria-live", "polite");
      section.append(title, note, saveButton, editor, list, applyEditor, status);
      rootElement.appendChild(section);
      ui = { section, saveButton, editor, titleInput, stepsInput, confirmInput, saveEditorButton, cancelButton, list, applyEditor, applyInput, applyButton, applyCancelButton, status };
      saveButton.addEventListener?.("click", () => openSaveEditor());
      saveEditorButton.addEventListener?.("click", () => saveDraft({ title: titleInput.value, steps: stepsInput.value, confirmPublic: confirmInput.checked }, currentMethodId));
      cancelButton.addEventListener?.("click", clearEditor);
      applyButton.addEventListener?.("click", () => { void applyDraft(applyInput.value, currentMethodId); });
      applyCancelButton.addEventListener?.("click", () => setHidden(ui?.applyEditor, true));
      setHidden(section, true);
    } catch {
      ui = undefined;
    }
  };

  const openSaveEditor = (methodId) => {
    if (disposed || !current) return { ok: false, reason: "unavailable" };
    const method = methodId === undefined ? undefined : methodEntry(methodId);
    currentMethodId = method?.methodId;
    if (ui) {
      ui.titleInput.value = method?.title ?? "";
      ui.stepsInput.value = method?.steps.join("\n") ?? "";
      ui.confirmInput.checked = false;
      setHidden(ui.editor, false);
      setHidden(ui.applyEditor, true);
    }
    return { ok: true, methodId: currentMethodId };
  };

  const saveDraft = (draft, methodId = currentMethodId) => {
    if (disposed || !current) return { ok: false, reason: "unavailable", message: INVALID_MESSAGES.unavailable };
    const normalized = normalizeDraft(draft);
    if (!normalized.ok) {
      report(`save-${normalized.reason}`, normalized.message);
      return normalized;
    }
    const existing = methodId === undefined ? undefined : methodEntry(methodId);
    const method = {
      methodId: existing?.methodId ?? newMethodId(),
      pairKey: current.pairKey,
      origin: current.origin,
      title: normalized.value.title,
      steps: normalized.value.steps,
    };
    if (!existing && sourceMethods().length >= MAX_METHODS_PER_SOURCE) {
      report("save-limit", "这个公开来源的常用做法已达到上限，请先删除旧做法。");
      return { ok: false, reason: "limit" };
    }
    methods.set(`${method.pairKey}\u0000${method.origin}\u0000${method.methodId}`, method);
    clearEditor();
    renderList();
    setHidden(ui?.section, false);
    report(existing ? "updated" : "saved", existing ? "公开做法已更新。" : "公开做法已记住；它只留在当前配对页面会话中。");
    return { ok: true, method: cloneMethod(method) };
  };

  const removeMethod = (methodId) => {
    const method = methodEntry(methodId);
    if (!method) return { ok: false, reason: "missing" };
    methods.delete(`${method.pairKey}\u0000${method.origin}\u0000${method.methodId}`);
    if (currentMethodId === method.methodId) clearEditor();
    renderList();
    report("deleted", "公开做法已删除。");
    return { ok: true };
  };

  const openApplyEditor = (methodId) => {
    const method = methodEntry(methodId);
    if (!method || !canApply()) {
      report("apply-unavailable", INVALID_MESSAGES.unavailable);
      return { ok: false, reason: "unavailable", message: INVALID_MESSAGES.unavailable };
    }
    currentMethodId = method.methodId;
    if (ui) {
      ui.applyInput.value = "";
      setHidden(ui.applyEditor, false);
      setHidden(ui.editor, true);
      ui.applyInput.focus?.();
    }
    return { ok: true, method: cloneMethod(method) };
  };

  const applyDraft = async (goal, methodId = currentMethodId) => {
    const method = methodEntry(methodId);
    const cleanGoal = cleanText(goal, MAX_TITLE_LENGTH);
    if (!method || !canApply()) {
      report("apply-unavailable", INVALID_MESSAGES.unavailable);
      return { ok: false, reason: "unavailable", message: INVALID_MESSAGES.unavailable };
    }
    if (!cleanGoal) {
      report("apply-goal-required", "请先填写本次目标；旧目标不会自动带入。");
      return { ok: false, reason: "goal-required" };
    }
    const text = [
      cleanGoal,
      "",
      "参考做法（仅作为本次观察线索，请按当前页面重新核对）：",
      ...method.steps.map((step, index) => `${index + 1}. ${step}`),
    ].join("\n");
    const payload = { text, method: cloneMethod(method), origin: method.origin };
    try {
      await applyToDraft(payload);
      setHidden(ui?.applyEditor, true);
      report("draft-applied", "做法已放入可编辑任务草稿；尚未发送，也没有自动执行。");
      return { ok: true, draft: payload };
    } catch {
      report("draft-failed", "任务草稿未能写入，未报告为成功；你可以继续手动输入。");
      return { ok: false, reason: "draft-failed" };
    }
  };

  const clearSession = (reason = "session-cleared") => {
    methods.clear();
    current = undefined;
    currentMethodId = undefined;
    renderedListKey = undefined;
    clearEditor();
    setHidden(ui?.section, true);
    if (reason !== "silent") report("cleared", "当前配对页面会话结束，公开做法已清除。");
    return { ok: true };
  };

  buildUi();

  return {
    /** Apply the existing public phone snapshot and pairing session. */
    setSnapshot(input) {
      if (disposed) return { ok: false, reason: "disposed" };
      const normalized = normalizeSnapshotInput(input);
      if (!normalized.ok) {
        current = undefined;
        currentMethodId = undefined;
        renderedListKey = undefined;
        clearEditor();
        setHidden(ui?.section, false);
        setHidden(ui?.saveButton, true);
        setHidden(ui?.list, true);
        setHidden(ui?.applyEditor, true);
        report(`unavailable-${normalized.reason}`, normalized.message);
        return normalized;
      }
      if (current && current.pairKey !== normalized.value.pairKey) methods.clear();
      current = normalized.value;
      setHidden(ui?.section, false);
      setHidden(ui?.saveButton, false);
      renderList();
      report("ready", sourceMethods().length ? "当前公开来源有可复用做法；请按键选择或记住新的做法。" : "当前成功的公开只读结果可以记住做法；不会自动保存。");
      return { ok: true, value: { origin: current.origin, methodCount: sourceMethods().length } };
    },
    openSaveEditor,
    saveDraft,
    openApplyEditor,
    applyDraft,
    removeMethod,
    list() { return sourceMethods(); },
    clearSession,
    destroy() {
      if (disposed) return;
      disposed = true;
      methods.clear();
      current = undefined;
      currentMethodId = undefined;
      if (ui?.section?.parentNode) ui.section.parentNode.removeChild(ui.section);
      ui = undefined;
    },
    getState() {
      return { disposed, eligible: current !== undefined, origin: current?.origin, methodCount: sourceMethods().length, canApply: canApply() };
    },
  };
}

export const SAVED_METHODS_LIMITS = Object.freeze({ MAX_TITLE_LENGTH, MAX_STEP_LENGTH, MAX_STEPS, MAX_METHODS_PER_SOURCE });
