import { createPrivateKey, X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { createSecureContext } from "node:tls";

/**
 * Transport policy for the phone entry point.
 *
 * This module deliberately does not own pairing state, task state or an HTTP
 * router.  The Host integration should call `assertRequest` before routing and
 * use `tlsOptions()` only when it has explicitly selected `lan-https` mode.
 * Pairing and CSRF remain the responsibility of `src/phone/pairing.ts` and
 * `src/phone/api.ts`.
 */

export const SECURE_ENTRY_PROTOCOL = "lightspeaker.secure-entry.v1" as const;

export type SecureEntryMode = "loopback" | "lan-https" | "public-reverse";

export interface CertificateFileOptions {
  /** PEM certificate containing a SAN for the configured public origin. */
  readonly certPath: string;
  /** PEM private key matching `certPath`. The key is never returned in descriptions or logs. */
  readonly keyPath: string;
  /** Optional PEM CA bundle. It is not installed on the phone by this module. */
  readonly caPath?: string;
}

export interface SecureEntryOptions {
  /** Defaults to the safe, double-clickable local page. */
  readonly mode?: SecureEntryMode;
  /** 0 lets the listener ask the OS for a port; normal product config uses an explicit port. */
  readonly port: number;
  /** Loopback defaults to 127.0.0.1. LAN mode requires an explicit private address. */
  readonly bindHost?: string;
  /** Exact origin printed to the user and used to make pairing URLs. */
  readonly publicOrigin?: string;
  /** Optional additional exact origins. Wildcards and paths are rejected. */
  readonly allowedOrigins?: readonly string[];
  /** Required in LAN HTTPS mode; never inferred from a request. */
  readonly tls?: CertificateFileOptions;
  /** Defaults to the hostname in `publicOrigin`. */
  readonly certificateHostname?: string;
}

export interface SecureEntryTlsOptions {
  readonly key: Buffer;
  readonly cert: Buffer;
  readonly ca?: Buffer;
  readonly minVersion: "TLSv1.2";
  readonly requestCert: false;
}

export interface SecureEntryCertificateInfo {
  readonly fingerprint256: string;
  readonly validFrom: string;
  readonly validTo: string;
  readonly hostname: string;
}

export interface SecureEntryDescription {
  readonly protocol: typeof SECURE_ENTRY_PROTOCOL;
  readonly mode: SecureEntryMode;
  readonly bindHost: string;
  readonly port: number;
  readonly origin: string;
  readonly publicPathPrefix: string;
  readonly allowedOrigins: readonly string[];
  readonly https: boolean;
  readonly certificate?: SecureEntryCertificateInfo;
}

export interface SecureEntryRequest {
  /** Raw socket address. Forwarded headers are intentionally ignored. */
  readonly remoteAddress?: string;
  /** Raw HTTP Host header. */
  readonly hostHeader?: string;
  /** Raw HTTP Origin header, if present. */
  readonly originHeader?: string;
  /** Raw Sec-Fetch-Site header, if present. */
  readonly secFetchSite?: string;
  readonly method?: string;
  readonly path?: string;
  /** Set for local pairing approval/session-management routes. */
  readonly management?: boolean;
}

export type SecureEntryRejectionCode =
  | "REMOTE_ADDRESS_REQUIRED"
  | "LOOPBACK_ONLY"
  | "PRIVATE_NETWORK_ONLY"
  | "LOCAL_MANAGEMENT_ONLY"
  | "HOST_REQUIRED"
  | "HOST_NOT_ALLOWED"
  | "ORIGIN_NOT_ALLOWED"
  | "ORIGIN_HOST_MISMATCH"
  | "ORIGIN_REQUIRED"
  | "CROSS_SITE_REQUEST"
  | "INVALID_REQUEST_METADATA";

export interface SecureEntryDecision {
  readonly allowed: boolean;
  readonly code?: SecureEntryRejectionCode;
  readonly reason?: string;
}

export class SecureEntryError extends Error {
  public constructor(
    public readonly code: SecureEntryRejectionCode | SecureEntryConfigurationErrorCode,
    message: string,
    public readonly statusCode = 403,
  ) {
    super(message);
    this.name = "SecureEntryError";
  }
}

export type SecureEntryConfigurationErrorCode =
  | "INVALID_PORT"
  | "INVALID_MODE"
  | "LOOPBACK_BIND_REQUIRED"
  | "LAN_BIND_REQUIRED"
  | "LAN_BIND_NOT_PRIVATE"
  | "LAN_TLS_REQUIRED"
  | "LOOPBACK_TLS_UNEXPECTED"
  | "ORIGIN_INVALID"
  | "ORIGIN_SCHEME_INVALID"
  | "ORIGIN_HOST_INVALID"
  | "ORIGIN_PORT_INVALID"
  | "ORIGIN_WILDCARD"
  | "CERTIFICATE_READ_FAILED"
  | "CERTIFICATE_INVALID"
  | "CERTIFICATE_EXPIRED"
  | "CERTIFICATE_HOST_MISMATCH"
  | "PRIVATE_KEY_INVALID"
  | "PRIVATE_KEY_MISMATCH";

/**
 * A validated entry policy.  Constructing it performs all certificate checks
 * up front, before an integration listener can start serving requests.
 */
export class SecureEntry {
  public readonly protocol = SECURE_ENTRY_PROTOCOL;
  public readonly mode: SecureEntryMode;
  public readonly bindHost: string;
  public readonly port: number;
  public readonly origin: string;
  public readonly publicPathPrefix: string;
  public readonly allowedOrigins: readonly string[];
  public readonly https: boolean;
  public readonly certificate?: SecureEntryCertificateInfo;

  // This is intentionally private and only exposed through a deliberate
  // `tlsOptions()` call by the integration listener.
  #tls: SecureEntryTlsOptions | undefined;
  #allowedOriginSet: ReadonlySet<string>;

  public constructor(
    mode: SecureEntryMode,
    bindHost: string,
    port: number,
    origin: string,
    publicPathPrefix: string,
    allowedOrigins: readonly string[],
    tls: SecureEntryTlsOptions | undefined,
    certificate: SecureEntryCertificateInfo | undefined,
  ) {
    this.mode = mode;
    this.bindHost = bindHost;
    this.port = port;
    this.origin = origin;
    this.publicPathPrefix = publicPathPrefix;
    this.allowedOrigins = Object.freeze([...allowedOrigins]);
    // `https` describes the listener itself.  A public-reverse entry keeps
    // the Host listener on loopback HTTP; TLS terminates at the already
    // trusted public server before traffic reaches the reverse tunnel.
    this.https = mode === "lan-https";
    this.#tls = tls;
    this.certificate = certificate;
    this.#allowedOriginSet = new Set(this.allowedOrigins);
  }

  /**
   * Return a copy suitable for `https.createServer`.  A loopback entry never
   * exposes TLS options because it is intentionally plain HTTP on localhost.
   */
  public tlsOptions(): SecureEntryTlsOptions {
    if (this.#tls === undefined) throw new SecureEntryError("LAN_TLS_REQUIRED", "TLS is not enabled for this entry.", 500);
    return {
      key: Buffer.from(this.#tls.key),
      cert: Buffer.from(this.#tls.cert),
      ...(this.#tls.ca === undefined ? {} : { ca: Buffer.from(this.#tls.ca) }),
      minVersion: "TLSv1.2",
      requestCert: false,
    };
  }

  /** Safe diagnostic information; never includes a private key, token or certificate bytes. */
  public describe(): SecureEntryDescription {
    return {
      protocol: this.protocol,
      mode: this.mode,
      bindHost: this.bindHost,
      port: this.port,
      origin: this.origin,
      publicPathPrefix: this.publicPathPrefix,
      allowedOrigins: this.allowedOrigins,
      https: this.https,
      ...(this.certificate === undefined ? {} : { certificate: this.certificate }),
    };
  }

  public toJSON(): SecureEntryDescription {
    return this.describe();
  }

  /**
   * Rebind the public origin metadata after a listener requested an OS-owned
   * ephemeral port.  TLS material and the bind policy stay unchanged; only
   * the configured port in exact origins is replaced.
   */
  public withPort(port: number): SecureEntry {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw configuration("INVALID_PORT", "Secure entry port must be between 1 and 65535.");
    if (this.mode === "public-reverse") {
      return new SecureEntry(this.mode, this.bindHost, port, this.origin, this.publicPathPrefix, this.allowedOrigins, this.#tls, this.certificate);
    }
    const replacePort = (origin: string): string => {
      const url = new URL(origin);
      url.port = String(port);
      return url.origin;
    };
    return new SecureEntry(
      this.mode,
      this.bindHost,
      port,
      replacePort(this.origin),
      this.publicPathPrefix,
      this.allowedOrigins.map(replacePort),
      this.#tls,
      this.certificate,
    );
  }

  /**
   * Check raw listener metadata before handing a request to the Host router.
   * The request's Host header is compared to configured origins and is never
   * used to construct a pairing URL.
   */
  public checkRequest(request: SecureEntryRequest): SecureEntryDecision {
    const remoteAddress = normalizeAddress(request.remoteAddress);
    if (remoteAddress === undefined) return reject("REMOTE_ADDRESS_REQUIRED", "The Host could not verify the peer address.");

    if (this.mode === "loopback" || this.mode === "public-reverse") {
      if (!isLoopbackAddress(remoteAddress)) return reject("LOOPBACK_ONLY", "The loopback entry accepts requests only from this computer.");
    } else if (!isPrivateNetworkAddress(remoteAddress)) {
      return reject("PRIVATE_NETWORK_ONLY", "The LAN entry accepts only private-network peers.");
    }

    if (request.hostHeader === undefined || request.hostHeader.trim() === "") {
      return reject("HOST_REQUIRED", "The request Host is not an allowed entry origin.");
    }
    const hostOrigin = this.hostOrigin(request.hostHeader);
    if (hostOrigin === undefined) return reject("HOST_NOT_ALLOWED", "The request Host is not an allowed entry origin.");

    const management = request.management === true || isManagementPath(request.path, request.method);
    if (this.mode === "public-reverse" && management) {
      return reject("LOCAL_MANAGEMENT_ONLY", "The reverse phone entry never exposes Host management routes.");
    }
    if (management && !isLoopbackAddress(remoteAddress)) {
      return reject("LOCAL_MANAGEMENT_ONLY", "Host pairing management is available only on the Host computer.");
    }

    if (request.secFetchSite?.trim().toLowerCase() === "cross-site") {
      return reject("CROSS_SITE_REQUEST", "Cross-site requests are not accepted by the phone entry.");
    }

    const originHeader = request.originHeader?.trim();
    if (originHeader !== undefined && originHeader !== "") {
      const origin = this.parseOrigin(originHeader);
      if (origin === undefined || !this.#allowedOriginSet.has(origin)) {
        return reject("ORIGIN_NOT_ALLOWED", "The request Origin is not configured for this Host.");
      }
      if (origin !== hostOrigin) {
        return reject("ORIGIN_HOST_MISMATCH", "The request Origin does not match the Host entry.");
      }
    } else if (isUnsafeMethod(request.method)) {
      return reject("ORIGIN_REQUIRED", "State-changing phone requests require an allowed Origin.");
    }

    return { allowed: true };
  }

  public assertRequest(request: SecureEntryRequest): void {
    const decision = this.checkRequest(request);
    if (!decision.allowed) throw new SecureEntryError(decision.code!, decision.reason!);
  }

  /** The configured origin, not a value copied from an untrusted Host header. */
  public pairingOrigin(): string {
    return this.publicPathPrefix === "/" ? this.origin : `${this.origin}${this.publicPathPrefix}`;
  }

  /** Build a one-time pairing URL without exposing the incoming Host header to the URL. */
  public pairingUrl(token: string, pathname = "/"): string {
    if (!/^[A-Za-z0-9_-]{16,256}$/u.test(token)) throw new SecureEntryError("INVALID_REQUEST_METADATA", "Pairing token has an unsafe shape.", 500);
    if (pathname.startsWith("//") || pathname.includes("\\") || /[\u0000-\u001f]/u.test(pathname)) {
      throw new SecureEntryError("INVALID_REQUEST_METADATA", "Pairing path has an unsafe shape.", 500);
    }
    const path = pathname.startsWith("/") ? pathname : `/${pathname}`;
    const prefix = this.publicPathPrefix === "/" ? "" : this.publicPathPrefix;
    const url = new URL(`${prefix}${path}`, this.origin);
    if (url.origin !== this.origin || !isWithinPublicPrefix(url.pathname, this.publicPathPrefix)) throw new SecureEntryError("INVALID_REQUEST_METADATA", "Pairing path changed the configured origin.", 500);
    url.searchParams.set("pair", token);
    return url.toString();
  }

  /** Exact CORS/security headers for a response; never returns a wildcard Origin. */
  public responseHeaders(originHeader?: string): Readonly<Record<string, string>> {
    const headers: Record<string, string> = {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:",
    };
    if (this.https || this.mode === "public-reverse") headers["strict-transport-security"] = "max-age=31536000";
    const origin = originHeader === undefined ? undefined : this.parseOrigin(originHeader.trim());
    if (origin !== undefined && this.#allowedOriginSet.has(origin)) {
      headers["access-control-allow-origin"] = origin;
      headers.vary = "Origin";
      headers["access-control-allow-methods"] = "GET,POST,OPTIONS";
      headers["access-control-allow-headers"] = "content-type,authorization,x-csrf-token,x-lightspeaker-pairing";
    }
    return headers;
  }

  private hostOrigin(value: string | undefined): string | undefined {
    if (value === undefined || value.trim() === "" || /[\u0000-\u0020,\\/]/u.test(value)) return undefined;
    try {
      const parsed = new URL(`${new URL(this.origin).protocol}//${value.trim()}`);
      if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
      const origin = normalizeParsedOrigin(parsed);
      return this.#allowedOriginSet.has(origin) ? origin : undefined;
    } catch {
      return undefined;
    }
  }

  private parseOrigin(value: string): string | undefined {
    try {
      const parsed = new URL(value);
      if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
      return normalizeParsedOrigin(parsed);
    } catch {
      return undefined;
    }
  }
}

export function createSecureEntry(options: SecureEntryOptions): SecureEntry {
  const mode = options.mode ?? "loopback";
  if (mode !== "loopback" && mode !== "lan-https" && mode !== "public-reverse") throw configuration("INVALID_MODE", "Unknown secure entry mode.");
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw configuration("INVALID_PORT", "Secure entry port must be 0 (OS-assigned) or between 1 and 65535.");
  }

  const bindHost = options.bindHost ?? (mode === "loopback" || mode === "public-reverse" ? "127.0.0.1" : undefined);
  if (bindHost === undefined || bindHost.trim() === "") {
    throw configuration(mode === "lan-https" ? "LAN_BIND_REQUIRED" : "LOOPBACK_BIND_REQUIRED", "Secure entry requires an explicit bind address.");
  }
  const normalizedBindHost = stripBrackets(bindHost.trim());

  if ((mode === "loopback" || mode === "public-reverse") && !isLoopbackHost(normalizedBindHost)) {
    throw configuration("LOOPBACK_BIND_REQUIRED", "Loopback mode can bind only to localhost, 127.0.0.1 or ::1.");
  }
  if (mode === "lan-https" && !isPrivateNetworkAddress(normalizedBindHost)) {
    throw configuration("LAN_BIND_NOT_PRIVATE", "LAN HTTPS requires an explicit private-network bind address; wildcard and public binds are disabled.");
  }

  const scheme = mode === "lan-https" || mode === "public-reverse" ? "https:" : "http:";
  const defaultOrigin = `${scheme}//${formatHost(normalizedBindHost)}:${options.port}`;
  if (mode === "public-reverse" && (options.publicOrigin === undefined || options.publicOrigin.trim() === "")) {
    throw configuration("ORIGIN_HOST_INVALID", "Public reverse mode requires an explicit HTTPS public origin.");
  }
  const configuredOrigin = options.publicOrigin ?? defaultOrigin;
  const configuredPort = mode === "public-reverse" ? originPort(configuredOrigin, scheme) : options.port;
  const origin = normalizeConfiguredOrigin(configuredOrigin, scheme, configuredPort, mode);
  const publicPathPrefix = mode === "public-reverse" ? normalizePublicPathPrefix(configuredOrigin) : "/";
  const origins = new Set<string>([origin]);
  if (options.allowedOrigins !== undefined) {
    for (const candidate of options.allowedOrigins) {
      origins.add(normalizeConfiguredOrigin(candidate, scheme, configuredPort, mode));
    }
  } else if (mode === "loopback") {
    // Keep the local double-click page usable whether the browser canonicalizes
    // localhost to 127.0.0.1 or the user types the IPv6 loopback spelling.
    origins.add(normalizeConfiguredOrigin(`http://127.0.0.1:${options.port}`, scheme, options.port, mode));
    origins.add(normalizeConfiguredOrigin(`http://localhost:${options.port}`, scheme, options.port, mode));
    origins.add(normalizeConfiguredOrigin(`http://[::1]:${options.port}`, scheme, options.port, mode));
  }

  if (mode === "loopback") {
    if (options.tls !== undefined) throw configuration("LOOPBACK_TLS_UNEXPECTED", "The default loopback page is plain HTTP; configure LAN HTTPS explicitly for a phone.");
    return new SecureEntry(mode, normalizedBindHost, options.port, origin, publicPathPrefix, [...origins], undefined, undefined);
  }

  if (mode === "public-reverse") {
    if (options.tls !== undefined) throw configuration("LOOPBACK_TLS_UNEXPECTED", "Public reverse mode terminates TLS at the configured server; the Host listener must not load a certificate.");
    if (new URL(origin).protocol !== "https:") throw configuration("ORIGIN_SCHEME_INVALID", "Public reverse phone origin must use HTTPS.");
    return new SecureEntry(mode, normalizedBindHost, options.port, origin, publicPathPrefix, [...origins], undefined, undefined);
  }

  if (options.tls === undefined) throw configuration("LAN_TLS_REQUIRED", "LAN phone access requires an explicit certificate and private key.");
  const certificateHostname = options.certificateHostname?.trim() || new URL(origin).hostname;
  if (certificateHostname === "" || certificateHostname.includes("/") || isLoopbackHost(certificateHostname)) {
    throw configuration("ORIGIN_HOST_INVALID", "LAN HTTPS certificate hostname must be a non-loopback host.");
  }
  const loaded = loadCertificate(options.tls, certificateHostname);
  const tls: SecureEntryTlsOptions = {
    key: loaded.key,
    cert: loaded.cert,
    ...(loaded.ca === undefined ? {} : { ca: loaded.ca }),
    minVersion: "TLSv1.2",
    requestCert: false,
  };
  return new SecureEntry(mode, normalizedBindHost, options.port, origin, publicPathPrefix, [...origins], tls, {
    fingerprint256: loaded.certificate.fingerprint256,
    validFrom: loaded.certificate.validFrom,
    validTo: loaded.certificate.validTo,
    hostname: certificateHostname,
  });
}

export function isManagementPath(pathname: string | undefined, method: string | undefined): boolean {
  if (pathname === undefined) return false;
  const path = pathname.split("?", 1)[0]!.replace(/\/{2,}/gu, "/").replace(/\/$/u, "") || "/";
  if (path === "/api/pairing/challenge" || path === "/api/pairing/sessions") return true;
  return method?.toUpperCase() === "POST" && /^\/api\/pairing\/requests\/[A-Za-z0-9_-]{1,256}$/u.test(path);
}

export function isLoopbackAddress(value: string | undefined): boolean {
  const address = normalizeAddress(value);
  if (address === undefined) return false;
  if (address === "localhost") return true;
  if (isIP(address) === 4) return address.startsWith("127.");
  return address === "::1";
}

export function isPrivateNetworkAddress(value: string | undefined): boolean {
  const address = normalizeAddress(value);
  if (address === undefined) return false;
  if (isLoopbackAddress(address)) return true;
  const ipVersion = isIP(address);
  if (ipVersion === 4) {
    const octets = address.split(".").map(Number);
    const [first, second] = octets;
    return first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31 || first === 169 && second === 254;
  }
  if (ipVersion === 6) {
    const first = Number.parseInt(address.slice(0, 2), 16);
    return (first & 0xfe) === 0xfc || (first & 0xff) === 0xfe && Number.parseInt(address.slice(2, 4), 16) >= 0x80;
  }
  return false;
}

function normalizeConfiguredOrigin(value: string, scheme: "http:" | "https:", port: number, mode: SecureEntryMode): string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("*")) throw configuration("ORIGIN_WILDCARD", "Secure entry origins must be explicit and exact.");
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw configuration("ORIGIN_INVALID", "Secure entry origin is not a valid URL."); }
  if (parsed.protocol !== scheme) throw configuration("ORIGIN_SCHEME_INVALID", "Secure entry origin scheme does not match the selected mode.");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw configuration("ORIGIN_INVALID", "Secure entry origins may not contain credentials, queries or fragments.");
  if (mode !== "public-reverse" && parsed.pathname !== "/") throw configuration("ORIGIN_INVALID", "Secure entry origins may not contain a path.");
  if (mode === "public-reverse") normalizePublicPathPrefix(value);
  const effectivePort = parsed.port ? Number(parsed.port) : scheme === "https:" ? 443 : 80;
  if (effectivePort !== port) throw configuration("ORIGIN_PORT_INVALID", "Secure entry origin port does not match the listener.");
  if (mode === "loopback" && !isLoopbackHost(parsed.hostname)) throw configuration("ORIGIN_HOST_INVALID", "Loopback mode accepts only loopback origins.");
  if ((mode === "lan-https" || mode === "public-reverse") && isLoopbackHost(parsed.hostname)) throw configuration("ORIGIN_HOST_INVALID", "Phone HTTPS origins must not be loopback origins.");
  return normalizeParsedOrigin(parsed);
}

function originPort(value: string, scheme: "http:" | "https:"): number {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw configuration("ORIGIN_INVALID", "Secure entry origin is not a valid URL."); }
  return parsed.port ? Number(parsed.port) : scheme === "https:" ? 443 : 80;
}

function normalizePublicPathPrefix(value: string): string {
  if (value.includes("%")) throw configuration("ORIGIN_INVALID", "Public reverse origin path must not use encoded characters.");
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw configuration("ORIGIN_INVALID", "Secure entry origin is not a valid URL."); }
  let path = parsed.pathname;
  if (path === "/") return "/";
  if (path.endsWith("/")) path = path.slice(0, -1);
  if (!path.startsWith("/") || path === "" || path.includes("//") || path.includes("\\") || path.includes("%") || /[\u0000-\u0020]/u.test(path) || path.split("/").some((part) => part === "." || part === "..")) {
    throw configuration("ORIGIN_INVALID", "Public reverse origin path must be one fixed, decoded prefix without traversal or a trailing slash.");
  }
  return path;
}

function isWithinPublicPrefix(pathname: string, prefix: string): boolean {
  return prefix === "/" || pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function normalizeParsedOrigin(parsed: URL): string {
  return parsed.origin;
}

function loadCertificate(files: CertificateFileOptions, hostname: string): {
  readonly key: Buffer;
  readonly cert: Buffer;
  readonly ca?: Buffer;
  readonly certificate: X509Certificate;
} {
  const cert = readBoundedPem(files.certPath, "certificate", 4 * 1024 * 1024);
  const key = readBoundedPem(files.keyPath, "private key", 4 * 1024 * 1024);
  const ca = files.caPath === undefined ? undefined : readBoundedPem(files.caPath, "CA bundle", 4 * 1024 * 1024);
  let certificate: X509Certificate;
  try { certificate = new X509Certificate(cert); } catch { throw configuration("CERTIFICATE_INVALID", "The configured TLS certificate could not be parsed."); }
  const now = Date.now();
  const validFrom = Date.parse(certificate.validFrom);
  const validTo = Date.parse(certificate.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
    throw configuration("CERTIFICATE_EXPIRED", "The configured TLS certificate is not currently valid.");
  }
  try {
    if (!certificate.checkHost(hostname)) throw configuration("CERTIFICATE_HOST_MISMATCH", "The TLS certificate does not cover the configured phone hostname.");
  } catch (error) {
    if (error instanceof SecureEntryError) throw error;
    throw configuration("CERTIFICATE_HOST_MISMATCH", "The TLS certificate does not cover the configured phone hostname.");
  }
  let privateKey;
  try { privateKey = createPrivateKey(key); } catch { throw configuration("PRIVATE_KEY_INVALID", "The configured TLS private key could not be parsed."); }
  try {
    if (!certificate.checkPrivateKey(privateKey)) throw configuration("PRIVATE_KEY_MISMATCH", "The TLS private key does not match the certificate.");
  } catch (error) {
    if (error instanceof SecureEntryError) throw error;
    throw configuration("PRIVATE_KEY_MISMATCH", "The TLS private key does not match the certificate.");
  }
  try {
    createSecureContext({ key, cert, ...(ca === undefined ? {} : { ca }), minVersion: "TLSv1.2" });
  } catch {
    throw configuration("CERTIFICATE_INVALID", "The configured TLS certificate and key could not create a secure context.");
  }
  return { key, cert, ...(ca === undefined ? {} : { ca }), certificate };
}

function readBoundedPem(filePath: string, label: string, maxBytes: number): Buffer {
  if (typeof filePath !== "string" || filePath.trim() === "") throw configuration("CERTIFICATE_READ_FAILED", `The ${label} path is empty.`);
  const absolute = resolve(filePath);
  try {
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > maxBytes) throw new Error("not a bounded regular file");
    return readFileSync(absolute);
  } catch {
    throw configuration("CERTIFICATE_READ_FAILED", `The configured ${label} file could not be read safely.`);
  }
}

function configuration(code: SecureEntryConfigurationErrorCode, message: string): SecureEntryError {
  return new SecureEntryError(code, message, 500);
}

function reject(code: SecureEntryRejectionCode, reason: string): SecureEntryDecision {
  return { allowed: false, code, reason };
}

function isUnsafeMethod(method: string | undefined): boolean {
  const normalized = method?.toUpperCase() ?? "GET";
  return normalized === "POST" || normalized === "PUT" || normalized === "PATCH" || normalized === "DELETE";
}

function isLoopbackHost(value: string): boolean {
  const host = stripBrackets(value).toLowerCase();
  return host === "localhost" || isLoopbackAddress(host);
}

function normalizeAddress(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let address = value.trim().toLowerCase();
  if (address === "") return undefined;
  if (address.startsWith("[") && address.endsWith("]")) address = address.slice(1, -1);
  if (address.startsWith("::ffff:")) address = address.slice("::ffff:".length);
  const zone = address.indexOf("%");
  if (zone >= 0) address = address.slice(0, zone);
  return address || undefined;
}

function stripBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}

function formatHost(value: string): string {
  return isIP(value) === 6 ? `[${value}]` : value;
}
