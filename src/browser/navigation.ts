import type { BrowserNavigationMode, BrowserNavigationRequest } from "./types.js";

export type NavigationMethodEvidence = "get" | "post" | "other" | "unknown";

export interface BrowserHistoryEntry {
  readonly id: number;
  readonly url: string;
  readonly userTypedURL?: string;
  readonly title?: string;
  readonly transitionType?: string;
}

export interface BrowserNavigationHistory {
  readonly entries: readonly BrowserHistoryEntry[];
  readonly currentIndex: number;
}

export function navigationError(code: string, message: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

export function normalizeNavigationRequest(request: BrowserNavigationRequest | string): BrowserNavigationRequest {
  if (typeof request === "string") return { mode: "open", url: request, source: "startup" };
  if (request === null || typeof request !== "object") throw navigationError("INVALID_NAVIGATION_REQUEST", "browser navigation request is invalid");
  const mode = request.mode;
  if (!["open", "back", "forward", "reload"].includes(mode)) throw navigationError("INVALID_NAVIGATION_MODE", "browser navigation mode is invalid");
  if (mode === "open" && typeof request.url !== "string") throw navigationError("NAVIGATION_URL_REQUIRED", "open navigation requires a URL");
  if (mode !== "open" && request.url !== undefined) throw navigationError("NAVIGATION_URL_UNEXPECTED", `${mode} navigation does not accept a URL`);
  if (mode !== "open" && request.source !== undefined) throw navigationError("NAVIGATION_SOURCE_UNEXPECTED", `${mode} navigation does not accept a source`);
  return request;
}

/**
 * Validate a URL before it reaches Page.navigate.  This is deliberately an
 * origin check, not a keyword or site rule.  The caller supplies the explicit
 * approved origin set established by the Host.
 */
export function assertApprovedNavigationUrl(value: string, approvedOrigins: ReadonlySet<string>): URL {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw navigationError("BROWSER_SOURCE_NOT_AUTHORIZED", "navigation URL is invalid"); }
  if (parsed.username || parsed.password) throw navigationError("BROWSER_SOURCE_NOT_AUTHORIZED", "navigation URL must not contain credentials");
  if (parsed.href === "about:blank") return parsed;
  if (!(parsed.protocol === "http:" || parsed.protocol === "https:") || !approvedOrigins.has(parsed.origin)) {
    throw navigationError("BROWSER_SOURCE_NOT_AUTHORIZED", `navigation origin is not authorized: ${parsed.origin}`);
  }
  return parsed;
}

export function parseNavigationHistory(value: Record<string, unknown>): BrowserNavigationHistory {
  const rawEntries = value.entries;
  if (!Array.isArray(rawEntries)) throw navigationError("BROWSER_HISTORY_INVALID", "browser navigation history is unavailable");
  const entries: BrowserHistoryEntry[] = [];
  for (const raw of rawEntries) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    if (!Number.isInteger(record.id) || typeof record.url !== "string") continue;
    entries.push({
      id: record.id as number,
      url: record.url,
      ...(typeof record.userTypedURL === "string" ? { userTypedURL: record.userTypedURL } : {}),
      ...(typeof record.title === "string" ? { title: record.title } : {}),
      ...(typeof record.transitionType === "string" ? { transitionType: record.transitionType } : {}),
    });
  }
  if (!Number.isInteger(value.currentIndex) || entries.length === 0 || (value.currentIndex as number) < 0 || (value.currentIndex as number) >= entries.length) {
    throw navigationError("BROWSER_HISTORY_INVALID", "browser navigation history has no current entry");
  }
  return { entries, currentIndex: value.currentIndex as number };
}

export function adjacentHistoryEntry(mode: Extract<BrowserNavigationMode, "back" | "forward">, history: BrowserNavigationHistory): BrowserHistoryEntry {
  const offset = mode === "back" ? -1 : 1;
  const entry = history.entries[history.currentIndex + offset];
  if (entry === undefined) throw navigationError("BROWSER_HISTORY_BOUNDARY", `browser history has no ${mode} entry`);
  return entry;
}

export function assertSafeHistoryEntry(entry: BrowserHistoryEntry, approvedOrigins: ReadonlySet<string>, method: NavigationMethodEvidence): URL {
  const parsed = assertApprovedNavigationUrl(entry.url, approvedOrigins);
  if (method !== "get") throw navigationError("BROWSER_HISTORY_METHOD_UNSAFE", "history entry has no proven safe GET navigation");
  return parsed;
}

export function isSafeGetMethod(method: string | undefined): NavigationMethodEvidence {
  if (method === undefined) return "unknown";
  const normalized = method.trim().toUpperCase();
  if (normalized === "GET") return "get";
  if (normalized === "POST") return "post";
  return normalized.length === 0 ? "unknown" : "other";
}
