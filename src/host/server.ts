import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { InteractionPort } from "./contracts.js";
import type { HostRuntime } from "./runtime.js";
import type { HostConfig } from "./config.js";
import { createSecureEntry, isLoopbackAddress, type SecureEntry } from "./secure-entry.js";
import { contentTypeForAsset, isPhoneModuleAssetName, type HostStaticAssetName } from "./static-assets.js";
import type { TrustedExperienceManagement } from "./experience-management.js";

export interface HostServer {
  server: Server;
  /** Separate for LAN HTTPS and public reverse phone listeners. */
  managementServer?: Server;
  managementOrigin?: string;
  pairingCode: string;
  pairingUrlPath: string;
  secureEntry: SecureEntry;
  close(): Promise<void>;
}
export interface HostStaticAsset {
  readonly contentType: string;
  readonly body: string;
}

export async function startHostServer(runtime: HostRuntime, config: HostConfig, interaction?: InteractionPort, staticAsset?: (pathname: string) => HostStaticAsset | undefined, trustedExperience?: TrustedExperienceManagement): Promise<HostServer> {
  let secureEntry = config.secureEntry ?? createSecureEntry({ port: config.port, bindHost: config.host, publicOrigin: config.phoneOrigin });
  const phonePortWasEphemeral = secureEntry.port === 0;
  const handler = createHandler(() => secureEntry, () => secureEntry.pairingOrigin(), runtime, config, interaction, staticAsset, trustedExperience);
  const server = createListener(secureEntry, handler);
  const actualPhonePort = await listen(server, secureEntry.port, secureEntry.bindHost, "phone");
  if (secureEntry.port === 0) secureEntry = secureEntry.withPort(actualPhonePort);
  const challenge = interaction?.pairing?.createChallenge(secureEntry.pairingOrigin());

  let managementServer: Server | undefined;
  let managementOrigin: string | undefined;
  if (secureEntry.https || secureEntry.mode === "public-reverse") {
    try {
      const requestedManagementPort = phonePortWasEphemeral ? 0 : managementPortFor(secureEntry.port);
      let managementEntry = createSecureEntry({
        mode: "loopback",
        bindHost: "127.0.0.1",
        port: requestedManagementPort,
        publicOrigin: `http://127.0.0.1:${requestedManagementPort}`,
      });
      managementServer = createListener(managementEntry, createHandler(() => managementEntry, () => secureEntry.pairingOrigin(), runtime, config, interaction, staticAsset, trustedExperience));
      let actualManagementPort: number;
      try {
        actualManagementPort = await listen(managementServer, managementEntry.port, "127.0.0.1", "local management");
      } catch (error) {
        if (requestedManagementPort === 0 || !isAddressInUse(error)) throw error;
        // The phone listener stays on the operator-selected port.  If its
        // conventional +1 management port is occupied, use an OS-selected
        // loopback port instead of exposing management on the phone listener or
        // silently replacing another process.
        await closeServer(managementServer).catch(() => undefined);
        managementEntry = createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" });
        managementServer = createListener(managementEntry, createHandler(() => managementEntry, () => secureEntry.pairingOrigin(), runtime, config, interaction, staticAsset, trustedExperience));
        actualManagementPort = await listen(managementServer, 0, "127.0.0.1", "local management");
      }
      if (managementEntry.port === 0) managementEntry = managementEntry.withPort(actualManagementPort);
      managementOrigin = managementEntry.origin;
    } catch (error) {
      await closeServer(server).catch(() => undefined);
      throw error;
    }
  }
  return {
    server,
    ...(managementServer === undefined ? {} : { managementServer, managementOrigin }),
    pairingCode: challenge?.code ?? "unavailable",
    pairingUrlPath: challenge ? new URL(challenge.pairingUrl).pathname + new URL(challenge.pairingUrl).search : "/phone",
    secureEntry,
    close: async () => {
      await closeServer(managementServer).catch(() => undefined);
      await closeServer(server);
    },
  };
}

function createListener(entry: SecureEntry, handler: (request: IncomingMessage, response: ServerResponse) => void): Server {
  return entry.https ? createHttpsServer(entry.tlsOptions(), handler) : createServer(handler);
}

function createHandler(
  entrySource: SecureEntry | (() => SecureEntry),
  phoneOrigin: () => string,
  runtime: HostRuntime,
  config: HostConfig,
  interaction?: InteractionPort,
  staticAsset?: (pathname: string) => HostStaticAsset | undefined,
  trustedExperience?: TrustedExperienceManagement,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    const entry = typeof entrySource === "function" ? entrySource() : entrySource;
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    const decision = entry.checkRequest({
      remoteAddress: request.socket.remoteAddress,
      hostHeader: request.headers.host,
      originHeader: origin,
      secFetchSite: typeof request.headers["sec-fetch-site"] === "string" ? request.headers["sec-fetch-site"] : undefined,
      method: request.method,
      path: request.url,
      management: isManagementSurface(request.url),
    });
    if (!decision.allowed) {
      response.writeHead(403, { ...entry.responseHeaders(origin), "content-type": "text/plain; charset=utf-8" });
      response.end(decision.code);
      return;
    }
    if (entry.mode === "public-reverse" && !isPublicPhoneRequest(request.method, request.url)) {
      response.writeHead(404, { ...entry.responseHeaders(origin), "content-type": "text/plain; charset=utf-8" });
      response.end("PHONE_ROUTE_NOT_FOUND");
      return;
    }
    for (const [key, value] of Object.entries(entry.responseHeaders(origin))) response.setHeader(key, value);
    void route(request, response, runtime, config, interaction, staticAsset, entry, phoneOrigin(), trustedExperience).catch((error: unknown) => {
      writeJson(response, 500, hostErrorPayload(entry.mode, error));
    });
  };
}

export function hostErrorPayload(mode: SecureEntry["mode"], error: unknown): Readonly<Record<string, string>> {
  if (mode === "public-reverse") return { error: "HOST_INTERNAL_ERROR" };
  return { error: "HOST_INTERNAL_ERROR", message: safeError(error) };
}

function managementPortFor(phonePort: number): number {
  if (phonePort >= 65_535) throw new Error("LAN HTTPS phone port must leave one port for the local management listener.");
  return phonePort + 1;
}

async function listen(server: Server, port: number, host: string, listenerName: "phone" | "local management"): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  }).catch((error: unknown) => { throw normalizeListenError(listenerName, host, port, error); });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error(`Lightspeaker ${listenerName} listener did not expose a TCP address.`);
  return address.port;
}

function normalizeListenError(listenerName: "phone" | "local management", host: string, port: number, error: unknown): Error {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
  if (code !== "EADDRINUSE" && code !== "EACCES") return error instanceof Error ? error : new Error(String(error));
  const requested = port === 0 ? "an OS-assigned port" : `${host}:${port}`;
  const cause = code === "EACCES" ? "in use, reserved by Windows, or not permitted" : "already in use";
  return new Error(`Lightspeaker ${listenerName} listener could not bind ${requested}: the port is ${cause}. Choose another explicit --port after checking the owning process; no firewall or TLS verification changes were made.`);
}

function isAddressInUse(error: unknown): boolean {
  return error instanceof Error && /already in use|EADDRINUSE/iu.test(error.message);
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (server === undefined) return;
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function isManagementSurface(path: string | undefined): boolean {
  if (path === undefined) return false;
  try {
    const pathname = new URL(path, "http://lightspeaker.invalid").pathname.replace(/\/{2,}/gu, "/").replace(/\/$/u, "") || "/";
    return pathname === "/manage" || pathname === "/manage.html" || pathname === "/manage.js" || pathname === "/phone/manage" || pathname === "/phone/manage.js" || isExperienceManagementPath(pathname);
  } catch {
    return false;
  }
}

function isExperienceManagementPath(path: string | undefined): boolean {
  if (path === undefined) return false;
  try {
    const pathname = new URL(path, "http://lightspeaker.invalid").pathname.replace(/\/{2,}/gu, "/").replace(/\/$/u, "") || "/";
    return pathname === "/api/management/experience";
  } catch {
    return false;
  }
}

/**
 * The reverse SSH target is a phone-only listener.  It must not rely on the
 * source socket address (the SSH server presents as loopback) to distinguish
 * the public phone from the local management browser.  Keep this allowlist in
 * the Host as a second boundary even when the public TLS proxy has one too.
 */
function isPublicPhoneRequest(methodValue: string | undefined, rawPath: string | undefined): boolean {
  const method = (methodValue ?? "GET").toUpperCase();
  if (!["GET", "POST", "OPTIONS"].includes(method)) return false;
  if (rawPath === undefined || rawPath.length > 4_096 || rawPath.includes("\\") || rawPath.includes("#")) return false;
  let url: URL;
  try { url = new URL(rawPath, "https://lightspeaker-public.invalid"); } catch { return false; }
  if (url.origin !== "https://lightspeaker-public.invalid" || url.pathname.includes("//") || url.pathname.split("/").some((part) => part === "." || part === "..")) return false;
  const path = url.pathname.replace(/\/{2,}/gu, "/").replace(/\/$/u, "") || "/";
  if (method === "OPTIONS") return isPublicPhonePath(path, url.searchParams, true) && publicQueryIsAllowed(method, path, url.searchParams);
  if (!isPublicPhonePath(path, url.searchParams, false)) return false;
  if (!publicMethodAllowed(method, path)) return false;
  return publicQueryIsAllowed(method, path, url.searchParams);
}

function publicMethodAllowed(method: string, path: string): boolean {
  if (path === "/" || path === "/phone" || isPhoneModuleAssetName(path.replace(/^\/phone\//u, "").replace(/^\//u, ""))) return method === "GET";
  if (path === "/api/phone/bootstrap" || path === "/api/phone/state" || path === "/api/phone/events" || /^\/api\/phone\/commands\/[A-Za-z0-9_-]{1,256}$/u.test(path) || /^\/api\/phone\/tasks\/[A-Za-z0-9_-]{1,256}\/document(?:\/info)?$/u.test(path)) return method === "GET";
  if (path === "/api/voice/capabilities" || /^\/api\/voice\/sessions\/[A-Za-z0-9_-]{1,256}\/events$/u.test(path)) return method === "GET";
  if (/^\/api\/pairing\/requests\/[A-Za-z0-9_-]{1,256}$/u.test(path)) return method === "GET";
  if (path === "/api/pairing/request" || path === "/api/phone/commands" || path === "/api/phone/playback" || path === "/api/phone/tasks/new" || path === "/api/phone/disconnect" || path === "/api/voice/sessions" || /^\/api\/voice\/sessions\/[A-Za-z0-9_-]{1,256}\/(chunks|finish|cancel)$/u.test(path)) return method === "POST";
  return false;
}

function isPublicPhonePath(path: string, query: URLSearchParams, preflight: boolean): boolean {
  if (path === "/" || path === "/phone") return true;
  const assetName = path.replace(/^\/phone\//u, "").replace(/^\//u, "");
  if (isPhoneModuleAssetName(assetName)) return true;
  if (path === "/api/phone/bootstrap" || path === "/api/phone/state" || path === "/api/phone/events") return true;
  if (/^\/api\/phone\/commands\/[A-Za-z0-9_-]{1,256}$/u.test(path)) return true;
  if (/^\/api\/phone\/tasks\/[A-Za-z0-9_-]{1,256}\/document(?:\/info)?$/u.test(path)) return true;
  if (path === "/api/phone/commands" || path === "/api/phone/playback" || path === "/api/phone/tasks/new" || path === "/api/phone/disconnect") return true;
  if (path === "/api/pairing/request") return true;
  if (/^\/api\/pairing\/requests\/[A-Za-z0-9_-]{1,256}$/u.test(path)) return true;
  if (path === "/api/voice/capabilities" || path === "/api/voice/sessions") return true;
  if (/^\/api\/voice\/sessions\/[A-Za-z0-9_-]{1,256}\/(chunks|finish|cancel|events)$/u.test(path)) return true;
  // Keep the local pairing token and optional synthetic-voice selector on the
  // page only.  API query parameters are checked separately below.
  return preflight && (query.has("pair") || query.has("voiceSource")) && (path === "/" || path === "/phone");
}

function publicQueryIsAllowed(method: string, path: string, query: URLSearchParams): boolean {
  const allowed = path === "/" || path === "/phone"
    ? new Set(["pair", "voiceSource"])
    : /^\/api\/pairing\/requests\/[A-Za-z0-9_-]{1,256}$/u.test(path) ? new Set(["token"]) : path === "/api/phone/state" || path === "/api/phone/events" ? new Set(["taskId", "after"]) : /^\/api\/phone\/tasks\/[A-Za-z0-9_-]{1,256}\/document(?:\/info)?$/u.test(path) ? new Set<string>() : /^\/api\/phone\/commands\//u.test(path) ? new Set(["taskId"]) : /^\/api\/voice\/sessions\/.+\/events$/u.test(path) ? new Set(["after"]) : new Set<string>();
  const entries = [...query.keys()];
  if (entries.some((key) => !allowed.has(key)) || new Set(entries).size !== entries.length) return false;
  for (const [key, value] of query) {
    if (value.length > 512) return false;
    if (key === "after" && !/^(?:0|[1-9]\d{0,18})$/u.test(value)) return false;
    if (key === "taskId" && !/^[A-Za-z0-9_-]{1,256}$/u.test(value)) return false;
    if (key === "token" && !/^[A-Za-z0-9_-]{16,256}$/u.test(value)) return false;
    if (key === "voiceSource" && value !== "synthetic" && value !== "microphone") return false;
  }
  // `method` is intentionally present so a future route cannot accidentally
  // broaden a query-only GET check to a state-changing request.
  return method === "GET" || method === "OPTIONS" || (method === "POST" && entries.length === 0);
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: HostRuntime,
  config: HostConfig,
  interaction?: InteractionPort,
  staticAsset?: (pathname: string) => HostStaticAsset | undefined,
  entry?: SecureEntry,
  phoneOrigin?: string,
  trustedExperience?: TrustedExperienceManagement,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
  if (request.method === "OPTIONS") {
    if (entry?.mode === "public-reverse" && !isPublicPhoneRequest(request.method, request.url)) {
      response.writeHead(404, { ...corsHeaders(), "content-type": "text/plain; charset=utf-8" });
      response.end("PHONE_ROUTE_NOT_FOUND");
      return;
    }
    response.writeHead(204, corsHeaders());
    response.end();
    return;
  }
  if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/phone")) {
    writeHtml(response, formalPhoneHtml(entry?.mode === "public-reverse" ? entry.publicPathPrefix : ""));
    return;
  }
  if (request.method === "GET" && staticAsset && (url.pathname === "/manage" || url.pathname === "/manage.js" || url.pathname === "/phone/manage" || url.pathname === "/phone/manage.js")) {
    const asset = staticAsset(url.pathname);
    if (asset === undefined) { writeJson(response, 404, { error: "PHONE_ASSET_NOT_FOUND" }); return; }
    response.writeHead(200, { ...corsHeaders(), "content-type": asset.contentType, "cache-control": "no-store" });
    response.end(asset.body);
    return;
  }
  if (isExperienceManagementPath(url.pathname)) {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readJson(request);
    const result = trustedExperience === undefined
      ? { status: 503, headers: undefined, body: { error: { code: "EXPERIENCE_UNAVAILABLE", message: "本机经验服务尚未接入；当前不会读取或写入任何经验。" } } }
      : await trustedExperience.handle({ method: request.method ?? "GET", path: `${url.pathname}${url.search}`, body, local: isLoopbackAddress(request.socket.remoteAddress) });
    writeJson(response, result.status, result.body, result.headers);
    return;
  }
  const phoneModuleName = url.pathname.replace(/^\/phone\//u, "").replace(/^\//u, "");
  if (interaction?.phoneApi && request.method === "GET" && isPhoneModuleAssetName(phoneModuleName)) {
    const asset = staticAsset?.(url.pathname) ?? webAsset(phoneModuleName);
    if (asset === undefined) { writeJson(response, 404, { error: "PHONE_ASSET_NOT_FOUND" }); return; }
    response.writeHead(200, { ...corsHeaders(), "content-type": asset.contentType, "cache-control": "no-store" });
    response.end(asset.body);
    return;
  }
  if (interaction?.phoneApi && (url.pathname.startsWith("/api/phone") || url.pathname.startsWith("/api/pairing") || url.pathname.startsWith("/api/voice"))) {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readJson(request);
    const result = await interaction.phoneApi.handle({ method: request.method ?? "GET", path: `${url.pathname}${url.search}`, headers: normalizeHeaders(request.headers), body, local: entry?.mode !== "public-reverse" && isLoopbackAddress(request.socket.remoteAddress), origin: phoneOrigin ?? config.phoneOrigin });
    writePhoneResult(response, result.status, result.body, result.headers);
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/health") {
    const execution = await runtimeHealth(runtime);
    const paired = (interaction?.pairing?.sessionsList?.().length ?? 0) > 0;
    writeJson(response, 200, {
      ok: execution.ready,
      ready: execution.ready,
      capabilities: {
        phone: true,
        phoneHttps: entry?.https ?? false,
        phonePublic: config.secureEntry?.mode === "public-reverse",
        execution: execution.ready,
        modelConfigured: Boolean(config.apiKey),
        mailboxVerification: config.mailbox !== undefined,
        pairedDevice: paired,
      },
    });
    return;
  }
  writeJson(response, 404, { error: "NOT_FOUND" });
}

async function runtimeHealth(runtime: HostRuntime): Promise<{ readonly ready: boolean }> {
  // Keep private execution details on the Host. No model request is made by
  // /api/health; a successful local health call is reduced to one boolean.
  try {
    await runtime.health();
    return { ready: true };
  } catch {
    return { ready: false };
  }
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 256 * 1024) throw new Error("REQUEST_TOO_LARGE");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function writeJson(response: ServerResponse, status: number, payload: unknown, headers?: Readonly<Record<string, string>>): void {
  response.writeHead(status, { ...corsHeaders(), "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(headers ?? {}) });
  response.end(JSON.stringify(payload));
}

function writePhoneResult(response: ServerResponse, status: number, payload: unknown, headers?: Readonly<Record<string, string>>): void {
  if (payload instanceof Uint8Array) {
    response.writeHead(status, { ...corsHeaders(), ...(headers ?? {}), "content-length": String(payload.byteLength) });
    response.end(Buffer.from(payload));
    return;
  }
  writeJson(response, status, payload, headers);
}

function writeHtml(response: ServerResponse, html: string): void {
  response.writeHead(200, { ...corsHeaders(), "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  response.end(html);
}

function corsHeaders(): Record<string, string> {
  return { "access-control-allow-methods": "GET,POST,OPTIONS" };
}

function normalizeHeaders(headers: IncomingMessage["headers"]): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formalPhoneHtml(apiBase = ""): string {
  const asset = webAsset("index.html");
  if (asset === undefined) return "<!doctype html><meta charset=\"utf-8\"><title>光语者</title><h1>光语者手机入口暂不可用</h1><p>请确认产品包包含 web/，并从 Host 启动器重新打开。</p>";
  const source = asset.body;
  const cleanBase = apiBase === "/" ? "" : apiBase.replace(/\/$/u, "");
  const config = JSON.stringify({ apiBase: cleanBase, storageNamespace: cleanBase || "loopback" }).replace(/</gu, "\\u003c");
  return source.replace("</head>", `<script>window.LIGHTSPEAKER_CONFIG=${config};</script></head>`);
}

function webAsset(relative: HostStaticAssetName): { body: string; contentType: string } | undefined {
  const candidates = [join(process.cwd(), "web", relative), join(dirname(fileURLToPath(import.meta.url)), "../../../web", relative)];
  const file = candidates.find((candidate) => { try { readFileSync(candidate); return true; } catch { return false; } });
  if (!file) return undefined;
  return { body: readFileSync(file, "utf8"), contentType: contentTypeForAsset(relative) };
}
