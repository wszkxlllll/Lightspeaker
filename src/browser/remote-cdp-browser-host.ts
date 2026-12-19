import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CdpClient, listDevToolsPages, type CdpOptions } from "./cdp.js";
import { BrowserPage, type BrowserPageOptions } from "./page.js";
import type { BrowserSession } from "./session.js";
import type { BrowserObservation } from "./types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const BROWSER_ENDPOINT_PATH = /^\/devtools\/browser\/[A-Za-z0-9._-]+$/u;

function errorWithCode(code: string, message: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeOrigins(origins: readonly string[] | undefined): readonly string[] {
  const unique = new Set<string>();
  for (const value of origins ?? []) {
    let parsed: URL;
    try { parsed = new URL(value); }
    catch { throw errorWithCode("INVALID_APPROVED_ORIGIN", `approved browser origin is invalid: ${value}`); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== "/" && parsed.pathname !== "" || parsed.search || parsed.hash) {
      throw errorWithCode("INVALID_APPROVED_ORIGIN", `approved browser origin must be an origin URL: ${value}`);
    }
    unique.add(parsed.origin);
  }
  return [...unique];
}

function assertInitialUrl(url: string, origins: readonly string[]): void {
  let parsed: URL;
  try { parsed = new URL(url); }
  catch { throw errorWithCode("INVALID_BROWSER_URL", `browser URL is invalid: ${url}`); }
  if (parsed.href === "about:blank") return;
  if (!["http:", "https:"].includes(parsed.protocol) || !origins.includes(parsed.origin)) {
    throw errorWithCode("BROWSER_SOURCE_NOT_AUTHORIZED", `initial page origin is not approved: ${parsed.origin}`);
  }
}

interface ParsedRemoteCdpEndpoint {
  readonly url: string;
  readonly port: number;
}

/**
 * A remote endpoint is intentionally accepted only through a loopback tunnel.
 * The caller must provide the browser-level websocket URL; this adapter never
 * discovers a browser, reads a system-wide debug port, or scans existing
 * targets to choose one.
 */
export function parseRemoteCdpEndpoint(value: string): ParsedRemoteCdpEndpoint {
  let parsed: URL;
  try { parsed = new URL(value.trim()); }
  catch { throw errorWithCode("INVALID_REMOTE_CDP_ENDPOINT", "remote CDP endpoint is not a valid URL"); }
  if (parsed.protocol !== "ws:" || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password || parsed.search || parsed.hash || !BROWSER_ENDPOINT_PATH.test(parsed.pathname)) {
    throw errorWithCode("INVALID_REMOTE_CDP_ENDPOINT", "remote CDP endpoint must be a loopback browser websocket URL without credentials or query parameters");
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw errorWithCode("INVALID_REMOTE_CDP_ENDPOINT", "remote CDP endpoint must include a valid local port");
  return { url: parsed.href, port };
}

/** The narrow CDP surface used by the remote lifecycle. */
export interface RemoteCdpConnection {
  command(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  close(): void;
}

export type RemoteCdpConnector = (url: string, signal?: AbortSignal, options?: CdpOptions) => Promise<RemoteCdpConnection>;
export type RemoteCdpPageLister = (port: number, signal?: AbortSignal) => Promise<readonly Record<string, unknown>[]>;
export type RemoteCdpPageFactory = (options: BrowserPageOptions) => BrowserPage;

/** Injectable only for offline lifecycle tests; production uses CdpClient. */
export interface RemoteCdpBrowserHostDependencies {
  readonly connectBrowser?: RemoteCdpConnector;
  readonly connectPage?: RemoteCdpConnector;
  readonly listPages?: RemoteCdpPageLister;
  readonly createPage?: RemoteCdpPageFactory;
}

export interface RemoteCdpBrowserHostOptions {
  /** Explicit browser-level websocket supplied by a trusted local tunnel. */
  readonly endpoint: string;
  readonly url?: string;
  readonly approvedOrigins?: readonly string[];
  readonly visible?: boolean;
  readonly commandTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly environmentId?: string;
  readonly allowSensitiveFields?: boolean;
}

export interface RemoteCdpBrowserStatus {
  readonly environmentId: string;
  readonly pageId: string;
  readonly pageUrl: string;
  readonly browserContextId: string;
  readonly targetId: string;
  readonly visible: false;
  /** Stable, non-secret provenance for health/status reporting. */
  readonly source: "explicit-loopback-cdp-tunnel";
}

export interface RemoteCdpShutdownPlan {
  readonly browserCdp?: RemoteCdpConnection;
  /** Only IDs returned by this host's create commands may be supplied. */
  readonly targetId?: string;
  readonly browserContextId?: string;
  readonly targetOwned: boolean;
  readonly contextOwned: boolean;
}

/**
 * Close only the target and incognito context created by this host.  In
 * particular this function never sends Browser.close, because the browser
 * behind a trusted tunnel may be shared by another process.
 */
export async function closeRemoteCdpResources(plan: RemoteCdpShutdownPlan): Promise<void> {
  const browserCdp = plan.browserCdp;
  if (browserCdp === undefined) return;
  if (plan.targetOwned && plan.targetId !== undefined) {
    await browserCdp.command("Target.closeTarget", { targetId: plan.targetId }).catch(() => undefined);
  }
  if (plan.contextOwned && plan.browserContextId !== undefined) {
    await browserCdp.command("Target.disposeBrowserContext", { browserContextId: plan.browserContextId }).catch(() => undefined);
  }
  try { browserCdp.close(); } catch { /* already closed */ }
}

export class RemoteCdpBrowserSession implements BrowserSession {
  private closed = false;

  public constructor(private readonly host: RemoteCdpBrowserHost, public readonly page: BrowserPage) {}

  public get environmentId(): string { return this.host.environmentId; }
  public get pageId(): string { return this.page.pageId; }
  public get visible(): boolean { return false; }
  public async status(): Promise<RemoteCdpBrowserStatus> { return this.host.status(); }
  public async navigate(url: string, signal?: AbortSignal): Promise<BrowserObservation> { return this.page.navigate(url, signal); }
  public async observe(signal?: AbortSignal): Promise<BrowserObservation> { return this.page.observe(signal); }
  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.host.close();
  }
}

/**
 * Adapter for an already-provisioned Chromium/CDP browser reached through a
 * trusted local tunnel.  It creates one incognito BrowserContext and one page
 * target per session, and never takes ownership of the outer browser process.
 */
export class RemoteCdpBrowserHost {
  public readonly environmentId: string;
  public readonly visible = false;

  private readonly options: RemoteCdpBrowserHostOptions;
  private readonly endpoint: ParsedRemoteCdpEndpoint;
  private readonly dependencies: Required<RemoteCdpBrowserHostDependencies>;
  private browserCdp: RemoteCdpConnection | undefined;
  private pageCdp: RemoteCdpConnection | undefined;
  private page: BrowserPage | undefined;
  private browserContextId: string | undefined;
  private targetId: string | undefined;
  private contextOwned = false;
  private targetOwned = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  private constructor(options: RemoteCdpBrowserHostOptions, endpoint: ParsedRemoteCdpEndpoint, dependencies: RemoteCdpBrowserHostDependencies) {
    this.options = options;
    this.endpoint = endpoint;
    this.dependencies = {
      connectBrowser: dependencies.connectBrowser ?? ((url, signal, connectOptions) => CdpClient.connect(url, signal, connectOptions)),
      connectPage: dependencies.connectPage ?? ((url, signal, connectOptions) => CdpClient.connect(url, signal, connectOptions)),
      listPages: dependencies.listPages ?? ((port, signal) => listDevToolsPages(port, signal)),
      createPage: dependencies.createPage ?? ((pageOptions) => new BrowserPage(pageOptions)),
    };
    this.environmentId = options.environmentId ?? `remote-cdp-${randomUUID()}`;
  }

  public static async start(options: RemoteCdpBrowserHostOptions, signal?: AbortSignal, dependencies: RemoteCdpBrowserHostDependencies = {}): Promise<RemoteCdpBrowserSession> {
    const endpoint = parseRemoteCdpEndpoint(options.endpoint);
    if (options.visible === true) throw errorWithCode("REMOTE_CDP_VISIBLE_UNSUPPORTED", "remote CDP sessions are headless-only and cannot drive a real desktop window");
    const approvedOrigins = normalizeOrigins(options.approvedOrigins);
    const url = options.url ?? "about:blank";
    assertInitialUrl(url, approvedOrigins);
    signal?.throwIfAborted();
    const host = new RemoteCdpBrowserHost({ ...options, endpoint: endpoint.url, approvedOrigins, url, visible: false }, endpoint, dependencies);
    try {
      await host.start(signal);
      if (host.page === undefined) throw new Error("remote CDP page was not created");
      return new RemoteCdpBrowserSession(host, host.page);
    } catch (error) {
      await host.close().catch(() => undefined);
      throw error;
    }
  }

  public async status(): Promise<RemoteCdpBrowserStatus> {
    if (this.page === undefined || this.browserContextId === undefined || this.targetId === undefined) throw new Error("remote CDP host is not started");
    const observation = await this.page.observe();
    return {
      environmentId: this.environmentId,
      pageId: this.page.pageId,
      pageUrl: observation.url,
      browserContextId: this.browserContextId,
      targetId: this.targetId,
      visible: false,
      source: "explicit-loopback-cdp-tunnel",
    };
  }

  public async close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closed = true;
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async start(signal?: AbortSignal): Promise<void> {
    const timeoutMs = this.options.commandTimeoutMs ?? 10_000;
    this.browserCdp = await this.dependencies.connectBrowser(this.endpoint.url, signal, { timeoutMs });
    const context = await this.browserCdp.command("Target.createBrowserContext", { disposeOnDetach: true }, signal);
    const contextId = typeof context.browserContextId === "string" && context.browserContextId.length > 0 ? context.browserContextId : undefined;
    if (contextId === undefined) throw errorWithCode("REMOTE_CDP_CONTEXT_MISSING", "remote CDP did not return the dedicated browser context id");
    this.browserContextId = contextId;
    this.contextOwned = true;
    signal?.throwIfAborted();
    const target = await this.browserCdp.command("Target.createTarget", { url: this.options.url ?? "about:blank", browserContextId: contextId }, signal);
    const targetId = typeof target.targetId === "string" && target.targetId.length > 0 ? target.targetId : undefined;
    if (targetId === undefined) throw errorWithCode("REMOTE_CDP_TARGET_MISSING", "remote CDP did not return the dedicated target id");
    this.targetId = targetId;
    this.targetOwned = true;
    await this.openTarget(targetId, contextId, signal);
  }

  private async openTarget(targetId: string, contextId: string, signal?: AbortSignal): Promise<void> {
    if (this.browserCdp === undefined) throw new Error("remote CDP browser connection is unavailable");
    const infoResult = await this.browserCdp.command("Target.getTargetInfo", { targetId }, signal);
    const targetInfo = isRecord(infoResult.targetInfo) ? infoResult.targetInfo : undefined;
    if (targetInfo === undefined || targetInfo.type !== "page" || targetInfo.browserContextId !== contextId) {
      throw errorWithCode("REMOTE_CDP_TARGET_NOT_OWNED", "created remote CDP target is not a page in this session's context");
    }
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? 15_000);
    let pageTarget: Record<string, unknown> | undefined;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      const pages = await this.dependencies.listPages(this.endpoint.port, signal);
      pageTarget = pages.find((item) => item.id === targetId && item.type === "page");
      if (pageTarget !== undefined) break;
      await delay(50, undefined, { signal });
    }
    const pageWebSocket = typeof pageTarget?.webSocketDebuggerUrl === "string" ? pageTarget.webSocketDebuggerUrl : undefined;
    if (pageWebSocket === undefined) throw errorWithCode("REMOTE_CDP_PAGE_ENDPOINT_MISSING", "created remote CDP target did not expose a page websocket");
    // A remote endpoint must remain reachable through the same loopback tunnel;
    // a browser response cannot redirect this adapter to an arbitrary host.
    const pageEndpoint = parseRemotePageWebSocket(pageWebSocket, this.endpoint.port);
    this.pageCdp = await this.dependencies.connectPage(pageEndpoint, signal, { timeoutMs: this.options.commandTimeoutMs ?? 10_000 });
    const pageOptions: BrowserPageOptions = {
      environmentId: this.environmentId,
      pageId: targetId,
      approvedOrigins: this.options.approvedOrigins ?? [],
      cdp: this.pageCdp as CdpClient,
      initialUrl: this.options.url ?? "about:blank",
      allowSensitiveFields: this.options.allowSensitiveFields === true,
    };
    this.page = this.dependencies.createPage(pageOptions);
    await this.page.initialize(signal);
    if (this.options.url !== undefined && this.options.url !== "about:blank") {
      const current = await this.page.observe(signal);
      if (current.url === "about:blank") await this.page.navigate({ mode: "open", url: this.options.url, source: "startup" }, signal);
    }
    await this.page.waitForReady(signal, this.page.generation);
  }

  private async closeInternal(): Promise<void> {
    const page = this.page;
    this.page = undefined;
    try { page?.close(); } catch { /* continue to close the owned target/context */ }
    const pageCdp = this.pageCdp;
    this.pageCdp = undefined;
    if (pageCdp !== undefined) {
      try { pageCdp.close(); } catch { /* already closed by BrowserPage */ }
    }
    const browserCdp = this.browserCdp;
    this.browserCdp = undefined;
    await closeRemoteCdpResources({
      browserCdp,
      targetId: this.targetId,
      browserContextId: this.browserContextId,
      targetOwned: this.targetOwned,
      contextOwned: this.contextOwned,
    });
    this.targetId = undefined;
    this.browserContextId = undefined;
    this.targetOwned = false;
    this.contextOwned = false;
  }
}

function parseRemotePageWebSocket(value: string, expectedPort: number): string {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw errorWithCode("REMOTE_CDP_PAGE_ENDPOINT_INVALID", "remote CDP page websocket is invalid"); }
  if (parsed.protocol !== "ws:" || !LOOPBACK_HOSTS.has(parsed.hostname) || parsed.username || parsed.password || parsed.search || parsed.hash || !/^\/devtools\/page\/[A-Za-z0-9._-]+$/u.test(parsed.pathname)) {
    throw errorWithCode("REMOTE_CDP_PAGE_ENDPOINT_INVALID", "remote CDP page websocket must remain on the loopback tunnel");
  }
  if (Number(parsed.port) !== expectedPort) throw errorWithCode("REMOTE_CDP_PAGE_ENDPOINT_INVALID", "remote CDP page websocket changed the trusted tunnel port");
  return parsed.href;
}
