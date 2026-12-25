import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { LookupAddress } from "node:dns";
import type { BrowserNavigationMode, BrowserNavigationRequest } from "./types.js";

export type NavigationMethodEvidence = "get" | "post" | "other" | "unknown";

/** Resolver seam used by the public-web policy and its offline tests. */
export type PublicWebAddressResolver = (hostname: string, signal?: AbortSignal) => Promise<readonly LookupAddress[]>;

export interface PublicWebAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface PublicWebResolvedAddress extends PublicWebAddress {
  readonly url: URL;
  /**
   * The complete DNS answer after policy validation, in connection order.
   * IPv4 is preferred for the first attempt because some local CONNECT
   * proxies accept an IPv6 tunnel and close it only when the browser starts
   * TLS.  IPv6 remains in the same bounded fallback set.
   */
  readonly addresses: readonly PublicWebAddress[];
}

export interface PublicWebUrlOptions {
  /** Allow a browser-observed redirect/resource to carry a temporary capability query. */
  readonly allowSensitiveQuery?: boolean;
  /** Stop DNS work when the browser request is cancelled or the proxy closes. */
  readonly signal?: AbortSignal;
}

const PUBLIC_WEB_PROTOCOLS = new Set(["http:", "https:"]);
const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid", ".example"] as const;
const METADATA_HOSTS = new Set(["metadata", "metadata.google.internal", "instance-data", "instance-data.ec2.internal"]);

function normalizedHost(hostname: string): string {
  return hostname.trim().replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
}

/** Match capability-bearing query keys without treating ordinary words such as design as secrets. */
export function isSensitivePublicQueryKey(value: string): boolean {
  const key = value.trim().toLowerCase().replace(/[^a-z0-9]/gu, "");
  if (["password", "passwd", "passcode", "secret", "token", "code", "auth", "authorization", "credential", "credentials", "cookie", "session", "sessionid", "csrf", "state", "nonce", "verifier", "key", "ak", "sign", "sig", "signature"].includes(key)) return true;
  return key.endsWith("token") || key.endsWith("secret") || key.endsWith("credential") || key.endsWith("signature")
    || key.endsWith("apikey") || key.endsWith("accesskey") || key.endsWith("privatekey")
    || (key.startsWith("oauth") || key.startsWith("auth") || key.startsWith("verify")) && key.endsWith("code");
}

function ipv4Parts(value: string): readonly number[] | undefined {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/u.test(part))) return undefined;
  const numbers = parts.map(Number);
  return numbers.every((part) => part >= 0 && part <= 255) ? numbers : undefined;
}

function ipv6Words(value: string): readonly number[] | undefined {
  const normalized = value.toLowerCase().replace(/^\[|\]$/gu, "");
  if (normalized.includes("%")) return undefined;
  const pieces = normalized.split("::");
  if (pieces.length > 2) return undefined;
  const parsePiece = (piece: string): number[] => {
    if (!piece) return [];
    const output: number[] = [];
    for (const item of piece.split(":")) {
      if (item.includes(".")) {
        const ipv4 = ipv4Parts(item);
        if (ipv4 === undefined) return [];
        output.push((ipv4[0]! << 8) | ipv4[1]!, (ipv4[2]! << 8) | ipv4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(item)) return [];
        output.push(Number.parseInt(item, 16));
      }
    }
    return output;
  };
  const left = parsePiece(pieces[0] ?? "");
  const right = pieces.length === 2 ? parsePiece(pieces[1] ?? "") : [];
  if (left.length === 0 && (pieces[0] ?? "") !== "" || right.length === 0 && pieces.length === 2 && (pieces[1] ?? "") !== "") return undefined;
  if (pieces.length === 1) return left.length === 8 ? left : undefined;
  if (left.length + right.length >= 8) return undefined;
  return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right];
}

function isPrivateIpv4(value: string): boolean {
  const parts = ipv4Parts(value);
  if (parts === undefined) return false;
  const [a, b, c, d] = parts;
  return a === 0 || a === 10 || a === 127 || a === 169 && b === 254 || a === 172 && b! >= 16 && b! <= 31
    || a === 192 && b === 0 && c === 0 || a === 192 && b === 0 && c === 2 || a === 192 && b === 168
    || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113
    || a >= 224 || a === 100 && b! >= 64 && b! <= 127 || a === 255 && b === 255 && c === 255 && d === 255;
}

function isPrivateIpv6(value: string): boolean {
  const words = ipv6Words(value);
  if (words === undefined) return true;
  const first = words[0]!;
  const second = words[1]!;
  // IPv4-mapped and IPv4-compatible addresses must inherit the IPv4 policy.
  const mapped = first === 0 && second === 0 && words.slice(2, 5).every((word) => word === 0) && words[5] === 0xffff;
  const compatible = first === 0 && second === 0 && words.slice(2, 6).every((word) => word === 0);
  if (mapped || compatible) {
    const ipv4 = `${words[6]! >>> 8}.${words[6]! & 255}.${words[7]! >>> 8}.${words[7]! & 255}`;
    return isPrivateIpv4(ipv4);
  }
  // Do not treat transition encodings as an unrelated public IPv6 route.  The
  // well-known NAT64 prefixes and 6to4 carry an IPv4 destination inside the
  // IPv6 value; rejecting the ranges keeps private/loopback IPv4 payloads from
  // bypassing the IPv4 policy (and is safer for less common transition forms).
  if (first === 0x0064 && second === 0xff9b && (words[2] === 0 || words[2] === 1) || first === 0x2002 || first === 0x2001 && second === 0) return true;
  return words.every((word) => word === 0) || words.slice(0, 7).every((word) => word === 0) && words[7] === 1
    || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00
    || (first & 0xffc0) === 0xfec0;
}

/** True for a host or resolved address that must never be reached by public web mode. */
export function isPrivateOrLocalAddress(value: string): boolean {
  const host = normalizedHost(value);
  const kind = isIP(host);
  if (kind === 4) return isPrivateIpv4(host);
  if (kind === 6) return isPrivateIpv6(host);
  return host === "localhost" || host === "local" || host === "broadcasthost" || METADATA_HOSTS.has(host)
    || PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function assertPublicWebUrlShape(value: string, options: PublicWebUrlOptions = {}): URL {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw navigationError("BROWSER_PUBLIC_URL_INVALID", "public web URL is invalid"); }
  if (!PUBLIC_WEB_PROTOCOLS.has(parsed.protocol) || parsed.hostname === "") throw navigationError("BROWSER_PUBLIC_URL_UNSUPPORTED", "public web navigation requires an HTTP(S) URL");
  if (parsed.username || parsed.password) throw navigationError("BROWSER_PUBLIC_URL_CREDENTIALS", "public web URL must not contain credentials");
  if (isPrivateOrLocalAddress(parsed.hostname)) throw navigationError("BROWSER_PUBLIC_URL_PRIVATE", "public web URL points to a local, private, link-local, or metadata host");
  if (options.allowSensitiveQuery !== true) {
    for (const [key] of parsed.searchParams) if (isSensitivePublicQueryKey(key)) throw navigationError("BROWSER_PUBLIC_URL_SENSITIVE", "public web URL contains a sensitive query parameter");
  }
  return parsed;
}

/** Synchronous shape check used before a request can be handed to CDP. */
export function assertPublicWebUrl(value: string, options: PublicWebUrlOptions = {}): URL {
  return assertPublicWebUrlShape(value, options);
}

/** Resolve every address immediately before access; a mixed DNS answer fails closed. */
export async function resolveAndAssertPublicWebUrl(value: string, resolver: PublicWebAddressResolver = async (hostname) => lookup(hostname, { all: true, verbatim: true }), options: PublicWebUrlOptions = {}): Promise<URL> {
  return (await resolvePublicWebAddress(value, resolver, options)).url;
}

/** Resolve and return the exact address a public-web network boundary must connect to. */
export async function resolvePublicWebAddress(value: string, resolver: PublicWebAddressResolver = async (hostname) => lookup(hostname, { all: true, verbatim: true }), options: PublicWebUrlOptions = {}): Promise<PublicWebResolvedAddress> {
  const parsed = assertPublicWebUrlShape(value, options);
  const host = normalizedHost(parsed.hostname);
  let addresses: readonly LookupAddress[];
  if (isIP(host) === 0) {
    options.signal?.throwIfAborted();
    try {
      if (options.signal === undefined) {
        addresses = await resolver(host);
      } else {
        let abortListener: (() => void) | undefined;
        const aborted = new Promise<readonly LookupAddress[]>((_, reject) => {
          abortListener = () => reject(options.signal!.reason ?? new Error("public web DNS resolution aborted"));
          if (options.signal!.aborted) abortListener();
          else options.signal!.addEventListener("abort", abortListener, { once: true });
        });
        try { addresses = await Promise.race([resolver(host, options.signal), aborted]); }
        finally {
          if (abortListener !== undefined) options.signal.removeEventListener("abort", abortListener);
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw navigationError("BROWSER_PUBLIC_DNS_FAILED", "public web hostname could not be resolved safely");
    }
    options.signal?.throwIfAborted();
  } else {
    addresses = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
  }
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some((entry) => !entry || typeof entry.address !== "string" || (entry.family !== 4 && entry.family !== 6) || isIP(normalizedHost(entry.address)) !== entry.family || isPrivateOrLocalAddress(entry.address))) {
    throw navigationError("BROWSER_PUBLIC_DNS_PRIVATE", "public web DNS resolved to a local, private, link-local, or metadata address");
  }
  // Validate the entire answer before ordering it.  A private address mixed
  // into an otherwise public answer is still a DNS rebinding/SSRF risk and
  // must fail closed rather than being hidden behind IPv4 preference.
  const normalizedAddresses: PublicWebAddress[] = [];
  const seen = new Set<string>();
  for (const entry of addresses) {
    const address = normalizedHost(entry.address);
    const family = entry.family === 6 ? 6 : 4;
    const key = `${family}:${address}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalizedAddresses.push({ address, family });
  }
  const ordered = normalizedAddresses.sort((left, right) => left.family - right.family);
  const selected = ordered[0]!;
  return { url: parsed, address: selected.address, family: selected.family, addresses: ordered };
}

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
