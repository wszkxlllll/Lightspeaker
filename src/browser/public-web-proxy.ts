import { createServer, connect as netConnect, type AddressInfo, type Server, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { resolvePublicWebAddress, type PublicWebAddress, type PublicWebAddressResolver, type PublicWebResolvedAddress } from "./navigation.js";

interface UpstreamProxy {
  readonly protocol: "http:" | "https:";
  readonly hostname: string;
  readonly port: number;
}

interface ProxyTarget {
  readonly url: URL;
  readonly host: string;
  readonly port: number;
}

const PUBLIC_WEB_CONNECT_TIMEOUT_MS = 3_000;
const PUBLIC_WEB_CONNECT_SETTLE_MS = 25;
const PUBLIC_WEB_MAX_ADDRESS_ATTEMPTS = 8;
// Keep all address attempts (including the explicitly authorized direct
// fallback) below the browser navigation wait, while still allowing one
// normal 3s connect timeout and a bounded address-family fallback window.
const PUBLIC_WEB_CONNECT_BUDGET_MS = 10_000;

type PublicWebTransportError = Error & {
  readonly code?: string;
  readonly retryAcrossAddresses?: boolean;
};

/**
 * A browser-only HTTP proxy that pins each outbound connection to the address
 * validated by the public-web policy. HTTPS remains end-to-end: CONNECT is
 * opened to the pinned address while the browser keeps the original hostname
 * for TLS SNI and certificate validation. If the user already has an HTTP(S)
 * proxy configured, this proxy tunnels through it with the pinned IP as the
 * CONNECT authority, preserving the existing egress route without handing DNS
 * resolution back to that upstream proxy.
 */
export class PublicWebProxy {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private readonly requestControllers = new Set<AbortController>();
  private readonly resolver: PublicWebAddressResolver | undefined;
  private readonly upstream: readonly UpstreamProxy[];
  private readonly noProxy: readonly string[];
  private readonly allowDirectFallback: boolean;
  private endpointUrl: string | undefined;
  private closed = false;

  private constructor(options: { readonly resolver?: PublicWebAddressResolver; readonly allowDirectFallback?: boolean } = {}) {
    this.resolver = options.resolver;
    this.upstream = configuredUpstreams();
    this.noProxy = configuredNoProxy();
    this.allowDirectFallback = options.allowDirectFallback === true;
    this.server = createServer((socket) => this.handleConnection(socket));
  }

  public static async start(options: { readonly resolver?: PublicWebAddressResolver; readonly allowDirectFallback?: boolean } = {}): Promise<PublicWebProxy> {
    const proxy = new PublicWebProxy({
      ...options,
      allowDirectFallback: options.allowDirectFallback ?? process.env.LIGHTSPEAKER_PUBLIC_WEB_DIRECT_FALLBACK === "1",
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { proxy.server.removeListener("listening", onListening); reject(error); };
      const onListening = () => { proxy.server.removeListener("error", onError); resolve(); };
      proxy.server.once("error", onError);
      proxy.server.once("listening", onListening);
      proxy.server.listen(0, "127.0.0.1");
    });
    const address = proxy.server.address();
    if (address === null || typeof address === "string") {
      await proxy.close();
      throw new Error("public web proxy did not expose a local endpoint");
    }
    proxy.endpointUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
    // The browser owns the useful lifetime; the proxy must not keep the Host
    // process alive if shutdown races a half-open CONNECT.
    proxy.server.unref();
    return proxy;
  }

  public get endpoint(): string {
    if (this.endpointUrl === undefined) throw new Error("public web proxy is not listening");
    return this.endpointUrl;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.requestControllers) controller.abort(new Error("public web proxy closed"));
    this.requestControllers.clear();
    for (const socket of this.sockets) socket.destroy();
    (this.server as Server & { readonly closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) { resolve(); return; }
      const timer = setTimeout(resolve, 2_000);
      this.server.close(() => { clearTimeout(timer); resolve(); });
    });
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    const controller = new AbortController();
    this.requestControllers.add(controller);
    socket.once("close", () => {
      controller.abort(new Error("browser public web connection closed"));
      this.requestControllers.delete(controller);
      this.sockets.delete(socket);
    });
    // Browser tabs can close a CONNECT while DNS, TLS, or navigation is still
    // settling. Consume that expected transport error so one abandoned tab
    // cannot crash the Host process or leave the navigation promise hanging.
    socket.on("error", () => socket.destroy());
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 1_048_576) { socket.destroy(); return; }
      const boundary = buffered.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      socket.removeListener("data", onData);
      const header = buffered.subarray(0, boundary + 4).toString("latin1");
      const remainder = buffered.subarray(boundary + 4);
      void this.dispatch(socket, header, remainder, controller.signal).catch(() => socket.destroy());
    };
    socket.on("data", onData);
  }

  private async dispatch(client: Socket, header: string, remainder: Buffer, signal: AbortSignal): Promise<void> {
    const lines = header.split("\r\n");
    const first = lines.shift() ?? "";
    const parts = first.split(" ");
    const method = parts[0] ?? "";
    const target = parts[1] ?? "";
    const version = parts[2] ?? "HTTP/1.1";
    if (!method || !target || !/^HTTP\/1\.[01]$/u.test(version)) return this.respondError(client, 400, "Bad Request");
    if (method.toUpperCase() === "CONNECT") return this.handleConnect(client, target, lines, remainder, signal);
    let parsed: URL;
    try { parsed = new URL(target); }
    catch { return this.respondError(client, 400, "Invalid proxy target"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return this.respondError(client, 403, "Blocked protocol");
    const proxyTarget = targetFromUrl(parsed);
    const resolved = await resolvePublicWebAddress(parsed.href, this.resolver, { allowSensitiveQuery: true, signal });
    const upstream = await this.openPinnedConnection(proxyTarget, resolved, client);
    if (client.destroyed || this.closed || signal.aborted) {
      upstream.destroy();
      return;
    }
    const request = rewriteHttpRequest(method, parsed, version, lines);
    upstream.write(request);
    if (remainder.length > 0) upstream.write(remainder);
    this.pipeTunnel(client, upstream);
  }

  private async handleConnect(client: Socket, authority: string, lines: readonly string[], remainder: Buffer, signal: AbortSignal): Promise<void> {
    const target = parseConnectTarget(authority);
    if (target === undefined) return this.respondError(client, 400, "Invalid CONNECT target");
    const resolved = await resolvePublicWebAddress(target.url.href, this.resolver, { allowSensitiveQuery: true, signal });
    const upstream = await this.openPinnedConnection(target, resolved, client);
    if (client.destroyed || this.closed || signal.aborted) {
      upstream.destroy();
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\nConnection: keep-alive\r\n\r\n");
    if (remainder.length > 0) upstream.write(remainder);
    this.pipeTunnel(client, upstream);
    void lines;
  }

  private async openPinnedConnection(target: ProxyTarget, resolved: PublicWebResolvedAddress, client: Socket): Promise<Socket> {
    const candidates = connectionCandidates(resolved);
    const upstream = this.selectUpstream(target.url);
    const deadline = Date.now() + PUBLIC_WEB_CONNECT_BUDGET_MS;
    if (upstream === undefined) return this.connectDirectCandidates(candidates, target.port, client, deadline);

    // A stalled loopback proxy must not consume every second across DNS
    // candidates. Reserve one attempt only when direct fallback is enabled.
    const upstreamDeadline = this.allowDirectFallback && isLoopbackProxy(upstream.hostname)
      ? deadline - PUBLIC_WEB_CONNECT_TIMEOUT_MS : deadline;
    // Try only transport failures while the browser is still waiting for its
    // local CONNECT response.  A proxy rejection, or a TLS error while
    // reaching the configured proxy, is an explicit policy/transport outcome
    // and must not be bypassed or retried as a different route.
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        assertConnectionCanContinue(client, upstreamDeadline, this.closed);
        return await this.connectThroughUpstream(upstream, target, candidate, client, upstreamDeadline);
      } catch (error) {
        lastError = error;
        if (!isRetryableAddressFailure(error) || Date.now() >= upstreamDeadline) break;
      }
    }

    // Direct access remains an explicit, pre-existing opt-in and is limited to
    // a loopback proxy transport failure.  It uses the same already-validated
    // address batch and never bypasses an explicit CONNECT rejection/TLS error.
    if (lastError !== undefined && canUsePublicWebDirectFallback(upstream.hostname, lastError, this.allowDirectFallback)) {
      return this.connectDirectCandidates(candidates, target.port, client, deadline);
    }
    throw lastError ?? proxyError("PUBLIC_WEB_CONNECT_FAILED", "public web connection failed");
  }

  private async connectDirectCandidates(candidates: readonly PublicWebAddress[], port: number, client: Socket, deadline: number): Promise<Socket> {
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        assertConnectionCanContinue(client, deadline, this.closed);
        return await this.connectDirect(candidate, port, client, deadline);
      } catch (error) {
        lastError = error;
        if (!isRetryableAddressFailure(error)) break;
      }
    }
    throw lastError ?? proxyError("PUBLIC_WEB_CONNECT_FAILED", "public web connection failed");
  }

  private connectDirect(candidate: PublicWebAddress, port: number, client: Socket, deadline: number): Promise<Socket> {
    return new Promise<Socket>((resolve, reject) => {
      const socket = netConnect({ host: candidate.address, port, family: candidate.family });
      let phase: "connecting" | "stabilizing" | "ready" | "failed" = "connecting";
      let settleTimer: NodeJS.Timeout | undefined;
      const onClientClose = () => fail(proxyError("PUBLIC_WEB_CLIENT_CLOSED", "browser connection closed before public web handoff"), false);
      const cleanupClientListener = () => client.removeListener("close", onClientClose);
      const fail = (error: unknown, retryAcrossAddresses = true) => {
        if (phase === "ready" || phase === "failed") return;
        phase = "failed";
        if (settleTimer !== undefined) clearTimeout(settleTimer);
        cleanupClientListener();
        socket.destroy();
        reject(tagTransportError(error, retryAcrossAddresses));
      };
      const onClose = () => {
        if (phase === "connecting" || phase === "stabilizing") fail(proxyError("PUBLIC_WEB_CONNECT_CLOSED", "public web connection closed before handoff"));
      };
      client.once("close", onClientClose);
      const timeoutMs = Math.max(1, Math.min(PUBLIC_WEB_CONNECT_TIMEOUT_MS, deadline - Date.now()));
      socket.setTimeout(timeoutMs, () => fail(proxyError("PUBLIC_WEB_CONNECT_TIMEOUT", "public web connection timed out before handoff")));
      socket.once("error", fail);
      socket.once("close", onClose);
      socket.once("connect", () => {
        if (phase !== "connecting") return;
        phase = "stabilizing";
        socket.setTimeout(0);
        settleTimer = setTimeout(() => {
          if (phase !== "stabilizing" || socket.destroyed) {
            fail(proxyError("PUBLIC_WEB_CONNECT_CLOSED", "public web connection closed before handoff"));
            return;
          }
          if (Date.now() >= deadline) {
            fail(proxyError("PUBLIC_WEB_CONNECT_BUDGET", "public web connection budget expired before handoff"));
            return;
          }
          phase = "ready";
          cleanupClientListener();
          socket.removeListener("error", fail);
          socket.removeListener("close", onClose);
          socket.on("error", () => socket.destroy());
          resolve(socket);
        }, PUBLIC_WEB_CONNECT_SETTLE_MS);
      });
    });
  }

  private connectThroughUpstream(upstream: UpstreamProxy, target: ProxyTarget, candidate: PublicWebAddress, client: Socket, deadline: number): Promise<Socket> {
    return new Promise<Socket>((resolve, reject) => {
      const connectAuthority = candidate.family === 6 ? `[${candidate.address}]:${target.port}` : `${candidate.address}:${target.port}`;
      const socket = upstream.protocol === "https:"
        ? tlsConnect({ host: upstream.hostname, port: upstream.port, servername: upstream.hostname, rejectUnauthorized: true })
        : netConnect({ host: upstream.hostname, port: upstream.port });
      let phase: "connecting" | "awaiting-response" | "stabilizing" | "ready" | "failed" = "connecting";
      let settleTimer: NodeJS.Timeout | undefined;
      let responseBuffer = Buffer.alloc(0);
      const onClientClose = () => fail(proxyError("PUBLIC_WEB_CLIENT_CLOSED", "browser connection closed before public web handoff"));
      const cleanupClientListener = () => client.removeListener("close", onClientClose);
      const fail = (error: unknown, retryAcrossAddresses = false) => {
        if (phase === "ready" || phase === "failed") return;
        phase = "failed";
        if (settleTimer !== undefined) clearTimeout(settleTimer);
        cleanupClientListener();
        socket.destroy();
        reject(tagTransportError(error, retryAcrossAddresses));
      };
      const onResponse = (chunk: Buffer) => {
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        if (responseBuffer.length > 1_048_576) {
          fail(proxyError("UPSTREAM_PROXY_RESPONSE_TOO_LARGE", "configured upstream proxy response was too large"));
          return;
        }
        const boundary = responseBuffer.indexOf("\r\n\r\n");
        if (boundary < 0) return;
        phase = "stabilizing";
        socket.removeListener("data", onResponse);
        const header = responseBuffer.subarray(0, boundary + 4).toString("latin1");
        const status = Number(/^HTTP\/\d\.\d\s+(\d{3})/u.exec(header)?.[1] ?? 0);
        if (status < 200 || status >= 300) {
          fail(proxyError("UPSTREAM_PROXY_REJECTED", "configured upstream proxy refused CONNECT"));
          return;
        }
        const head = responseBuffer.subarray(boundary + 4);
        if (head.length > 0) socket.unshift(head);
        socket.setTimeout(0);
        // A few local CONNECT proxies send 200 and then close when the first
        // tunnel is unusable.  Keep the browser's CONNECT response pending
        // for one short transport-settle window so that this is an address
        // failure we can retry, rather than a browser-visible half tunnel.
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          fail(proxyError("PUBLIC_WEB_CONNECT_BUDGET", "public web connection budget expired before handoff"));
          return;
        }
        settleTimer = setTimeout(() => {
          if (phase !== "stabilizing" || socket.destroyed) {
            fail(proxyError("UPSTREAM_PROXY_TUNNEL_CLOSED", "configured upstream proxy closed the tunnel before handoff"), true);
            return;
          }
          if (Date.now() >= deadline) {
            fail(proxyError("PUBLIC_WEB_CONNECT_BUDGET", "public web connection budget expired before handoff"));
            return;
          }
          phase = "ready";
          cleanupClientListener();
          socket.removeListener("error", onError);
          socket.removeListener("close", onClose);
          socket.on("error", () => socket.destroy());
          resolve(socket);
        }, Math.min(PUBLIC_WEB_CONNECT_SETTLE_MS, remaining));
      };
      const onError = (error: Error) => fail(error, phase === "awaiting-response" || phase === "stabilizing");
      const onClose = () => {
        if (phase === "stabilizing") fail(proxyError("UPSTREAM_PROXY_TUNNEL_CLOSED", "configured upstream proxy closed the tunnel before handoff"), true);
        else if (phase === "awaiting-response") fail(proxyError("UPSTREAM_PROXY_CONNECT_CLOSED", "configured upstream proxy connection closed before CONNECT completed"), true);
        else if (phase === "connecting") fail(proxyError("UPSTREAM_PROXY_CONNECT_CLOSED", "configured upstream proxy connection closed before CONNECT completed"));
      };
      client.once("close", onClientClose);
      const timeoutMs = Math.max(1, Math.min(PUBLIC_WEB_CONNECT_TIMEOUT_MS, deadline - Date.now()));
      socket.setTimeout(timeoutMs, () => fail(proxyError("UPSTREAM_PROXY_CONNECT_TIMEOUT", "configured upstream proxy CONNECT timed out"), true));
      socket.once("error", onError);
      socket.once("close", onClose);
      socket.once(upstream.protocol === "https:" ? "secureConnect" : "connect", () => {
        if (phase !== "connecting") return;
        phase = "awaiting-response";
        socket.on("data", onResponse);
        const upstreamHost = target.host.includes(":") ? target.host : `${target.host}:${target.port}`;
        try {
          socket.write(`CONNECT ${connectAuthority} HTTP/1.1\r\nHost: ${upstreamHost}\r\nConnection: keep-alive\r\n\r\n`);
        } catch (error) {
          fail(error, true);
        }
      });
    });
  }

  private pipeTunnel(client: Socket, upstream: Socket): void {
    const closeUpstream = () => { if (!upstream.destroyed) upstream.destroy(); };
    const closeClient = () => { if (!client.destroyed) client.destroy(); };
    client.once("close", closeUpstream);
    upstream.once("close", closeClient);
    client.pipe(upstream);
    upstream.pipe(client);
  }

  private selectUpstream(url: URL): UpstreamProxy | undefined {
    const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    if (this.noProxy.some((entry) => matchesNoProxy(entry, host, url.port || (url.protocol === "https:" ? "443" : "80")))) return undefined;
    return this.upstream.find((candidate) => candidate.protocol === url.protocol) ?? this.upstream[0];
  }

  private respondError(socket: Socket, status: number, reason: string): void {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function proxyError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}

function tagTransportError(error: unknown, retryAcrossAddresses: boolean): PublicWebTransportError {
  const result = error instanceof Error ? error as PublicWebTransportError : proxyError("PUBLIC_WEB_CONNECT_FAILED", String(error));
  Object.defineProperty(result, "retryAcrossAddresses", { configurable: true, value: retryAcrossAddresses });
  return result;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? (error as { readonly code?: unknown }).code : undefined;
}

function isRetryableAddressFailure(error: unknown): boolean {
  const tagged = error && typeof error === "object" && "retryAcrossAddresses" in error
    ? (error as { readonly retryAcrossAddresses?: unknown }).retryAcrossAddresses
    : undefined;
  if (tagged !== undefined) return tagged === true;
  const code = errorCode(error);
  return typeof code === "string" && ["ECONNREFUSED", "ECONNRESET", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "ECONNABORTED"].includes(code);
}

function assertConnectionCanContinue(client: Socket, deadline: number, proxyClosed: boolean): void {
  if (proxyClosed || client.destroyed) throw proxyError("PUBLIC_WEB_CLIENT_CLOSED", "browser connection closed before public web handoff");
  if (Date.now() >= deadline) throw proxyError("PUBLIC_WEB_CONNECT_BUDGET", "public web connection budget expired before handoff");
}

function connectionCandidates(resolved: PublicWebResolvedAddress): readonly PublicWebAddress[] {
  const addresses = resolved.addresses?.length > 0 ? resolved.addresses : [{ address: resolved.address, family: resolved.family }];
  const ipv4 = addresses.filter((candidate) => candidate.family === 4);
  const ipv6 = addresses.filter((candidate) => candidate.family === 6);
  const interleaved: PublicWebAddress[] = [];
  for (let index = 0; interleaved.length < PUBLIC_WEB_MAX_ADDRESS_ATTEMPTS && (index < ipv4.length || index < ipv6.length); index += 1) {
    if (index < ipv4.length) interleaved.push(ipv4[index]!);
    if (index < ipv6.length && interleaved.length < PUBLIC_WEB_MAX_ADDRESS_ATTEMPTS) interleaved.push(ipv6[index]!);
  }
  return interleaved;
}

function isLoopbackProxy(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  return /^127\.(?:\d{1,3}\.){2}\d{1,3}$/u.test(host);
}

function isLocalProxyTransportFailure(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? (error as { readonly code?: unknown }).code : undefined;
  return code === "UPSTREAM_PROXY_CONNECT_TIMEOUT"
    || code === "UPSTREAM_PROXY_CONNECT_CLOSED"
    || code === "UPSTREAM_PROXY_TUNNEL_CLOSED"
    || code === "ECONNREFUSED"
    || code === "ECONNRESET"
    || code === "EPIPE"
    || code === "ETIMEDOUT"
    || code === "EHOSTUNREACH"
    || code === "ENETUNREACH";
}

/** Pure policy seam for the explicit local direct-fallback opt-in. */
export function canUsePublicWebDirectFallback(hostname: string, error: unknown, enabled: boolean): boolean {
  return enabled && isLoopbackProxy(hostname) && isLocalProxyTransportFailure(error);
}

function targetFromUrl(url: URL): ProxyTarget {
  const port = url.port === "" ? url.protocol === "https:" ? 443 : 80 : Number(url.port);
  return { url, host: url.host, port };
}

function parseConnectTarget(authority: string): ProxyTarget | undefined {
  try {
    const value = authority.startsWith("[") ? `https://${authority}` : `https://${authority}`;
    const url = new URL(value);
    if (url.username || url.password || url.hostname === "" || url.pathname !== "/") return undefined;
    const target = targetFromUrl(url);
    return Number.isInteger(target.port) && target.port > 0 && target.port <= 65_535 ? target : undefined;
  } catch { return undefined; }
}

function rewriteHttpRequest(method: string, url: URL, version: string, rawHeaders: readonly string[]): Buffer {
  const headers = rawHeaders.filter((line) => line.length > 0 && !/^(?:proxy-connection|connection|host):/iu.test(line));
  headers.push(`Host: ${url.host}`, "Connection: close");
  const body = `${method} ${url.pathname || "/"}${url.search} ${version}\r\n${headers.join("\r\n")}\r\n\r\n`;
  return Buffer.from(body, "latin1");
}

function configuredUpstreams(): readonly UpstreamProxy[] {
  const values = [process.env.HTTPS_PROXY, process.env.https_proxy, process.env.HTTP_PROXY, process.env.http_proxy, process.env.ALL_PROXY, process.env.all_proxy];
  const result: UpstreamProxy[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.trim() === "") continue;
    try {
      const parsed = new URL(value);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") continue;
      result.push({ protocol: parsed.protocol, hostname: parsed.hostname.replace(/^\[|\]$/gu, ""), port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)) });
    } catch { /* ignore malformed optional proxy settings; never fall back to unsafe URL input */ }
  }
  return result;
}

function configuredNoProxy(): readonly string[] {
  return [process.env.NO_PROXY, process.env.no_proxy]
    .filter((value): value is string => typeof value === "string")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function matchesNoProxy(entry: string, host: string, port: string): boolean {
  if (entry === "*") return true;
  const normalized = entry.replace(/^\[|\]$/gu, "");
  const [entryHost, entryPort] = normalized.split(":");
  if (entryPort !== undefined && entryPort !== port) return false;
  return entryHost === host || entryHost.startsWith(".") && host.endsWith(entryHost) || host.endsWith(`.${entryHost}`);
}
