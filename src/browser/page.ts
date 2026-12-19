import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CdpClient } from "./cdp.js";
import type {
  BrowserBackend,
  BrowserElementSnapshot,
  BrowserInspection,
  BrowserLocator,
  BrowserObservation,
  BrowserOperationResult,
  BrowserObserveOptions,
  BrowserRect,
  BrowserTarget,
  BrowserNamedKey,
} from "./types.js";

type RawObservation = {
  readonly url: string;
  readonly origin: string;
  readonly title: string;
  readonly text: string;
  readonly readyState: string;
  readonly viewport: { readonly width: number; readonly height: number; readonly deviceScaleFactor: number; readonly zoom: number };
  readonly scroll: { readonly x: number; readonly y: number };
  readonly domMutationVersion: number;
  readonly focused?: { readonly tag: string; readonly id?: string; readonly fieldName?: string; readonly value?: string };
  readonly modal?: { readonly type: string; readonly message?: string };
  readonly elements: BrowserElementSnapshot[];
  readonly forms: { readonly index: number; readonly id?: string; readonly name?: string; readonly action: string; readonly method: string; readonly controls: number[] }[];
  readonly complete: boolean;
  readonly pageFingerprint: string;
};

type RawResolution = {
  readonly error?: string;
  readonly element?: BrowserElementSnapshot;
  readonly focused: boolean;
  readonly targetIsTopmost: boolean;
  readonly pageComplete: boolean;
};

const SENSITIVE_FIELD_PATTERN = /password|passcode|secret|token|credential|authorization|cookie|csrf|session(?:id)?|api[_-]?key|private[_-]?key|密码/iu;

function isSensitiveSnapshot(element: Pick<BrowserElementSnapshot, "type" | "id" | "fieldName" | "name" | "sensitive">): boolean {
  if (element.sensitive === true || element.type === "password" || element.type === "hidden") return true;
  return SENSITIVE_FIELD_PATTERN.test(`${element.type ?? ""} ${element.id ?? ""} ${element.fieldName ?? ""} ${element.name ?? ""}`);
}

function redactBrowserText(value: string, limit = 16_000): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [redacted]")
    .replace(/\b(password|passcode|secret|token|api[_-]?key|authorization|cookie|session(?:id)?|csrf)[\s:=]+[^\s,;]+/giu, (_match, label: string) => `${label}=[redacted]`)
    .replace(/\b(?:eyJ[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b/gu, "[redacted]")
    .slice(0, limit);
}

function redactBrowserUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (!(["http:", "https:"].includes(parsed.protocol))) return value.split(/[?#]/u, 1)[0].slice(0, 2_000);
    const query = [...parsed.searchParams.entries()]
      .filter(([key]) => !SENSITIVE_FIELD_PATTERN.test(key))
      .map(([key, queryValue]) => {
        const safeValue = /^(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)$/iu.test(queryValue) ? queryValue : "";
        return `${encodeURIComponent(key)}=${encodeURIComponent(safeValue)}`;
      });
    return `${parsed.origin}${parsed.pathname || "/"}${query.length ? `?${query.join("&")}` : ""}`;
  } catch {
    return value.split(/[?#]/u, 1)[0].slice(0, 2_000);
  }
}

function sanitizeActionSignal(signal: string, baseUrl: string): string {
  const separator = signal.indexOf("=");
  if (separator < 1) return "action=present";
  const name = signal.slice(0, separator).toLowerCase();
  const value = signal.slice(separator + 1);
  if (name === "href" || name === "formaction") {
    try { return `${name}=${redactBrowserUrl(new URL(value, baseUrl).href)}`; }
    catch { return `${name}=[invalid]`; }
  }
  if (name === "download") return "download=true";
  if (name === "aria-controls") return "aria-controls=present";
  if (["aria-expanded", "aria-selected"].includes(name)) {
    const state = value.toLowerCase();
    return `${name}=${state === "true" || state === "false" ? state : "present"}`;
  }
  if (name === "class") return "class=present";
  if (name === "data-content-button") return "data-content-button=true";
  if (["command", "data-command", "data-action", "data-event", "onclick"].includes(name)) {
    const verbs = [...new Set(value.match(/\b(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout|list|compose|switch-task|navigate|redirect|route|location)\b/giu) ?? [])];
    const navigation = verbs.filter((verb) => /^(?:list|compose|switch-task|navigate|redirect|route|location)$/iu.test(verb));
    return `${name}=${navigation.length ? `nav:${navigation.join("|")}` : verbs.length ? verbs.join("|") : "custom"}`;
  }
  return `${name}=present`;
}

function sanitizeElementSnapshot(element: BrowserElementSnapshot, baseUrl: string): BrowserElementSnapshot {
  const sensitive = isSensitiveSnapshot(element);
  const safeName = element.name === undefined ? undefined : redactBrowserText(element.name, 300);
  const safeValue = sensitive || !element.visible || element.value === undefined ? undefined : element.value;
  const safeSelected = sensitive || !element.visible || element.selected === undefined ? undefined : element.selected;
  const { name: _name, value: _value, selected: _selected, actionSignals: _signals, sensitive: _sensitive, ...rest } = element;
  return {
    ...rest,
    ...(safeName === undefined ? {} : { name: safeName }),
    ...(safeValue === undefined ? {} : { value: safeValue }),
    ...(safeSelected === undefined ? {} : { selected: safeSelected }),
    ...(sensitive ? { sensitive: true } : {}),
    ...((element.actionSignals ?? []).length ? { actionSignals: element.actionSignals!.map((signal) => sanitizeActionSignal(signal, baseUrl)) } : {}),
  };
}

function sanitizeObservation(raw: RawObservation): RawObservation {
  const baseUrl = raw.url;
  const focused = raw.focused === undefined ? undefined : {
    ...raw.focused,
    ...(SENSITIVE_FIELD_PATTERN.test(`${raw.focused.id ?? ""} ${raw.focused.fieldName ?? ""}`) ? {} : raw.focused.value === undefined ? {} : { value: raw.focused.value }),
  };
  return {
    ...raw,
    url: redactBrowserUrl(raw.url),
    title: redactBrowserText(raw.title, 300),
    text: redactBrowserText(raw.text),
    ...(focused === undefined ? {} : { focused }),
    elements: raw.elements.map((element) => sanitizeElementSnapshot(element, baseUrl)),
    forms: raw.forms.map((form) => ({ ...form, action: redactBrowserUrl(form.action) })),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stableHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function fail(code: string, message: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function locatorExpression(locator: BrowserLocator): string {
  const encoded = JSON.stringify(locator);
  return `(${resolveLocator.toString()})(${encoded})`;
}

/** This function is serialized into the authorized page; it never receives arbitrary code. */
function resolveLocator(locator: BrowserLocator): RawResolution {
  const root = document;
  const controls = Array.from(root.querySelectorAll<HTMLElement>("button,a,input,select,textarea,[role],[contenteditable='true']"));
  const roleOf = (element: HTMLElement): string => {
    const explicit = element.getAttribute("role")?.trim();
    if (explicit) return explicit.toLowerCase();
    if (element instanceof HTMLButtonElement) return "button";
    if (element instanceof HTMLAnchorElement) return "link";
    if (element instanceof HTMLInputElement) {
      const type = element.type.toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      return "textbox";
    }
    if (element instanceof HTMLTextAreaElement) return "textbox";
    if (element instanceof HTMLSelectElement) return "combobox";
    return "generic";
  };
  const nameOf = (element: HTMLElement): string => {
    const aria = element.getAttribute("aria-label")?.trim();
    if (aria) return aria;
    const labelledBy = element.getAttribute("aria-labelledby")?.trim();
    if (labelledBy) {
      const text = labelledBy.split(/\s+/u).map((id) => root.getElementById(id)?.textContent ?? "").join(" ").trim();
      if (text) return text;
    }
    const html = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if ("labels" in html && html.labels?.length) {
      const text = Array.from(html.labels).map((label) => label.textContent ?? "").join(" ").trim();
      if (text) return text;
    }
    const title = element.getAttribute("title")?.trim();
    if (title) return title;
    const placeholder = element.getAttribute("placeholder")?.trim();
    if (placeholder) return placeholder;
    const text = (element.textContent ?? "").replace(/\s+/gu, " ").trim();
    if (text) return text.slice(0, 300);
    if (element instanceof HTMLInputElement && element.value && ["button", "submit", "reset"].includes(element.type.toLowerCase())) return element.value.slice(0, 300);
    return "";
  };
  const valueOf = (element: HTMLElement): string | undefined => {
    if (sensitiveOf(element)) return undefined;
    if (element instanceof HTMLInputElement) return element.value;
    if (element instanceof HTMLTextAreaElement) return element.value;
    if (element instanceof HTMLSelectElement) return Array.from(element.selectedOptions).map((option) => option.textContent?.trim() ?? option.value).join(", ");
    if (element.isContentEditable) return element.textContent ?? "";
    return undefined;
  };
  const sensitiveOf = (element: HTMLElement): boolean => {
    const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : element.getAttribute("type")?.toLowerCase() ?? "";
    const identity = `${type} ${element.id} ${element.getAttribute("name") ?? ""} ${element.getAttribute("autocomplete") ?? ""} ${element.getAttribute("aria-label") ?? ""}`;
    return type === "password" || type === "hidden" || element.hasAttribute("data-sensitive") || /password|passcode|secret|token|credential|authorization|cookie|csrf|session(?:id)?|api[_-]?key|private[_-]?key|密码/iu.test(identity);
  };
  const isEditable = (element: HTMLElement): boolean => element.isContentEditable || element instanceof HTMLInputElement && !["button", "submit", "reset", "checkbox", "radio", "file", "hidden", "password"].includes(element.type.toLowerCase()) || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;
  const rectOf = (element: HTMLElement): BrowserRect => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  const visibleOf = (element: HTMLElement, rect: BrowserRect): boolean => {
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const descriptor = (element: HTMLElement, index: number): BrowserElementSnapshot => {
    const rect = rectOf(element);
    const visible = visibleOf(element, rect);
    const cx = Math.min(Math.max(rect.x + rect.width / 2, 0), Math.max(innerWidth - 1, 0));
    const cy = Math.min(Math.max(rect.y + rect.height / 2, 0), Math.max(innerHeight - 1, 0));
    const hit = document.elementFromPoint(cx, cy);
    const topmost = hit === element || hit instanceof Node && element.contains(hit);
    const obstruction = !topmost && hit instanceof HTMLElement ? { tag: hit.tagName.toLowerCase(), ...(hit.id ? { id: hit.id } : {}), ...(hit.getAttribute("role") ? { role: hit.getAttribute("role") ?? undefined } : {}) } : undefined;
    const role = roleOf(element);
    const name = nameOf(element);
    const fieldName = element.getAttribute("name") ?? undefined;
    const controlledIds = (element.getAttribute("aria-controls") ?? "").trim().split(/\s+/u).filter(Boolean);
    const displayRelation = controlledIds.length > 0 && controlledIds.every((id) => {
      const controlled = document.getElementById(id);
      const controlledRole = controlled?.getAttribute("role")?.trim().toLowerCase();
      const controlledTag = controlled?.tagName.toLowerCase();
      return controlled !== null && (["region", "tabpanel", "dialog", "menu", "listbox", "tree", "grid", "group"].includes(controlledRole ?? "") || ["section", "dialog", "details"].includes(controlledTag ?? ""));
    });
    const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : element instanceof HTMLButtonElement ? element.type.toLowerCase() : element.tagName.toLowerCase();
    const sensitive = sensitiveOf(element);
    const value = valueOf(element);
    const autoSaveSignals = ["data-autosave", "data-auto-save", "hx-post", "formaction", "oninput", "onchange"].filter((name) => element.hasAttribute(name));
    const actionSignals = ["command", "data-command", "data-action", "data-event", "onclick", "formaction", "href", "download", "class", "data-content-button", "aria-controls", "aria-expanded", "aria-selected"].flatMap((name) => { const value = element.getAttribute(name)?.trim(); return value ? [`${name}=${value.slice(0, 160)}`] : []; });
    // Accessible names may be the live text of a contenteditable/button and
    // therefore change as part of a legitimate input. Identity is structural;
    // the current name remains observable separately.
    const fingerprint = JSON.stringify({ tag: element.tagName.toLowerCase(), id: element.id || undefined, fieldName, type, role, form: element.closest("form")?.id || element.closest("form")?.getAttribute("name") || undefined });
    return {
      index,
      tag: element.tagName.toLowerCase(),
      role,
      ...(name ? { name } : {}),
      ...(element.id ? { id: element.id } : {}),
      ...(fieldName ? { fieldName } : {}),
      ...(displayRelation ? { displayRelation: true } : {}),
      ...(type ? { type } : {}),
      ...(sensitive ? { sensitive: true } : {}),
      ...(value === undefined ? {} : { value }),
      ...(element instanceof HTMLInputElement && ["checkbox", "radio"].includes(type) ? { checked: element.checked } : {}),
      ...(element instanceof HTMLSelectElement ? { selected: value ?? "" } : {}),
      ...(autoSaveSignals.length ? { autoSaveSignals } : {}),
      ...(actionSignals.length ? { actionSignals } : {}),
      disabled: (element as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled === true,
      editable: isEditable(element),
      rect,
      visible,
      obstructed: visible && !topmost,
      ...(obstruction === undefined ? {} : { obstruction }),
      fingerprint,
    };
  };
  const resolve = (): HTMLElement | undefined => {
    if (locator.kind === "css") {
      let candidates: HTMLElement[];
      try { candidates = Array.from(root.querySelectorAll<HTMLElement>(locator.selector)); }
      catch { return undefined; }
      return candidates.length === 1 ? candidates[0] : undefined;
    }
    if (locator.kind === "point") {
      if (!Number.isFinite(locator.x) || !Number.isFinite(locator.y)) return undefined;
      const hit = root.elementFromPoint(locator.x, locator.y);
      if (!(hit instanceof HTMLElement)) return undefined;
      return hit.closest("button,a,input,select,textarea,[role],[contenteditable='true']") as HTMLElement | null ?? hit;
    }
    if (locator.kind === "control") {
      const indexed = controls[locator.index];
      if (indexed !== undefined && descriptor(indexed, locator.index).fingerprint === locator.fingerprint) return indexed;
      const matches = controls.filter((candidate, index) => descriptor(candidate, index).fingerprint === locator.fingerprint);
      return matches.length === 1 ? matches[0] : undefined;
    }
    const role = locator.role.trim().toLowerCase();
    const name = locator.name?.trim();
    const matches = controls.filter((element) => {
      if (roleOf(element) !== role) return false;
      if (name === undefined) return true;
      const current = nameOf(element);
      return locator.exactName === false ? current.toLocaleLowerCase().includes(name.toLocaleLowerCase()) : current === name;
    });
    const visibleMatches = matches.filter((element) => visibleOf(element, rectOf(element)));
    return visibleMatches.length === 1 ? visibleMatches[0] : matches.length === 1 ? matches[0] : undefined;
  };
  const element = resolve();
  const ready = root.readyState === "complete" || root.readyState === "interactive";
  if (element === undefined) return { error: "target missing or not unique", focused: false, targetIsTopmost: false, pageComplete: ready };
  const index = controls.indexOf(element);
  const snapshot = descriptor(element, index < 0 ? controls.length : index);
  const rect = snapshot.rect;
  const cx = Math.min(Math.max(rect.x + rect.width / 2, 0), Math.max(innerWidth - 1, 0));
  const cy = Math.min(Math.max(rect.y + rect.height / 2, 0), Math.max(innerHeight - 1, 0));
  const hit = locator.kind === "point" ? root.elementFromPoint(locator.x, locator.y) : root.elementFromPoint(cx, cy);
  const targetIsTopmost = hit === element || hit instanceof Node && element.contains(hit);
  return {
    element: locator.kind === "point" && snapshot.obstructed !== !targetIsTopmost ? { ...snapshot, obstructed: !targetIsTopmost } : snapshot,
    focused: root.activeElement === element,
    targetIsTopmost,
    pageComplete: ready,
  };
}

function snapshotExpression(): string {
  return `(() => {
    const controls = Array.from(document.querySelectorAll("button,a,input,select,textarea,[role],[contenteditable='true']"));
    const sensitiveOf = (element) => { const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : element.getAttribute("type")?.toLowerCase() || ""; const identity = type + " " + element.id + " " + (element.getAttribute("name") || "") + " " + (element.getAttribute("autocomplete") || "") + " " + (element.getAttribute("aria-label") || ""); return type === "password" || type === "hidden" || element.hasAttribute("data-sensitive") || /password|passcode|secret|token|credential|authorization|cookie|csrf|session(?:id)?|api[_-]?key|private[_-]?key|密码/iu.test(identity); };
    const roleOf = (element) => { const explicit = element.getAttribute("role")?.trim(); if (explicit) return explicit.toLowerCase(); if (element instanceof HTMLButtonElement) return "button"; if (element instanceof HTMLAnchorElement) return "link"; if (element instanceof HTMLInputElement) { const type = element.type.toLowerCase(); if (type === "checkbox") return "checkbox"; if (type === "radio") return "radio"; if (["submit","button","reset"].includes(type)) return "button"; return "textbox"; } if (element instanceof HTMLTextAreaElement) return "textbox"; if (element instanceof HTMLSelectElement) return "combobox"; return "generic"; };
    const nameOf = (element) => { const aria = element.getAttribute("aria-label")?.trim(); if (aria) return aria; const by = element.getAttribute("aria-labelledby")?.trim(); if (by) { const text = by.split(/\\s+/u).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim(); if (text) return text; } const html = element; if ("labels" in html && html.labels?.length) { const text = Array.from(html.labels).map((label) => label.textContent ?? "").join(" ").trim(); if (text) return text; } const title = element.getAttribute("title")?.trim(); if (title) return title; const placeholder = element.getAttribute("placeholder")?.trim(); if (placeholder) return placeholder; const text = (element.textContent ?? "").replace(/\\s+/gu, " ").trim(); if (text) return text.slice(0,300); if (element instanceof HTMLInputElement && element.value && ["button","submit","reset"].includes(element.type.toLowerCase())) return element.value.slice(0,300); return ""; };
    const valueOf = (element) => { if (sensitiveOf(element)) return undefined; if (element instanceof HTMLInputElement) return element.value; if (element instanceof HTMLTextAreaElement) return element.value; if (element instanceof HTMLSelectElement) return Array.from(element.selectedOptions).map((option) => option.textContent?.trim() ?? option.value).join(", "); if (element.isContentEditable) return element.textContent ?? ""; return undefined; };
    const editableOf = (element) => element.isContentEditable || element instanceof HTMLInputElement && !["button","submit","reset","checkbox","radio","file","hidden","password"].includes(element.type.toLowerCase()) || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;
    const one = (element, index) => { const r = element.getBoundingClientRect(); const style = getComputedStyle(element); const visible = r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0"; const x = Math.min(Math.max(r.x + r.width/2,0),Math.max(innerWidth-1,0)); const y = Math.min(Math.max(r.y + r.height/2,0),Math.max(innerHeight-1,0)); const hit = document.elementFromPoint(x,y); const topmost = hit === element || hit instanceof Node && element.contains(hit); const role = roleOf(element); const name = nameOf(element); const fieldName = element.getAttribute("name") ?? undefined; const controlledIds = (element.getAttribute("aria-controls") || "").trim().split(/\s+/u).filter(Boolean); const displayRelation = controlledIds.length > 0 && controlledIds.every((id) => { const controlled = document.getElementById(id); const controlledRole = controlled?.getAttribute("role")?.trim().toLowerCase(); const controlledTag = controlled?.tagName.toLowerCase(); return controlled !== null && (["region", "tabpanel", "dialog", "menu", "listbox", "tree", "grid", "group"].includes(controlledRole || "") || ["section", "dialog", "details"].includes(controlledTag || "")); }); const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : element instanceof HTMLButtonElement ? element.type.toLowerCase() : element.tagName.toLowerCase(); const sensitive = sensitiveOf(element); const value = valueOf(element); const autoSaveSignals = ["data-autosave","data-auto-save","hx-post","formaction","oninput","onchange"].filter((name) => element.hasAttribute(name)); const actionSignals = ["command","data-command","data-action","data-event","onclick","formaction","href","download","class","data-content-button","aria-controls","aria-expanded","aria-selected"].flatMap((name) => { const value = element.getAttribute(name)?.trim(); return value ? [name+"="+value.slice(0,160)] : []; }); const fingerprint = JSON.stringify({tag:element.tagName.toLowerCase(),id:element.id||undefined,fieldName,type,role,form:element.closest("form")?.id||element.closest("form")?.getAttribute("name")||undefined}); return {index,tag:element.tagName.toLowerCase(),role,...(name?{name}:{}),...(element.id?{id:element.id}:{}),...(fieldName?{fieldName}:{}),...(displayRelation?{displayRelation:true}:{}),...(type?{type}:{}),...(sensitive?{sensitive:true}:{}),...(value===undefined?{}:{value}),...(element instanceof HTMLInputElement && ["checkbox","radio"].includes(type)?{checked:element.checked}:{}),...(element instanceof HTMLSelectElement?{selected:value??""}:{}),...(autoSaveSignals.length?{autoSaveSignals}:{}),...(actionSignals.length?{actionSignals}:{}),disabled:element.disabled===true,editable:editableOf(element),rect:{x:r.x,y:r.y,width:r.width,height:r.height},visible,obstructed:visible&&!topmost,...(!topmost&&hit instanceof HTMLElement?{obstruction:{tag:hit.tagName.toLowerCase(),...(hit.id?{id:hit.id}:{}),...(hit.getAttribute("role")?{role:hit.getAttribute("role")}: {})}}:{}),fingerprint}; };
    const elements = controls.map(one); const forms = Array.from(document.forms).map((form,index) => ({index,...(form.id?{id:form.id}:{}),...(form.getAttribute("name")?{name:form.getAttribute("name")}:{}),action:form.action,method:(form.method||"get").toLowerCase(),controls:Array.from(form.elements).map((element)=>controls.indexOf(element)).filter((item)=>item>=0)})); const active = document.activeElement; const focused = active instanceof HTMLElement ? (() => { const i = controls.indexOf(active); const item = i >= 0 ? elements[i] : undefined; return item === undefined ? {tag:active.tagName.toLowerCase(),...(active.id?{id:active.id}: {})} : {tag:item.tag,...(item.id?{id:item.id}:{}),...(item.fieldName?{fieldName:item.fieldName}:{}),...(item.value===undefined?{}:{value:item.value})}; })() : undefined; const viewport = {width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio||1,zoom:visualViewport?.scale||1}; const text = (document.body?.innerText || "").replace(/\\s+/gu, " ").trim().slice(0, 16000); return {url:location.href,origin:location.origin,title:document.title,text,readyState:document.readyState,viewport,scroll:{x:scrollX,y:scrollY},domMutationVersion:Number(window.__lightspeakerDomMutationVersion||0),...(focused?{focused}:{}),elements,forms,complete:document.readyState === "complete",pageFingerprint:JSON.stringify({url:location.href,title:document.title,readyState:document.readyState,viewport,scroll:{x:scrollX,y:scrollY},elements:elements.map((item)=>({fingerprint:item.fingerprint,value:item.value,checked:item.checked,selected:item.selected,rect:item.rect,visible:item.visible,obstructed:item.obstructed})),forms})};
  })()`;
}

function focusExpression(locator: BrowserLocator): string {
  return `(() => { const result = ${locatorExpression(locator)}; if (result.error || result.element === undefined) return result; const items = Array.from(document.querySelectorAll("button,a,input,select,textarea,[role],[contenteditable='true']")); const element = items[result.element.index]; if (!(element instanceof HTMLElement)) return {error:"target missing",focused:false,targetIsTopmost:false,pageComplete:document.readyState === "complete"}; element.focus({preventScroll:true}); if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.select(); else if (element.isContentEditable) { const range=document.createRange(); range.selectNodeContents(element); const selection=getSelection(); selection?.removeAllRanges(); selection?.addRange(range); } return ${locatorExpression(locator)}; })()`;
}

function readElementValueExpression(locator: BrowserLocator): string {
  return `(() => { const result = ${locatorExpression(locator)}; return result.element?.value; })()`;
}

export interface BrowserKeyInfo {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
}

const KEY_INFO: Readonly<Record<BrowserNamedKey, BrowserKeyInfo>> = {
  ENTER: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  RETURN: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  TAB: { key: "Tab", code: "Tab", keyCode: 9 },
  ESC: { key: "Escape", code: "Escape", keyCode: 27 },
  ESCAPE: { key: "Escape", code: "Escape", keyCode: 27 },
  BACKSPACE: { key: "Backspace", code: "Backspace", keyCode: 8 },
  DELETE: { key: "Delete", code: "Delete", keyCode: 46 },
  SPACE: { key: " ", code: "Space", keyCode: 32, text: " " },
  ARROWLEFT: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ARROWRIGHT: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  ARROWUP: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ARROWDOWN: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  HOME: { key: "Home", code: "Home", keyCode: 36 },
  END: { key: "End", code: "End", keyCode: 35 },
  PAGEUP: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PAGEDOWN: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

export function browserKeyInfo(input: string): BrowserKeyInfo {
  const normalized = input.trim().toUpperCase();
  const named = KEY_INFO[normalized as BrowserNamedKey];
  if (named) return named;
  if (/^[A-Z]$/u.test(normalized)) return { key: normalized.toLowerCase(), code: `Key${normalized}`, keyCode: normalized.charCodeAt(0) };
  if (/^\d$/u.test(normalized)) return { key: normalized, code: `Digit${normalized}`, keyCode: normalized.charCodeAt(0) };
  throw fail("UNSUPPORTED_KEY", `unsupported browser key: ${input}`);
}

export interface BrowserPageOptions {
  readonly environmentId: string;
  readonly pageId: string;
  readonly approvedOrigins: readonly string[];
  readonly cdp: CdpClient;
  readonly initialUrl?: string;
  readonly allowSensitiveFields?: boolean;
}

export class BrowserPage implements BrowserBackend {
  private readonly approvedOrigins: ReadonlySet<string>;
  private readonly unsubscribe: () => void;
  private observationSequence = 0;
  private pageGeneration = 0;
  private modal: { readonly type: string; readonly message?: string } | undefined;
  private closed = false;

  public readonly environmentId: string;
  public readonly pageId: string;

  public get generation(): number { return this.pageGeneration; }

  public constructor(private readonly options: BrowserPageOptions) {
    this.environmentId = options.environmentId;
    this.pageId = options.pageId;
    this.approvedOrigins = new Set(options.approvedOrigins);
    this.unsubscribe = options.cdp.onEvent((event) => {
      if (event.method === "Page.frameNavigated") {
        const frame = event.params.frame;
        if (isRecord(frame) && frame.parentId === undefined) {
          this.pageGeneration += 1;
          const url = asString(frame.url);
          // A new profile can emit data:/new-tab while the requested page is
          // attaching. Do not stop that startup placeholder; the explicit
          // initial URL is still checked once it becomes the document. Real
          // HTTP(S) origins outside the allow-list remain stopped immediately.
          if (!isStartupPlaceholder(url) && url !== "about:blank" && !this.approvedOrigins.has(new URL(url).origin)) void options.cdp.command("Page.stopLoading").catch(() => undefined);
        }
      }
      if (event.method === "Page.javascriptDialogOpening") {
        this.modal = { type: asString(event.params.type, "dialog"), ...(typeof event.params.message === "string" ? { message: event.params.message } : {}) };
      }
      if (event.method === "Page.javascriptDialogClosed") this.modal = undefined;
    });
  }

  public async initialize(signal?: AbortSignal): Promise<void> {
    await this.options.cdp.command("Page.enable", {}, signal);
    await this.options.cdp.command("Runtime.enable", {}, signal);
    await this.options.cdp.command("DOM.enable", {}, signal);
    await this.options.cdp.command("Page.setLifecycleEventsEnabled", { enabled: true }, signal).catch(() => undefined);
    await this.options.cdp.command("Page.setDownloadBehavior", { behavior: "deny" }, signal).catch(() => undefined);
    await this.installDomMutationObserver(signal);
    await this.assertAuthorizedPage(signal);
  }

  public async navigate(url: string, signal?: AbortSignal): Promise<BrowserObservation> {
    this.assertNavigable(url);
    const beforeGeneration = this.pageGeneration;
    await this.options.cdp.command("Page.navigate", { url }, signal);
    await this.waitForReady(signal, beforeGeneration + 1, 10_000, url);
    await this.installDomMutationObserver(signal);
    return this.observe(signal);
  }

  private async installDomMutationObserver(signal?: AbortSignal): Promise<void> {
    await this.options.cdp.evaluate(`(() => { if (!Number.isInteger(window.__lightspeakerDomMutationVersion)) { window.__lightspeakerDomMutationVersion = 0; new MutationObserver(() => { window.__lightspeakerDomMutationVersion += 1; }).observe(document, { subtree: true, childList: true, attributes: true }); } return window.__lightspeakerDomMutationVersion; })()`, signal).catch(() => undefined);
  }

  public async observe(signal?: AbortSignal): Promise<BrowserObservation> {
    return this.observeWithOptions({}, signal);
  }

  /** Read-only, compact observation for the model loop; never dispatches input. */
  public async observeWithOptions(options: BrowserObserveOptions = {}, signal?: AbortSignal): Promise<BrowserObservation> {
    this.assertOpen();
    const raw = await this.options.cdp.evaluate<RawObservation>(snapshotExpression(), signal);
    this.assertAuthorizedUrl(raw.url);
    const publicRaw = sanitizeObservation(raw);
    const selected = selectObservation(publicRaw, options);
    const observationId = `${this.pageId}:${this.pageGeneration}:${++this.observationSequence}`;
    return {
      observationId,
      pageId: this.pageId,
      url: publicRaw.url,
      origin: publicRaw.origin,
      title: publicRaw.title,
      text: selected.text,
      readyState: publicRaw.readyState,
      viewport: publicRaw.viewport,
      scroll: publicRaw.scroll,
      domMutationVersion: publicRaw.domMutationVersion,
      ...(publicRaw.focused === undefined ? {} : { focused: publicRaw.focused }),
      ...(this.modal === undefined ? {} : { modal: this.modal }),
      elements: selected.elements,
      forms: selected.forms,
      fingerprint: stableHash(raw.pageFingerprint),
      complete: publicRaw.complete,
      capturedAt: new Date().toISOString(),
      observationMode: options.scope ?? "page",
      ...(options.query === undefined ? {} : { query: options.query }),
      capturedBytes: JSON.stringify(selected).length,
    };
  }

  public async inspect(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserInspection> {
    const observation = await this.observe(signal);
    this.assertTargetContext(target, observation);
    const raw = await this.options.cdp.evaluate<RawResolution>(locatorExpression(target.locator), signal);
    if (raw.error !== undefined || raw.element === undefined) throw fail("TARGET_NOT_FOUND", raw.error ?? "browser target not found");
    if (target.fingerprint !== undefined && target.fingerprint !== raw.element.fingerprint) throw fail("TARGET_STALE", "browser target identity changed");
    if (target.expectedFocused === true && !raw.focused) throw fail("TARGET_STALE", "the observed control lost focus; refresh the browser observation");
    const element = sanitizeElementSnapshot(raw.element, observation.url);
    return {
      observationId: observation.observationId,
      pageId: this.pageId,
      pageGeneration: this.pageGeneration,
      domMutationVersion: observation.domMutationVersion,
      url: observation.url,
      fingerprint: raw.element.fingerprint,
      element,
      focused: raw.focused,
      targetIsTopmost: raw.targetIsTopmost,
      pageComplete: raw.pageComplete,
    };
  }

  public async click(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    const rect = inspection.element.rect;
    const x = target.locator.kind === "point" ? target.locator.x : rect.x + rect.width / 2;
    const y = target.locator.kind === "point" ? target.locator.y : rect.y + rect.height / 2;
    if (this.pageGeneration !== inspection.pageGeneration) throw fail("TARGET_STALE", "page changed before click");
    let dispatched = false;
    try {
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, signal);
      dispatched = true;
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, signal);
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, signal);
    } catch (error) {
      if (dispatched) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: error instanceof Error ? error.message : String(error) };
      throw error;
    }
    const after = await this.observe(signal).catch((error: unknown) => {
      if (signal?.aborted || error instanceof Error && (error as Error & { code?: string }).code === "BROWSER_SOURCE_NOT_AUTHORIZED") return undefined;
      throw error;
    });
    if (after === undefined && signal?.aborted) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: "pause arrived after browser input was handed to the driver" };
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, ...(after === undefined ? {} : { after }) };
  }

  public async inputText(target: BrowserTarget, text: string, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    if (isSensitiveSnapshot(inspection.element) && !(inspection.element.type === "password" && this.options.allowSensitiveFields === true)) throw fail("SENSITIVE_FIELD", "sensitive fields require an explicit isolated-login opt-in");
    if (!inspection.element.editable && !(this.options.allowSensitiveFields === true && inspection.element.type === "password")) throw fail("TARGET_NOT_EDITABLE", "browser target is not an editable field");
    if (inspection.element.type === "password" && this.options.allowSensitiveFields !== true) throw fail("SENSITIVE_FIELD", "password fields require an explicit isolated-login opt-in");
    await this.options.cdp.evaluate(focusExpression(target.locator), signal);
    if (this.pageGeneration !== inspection.pageGeneration) throw fail("TARGET_STALE", "page changed before text input");
    let dispatched = false;
    try {
      const modifiers = 2;
      dispatched = true;
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 }, signal);
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 }, signal);
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, signal);
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, signal);
      await this.options.cdp.command("Input.insertText", { text }, signal);
    } catch (error) {
      if (dispatched) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: error instanceof Error ? error.message : String(error) };
      throw error;
    }
    if (signal?.aborted) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: "pause arrived after text input was handed to the driver" };
    let actualValue: string | undefined;
    try { actualValue = await this.options.cdp.evaluate<string | undefined>(readElementValueExpression(target.locator), signal); }
    catch (error) {
      if (signal?.aborted) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: "pause arrived after text input was handed to the driver" };
      throw error;
    }
    let after: BrowserObservation | undefined;
    try { after = await this.observe(signal); }
    catch (error) {
      if (signal?.aborted) return {
        status: "possibly-dispatched",
        pageId: this.pageId,
        observationId: before.observationId,
        pageGeneration: inspection.pageGeneration,
        before,
        ...(isSensitiveSnapshot(inspection.element) || actualValue === undefined ? {} : { actualValue }),
        reason: "pause arrived after text input was handed to the driver",
      };
      throw error;
    }
    // Even with the explicit isolated-login opt-in, never return a password
    // value in an execution receipt or model continuation.
    const safeActualValue = isSensitiveSnapshot(inspection.element) ? undefined : actualValue;
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, after, ...(safeActualValue === undefined ? {} : { actualValue: safeActualValue }) };
  }

  public async press(target: BrowserTarget, key: string, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    if (isSensitiveSnapshot(inspection.element) && !(inspection.element.type === "password" && this.options.allowSensitiveFields === true)) throw fail("SENSITIVE_FIELD", "sensitive fields require an explicit isolated-login opt-in");
    const info = browserKeyInfo(key);
    await this.options.cdp.evaluate(focusExpression(target.locator), signal);
    if (this.pageGeneration !== inspection.pageGeneration) throw fail("TARGET_STALE", "page changed before key press");
    let dispatched = false;
    try {
      dispatched = true;
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: info.key, code: info.code, text: info.text, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode }, signal);
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: info.key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode }, signal);
    } catch (error) {
      if (dispatched) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: error instanceof Error ? error.message : String(error) };
      throw error;
    }
    const after = await this.observe(signal).catch((error: unknown) => {
      if (signal?.aborted || error instanceof Error && (error as Error & { code?: string }).code === "BROWSER_SOURCE_NOT_AUTHORIZED") return undefined;
      throw error;
    });
    if (after === undefined && signal?.aborted) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, reason: "pause arrived after browser input was handed to the driver" };
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, ...(after === undefined ? {} : { after }) };
  }

  public async screenshot(signal?: AbortSignal): Promise<Uint8Array> {
    const observation = await this.observe(signal);
    if (observation.elements.some((element) => element.sensitive === true && element.visible && element.type !== "password")) throw fail("SENSITIVE_SCREENSHOT_BLOCKED", "screenshot is blocked while a custom sensitive field is visible");
    const result = await this.options.cdp.command("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }, signal);
    const data = result.data;
    if (typeof data !== "string") throw new Error("browser screenshot did not return base64 data");
    return Uint8Array.from(Buffer.from(data, "base64"));
  }

  public async waitForReady(signal?: AbortSignal, minimumGeneration = this.pageGeneration, timeoutMs = 10_000, expectedUrl?: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastUrl = "unknown";
    let lastComplete = false;
    let lastGeneration = this.pageGeneration;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      let observation: BrowserObservation;
      try {
        observation = await this.observe(signal);
      } catch (error) {
        // Edge may expose a data:,/new-tab document for one or more CDP
        // ticks while Page.navigate attaches the explicitly approved URL.
        // Only this opaque-origin startup placeholder is retryable; a real
        // unauthorized HTTP(S) origin must still fail closed immediately.
        if (!isTransientStartupOriginError(error)) throw error;
        await delay(50, undefined, { signal });
        continue;
      }
      lastUrl = observation.url;
      lastComplete = observation.complete;
      lastGeneration = this.pageGeneration;
      const sameRequestedPage = expectedUrl !== undefined && observation.url === expectedUrl && this.approvedOrigins.has(new URL(observation.url).origin);
      if ((this.pageGeneration >= minimumGeneration || sameRequestedPage) && observation.complete && observation.modal === undefined) return;
      await delay(50, undefined, { signal });
    }
    throw new Error(`browser page did not become ready (url=${lastUrl}; complete=${lastComplete}; generation=${lastGeneration}; minimum=${minimumGeneration})`);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.options.cdp.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("browser page is closed");
  }

  private assertAuthorizedPage(signal?: AbortSignal): Promise<void> {
    return this.options.cdp.evaluate<string>("location.href", signal).then((url) => {
      // A new Edge profile can expose a transient `data:,`/new-tab target
      // before the requested URL is attached. It is a startup placeholder,
      // never an authorized source: hand it off to the explicitly authorized
      // initial URL before returning a usable BrowserPage.
      if (isStartupPlaceholder(url)) {
        return this.navigate(this.options.initialUrl ?? "about:blank", signal).then(() => undefined);
      }
      this.assertAuthorizedUrl(url);
    });
  }

  private assertAuthorizedUrl(url: string): void {
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", "browser page URL is invalid"); }
    if (parsed.href === "about:blank") return;
    if (!this.approvedOrigins.has(parsed.origin)) {
      void this.options.cdp.command("Page.stopLoading").catch(() => undefined);
      throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", `browser page origin is not authorized: ${parsed.origin}`);
    }
  }

  private assertNavigable(url: string): void {
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", "navigation URL is invalid"); }
    if (parsed.href !== "about:blank" && !this.approvedOrigins.has(parsed.origin)) throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", `navigation origin is not authorized: ${parsed.origin}`);
    if (!["about:", "http:", "https:"].includes(parsed.protocol)) throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", "browser backend accepts only web URLs");
  }

  private assertTargetContext(target: BrowserTarget, observation: BrowserObservation): void {
    if (target.expectedPageId !== undefined && target.expectedPageId !== this.pageId) throw fail("TARGET_STALE", "target belongs to another browser page");
    if (target.expectedObservationId !== undefined && !sameObservationGeneration(target.expectedObservationId, observation.observationId)) throw fail("TARGET_STALE", "target observation is no longer current");
    if (target.expectedDomMutationVersion !== undefined && observation.domMutationVersion !== target.expectedDomMutationVersion) throw fail("TARGET_STALE", "the observed control was rebuilt; refresh the browser observation");
  }

  private assertDispatchable(inspection: BrowserInspection, target: BrowserTarget): void {
    if (!inspection.pageComplete) throw fail("PAGE_NOT_READY", "browser page is not ready");
    if (!inspection.element.visible) throw fail("TARGET_NOT_VISIBLE", "browser target is not visible");
    if (inspection.element.disabled) throw fail("TARGET_DISABLED", "browser target is disabled");
    if (!inspection.targetIsTopmost || inspection.element.obstructed) throw fail("TARGET_OBSTRUCTED", "browser target is covered by another element");
    if (target.expectedValue !== undefined && target.expectedValue !== inspection.element.value) throw fail("TARGET_VALUE_CHANGED", "browser target value changed");
  }
}

function isStartupPlaceholder(url: string): boolean {
  return url === "about:blank" || url.startsWith("data:") || url === "chrome://newtab/" || url === "edge://newtab/";
}

function isTransientStartupOriginError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return code === "BROWSER_SOURCE_NOT_AUTHORIZED" && /origin is not authorized: null$/u.test(error.message);
}

/** An observation capture id changes on every read; the page generation is the invalidation boundary. */
function sameObservationGeneration(left: string, right: string): boolean {
  const leftParts = left.split(":");
  const rightParts = right.split(":");
  return leftParts.length >= 2 && rightParts.length >= 2 && leftParts[0] === rightParts[0] && leftParts[1] === rightParts[1];
}

const QUERY_STOP_WORDS = new Set(["a", "an", "and", "are", "as", "at", "by", "for", "from", "in", "is", "it", "of", "on", "or", "the", "to", "with"]);

function queryTerms(value: string | undefined): readonly string[] {
  const normalized = value?.trim().toLocaleLowerCase() ?? "";
  if (!normalized) return [];
  const latin = normalized.match(/[a-z0-9][a-z0-9_-]{1,}/gu) ?? [];
  const cjk = (normalized.match(/\p{Script=Han}+/gu) ?? []).flatMap((run) => {
    if (run.length <= 4) return [run];
    return Array.from({ length: run.length - 1 }, (_, index) => run.slice(index, index + 2));
  });
  return [...new Set([...latin, ...cjk])].filter((term) => !QUERY_STOP_WORDS.has(term));
}

function matchesQuery(value: string | undefined, terms: readonly string[]): boolean {
  if (typeof value !== "string" || terms.length === 0) return false;
  const normalized = value.toLocaleLowerCase();
  return terms.some((term) => normalized.includes(term));
}

function selectObservation(raw: RawObservation, options: BrowserObserveOptions): { readonly text: string; readonly elements: BrowserElementSnapshot[]; readonly forms: RawObservation["forms"] } {
  const maxElements = Math.max(1, Math.min(options.maxElements ?? 160, 320));
  const query = options.query?.trim().toLocaleLowerCase();
  const terms = queryTerms(query);
  const metadata = (element: BrowserElementSnapshot): readonly (string | undefined)[] => [element.name, element.id, element.fieldName, element.value, element.role, element.type];
  const matchedElementTerms = terms.filter((term) => raw.elements.some((element) => metadata(element).some((value) => matchesQuery(value, [term]))));
  const candidates = terms.length === 0 || matchedElementTerms.length !== terms.length
    ? raw.elements.filter((element) => element.visible)
    : raw.elements.filter((element) => metadata(element).some((value) => matchesQuery(value, terms)));
  // A natural-language query may use terms that are not present verbatim in
  // an English page. Keep the observation useful instead of returning an
  // empty page, while still bounding the fallback to visible controls.
  const available = candidates.length > 0 ? candidates : raw.elements.filter((element) => element.visible);
  const elements = (options.scope === "focused" ? available.filter((element) => element.visible && (element.editable || element.obstructed === false)).slice(0, maxElements) : available.slice(0, maxElements));
  const indexes = new Set(elements.map((element) => element.index));
  const forms = raw.forms.filter((form) => form.controls.some((index) => indexes.has(index)));
  const lines = terms.length === 0 ? [] : raw.text.split(/(?<=[.!?。！？])\s+/u).filter((line) => terms.some((term) => line.toLocaleLowerCase().includes(term)));
  const matchedTextTerms = terms.filter((term) => raw.text.toLocaleLowerCase().includes(term));
  const text = terms.length === 0 || matchedTextTerms.length !== terms.length ? raw.text : (lines.join(" ").slice(0, 16_000) || raw.text);
  return { text, elements, forms };
}

