import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CdpClient } from "./cdp.js";
import { clampScrollDelta, isAllowedBrowserKeyChord, normalizeClickOptions, normalizeModifiers, normalizeTextMode } from "./actions.js";
import { adjacentHistoryEntry, assertApprovedNavigationUrl, assertPublicWebUrl, assertSafeHistoryEntry, isSafeGetMethod, isSensitivePublicQueryKey, navigationError, normalizeNavigationRequest, parseNavigationHistory, resolveAndAssertPublicWebUrl, type BrowserHistoryEntry, type NavigationMethodEvidence, type PublicWebAddressResolver } from "./navigation.js";
import { ambiguousNameCounts, countTextMatches, paginateBrowserElements, paginateRankedBrowserElements, rankBrowserElements, textNeighborhoods } from "./query-ranking.js";
import { browserActionSignalKind } from "./types.js";
import type {
  BrowserBackend,
  BrowserClickOptions,
  BrowserDragOptions,
  BrowserElementSnapshot,
  BrowserInspection,
  BrowserKeyModifier,
  BrowserLocator,
  BrowserObservation,
  BrowserOperationResult,
  BrowserObserveOptions,
  BrowserQueryMetadata,
  BrowserRect,
  BrowserScrollRequest,
  BrowserSelectOption,
  BrowserTextMode,
  BrowserTextOptions,
  BrowserTarget,
  BrowserNamedKey,
  BrowserNavigationRequest,
} from "./types.js";

type RawObservation = {
  readonly url: string;
  /** The document base URI used by the browser to resolve relative hrefs. */
  readonly baseUrl?: string;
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
  readonly textLength?: number;
  readonly textComplete?: boolean;
  /** Computed over every raw control before bounded public projection. */
  readonly screenshotSensitiveVisible?: boolean;
};

const MAX_CAPTURE_TEXT_CHARS = 120_000;
const MAX_PROJECTED_TEXT_CHARS = 16_000;
const DEFAULT_NAVIGATION_WAIT_MS = 10_000;
const PUBLIC_NAVIGATION_WAIT_MS = 30_000;
const NAVIGATION_ABORT_STOP_TIMEOUT_MS = 1_000;
const SCREENSHOT_SENSITIVE_VISIBLE = Symbol("screenshotSensitiveVisible");
type ScreenshotObservation = BrowserObservation & { readonly [SCREENSHOT_SENSITIVE_VISIBLE]?: boolean };

type RawResolution = {
  readonly error?: string;
  readonly element?: BrowserElementSnapshot;
  readonly focused: boolean;
  readonly targetIsTopmost: boolean;
  readonly pageComplete: boolean;
};

type RawLightInspection = RawResolution & {
  readonly url: string;
  readonly baseUrl?: string;
  readonly domMutationVersion: number;
};

type PendingPublicNavigationRecovery = {
  readonly token: number;
  readonly requestedUrl: string;
  readonly failureCode: string;
  /** URL that was visible before this navigation was handed to CDP. */
  readonly previousUrl?: string;
  /** Page.navigate may time out locally while the browser is still settling. */
  readonly commandTimedOut?: boolean;
  /** Keep watching for a late error frame after a timeout was neutralized. */
  readonly quarantine?: boolean;
  promise?: Promise<boolean>;
};

type ActivePublicNavigation = {
  readonly token: number;
  readonly requestedUrl: string;
  readonly previousUrl?: string;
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

function redactBrowserUrl(value: string, preservePublicQuery = false): string {
  try {
    const parsed = new URL(value);
    if (!(["http:", "https:"].includes(parsed.protocol))) return value.split(/[?#]/u, 1)[0].slice(0, 2_000);
    const query = [...parsed.searchParams.entries()]
      .filter(([key]) => !SENSITIVE_FIELD_PATTERN.test(key) && !isSensitivePublicQueryKey(key))
      .map(([key, queryValue]) => {
        const safeValue = preservePublicQuery && queryValue.length <= 512 && !SENSITIVE_FIELD_PATTERN.test(queryValue)
          ? queryValue
          : /^(?:send|share|submit|save|publish|delete|post|upload|attach|download|approve|confirm|activate|deactivate|enable|disable|revoke|remove|create|update|logout|logoff|signout)$/iu.test(queryValue) ? queryValue : "";
        return `${encodeURIComponent(key)}=${encodeURIComponent(safeValue)}`;
      });
    return `${parsed.origin}${parsed.pathname || "/"}${query.length ? `?${query.join("&")}` : ""}`;
  } catch {
    return value.split(/[?#]/u, 1)[0].slice(0, 2_000);
  }
}

function sanitizeActionSignal(signal: string, baseUrl: string, preservePublicQuery = false): string {
  const separator = signal.indexOf("=");
  if (separator < 1) return "action=present";
  const name = signal.slice(0, separator).toLowerCase();
  const value = signal.slice(separator + 1);
  if (name === "href" || name === "formaction") {
    try { return `${name}=${redactBrowserUrl(new URL(value, baseUrl).href, preservePublicQuery)}`; }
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
    const effects = verbs.filter((verb) => !navigation.includes(verb));
    return `${name}=${effects.length ? `effect:${effects.join("|")}` : navigation.length ? `nav:${navigation.join("|")}` : "custom"}`;
  }
  return `${name}=present`;
}

function exactNavigationUrl(element: BrowserElementSnapshot, baseUrl: string, preservePublicQuery: boolean): string | undefined {
  if (!preservePublicQuery) return undefined;
  if (element.navigationUrl !== undefined) {
    try {
      const parsed = new URL(element.navigationUrl, baseUrl);
      if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) return parsed.href;
    } catch {
      // Fall back to the raw href below.
    }
  }
  const hrefSignal = element.actionSignals?.find((signal) => /^href=/iu.test(signal));
  if (hrefSignal === undefined) return undefined;
  try {
    const parsed = new URL(hrefSignal.slice("href=".length), baseUrl);
    if (!(parsed.protocol === "http:" || parsed.protocol === "https:") || parsed.username || parsed.password) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function sanitizeElementSnapshot(element: BrowserElementSnapshot, baseUrl: string, preservePublicQuery = false): BrowserElementSnapshot {
  const sensitive = isSensitiveSnapshot(element);
  const safeName = element.name === undefined ? undefined : redactBrowserText(element.name, 300);
  const safeValue = sensitive || !element.visible || element.value === undefined ? undefined : element.value;
  const safeSelected = sensitive || !element.visible || element.selected === undefined ? undefined : element.selected;
  const navigationUrl = exactNavigationUrl(element, baseUrl, preservePublicQuery);
  const { name: _name, value: _value, selected: _selected, actionSignals: _signals, sensitive: _sensitive, navigationUrl: _navigationUrl, ...rest } = element;
  return {
    ...rest,
    ...(safeName === undefined ? {} : { name: safeName }),
    ...(safeValue === undefined ? {} : { value: safeValue }),
    ...(safeSelected === undefined ? {} : { selected: safeSelected }),
    ...(sensitive ? { sensitive: true } : {}),
    ...(navigationUrl === undefined ? {} : { navigationUrl }),
    ...((element.actionSignals ?? []).length ? { actionSignals: element.actionSignals!.map((signal) => sanitizeActionSignal(signal, baseUrl, preservePublicQuery)) } : {}),
  };
}

function sanitizeObservation(raw: RawObservation, preservePublicQuery = false): RawObservation {
  const baseUrl = raw.baseUrl ?? raw.url;
  const screenshotSensitiveVisible = raw.elements.some((element) => isScreenshotSensitiveVisible(element, raw.viewport));
  const focused = raw.focused === undefined ? undefined : {
    ...raw.focused,
    ...(SENSITIVE_FIELD_PATTERN.test(`${raw.focused.id ?? ""} ${raw.focused.fieldName ?? ""}`) ? {} : raw.focused.value === undefined ? {} : { value: raw.focused.value }),
  };
  return {
    ...raw,
    url: redactBrowserUrl(raw.url, preservePublicQuery),
    title: redactBrowserText(raw.title, 300),
    text: redactBrowserText(raw.text, MAX_CAPTURE_TEXT_CHARS),
    ...(raw.textLength === undefined ? {} : { textLength: raw.textLength }),
    ...(raw.textComplete === undefined ? {} : { textComplete: raw.textComplete }),
    screenshotSensitiveVisible,
    ...(focused === undefined ? {} : { focused }),
    elements: raw.elements.map((element) => sanitizeElementSnapshot(element, baseUrl, preservePublicQuery)),
    forms: raw.forms.map((form) => ({ ...form, action: redactBrowserUrl(form.action, preservePublicQuery) })),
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

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && typeof (error as { readonly code?: unknown }).code === "string"
    ? (error as { readonly code: string }).code
    : undefined;
}

/** Keep the network recovery allow-list narrow; policy/security failures stay fail-closed. */
function publicNetworkFailureCode(value: unknown): string | undefined {
  const text = typeof value === "string" ? value : value instanceof Error ? value.message : "";
  const match = /net::ERR_[A-Z0-9_]+/iu.exec(text);
  if (match === null) return undefined;
  const code = match[0].toUpperCase();
  return /^(?:NET::ERR_CONNECTION_(?:CLOSED|RESET|REFUSED|TIMED_OUT)|NET::ERR_NAME_NOT_RESOLVED|NET::ERR_INTERNET_DISCONNECTED|NET::ERR_NETWORK_CHANGED|NET::ERR_ADDRESS_UNREACHABLE|NET::ERR_TIMED_OUT|NET::ERR_EMPTY_RESPONSE|NET::ERR_HTTP2_PROTOCOL_ERROR|NET::ERR_QUIC_PROTOCOL_ERROR|NET::ERR_SSL_PROTOCOL_ERROR)$/u.test(code)
    ? code
    : undefined;
}

function isChromeErrorUrl(value: unknown): value is string {
  return typeof value === "string" && /^chrome-error:/iu.test(value);
}

function cdpNavigationTimeoutMethod(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const match = /^CDP command timed out: (Page\.(?:navigate|navigateToHistoryEntry|reload))$/u.exec(message.trim());
  return match?.[1];
}

function publicNavigationNetworkError(failureCode: string, reset: boolean, localTimeoutMethod?: string): Error & { readonly code: string } {
  const state = reset
    ? "the managed tab was reset to about:blank"
    : "the current authorized page was preserved";
  const timeoutDetail = localTimeoutMethod === undefined ? "" : `; local ${localTimeoutMethod} deadline`;
  return navigationError(
    "BROWSER_NAVIGATION_FAILED",
    `public web navigation failed (${failureCode})${timeoutDetail}; ${state}; no request was replayed; choose another public HTTP(S) URL`,
  );
}

function isRecoveredPublicNavigationError(error: unknown): boolean {
  return errorCode(error) === "BROWSER_NAVIGATION_FAILED"
    && error instanceof Error
    && /^public web navigation failed \(NET::ERR_[A-Z0-9_]+\)/u.test(error.message);
}

function locatorExpression(locator: BrowserLocator): string {
  const encoded = JSON.stringify(locator);
  return `(${resolveLocator.toString()})(${encoded})`;
}

function lightweightLocatorExpression(locator: BrowserLocator): string {
  const encoded = JSON.stringify(locator);
  return `(() => { const result = (${resolveLocator.toString()})(${encoded}); return { ...result, url: location.href, baseUrl: document.baseURI, domMutationVersion: Number(window.__lightspeakerDomMutationVersion ?? 0) }; })()`;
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
    const inViewport = visible && rect.y + rect.height > 0 && rect.x + rect.width > 0 && rect.y < innerHeight && rect.x < innerWidth;
    const cx = Math.min(Math.max(rect.x + rect.width / 2, 0), Math.max(innerWidth - 1, 0));
    const cy = Math.min(Math.max(rect.y + rect.height / 2, 0), Math.max(innerHeight - 1, 0));
    // Do not clamp an entirely off-viewport element into a fake edge hit.
    // Scrolling may still inspect and move it, but dispatchable actions must
    // observe it in the viewport first.
    const hit = inViewport ? document.elementFromPoint(cx, cy) : null;
    const topmost = inViewport && (hit === element || hit instanceof Node && element.contains(hit));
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
    const javascriptHref = /^javascript:/iu.test(element.getAttribute("href") ?? "");
    const opensNewContext = element instanceof HTMLAnchorElement && (element.target.toLowerCase() === "_blank" || javascriptHref);
    const autoSaveSignals = ["data-autosave", "data-auto-save", "hx-post", "formaction", "oninput", "onchange"].filter((name) => element.hasAttribute(name));
    const actionSignals = ["command", "data-command", "data-action", "data-event", "onclick", "formaction", "href", "download", "class", "data-content-button", "aria-controls", "aria-expanded", "aria-selected"].flatMap((name) => { const value = element.getAttribute(name)?.trim(); return value ? [`${name}=${name === "href" ? value : value.slice(0, 160)}`] : []; });
    // Accessible names may be the live text of a contenteditable/button and
    // therefore change as part of a legitimate input. Identity is structural;
    // the current name remains observable separately.
    const fingerprint = JSON.stringify({ tag: element.tagName.toLowerCase(), id: element.id || undefined, fieldName, type, role, target: opensNewContext ? "_blank" : undefined, form: element.closest("form")?.id || element.closest("form")?.getAttribute("name") || undefined });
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
      ...(opensNewContext ? { opensNewContext: true } : {}),
      ...(value === undefined ? {} : { value }),
      ...(element instanceof HTMLInputElement && ["checkbox", "radio"].includes(type) ? { checked: element.checked } : {}),
      ...(element instanceof HTMLSelectElement ? { selected: value ?? "" } : {}),
      ...(autoSaveSignals.length ? { autoSaveSignals } : {}),
      ...(actionSignals.length ? { actionSignals } : {}),
      disabled: (element as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled === true,
      editable: isEditable(element),
      rect,
      visible,
      inViewport,
      obstructed: visible && !topmost,
      ...(obstruction === undefined ? {} : { obstruction }),
      fingerprint,
    };
  };
  const resolve = (): HTMLElement | undefined => {
    if (locator.kind === "page") return undefined;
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
    const one = (element, index) => { const r = element.getBoundingClientRect(); const style = getComputedStyle(element); const visible = r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0"; const inViewport = visible && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; const x = Math.min(Math.max(r.x + r.width/2,0),Math.max(innerWidth-1,0)); const y = Math.min(Math.max(r.y + r.height/2,0),Math.max(innerHeight-1,0)); const hit = inViewport ? document.elementFromPoint(x,y) : null; const topmost = inViewport && (hit === element || hit instanceof Node && element.contains(hit)); const role = roleOf(element); const name = nameOf(element); const fieldName = element.getAttribute("name") ?? undefined; const controlledIds = (element.getAttribute("aria-controls") || "").trim().split(/\s+/u).filter(Boolean); const displayRelation = controlledIds.length > 0 && controlledIds.every((id) => { const controlled = document.getElementById(id); const controlledRole = controlled?.getAttribute("role")?.trim().toLowerCase(); const controlledTag = controlled?.tagName.toLowerCase(); return controlled !== null && (["region", "tabpanel", "dialog", "menu", "listbox", "tree", "grid", "group"].includes(controlledRole || "") || ["section", "dialog", "details"].includes(controlledTag || "")); }); const type = element instanceof HTMLInputElement ? element.type.toLowerCase() : element instanceof HTMLButtonElement ? element.type.toLowerCase() : element.tagName.toLowerCase(); const sensitive = sensitiveOf(element); const value = valueOf(element); const javascriptHref = /^javascript:/iu.test(element.getAttribute("href") || ""); const navigationUrl = element instanceof HTMLAnchorElement ? element.href : undefined; const opensNewContext = element instanceof HTMLAnchorElement && (element.target.toLowerCase() === "_blank" || javascriptHref); const autoSaveSignals = ["data-autosave","data-auto-save","hx-post","formaction","oninput","onchange"].filter((name) => element.hasAttribute(name)); const actionSignals = ["command","data-command","data-action","data-event","onclick","formaction","href","download","class","data-content-button","aria-controls","aria-expanded","aria-selected"].flatMap((name) => { const value = element.getAttribute(name)?.trim(); return value ? [name+(name === "href" ? "="+value : "="+value.slice(0,160))] : []; }); const fingerprint = JSON.stringify({tag:element.tagName.toLowerCase(),id:element.id||undefined,fieldName,type,role,target:opensNewContext?"_blank":undefined,form:element.closest("form")?.id||element.closest("form")?.getAttribute("name")||undefined}); return {index,tag:element.tagName.toLowerCase(),role,...(name?{name}:{}),...(element.id?{id:element.id}:{}),...(fieldName?{fieldName}:{}),...(displayRelation?{displayRelation:true}:{}),...(type?{type}:{}),...(sensitive?{sensitive:true}:{}),...(navigationUrl?{navigationUrl}:{}),...(opensNewContext?{opensNewContext:true}:{}),...(value===undefined?{}:{value}),...(element instanceof HTMLInputElement && ["checkbox","radio"].includes(type)?{checked:element.checked}:{}),...(element instanceof HTMLSelectElement?{selected:value??""}:{}),...(autoSaveSignals.length?{autoSaveSignals}:{}),...(actionSignals.length?{actionSignals}:{}),disabled:element.disabled===true,editable:editableOf(element),rect:{x:r.x,y:r.y,width:r.width,height:r.height},visible,inViewport,obstructed:inViewport&&visible&&!topmost,...(!topmost&&hit instanceof HTMLElement?{obstruction:{tag:hit.tagName.toLowerCase(),...(hit.id?{id:hit.id}:{}),...(hit.getAttribute("role")?{role:hit.getAttribute("role")}:{})}}:{}),fingerprint}; };
    const elements = controls.map(one); const forms = Array.from(document.forms).map((form,index) => ({index,...(form.id?{id:form.id}:{}),...(form.getAttribute("name")?{name:form.getAttribute("name")}:{}),action:form.action,method:(form.method||"get").toLowerCase(),controls:Array.from(form.elements).map((element)=>controls.indexOf(element)).filter((item)=>item>=0)})); const active = document.activeElement; const focused = active instanceof HTMLElement ? (() => { const i = controls.indexOf(active); const item = i >= 0 ? elements[i] : undefined; return item === undefined ? {tag:active.tagName.toLowerCase(),...(active.id?{id:active.id}: {})} : {tag:item.tag,...(item.id?{id:item.id}:{}),...(item.fieldName?{fieldName:item.fieldName}:{}),...(item.value===undefined?{}:{value:item.value})}; })() : undefined; const viewport = {width:innerWidth,height:innerHeight,deviceScaleFactor:devicePixelRatio||1,zoom:visualViewport?.scale||1}; const bodyText = (document.body?.innerText || "").replace(/\\s+/gu, " ").trim(); const text = bodyText.slice(0, ${MAX_CAPTURE_TEXT_CHARS}); return {url:location.href,baseUrl:document.baseURI,origin:location.origin,title:document.title,text,textLength:bodyText.length,textComplete:bodyText.length <= ${MAX_CAPTURE_TEXT_CHARS},readyState:document.readyState,viewport,scroll:{x:scrollX,y:scrollY},domMutationVersion:Number(window.__lightspeakerDomMutationVersion||0),...(focused?{focused}:{}),elements,forms,complete:document.readyState === "complete",pageFingerprint:JSON.stringify({url:location.href,title:document.title,readyState:document.readyState,viewport,scroll:{x:scrollX,y:scrollY},elements:elements.map((item)=>({fingerprint:item.fingerprint,value:item.value,checked:item.checked,selected:item.selected,rect:item.rect,visible:item.visible,obstructed:item.obstructed})),forms})};
  })()`;
}

function focusExpression(locator: BrowserLocator): string {
  return `(() => { const result = ${locatorExpression(locator)}; if (result.error || result.element === undefined) return result; const items = Array.from(document.querySelectorAll("button,a,input,select,textarea,[role],[contenteditable='true']")); const element = items[result.element.index]; if (!(element instanceof HTMLElement)) return {error:"target missing",focused:false,targetIsTopmost:false,pageComplete:document.readyState === "complete"}; element.focus({preventScroll:true}); if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.select(); else if (element.isContentEditable) { const range=document.createRange(); range.selectNodeContents(element); const selection=getSelection(); selection?.removeAllRanges(); selection?.addRange(range); } return ${locatorExpression(locator)}; })()`;
}

function focusWithoutSelectionExpression(locator: BrowserLocator): string {
  return `(() => { const result = ${locatorExpression(locator)}; if (result.error || result.element === undefined) return result; const items = Array.from(document.querySelectorAll("button,a,input,select,textarea,[role],[contenteditable='true']")); const element = items[result.element.index]; if (!(element instanceof HTMLElement)) return {error:"target missing",focused:false,targetIsTopmost:false,pageComplete:document.readyState === "complete"}; element.focus({preventScroll:true}); return ${locatorExpression(locator)}; })()`;
}

function readElementValueExpression(locator: BrowserLocator): string {
  return `(() => { const result = ${locatorExpression(locator)}; return result.element?.value; })()`;
}

function selectOptionExpression(locator: BrowserLocator, option: BrowserSelectOption): string {
  const wanted = JSON.stringify({ label: option.label, value: option.value });
  return `(() => { const result = ${locatorExpression(locator)}; if (result.error || result.element === undefined) return result; const items = Array.from(document.querySelectorAll("button,a,input,select,textarea,[role],[contenteditable='true']")); const element = items[result.element.index]; if (!(element instanceof HTMLSelectElement)) return {error:"target is not a native select"}; const wanted = ${wanted}; const match = Array.from(element.options).find((candidate) => (wanted.value !== undefined && candidate.value === wanted.value) || (wanted.label !== undefined && candidate.textContent?.trim() === wanted.label)); if (!match) return {error:"select option not found"}; element.value = match.value; element.dispatchEvent(new Event("input", { bubbles: true })); element.dispatchEvent(new Event("change", { bubbles: true })); return { value: element.value, label: match.textContent?.trim() ?? match.value }; })()`;
}

function scrollExpression(request: BrowserScrollRequest): string {
  const target = request.target?.locator;
  const region = request.region;
  const options = JSON.stringify({
    deltaX: clampScrollDelta(request.deltaX),
    deltaY: clampScrollDelta(request.deltaY),
    intoView: request.intoView === true,
    block: request.block ?? "nearest",
    inline: request.inline ?? "nearest",
    region,
  });
  if (target?.kind === "page" || target === undefined && region === undefined) {
    return `(() => { const options = ${options}; const before = { x: scrollX, y: scrollY }; if (options.intoView) window.scrollTo({ left: options.deltaX ?? before.x, top: options.deltaY ?? before.y, behavior: "instant" }); else window.scrollBy({ left: options.deltaX, top: options.deltaY, behavior: "instant" }); const after = { x: scrollX, y: scrollY }; return { before, after, moved: before.x !== after.x || before.y !== after.y, targetVisible: true }; })()`;
  }
  const locator = target === undefined ? "undefined" : locatorExpression(target);
  const targetElement = target?.kind === "css"
    ? `(() => { const matches = Array.from(document.querySelectorAll(${JSON.stringify(target.selector)})); return matches.length === 1 ? matches[0] : undefined; })()`
    : target?.kind === "point"
      ? `(() => { const hit = document.elementFromPoint(${target.x}, ${target.y}); if (!(hit instanceof HTMLElement)) return undefined; return hit.closest("button,a,input,select,textarea,[role],[contenteditable='true']") ?? hit; })()`
      : "undefined";
  return `(() => {
    const result = ${locator};
    if (result?.error) return result;
    const items = Array.from(document.querySelectorAll("button,a,input,select,textarea,[role],[contenteditable='true']"));
    const element = ${targetElement === "undefined" ? "(result?.element === undefined ? undefined : items[result.element.index])" : targetElement};
    const options = ${options};
    const rect = options.region;
    let container = options.intoView ? element?.parentElement : element;
    if (rect) {
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (hit instanceof HTMLElement) container = hit;
    }
    while (container && container !== document.body && container !== document.documentElement) {
      const style = getComputedStyle(container);
      const canY = /(auto|scroll|overlay)/u.test(style.overflowY) && container.scrollHeight > container.clientHeight;
      const canX = /(auto|scroll|overlay)/u.test(style.overflowX) && container.scrollWidth > container.clientWidth;
      if (canX || canY) break;
      container = container.parentElement;
    }
    const scroller = container && container !== document.body && container !== document.documentElement ? container : document.scrollingElement;
    if (!scroller) return { error: "scroll container missing" };
    const before = { x: scroller === document.scrollingElement ? scrollX : scroller.scrollLeft, y: scroller === document.scrollingElement ? scrollY : scroller.scrollTop };
    if (options.intoView) {
      if (!element) return { error: "scroll target missing" };
      element.scrollIntoView({ block: options.block, inline: options.inline, behavior: "instant" });
    } else scroller.scrollBy({ left: options.deltaX, top: options.deltaY, behavior: "instant" });
    const after = { x: scroller === document.scrollingElement ? scrollX : scroller.scrollLeft, y: scroller === document.scrollingElement ? scrollY : scroller.scrollTop };
    const elementRect = element?.getBoundingClientRect();
    const targetVisible = elementRect === undefined ? true : elementRect.width > 0 && elementRect.height > 0 && elementRect.bottom > 0 && elementRect.right > 0 && elementRect.top < innerHeight && elementRect.left < innerWidth;
    return { before, after, moved: before.x !== after.x || before.y !== after.y, targetVisible };
  })()`;
}

export interface BrowserKeyInfo {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
}

/**
 * Screenshot safety is about the captured viewport, not merely CSS layout
 * visibility.  Keep the password exception used by the existing policy (the
 * browser renders it masked), but conservatively block any custom sensitive
 * element whose rectangle intersects the viewport.
 */
export function isScreenshotSensitiveVisible(
  element: Pick<BrowserElementSnapshot, "sensitive" | "type" | "visible" | "inViewport" | "rect">,
  viewport: { readonly width: number; readonly height: number },
): boolean {
  if (element.sensitive !== true || element.type === "password" || element.visible !== true) return false;
  const rect = element.rect;
  const intersectsViewport = rect.width > 0 && rect.height > 0
    && rect.x + rect.width > 0 && rect.y + rect.height > 0
    && rect.x < viewport.width && rect.y < viewport.height;
  return element.inViewport === true || intersectsViewport;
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

function parseKeyChord(input: string, modifiers: readonly BrowserKeyModifier[] = []): { readonly info: BrowserKeyInfo; readonly mask: number } {
  const parts = input.split("+").map((part) => part.trim()).filter(Boolean);
  const key = parts.pop() ?? input;
  const names = [...parts, ...normalizeModifiers(modifiers)].map((part) => part.toUpperCase());
  const parsedModifiers: BrowserKeyModifier[] = [];
  let mask = 0;
  for (const name of names) {
    if (name === "CTRL" || name === "CONTROL") { mask |= 2; parsedModifiers.push("CTRL"); }
    else if (name === "ALT" || name === "OPTION") { mask |= 1; parsedModifiers.push("ALT"); }
    else if (name === "SHIFT") { mask |= 8; parsedModifiers.push("SHIFT"); }
    else if (name === "META" || name === "CMD" || name === "COMMAND") { mask |= 4; parsedModifiers.push("META"); }
    else throw fail("UNSUPPORTED_KEY_MODIFIER", `unsupported browser key modifier: ${name}`);
  }
  const info = browserKeyInfo(key);
  if (!isAllowedBrowserKeyChord(info.code, parsedModifiers)) throw fail("UNSUPPORTED_KEY_CHORD", `unsupported browser key chord: ${input}`);
  return { info, mask };
}

/** Pure contract helper for tests and the low-level action bridge. */
export function browserKeyChordInfo(input: string, modifiers: readonly BrowserKeyModifier[] = []): { readonly info: BrowserKeyInfo; readonly mask: number } {
  return parseKeyChord(input, modifiers);
}

export interface BrowserPageOptions {
  readonly environmentId: string;
  readonly pageId: string;
  readonly approvedOrigins: readonly string[];
  readonly cdp: CdpClient;
  readonly initialUrl?: string;
  readonly allowSensitiveFields?: boolean;
  /** Explicit opt-in for dynamic public HTTP(S) browsing in a managed Edge page. */
  readonly publicWeb?: boolean;
  /** Injectable DNS resolver for offline public-web policy tests. */
  readonly publicWebResolver?: PublicWebAddressResolver;
}

export class BrowserPage implements BrowserBackend {
  private readonly approvedOrigins: ReadonlySet<string>;
  private readonly publicWeb: boolean;
  private readonly publicWebResolver: PublicWebAddressResolver;
  private readonly unsubscribe: () => void;
  private observationSequence = 0;
  private pageGeneration = 0;
  private latestObservation: BrowserObservation | undefined;
  private modal: { readonly type: string; readonly message?: string } | undefined;
  private mainFrameId: string | undefined;
  private readonly navigationMethods = new Map<string, NavigationMethodEvidence>();
  private publicNavigationFailure: Error | undefined;
  private navigationToken = 0;
  private stoppingNavigation?: Promise<void>;
  private activePublicNavigation: ActivePublicNavigation | undefined;
  private pendingPublicNavigationRecovery: PendingPublicNavigationRecovery | undefined;
  private navigationRecoveryDepth = 0;
  private closed = false;

  public readonly environmentId: string;
  public readonly pageId: string;

  public get generation(): number { return this.pageGeneration; }
  public get needsReconnect(): boolean { return this.closed || this.options.cdp.needsReconnect; }

  public constructor(private readonly options: BrowserPageOptions) {
    this.environmentId = options.environmentId;
    this.pageId = options.pageId;
    this.approvedOrigins = new Set(options.approvedOrigins);
    this.publicWeb = options.publicWeb === true;
    this.publicWebResolver = options.publicWebResolver ?? (async (hostname) => (await import("node:dns/promises")).lookup(hostname, { all: true, verbatim: true }));
    this.unsubscribe = options.cdp.onEvent((event) => {
      if (event.method === "Fetch.requestPaused" && this.publicWeb) {
        void this.handlePublicRequest(event.params);
      }
      if (event.method === "Network.requestWillBeSent") {
        const request = event.params.request;
        if (isRecord(request) && event.params.type === "Document" && typeof request.url === "string" && typeof request.method === "string") {
          this.recordNavigationEvidence(request.url, isSafeGetMethod(request.method));
        }
      }
      if (event.method === "Network.loadingFailed" && this.publicWeb) {
        const active = this.activePublicNavigation;
        const failureCode = publicNetworkFailureCode(event.params.errorText);
        if (active !== undefined && event.params.type === "Document" && failureCode !== undefined && active.token === this.navigationToken) {
          const pending = this.pendingPublicNavigationRecovery;
          if (pending === undefined || pending.token !== active.token) {
            this.pendingPublicNavigationRecovery = {
              token: active.token,
              requestedUrl: active.requestedUrl,
              failureCode,
              ...(active.previousUrl === undefined ? {} : { previousUrl: active.previousUrl }),
            };
          } else if (pending.failureCode !== failureCode) {
            // Prefer the browser's concrete network evidence when it arrives
            // after the local CDP command timeout.  Keep the timeout marker so
            // a late chrome-error frame remains quarantined.
            this.pendingPublicNavigationRecovery = { ...pending, failureCode };
          }
        }
      }
      if (event.method === "Page.frameNavigated") {
        const frame = event.params.frame;
        if (isRecord(frame) && frame.parentId === undefined) {
          this.mainFrameId = typeof frame.id === "string" ? frame.id : this.mainFrameId;
          this.pageGeneration += 1;
          const url = asString(frame.url);
          const pending = this.pendingPublicNavigationRecovery;
          if (pending !== undefined && pending.token === this.navigationToken) {
            if (isChromeErrorUrl(url)) void this.recoverPublicNavigationFailure(pending.token, pending.requestedUrl, pending.failureCode, pending.commandTimedOut === true).catch(() => false);
            else if (pending.commandTimedOut === true && (url === pending.requestedUrl || url === pending.previousUrl)) void this.recoverPublicNavigationFailure(pending.token, pending.requestedUrl, pending.failureCode, true).catch(() => false);
            else if (url !== pending.requestedUrl && url !== "about:blank" && this.isAuthorizedUrlShape(url)) this.pendingPublicNavigationRecovery = undefined;
          }
          // A new profile can emit data:/new-tab while the requested page is
          // attaching. Do not stop that startup placeholder; the explicit
          // initial URL is still checked once it becomes the document. Real
          // HTTP(S) origins outside the allow-list remain stopped immediately.
          if (!isStartupPlaceholder(url) && url !== "about:blank" && !this.isAuthorizedUrlShape(url)) void options.cdp.command("Page.stopLoading").catch(() => undefined);
        }
      }
      if (event.method === "Page.navigatedWithinDocument") {
        const frameId = typeof event.params.frameId === "string" ? event.params.frameId : undefined;
        if (this.mainFrameId === undefined || frameId === this.mainFrameId) {
          this.pageGeneration += 1;
          const url = asString(event.params.url);
          const pending = this.pendingPublicNavigationRecovery;
          if (pending !== undefined && pending.token === this.navigationToken && isChromeErrorUrl(url)) void this.recoverPublicNavigationFailure(pending.token, pending.requestedUrl, pending.failureCode, pending.commandTimedOut === true).catch(() => false);
          if (url && !isStartupPlaceholder(url) && !this.isAuthorizedUrlShape(url)) void options.cdp.command("Page.stopLoading").catch(() => undefined);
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
    // Without Network evidence, reload/history stay fail-closed unless this
    // session explicitly opened the current URL as a GET.
    await this.options.cdp.command("Network.enable", {}, signal).catch(() => undefined);
    if (this.publicWeb) {
      // Fetch.requestPaused is the pre-network boundary for navigations and
      // redirects.  The handler resolves DNS before continuing each request;
      // without this interception a browser redirect could escape the policy
      // between Page.navigate and the next frame event.
      await this.options.cdp.command("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, signal);
    }
    await this.options.cdp.command("Page.setLifecycleEventsEnabled", { enabled: true }, signal).catch(() => undefined);
    await this.options.cdp.command("Page.setDownloadBehavior", { behavior: "deny" }, signal).catch(() => undefined);
    await this.installDomMutationObserver(signal);
    await this.assertAuthorizedPage(signal);
  }

  public async navigate(request: BrowserNavigationRequest, signal?: AbortSignal): Promise<BrowserObservation>;
  /** @deprecated Internal startup compatibility; Host bridges should pass an object with source. */
  public async navigate(url: string, signal?: AbortSignal): Promise<BrowserObservation>;
  public async navigate(request: BrowserNavigationRequest | string, signal?: AbortSignal): Promise<BrowserObservation> {
    if (this.stoppingNavigation) await this.stoppingNavigation;
    signal?.throwIfAborted();
    const normalized = normalizeNavigationRequest(request);
    const token = ++this.navigationToken;
    if (normalized.mode === "open") return this.navigateOpen(normalized, signal, token);
    if (normalized.mode === "reload") return this.navigateReload(signal, token);
    return this.navigateHistory(normalized.mode, signal, token);
  }

  private async navigateOpen(request: BrowserNavigationRequest, signal: AbortSignal | undefined, token: number): Promise<BrowserObservation> {
    if (request.source === undefined) throw navigationError("NAVIGATION_PROVENANCE_REQUIRED", "open navigation requires Host-owned URL provenance");
    if (request.source === "public" && !this.publicWeb) throw navigationError("BROWSER_SOURCE_NOT_AUTHORIZED", "model-selected public navigation requires public web mode");
    if (request.source === "startup" && request.url !== this.options.initialUrl) throw navigationError("NAVIGATION_STARTUP_URL_MISMATCH", "startup navigation must use the configured initial URL");
    // about:blank is an isolated startup placeholder, not a public network
    // destination. Keep it usable for the managed Edge cold-start path while
    // requiring HTTP(S) for every actual public-web navigation.
    const parsed = this.publicWeb && request.source === "startup" && request.url === "about:blank"
      ? new URL("about:blank")
      : await this.assertNavigable(request.url!, signal);
    if (request.source === "observed" && request.target === undefined) throw navigationError("NAVIGATION_TARGET_REQUIRED", "observed navigation requires a current page reference");
    if (request.source === "public" && request.target === undefined) throw navigationError("NAVIGATION_TARGET_REQUIRED", "public navigation requires a current page reference");
    let previousUrl: string | undefined;
    if (request.target !== undefined) {
      if (request.target.locator.kind !== "page") throw navigationError("NAVIGATION_TARGET_INVALID", "navigation target must be page:viewport");
      const current = await this.observe(signal);
      this.assertTargetContext(request.target, current);
      previousUrl = current.url;
      if (request.source === "observed") await this.assertObservedNavigation(parsed, current, signal);
    }
    this.publicNavigationFailure = undefined;
    this.preparePublicNavigation(token, parsed.href, previousUrl);
    this.recordNavigationEvidence(parsed.href, "get");
    return this.dispatchNavigation(token, parsed.href, signal, "Page.navigate", { url: parsed.href });
  }

  private async navigateHistory(mode: Extract<BrowserNavigationRequest["mode"], "back" | "forward">, signal: AbortSignal | undefined, token: number): Promise<BrowserObservation> {
    const history = parseNavigationHistory(await this.options.cdp.command("Page.getNavigationHistory", {}, signal));
    const entry = adjacentHistoryEntry(mode, history);
    if (this.publicWeb) {
      if (this.navigationMethodFor(entry) !== "get") throw navigationError("BROWSER_HISTORY_METHOD_UNSAFE", "history entry has no proven safe GET navigation");
      await resolveAndAssertPublicWebUrl(entry.url, this.publicWebResolver, { allowSensitiveQuery: true });
    } else assertSafeHistoryEntry(entry, this.approvedOrigins, this.navigationMethodFor(entry));
    this.publicNavigationFailure = undefined;
    this.preparePublicNavigation(token, entry.url);
    return this.dispatchNavigation(token, entry.url, signal, "Page.navigateToHistoryEntry", { entryId: entry.id });
  }

  private async navigateReload(signal: AbortSignal | undefined, token: number): Promise<BrowserObservation> {
    const current = await this.observe(signal);
    if (this.navigationMethodFor({ url: current.url }) !== "get") throw navigationError("BROWSER_RELOAD_METHOD_UNSAFE", "reload requires proven GET navigation evidence");
    if (this.publicWeb) await resolveAndAssertPublicWebUrl(current.url, this.publicWebResolver, { allowSensitiveQuery: true });
    this.publicNavigationFailure = undefined;
    this.preparePublicNavigation(token, current.url, current.url);
    return this.dispatchNavigation(token, current.url, signal, "Page.reload", { ignoreCache: false });
  }

  private dispatchNavigation(
    token: number, url: string, signal: AbortSignal | undefined,
    method: "Page.navigate" | "Page.navigateToHistoryEntry" | "Page.reload", params: Record<string, unknown>,
  ): Promise<BrowserObservation> {
    return this.runNavigationWithRecovery(token, url, async () => {
      const beforeGeneration = this.pageGeneration;
      // A redirect can keep Runtime.evaluate pending even after Page.navigate
      // resolves. Give the navigation and its reads one shared deadline.
      const deadline = this.publicWeb && /^https?:\/\//iu.test(url) ? Date.now() + PUBLIC_NAVIGATION_WAIT_MS : undefined;
      const command = this.options.cdp.command(method, params, signal, remainingMs(deadline));
      // Aborting the local CDP promise cannot undo a sent navigation. Block
      // new reads and navigations synchronously, even on another task, until
      // Edge processes the stop or the short cleanup deadline expires.
      const stopLoading = () => {
        if (this.closed || token !== this.navigationToken) return;
        const stop = this.options.cdp.command("Page.stopLoading", {}, undefined, NAVIGATION_ABORT_STOP_TIMEOUT_MS)
          .then(() => {}, () => {});
        this.stoppingNavigation = stop;
        void stop.then(() => { if (this.stoppingNavigation === stop) this.stoppingNavigation = undefined; });
      };
      signal?.addEventListener("abort", stopLoading, { once: true });
      try {
        const result = await command;
        const errorText = typeof result.errorText === "string" ? result.errorText : undefined;
        if (errorText) throw navigationError("BROWSER_NAVIGATION_FAILED", errorText);
        await this.waitForReady(signal, beforeGeneration + 1, remainingMs(deadline) ?? DEFAULT_NAVIGATION_WAIT_MS, url);
        await this.installDomMutationObserver(signal, deadline);
        return await this.captureObservation({}, signal, deadline);
      } finally {
        signal?.removeEventListener("abort", stopLoading);
        if (this.stoppingNavigation) await this.stoppingNavigation;
      }
    });
  }

  private preparePublicNavigation(token: number, requestedUrl: string, previousUrl?: string): void {
    if (!this.publicWeb) return;
    this.activePublicNavigation = { token, requestedUrl, ...(previousUrl === undefined ? {} : { previousUrl }) };
    this.pendingPublicNavigationRecovery = undefined;
  }

  private async runNavigationWithRecovery<T>(token: number, requestedUrl: string, operation: () => Promise<T>): Promise<T> {
    try {
      const result = await operation();
      if (this.activePublicNavigation?.token === token) this.activePublicNavigation = undefined;
      if (this.pendingPublicNavigationRecovery?.token === token) this.pendingPublicNavigationRecovery = undefined;
      return result;
    } catch (error) {
      const taggedFailure = isRecoveredPublicNavigationError(error);
      const failureCode = this.publicWeb && !taggedFailure ? publicNetworkFailureCode(error) : undefined;
      if (failureCode !== undefined) {
        const reset = await this.recoverPublicNavigationFailure(token, requestedUrl, failureCode);
        if (this.activePublicNavigation?.token === token) this.activePublicNavigation = undefined;
        throw publicNavigationNetworkError(failureCode, reset);
      }

      // CdpClient removes a Page.navigate request when its local command timer
      // fires, but Edge can still deliver the corresponding loading failure or
      // chrome-error frame afterwards.  Keep a token-scoped recovery record;
      // otherwise the next model observation races the late frame and treats
      // the internal document as an ordinary unauthorized page.
      const localTimeoutMethod = cdpNavigationTimeoutMethod(error);
      if (this.publicWeb && localTimeoutMethod !== undefined) {
        const pending = this.pendingPublicNavigationRecovery;
        const timeoutFailureCode = pending?.token === token && pending.failureCode !== undefined
          ? pending.failureCode
          : "NET::ERR_TIMED_OUT";
        if (pending?.token !== token) {
          const active = this.activePublicNavigation;
          this.pendingPublicNavigationRecovery = {
            token,
            requestedUrl,
            failureCode: timeoutFailureCode,
            commandTimedOut: true,
            ...(active?.token === token && active.previousUrl !== undefined ? { previousUrl: active.previousUrl } : {}),
          };
        } else if (pending.commandTimedOut !== true) {
          this.pendingPublicNavigationRecovery = { ...pending, commandTimedOut: true };
        }
        const reset = await this.recoverPublicNavigationFailure(token, requestedUrl, timeoutFailureCode, true);
        if (this.activePublicNavigation?.token === token) this.activePublicNavigation = undefined;
        throw publicNavigationNetworkError(timeoutFailureCode, reset, localTimeoutMethod);
      }

      // A browser error document is never captured. If the network event was
      // delivered just after Page.navigate rejected, let that event establish
      // the narrow network-failure evidence before attempting the safe reset.
      if (this.publicWeb && !taggedFailure && errorCode(error) === "BROWSER_SOURCE_NOT_AUTHORIZED" && this.publicNavigationFailure === undefined) {
        const currentUrl = await this.readCurrentPageUrl();
        if (isChromeErrorUrl(currentUrl)) {
          await delay(50);
          const pending = this.pendingPublicNavigationRecovery;
          if (pending?.token === token) {
            const reset = await this.recoverPublicNavigationFailure(token, requestedUrl, pending.failureCode);
            if (this.activePublicNavigation?.token === token) this.activePublicNavigation = undefined;
            throw publicNavigationNetworkError(pending.failureCode, reset);
          }
        }
      }

      if (this.activePublicNavigation?.token === token) this.activePublicNavigation = undefined;
      if (this.pendingPublicNavigationRecovery?.token === token && this.pendingPublicNavigationRecovery.commandTimedOut !== true) this.pendingPublicNavigationRecovery = undefined;
      throw error;
    }
  }

  /**
   * Recover only a known public-web network failure. The current URL is read
   * as metadata; no DOM/screenshot/text is ever evaluated while it is a
   * chrome-error document. A newer navigation token always wins.
   */
  private async recoverPublicNavigationFailure(token: number, requestedUrl: string, failureCode: string, forceTimedOut = false): Promise<boolean> {
    if (!this.publicWeb || this.closed || token !== this.navigationToken) return false;
    let pending = this.pendingPublicNavigationRecovery;
    if (pending === undefined || pending.token !== token) {
      pending = { token, requestedUrl, failureCode };
      this.pendingPublicNavigationRecovery = pending;
    }
    if (pending.promise !== undefined) return pending.promise;
    const recovery = (async (): Promise<boolean> => {
      let reset = false;
      try {
        const currentUrl = await this.readCurrentPageUrl();
        if (token !== this.navigationToken || this.closed) return false;
        if (!isChromeErrorUrl(currentUrl)) {
          const timedOut = forceTimedOut || pending.commandTimedOut === true;
          const sameAttemptUrl = currentUrl === undefined
            || currentUrl === requestedUrl
            || currentUrl === pending.previousUrl
            || currentUrl === "about:blank";
          if (timedOut && sameAttemptUrl) {
            // The navigation was read-only and the command outcome is
            // unknown. Stop the in-flight document and expose a neutral blank
            // page; never replay the failed destination.
            void this.options.cdp.command("Page.stopLoading").catch(() => undefined);
          } else {
          // The failed request can report after the browser has already put a
          // new legal page in the tab. Never replace that page with blank.
            if (currentUrl !== undefined && currentUrl !== requestedUrl && currentUrl !== "about:blank" && this.isAuthorizedUrlShape(currentUrl)) this.pendingPublicNavigationRecovery = undefined;
            return false;
          }
        }

        if (currentUrl === "about:blank" && (pending.commandTimedOut === true || forceTimedOut) && pending.quarantine === true) {
          reset = true;
          return true;
        }

        this.publicNavigationFailure = undefined;
        const beforeGeneration = this.pageGeneration;
        if (token !== this.navigationToken || this.closed) return false;
        const result = await this.options.cdp.command("Page.navigate", { url: "about:blank" });
        if (token !== this.navigationToken || this.closed) return false;
        if (typeof result.errorText === "string" && result.errorText.length > 0) return false;
        try {
          this.navigationRecoveryDepth += 1;
          await this.waitForReady(undefined, beforeGeneration + 1, 2_000, "about:blank");
        } catch {
          return false;
        } finally {
          this.navigationRecoveryDepth -= 1;
        }
        if (token !== this.navigationToken || this.closed) return false;
        await this.installDomMutationObserver();
        this.publicNavigationFailure = undefined;
        if (this.pendingPublicNavigationRecovery?.token === token) {
          if (pending.commandTimedOut === true || forceTimedOut) {
            this.pendingPublicNavigationRecovery = { ...pending, commandTimedOut: true, quarantine: true, promise: undefined };
          } else {
            this.pendingPublicNavigationRecovery = undefined;
          }
        }
        reset = true;
        return reset;
      } catch {
        return false;
      } finally {
        // A failure before chrome-error landed must be retryable when the
        // corresponding frame event arrives later; do not memoize `false`.
        if (!reset && this.pendingPublicNavigationRecovery?.token === token) this.pendingPublicNavigationRecovery.promise = undefined;
      }
    })();
    pending.promise = recovery;
    return recovery;
  }

  private async readCurrentPageUrl(): Promise<string | undefined> {
    try {
      const url = await this.options.cdp.evaluate<string>("location.href");
      return typeof url === "string" ? url : undefined;
    } catch {
      return undefined;
    }
  }

  private async installDomMutationObserver(signal?: AbortSignal, deadline?: number): Promise<void> {
    await this.options.cdp.evaluate(`(() => { if (!Number.isInteger(window.__lightspeakerDomMutationVersion)) { window.__lightspeakerDomMutationVersion = 0; new MutationObserver(() => { window.__lightspeakerDomMutationVersion += 1; }).observe(document, { subtree: true, childList: true, attributes: true }); } return window.__lightspeakerDomMutationVersion; })()`, signal, remainingMs(deadline)).catch(() => undefined);
  }

  public async observe(signal?: AbortSignal): Promise<BrowserObservation> {
    return this.observeWithOptions({}, signal);
  }

  /** Read-only, compact observation for the model loop; never dispatches input. */
  public async observeWithOptions(options: BrowserObserveOptions = {}, signal?: AbortSignal): Promise<BrowserObservation> {
    return this.captureObservation(options, signal);
  }

  private async captureObservation(options: BrowserObserveOptions, signal?: AbortSignal, deadline?: number): Promise<BrowserObservation> {
    if (this.stoppingNavigation) await this.stoppingNavigation;
    signal?.throwIfAborted();
    this.assertOpen();
    // Edge's internal network error page is not an authorized document. Check
    // only its URL before evaluating the snapshot expression so its inner
    // error text can never reach the model.
    const readUrl = () => this.options.cdp.evaluate<string>("location.href", signal, remainingMs(deadline));
    let currentUrl = await readUrl();
    const timedOut = this.pendingPublicNavigationRecovery?.token === this.navigationToken
      && this.pendingPublicNavigationRecovery.commandTimedOut === true;
    const recoveryPending = this.pendingPublicNavigationRecovery;
    if (this.publicWeb && recoveryPending?.token === this.navigationToken && recoveryPending.promise !== undefined && this.navigationRecoveryDepth === 0 && (timedOut || isChromeErrorUrl(currentUrl))) {
      await recoveryPending.promise.catch(() => false);
      currentUrl = await readUrl();
    }
    if (this.publicWeb && timedOut) {
      // A timeout is an unresolved read-only navigation, not permission to
      // inspect whatever document Edge may attach next.  Give the recovery
      // path one synchronous chance to stop/reset the tab before the model's
      // next observation.  A newer navigation token makes this a no-op.
      const pending = this.pendingPublicNavigationRecovery!;
      if (pending.promise === undefined) {
        const reset = await this.recoverPublicNavigationFailure(this.navigationToken, pending.requestedUrl, pending.failureCode, true);
        if (reset) currentUrl = await readUrl();
      }
    }
    if (isChromeErrorUrl(currentUrl)) {
      const pending = this.pendingPublicNavigationRecovery;
      if (this.publicWeb && pending?.token === this.navigationToken) {
        if (pending.promise === undefined) {
          const reset = await this.recoverPublicNavigationFailure(pending.token, pending.requestedUrl, pending.failureCode, pending.commandTimedOut === true);
          if (reset) currentUrl = await readUrl();
        }
        if (!isChromeErrorUrl(currentUrl)) {
          // Recovery exposed a safe document; continue through the normal
          // authorization and snapshot path without ever evaluating the
          // internal error page.
        } else {
          throw publicNavigationNetworkError(pending.failureCode, false);
        }
      }
    }
    if (isChromeErrorUrl(currentUrl)) {
      void this.options.cdp.command("Page.stopLoading").catch(() => undefined);
      throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", "browser page is an internal chrome-error document; its content is not readable");
    }
    if (typeof currentUrl === "string") this.assertAuthorizedUrl(currentUrl);
    const raw = await this.options.cdp.evaluate<RawObservation>(snapshotExpression(), signal, remainingMs(deadline));
    this.assertAuthorizedUrl(raw.url);
    const publicRaw = sanitizeObservation(raw, this.publicWeb);
    const selected = selectObservation(publicRaw, options);
    const observationId = `${this.pageId}:${this.pageGeneration}:${++this.observationSequence}`;
    const observation: BrowserObservation = {
      observationId,
      pageId: this.pageId,
      url: publicRaw.url,
      origin: publicRaw.origin,
      title: publicRaw.title,
      text: selected.text,
      ...(publicRaw.textLength === undefined ? {} : { textLength: publicRaw.textLength }),
      ...(publicRaw.textComplete === undefined ? {} : { textComplete: publicRaw.textComplete }),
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
      ...(selected.queryMeta === undefined ? {} : { queryMeta: selected.queryMeta }),
      capturedBytes: JSON.stringify(selected).length,
    };
    // Keep the all-controls screenshot safety fact local to this BrowserPage;
    // it must not become model-visible page content or be lost to query
    // projection. screenshot() reads it from the same capture.
    Object.defineProperty(observation, SCREENSHOT_SENSITIVE_VISIBLE, { value: publicRaw.screenshotSensitiveVisible === true, enumerable: false });
    this.latestObservation = observation;
    return observation;
  }

  public async inspect(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserInspection> {
    const cached = this.latestObservation;
    if (cached !== undefined && sameObservationGeneration(cached.observationId, `${this.pageId}:${this.pageGeneration}:0`)) {
      const lightweight = await this.inspectFromCachedObservation(target, cached, signal);
      if (lightweight !== undefined) return lightweight;
    }
    const observation = await this.observe(signal);
    this.assertTargetContext(target, observation);
    const raw = await this.options.cdp.evaluate<RawResolution>(locatorExpression(target.locator), signal);
    if (raw.error !== undefined || raw.element === undefined) throw fail("TARGET_NOT_FOUND", raw.error ?? "browser target not found");
    if (target.fingerprint !== undefined && target.fingerprint !== raw.element.fingerprint) throw fail("TARGET_STALE", "browser target identity changed");
    if (target.expectedFocused === true && !raw.focused) throw fail("TARGET_STALE", "the observed control lost focus; refresh the browser observation");
    const element = sanitizeElementSnapshot(raw.element, observation.url, this.publicWeb);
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

  /** Re-check one cached target without taking another full page snapshot. */
  private async inspectFromCachedObservation(target: BrowserTarget, cached: BrowserObservation, signal?: AbortSignal): Promise<BrowserInspection | undefined> {
    this.assertTargetContext(target, cached);
    const raw = await this.options.cdp.evaluate<RawLightInspection>(lightweightLocatorExpression(target.locator), signal);
    this.assertAuthorizedUrl(raw.url);
    if (raw.domMutationVersion !== cached.domMutationVersion) {
      if (target.expectedDomMutationVersion !== undefined && raw.domMutationVersion !== target.expectedDomMutationVersion) throw fail("TARGET_STALE", "the observed control was rebuilt; refresh the browser observation");
      return undefined;
    }
    if (raw.error !== undefined || raw.element === undefined) throw fail("TARGET_NOT_FOUND", raw.error ?? "browser target not found");
    if (target.fingerprint !== undefined && target.fingerprint !== raw.element.fingerprint) throw fail("TARGET_STALE", "browser target identity changed");
    if (target.expectedFocused === true && !raw.focused) throw fail("TARGET_STALE", "the observed control lost focus; refresh the browser observation");
    const element = sanitizeElementSnapshot(raw.element, raw.baseUrl ?? raw.url, this.publicWeb);
    return {
      observationId: cached.observationId,
      pageId: this.pageId,
      pageGeneration: this.pageGeneration,
      domMutationVersion: raw.domMutationVersion,
      url: cached.url,
      fingerprint: raw.element.fingerprint,
      element,
      focused: raw.focused,
      targetIsTopmost: raw.targetIsTopmost,
      pageComplete: raw.pageComplete,
    };
  }

  public async click(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.clickWithOptions(target, undefined, signal);
  }

  public async clickWithOptions(target: BrowserTarget, options: BrowserClickOptions = {}, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    const observedNavigation = observedNavigationTarget(inspection.element.actionSignals, before.url, inspection.element.navigationUrl);
    const directPublicHref = this.publicWeb && isPublicHrefLink(inspection.element, observedNavigation);
    if (inspection.element.opensNewContext || directPublicHref) {
      if (observedNavigation === undefined) throw fail("BROWSER_NAVIGATION_TARGET_UNREADABLE", "new-context link did not expose a safe HTTP(S) href");
      const parsed = new URL(observedNavigation.url, before.url);
      if (!this.publicWeb && !this.approvedOrigins.has(parsed.origin)) throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", "new-context navigation stayed outside the approved browser origins");
      const pageTarget: BrowserTarget = { locator: { kind: "page" }, expectedPageId: this.pageId, expectedObservationId: before.observationId };
      const after = await this.navigate({ mode: "open", url: parsed.href, source: "observed", target: pageTarget }, signal);
      return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, after };
    }
    const rect = inspection.element.rect;
    const x = target.locator.kind === "point" ? target.locator.x : rect.x + rect.width / 2;
    const y = target.locator.kind === "point" ? target.locator.y : rect.y + rect.height / 2;
    if (this.pageGeneration !== inspection.pageGeneration) throw fail("TARGET_STALE", "page changed before click");
    let dispatched = false;
    try {
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, signal);
      dispatched = true;
      const { button, clickCount } = normalizeClickOptions(options);
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount }, signal);
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount }, signal);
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

  public async clickVariant(target: BrowserTarget, options: BrowserClickOptions = {}, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.clickWithOptions(target, options, signal);
  }

  public async inputText(target: BrowserTarget, text: string, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.inputTextWithOptions(target, text, undefined, signal);
  }

  public async inputTextWithOptions(target: BrowserTarget, text: string, options: BrowserTextOptions = {}, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    if (isSensitiveSnapshot(inspection.element) && !(inspection.element.type === "password" && this.options.allowSensitiveFields === true)) throw fail("SENSITIVE_FIELD", "sensitive fields require an explicit isolated-login opt-in");
    if (!inspection.element.editable && !(this.options.allowSensitiveFields === true && inspection.element.type === "password")) throw fail("TARGET_NOT_EDITABLE", "browser target is not an editable field");
    if (inspection.element.type === "password" && this.options.allowSensitiveFields !== true) throw fail("SENSITIVE_FIELD", "password fields require an explicit isolated-login opt-in");
    const mode = normalizeTextMode(options.mode);
    if (mode === "replace") await this.options.cdp.evaluate(focusExpression(target.locator), signal);
    else await this.options.cdp.evaluate(focusWithoutSelectionExpression(target.locator), signal);
    if (this.pageGeneration !== inspection.pageGeneration) throw fail("TARGET_STALE", "page changed before text input");
    let dispatched = false;
    try {
      dispatched = true;
      if (mode === "replace") {
        await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 }, signal);
        await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2, windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 }, signal);
        await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, signal);
        await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 }, signal);
      } else if (mode === "append") {
        const end = browserKeyInfo("END");
        await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: end.key, code: end.code, windowsVirtualKeyCode: end.keyCode, nativeVirtualKeyCode: end.keyCode }, signal);
        await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: end.key, code: end.code, windowsVirtualKeyCode: end.keyCode, nativeVirtualKeyCode: end.keyCode }, signal);
      } else if (mode !== "insert") {
        throw fail("UNSUPPORTED_TEXT_MODE", `unsupported text mode: ${mode}`);
      }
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

  public async inputTextMode(target: BrowserTarget, text: string, mode: BrowserTextMode, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.inputTextWithOptions(target, text, { mode }, signal);
  }

  public async press(target: BrowserTarget, key: string, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.pressWithOptions(target, key, undefined, signal);
  }

  public async pressWithOptions(target: BrowserTarget, key: string, options: { readonly modifiers?: readonly BrowserKeyModifier[] } = {}, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    if (isSensitiveSnapshot(inspection.element) && !(inspection.element.type === "password" && this.options.allowSensitiveFields === true)) throw fail("SENSITIVE_FIELD", "sensitive fields require an explicit isolated-login opt-in");
    const chord = parseKeyChord(key, options.modifiers);
    const info = chord.info;
    await this.options.cdp.evaluate(focusExpression(target.locator), signal);
    if (this.pageGeneration !== inspection.pageGeneration) throw fail("TARGET_STALE", "page changed before key press");
    let dispatched = false;
    try {
      dispatched = true;
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyDown", key: info.key, code: info.code, ...(info.text === undefined ? {} : { text: info.text }), modifiers: chord.mask, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode }, signal);
      await this.options.cdp.command("Input.dispatchKeyEvent", { type: "keyUp", key: info.key, code: info.code, modifiers: chord.mask, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode }, signal);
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

  public async pressCombo(target: BrowserTarget, key: string, modifiers: readonly BrowserKeyModifier[], signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.pressWithOptions(target, key, { modifiers }, signal);
  }

  public async hover(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    const rect = inspection.element.rect;
    await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, signal);
    const after = await this.observe(signal);
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, after };
  }

  public async focus(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    const result = await this.options.cdp.evaluate<RawResolution>(focusWithoutSelectionExpression(target.locator), signal);
    if (result.error || result.element === undefined) throw fail("TARGET_NOT_FOUND", result.error ?? "browser target not found");
    const after = await this.observe(signal);
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, after };
  }

  public async selectOption(target: BrowserTarget, option: BrowserSelectOption, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(target, before);
    const inspection = await this.inspect(target, signal);
    this.assertDispatchable(inspection, target);
    if (inspection.element.type !== "select") throw fail("TARGET_NOT_SELECT", "selectOption requires a native select target");
    // Runtime.evaluate executes the input/change dispatch in the page.  A
    // transport error can arrive after the page handled the events, so once
    // the call is handed to CDP the outcome is deliberately conservative.
    let result: { readonly error?: string; readonly value?: string };
    try {
      result = await this.options.cdp.evaluate<{ readonly error?: string; readonly value?: string }>(selectOptionExpression(target.locator, option), signal);
    } catch (error) {
      return {
        status: "possibly-dispatched",
        pageId: this.pageId,
        observationId: before.observationId,
        pageGeneration: inspection.pageGeneration,
        before,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (result.error) throw fail("SELECT_OPTION_NOT_FOUND", result.error);
    let after: BrowserObservation;
    try {
      after = await this.observe(signal);
    } catch (error) {
      return {
        status: "possibly-dispatched",
        pageId: this.pageId,
        observationId: before.observationId,
        pageGeneration: inspection.pageGeneration,
        before,
        ...(result.value === undefined ? {} : { actualValue: result.value }),
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection.pageGeneration, before, after, ...(result.value === undefined ? {} : { actualValue: result.value }) };
  }

  private async scrollRequest(request: BrowserScrollRequest, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    const target = request.target;
    let inspection: BrowserInspection | undefined;
    if (target !== undefined) {
      this.assertTargetContext(target, before);
      if (target.locator.kind !== "page") inspection = await this.inspect(target, signal);
    }
    const result = await this.options.cdp.evaluate<{ readonly error?: string; readonly moved?: boolean; readonly targetVisible?: boolean }>(scrollExpression(request), signal);
    if (result.error) throw fail("SCROLL_TARGET_NOT_FOUND", result.error);
    if (request.target !== undefined && request.intoView === true && result.targetVisible !== true) throw fail("SCROLL_TARGET_NOT_VISIBLE", "scroll target did not enter the viewport");
    if (request.target === undefined && request.intoView !== true && result.moved !== true) throw fail("SCROLL_NO_EFFECT", "scroll did not change the page or region offset");
    const after = await this.observe(signal);
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: inspection?.pageGeneration ?? this.pageGeneration, before, after };
  }

  public async scroll(target: BrowserTarget, deltaX: number, deltaY: number, viewport: boolean, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.scrollRequest({ target: viewport ? { locator: { kind: "page" } } : target, deltaX, deltaY }, signal);
  }

  public async scrollIntoView(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.scrollRequest({ target, intoView: true, block: "nearest", inline: "nearest" }, signal);
  }

  public async dragWithOptions(source: BrowserTarget, destination: BrowserTarget, options: BrowserDragOptions = {}, signal?: AbortSignal): Promise<BrowserOperationResult> {
    const before = await this.observe(signal);
    this.assertTargetContext(source, before);
    this.assertTargetContext(destination, before);
    const sourceInspection = await this.inspect(source, signal);
    const destinationInspection = await this.inspect(destination, signal);
    this.assertDispatchable(sourceInspection, source);
    this.assertDispatchable(destinationInspection, destination);
    if (sourceInspection.pageGeneration !== destinationInspection.pageGeneration) throw fail("TARGET_STALE", "drag endpoints belong to different page generations");
    const sourceRect = sourceInspection.element.rect;
    const destinationRect = destinationInspection.element.rect;
    const button = options.button ?? "left";
    let dispatched = false;
    try {
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: sourceRect.x + sourceRect.width / 2, y: sourceRect.y + sourceRect.height / 2 }, signal);
      // From mousePressed onward the page may have begun a drag even when a
      // later CDP command or release reports an error.  Mark the hand-off
      // before that command so Serial never treats the result as not sent.
      dispatched = true;
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mousePressed", x: sourceRect.x + sourceRect.width / 2, y: sourceRect.y + sourceRect.height / 2, button, clickCount: 1 }, signal);
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: destinationRect.x + destinationRect.width / 2, y: destinationRect.y + destinationRect.height / 2, button, buttons: button === "left" ? 1 : button === "right" ? 2 : 4 }, signal);
      await this.options.cdp.command("Input.dispatchMouseEvent", { type: "mouseReleased", x: destinationRect.x + destinationRect.width / 2, y: destinationRect.y + destinationRect.height / 2, button, clickCount: 1 }, signal);
    } catch (error) {
      if (dispatched) return { status: "possibly-dispatched", pageId: this.pageId, observationId: before.observationId, pageGeneration: sourceInspection.pageGeneration, before, reason: error instanceof Error ? error.message : String(error) };
      throw error;
    }
    let after: BrowserObservation;
    try {
      after = await this.observe(signal);
    } catch (error) {
      return {
        status: "possibly-dispatched",
        pageId: this.pageId,
        observationId: before.observationId,
        pageGeneration: sourceInspection.pageGeneration,
        before,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    return { status: "performed", pageId: this.pageId, observationId: before.observationId, pageGeneration: sourceInspection.pageGeneration, before, after };
  }

  public async drag(source: BrowserTarget, destination: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.dragWithOptions(source, destination, {}, signal);
  }

  public async select(target: BrowserTarget, option: BrowserSelectOption, signal?: AbortSignal): Promise<BrowserOperationResult> {
    return this.selectOption(target, option, signal);
  }

  public async screenshot(signal?: AbortSignal): Promise<Uint8Array> {
    const observation = await this.observe(signal) as ScreenshotObservation;
    if (observation[SCREENSHOT_SENSITIVE_VISIBLE] === true || observation.elements.some((element) => isScreenshotSensitiveVisible(element, observation.viewport))) throw fail("SENSITIVE_SCREENSHOT_BLOCKED", "screenshot is blocked while a custom sensitive field is visible in the viewport");
    const result = await this.options.cdp.command("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false }, signal);
    const data = result.data;
    if (typeof data !== "string") throw new Error("browser screenshot did not return base64 data");
    return Uint8Array.from(Buffer.from(data, "base64"));
  }

  public async waitForReady(signal?: AbortSignal, minimumGeneration = this.pageGeneration, timeoutMs = 10_000, expectedUrl?: string): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const readDeadline = this.publicWeb && expectedUrl && /^https?:\/\//iu.test(expectedUrl) ? deadline : undefined;
    let lastUrl = "unknown";
    let lastComplete = false;
    let lastReadyState = "unknown";
    let lastGeneration = this.pageGeneration;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (this.publicNavigationFailure !== undefined) throw this.publicNavigationFailure;
      let observation: BrowserObservation;
      try {
        observation = await this.captureObservation({}, signal, readDeadline);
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
      lastReadyState = observation.readyState;
      lastGeneration = this.pageGeneration;
      if (observation.modal !== undefined) throw navigationError("BROWSER_MODAL_BLOCKED", "browser dialog blocks navigation; no dialog decision was dispatched");
      const sameRequestedPage = expectedUrl !== undefined && observation.url === expectedUrl && this.isAuthorizedUrlShape(observation.url);
      if ((this.pageGeneration >= minimumGeneration || sameRequestedPage) && isBrowserPageReady(observation) && observation.modal === undefined) return;
      await delay(50, undefined, { signal });
    }
    throw new Error(`browser page did not become ready (url=${lastUrl}; readyState=${lastReadyState}; captureComplete=${lastComplete}; generation=${lastGeneration}; minimum=${minimumGeneration})`);
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.latestObservation = undefined;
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
      if (this.options.initialUrl !== undefined && url === this.options.initialUrl) this.recordNavigationEvidence(url, "get");
    });
  }

  private assertAuthorizedUrl(url: string): void {
    let parsed: URL;
    try { parsed = new URL(url); }
    catch { throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", "browser page URL is invalid"); }
    if (parsed.href === "about:blank") return;
    if (!this.isAuthorizedUrlShape(url)) {
      void this.options.cdp.command("Page.stopLoading").catch(() => undefined);
      throw fail("BROWSER_SOURCE_NOT_AUTHORIZED", this.publicWeb ? `browser page is not an authorized public HTTP(S) URL: ${parsed.href}` : `browser page origin is not authorized: ${parsed.origin}`);
    }
  }

  private async assertNavigable(url: string, signal?: AbortSignal): Promise<URL> {
    if (!this.publicWeb) return assertApprovedNavigationUrl(url, this.approvedOrigins);
    signal?.throwIfAborted();
    return resolveAndAssertPublicWebUrl(url, this.publicWebResolver);
  }

  private isAuthorizedUrlShape(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (parsed.href === "about:blank") return true;
      if (this.publicWeb) {
        assertPublicWebUrl(url, { allowSensitiveQuery: true });
        return true;
      }
      return this.approvedOrigins.has(parsed.origin);
    } catch {
      return false;
    }
  }

  private async assertObservedNavigation(parsed: URL, current: BrowserObservation, signal?: AbortSignal): Promise<void> {
    if (!this.publicWeb) {
      if (!this.approvedOrigins.has(parsed.origin)) throw navigationError("BROWSER_SOURCE_NOT_AUTHORIZED", "observed navigation must stay within the approved browser origins");
      return;
    }
    const observed = current.elements.some((element) => {
      if (element.navigationUrl === parsed.href) return true;
      return (element.actionSignals ?? []).some((signalValue) => {
        const [name, ...valueParts] = signalValue.split("=");
        if (name?.toLowerCase() !== "href") return false;
        try {
          const candidate = new URL(valueParts.join("="), current.url);
          return candidate.origin === parsed.origin && candidate.pathname === parsed.pathname && candidate.search === parsed.search;
        } catch { return false; }
      });
    });
    const currentUrl = new URL(current.url);
    const sameCurrentDocument = parsed.origin === currentUrl.origin && parsed.pathname === currentUrl.pathname && parsed.search === currentUrl.search;
    if (!observed && !sameCurrentDocument) {
      throw navigationError("BROWSER_NAVIGATION_LINK_NOT_OBSERVED", "public navigation URL was not present in the current browser observation");
    }
    signal?.throwIfAborted();
    await resolveAndAssertPublicWebUrl(parsed.href, this.publicWebResolver, { allowSensitiveQuery: true });
  }

  private async handlePublicRequest(params: Record<string, unknown>): Promise<void> {
    const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
    const request = isRecord(params.request) ? params.request : undefined;
    const url = typeof request?.url === "string" ? request.url : undefined;
    if (requestId === undefined || url === undefined) return;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") await resolveAndAssertPublicWebUrl(url, this.publicWebResolver, { allowSensitiveQuery: true });
      else if (parsed.href === "about:blank") {
        // Isolated startup placeholder; it has no network destination.
      }
      else if (params.resourceType === "Document") throw navigationError("BROWSER_PUBLIC_URL_UNSUPPORTED", "public web document navigation requires an HTTP(S) URL");
      if (!this.closed) await this.options.cdp.command("Fetch.continueRequest", { requestId });
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error));
      if (params.resourceType === "Document") this.publicNavigationFailure = reason;
      if (!this.closed) await this.options.cdp.command("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
      if (params.resourceType === "Document") await this.options.cdp.command("Page.stopLoading").catch(() => undefined);
    }
  }

  private recordNavigationEvidence(url: string, method: NavigationMethodEvidence): void {
    const key = url.split("#", 1)[0];
    const previous = this.navigationMethods.get(key);
    if (previous === "post" || previous === "other") return;
    if (method !== "get") this.navigationMethods.set(key, method);
    else if (previous === undefined) this.navigationMethods.set(key, "get");
  }

  private navigationMethodFor(entry: Pick<BrowserHistoryEntry, "url">): NavigationMethodEvidence {
    const key = entry.url.split("#", 1)[0];
    return this.navigationMethods.get(key) ?? "unknown";
  }

  private assertTargetContext(target: BrowserTarget, observation: BrowserObservation): void {
    if (target.expectedPageId !== undefined && target.expectedPageId !== this.pageId) throw fail("TARGET_STALE", "target belongs to another browser page");
    if (target.expectedObservationId !== undefined && !sameObservationGeneration(target.expectedObservationId, observation.observationId)) throw fail("TARGET_STALE", "target observation is no longer current");
    if (target.expectedDomMutationVersion !== undefined && observation.domMutationVersion !== target.expectedDomMutationVersion) throw fail("TARGET_STALE", "the observed control was rebuilt; refresh the browser observation");
  }

  private assertDispatchable(inspection: BrowserInspection, target: BrowserTarget): void {
    if (!inspection.pageComplete) throw fail("PAGE_NOT_READY", "browser page is not ready");
    if (!inspection.element.visible) throw fail("TARGET_NOT_VISIBLE", "browser target is not visible");
    if (inspection.element.inViewport === false) throw fail("TARGET_NOT_IN_VIEWPORT", "browser target is outside the viewport; scroll it into view and observe again");
    if (inspection.element.disabled) throw fail("TARGET_DISABLED", "browser target is disabled");
    if (!inspection.targetIsTopmost || inspection.element.obstructed) throw fail("TARGET_OBSTRUCTED", "browser target is covered by another element");
    if (target.expectedValue !== undefined && target.expectedValue !== inspection.element.value) throw fail("TARGET_VALUE_CHANGED", "browser target value changed");
  }
}

/**
 * DOM readiness is separate from observation capture completeness. An
 * interactive document already has a usable authorized body; keep the
 * capture's `complete=false` visible to the model rather than waiting for an
 * unrelated late resource. Dispatch still performs its own live target gate.
 */
export function isBrowserPageReady(observation: Pick<BrowserObservation, "readyState">): boolean {
  return observation.readyState === "complete" || observation.readyState === "interactive";
}

function observedNavigationTarget(actionSignals: readonly string[] | undefined, baseUrl?: string, exactUrl?: string): { readonly url: string } | undefined {
  if (exactUrl !== undefined) return { url: exactUrl };
  const signal = actionSignals?.find((value) => value.startsWith("href="));
  if (signal === undefined) return undefined;
  const href = signal.slice("href=".length).trim();
  try {
    const parsed = new URL(href, baseUrl);
    return ["http:", "https:"].includes(parsed.protocol) ? { url: parsed.href } : undefined;
  } catch {
    return undefined;
  }
}

function isPublicHrefLink(element: BrowserElementSnapshot, observedNavigation: { readonly url: string } | undefined): boolean {
  if (observedNavigation === undefined || (element.tag !== "a" && element.role !== "link")) return false;
  const signals = element.actionSignals ?? [];
  if (signals.some((signal) => /^(?:download|formaction)=/iu.test(signal))) return false;
  // Follow only the exact href in public read mode; never execute arbitrary
  // page JavaScript. Explicit effect markers remain a protected write path.
  return !signals.some((signal) => browserActionSignalKind(signal) === "effect");
}

function isStartupPlaceholder(url: string): boolean {
  return url === "about:blank" || url.startsWith("data:") || url === "chrome://newtab/" || url === "edge://newtab/";
}

function remainingMs(deadline?: number): number | undefined {
  return deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
}

function isTransientStartupOriginError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  return code === "BROWSER_SOURCE_NOT_AUTHORIZED" && (/origin is not authorized: null$/u.test(error.message) || /not an authorized public HTTP\(S\) URL: (?:data:|chrome:|edge:)/u.test(error.message));
}

/** An observation capture id changes on every read; the page generation is the invalidation boundary. */
function sameObservationGeneration(left: string, right: string): boolean {
  const leftParts = left.split(":");
  const rightParts = right.split(":");
  return leftParts.length >= 2 && rightParts.length >= 2 && leftParts[0] === rightParts[0] && leftParts[1] === rightParts[1];
}

type ObservationSelection = {
  readonly text: string;
  readonly elements: BrowserElementSnapshot[];
  readonly forms: RawObservation["forms"];
  readonly queryMeta?: BrowserQueryMetadata;
};

function selectObservation(raw: RawObservation, options: BrowserObserveOptions): ObservationSelection {
  const maxElements = Math.max(1, Math.min(options.maxElements ?? 160, 320));
  const query = options.query?.trim() ?? "";
  const hasQuery = query.length > 0;
  const ranking = rankBrowserElements(raw.elements, query);
  const matching = ranking.ranked.filter((candidate) => candidate.score > 0);
  const querySource = matching.length > 0 ? matching : ranking.ranked;
  const source = options.scope === "focused" && !hasQuery
    ? querySource.filter((candidate) => candidate.element.editable || candidate.element.obstructed === false)
    : querySource;
  const page = hasQuery
    ? paginateRankedBrowserElements(source, options.offset, maxElements)
    : paginateBrowserElements(source, 0, maxElements);
  const offset = page.offset;
  const elements = page.items.map((candidate) => candidate.element);
  const indexes = new Set(elements.map((element) => element.index));
  const forms = raw.forms.filter((form) => form.controls.some((index) => indexes.has(index)));
  const textMatches = hasQuery ? countTextMatches(raw.text, ranking.terms) : 0;
  const neighborhoods = hasQuery && textMatches > 0 ? textNeighborhoods(raw.text, ranking.terms, { radius: 180, maxWindows: 8 }) : [];
  const text = neighborhoods.length > 0
    ? neighborhoods.map((window) => window.text).join(" … ").slice(0, MAX_PROJECTED_TEXT_CHARS)
    : raw.text.slice(0, MAX_PROJECTED_TEXT_CHARS);
  if (!hasQuery) return { text, elements, forms };
  const ambiguity = ambiguousNameCounts(matching);
  const hasMore = page.hasMore;
  const textComplete = raw.textComplete !== false;
  const queryMeta: BrowserQueryMetadata = {
    query,
    terms: ranking.terms,
    matchedTerms: ranking.matchedTerms,
    unmatchedTerms: ranking.unmatchedTerms,
    resultOffset: offset,
    resultLimit: maxElements,
    totalCandidateCount: source.length,
    matchingCandidateCount: matching.length,
    returnedCandidateCount: elements.length,
    omittedCandidateCount: Math.max(0, source.length - elements.length),
    hasMore,
    complete: raw.complete && textComplete && !hasMore,
    converged: raw.complete && textComplete && !hasMore,
    textComplete,
    textLength: raw.textLength ?? raw.text.length,
    projectedTextLength: text.length,
    textNeighborhoodCount: neighborhoods.length,
    textMatchCount: textMatches,
    offscreenCandidateCount: source.filter((candidate) => candidate.element.inViewport === false).length,
    returnedOffscreenCount: page.items.filter((candidate) => candidate.element.inViewport === false).length,
    ambiguousNameGroups: ambiguity.groups,
    ambiguousNameCandidateCount: ambiguity.candidates,
  };
  return { text, elements, forms, queryMeta };
}

