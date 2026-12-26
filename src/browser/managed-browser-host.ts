import { access, constants, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CdpClient, assertLoopbackWebSocket, listDevToolsPages, readDevToolsActivePort, waitForDevToolsActivePort, type DevToolsEndpoint } from "./cdp.js";
import { BrowserPage } from "./page.js";
import { resolveAndAssertPublicWebUrl, type PublicWebAddressResolver } from "./navigation.js";
import { showOwnedManagedEdgeWindow, type NativeManagedWindowState } from "./native-managed-window.js";
import { PublicWebProxy } from "./public-web-proxy.js";
import type { BrowserSession, BrowserWindowHandoffResult } from "./session.js";
import type { BrowserObservation } from "./types.js";

export type BrowserKind = "edge" | "chromium";

export interface ManagedBrowserHostOptions {
  /** The first page opened by the isolated profile. Defaults to about:blank. */
  readonly url?: string;
  /** The origin allow-list is mandatory for every non-blank page unless publicWeb is explicitly enabled. */
  readonly approvedOrigins?: readonly string[];
  /** Visible windows are an explicit manual-user choice; tests default headless. */
  readonly visible?: boolean;
  readonly browser?: BrowserKind;
  readonly executablePath?: string;
  /** An explicitly isolated profile directory. It is never removed by default. */
  readonly profileRoot?: string;
  /** Only set this when the caller created the supplied profile for this host. */
  readonly cleanupProfile?: boolean;
  readonly startupTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly environmentId?: string;
  /** Explicitly opt in only for an isolated synthetic account/login flow. */
  readonly allowSensitiveFields?: boolean;
  /** Explicitly opt in to dynamic public HTTP(S) browsing; defaults off. */
  readonly publicWeb?: boolean;
  /** Injectable DNS resolver for offline startup tests. */
  readonly publicWebResolver?: PublicWebAddressResolver;
}

export interface ManagedBrowserStatus {
  readonly environmentId: string;
  readonly profileRoot: string;
  readonly endpoint: DevToolsEndpoint;
  readonly executablePath: string;
  readonly visible: boolean;
  readonly pageId: string;
  readonly pageUrl: string;
}

/** The small surface needed to close a browser without coupling tests to CDP. */
export interface ManagedBrowserControl {
  command(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  close(): void;
}

type WindowState = "normal" | "minimized" | "maximized" | "fullscreen" | "docked" | "unknown";

interface WindowHandoffState {
  readonly windowId: number;
  readonly previousState: WindowState;
  readonly previousBounds: Record<string, unknown>;
}

/** A serialized, windowId-bound handoff for one owned visible browser. */
export class ManagedBrowserWindowController {
  private state: WindowHandoffState | undefined;
  private serial: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly control: ManagedBrowserControl,
    private readonly targetId: string,
    private readonly ensureNativeVisible?: (signal?: AbortSignal) => Promise<NativeManagedWindowState | undefined>,
  ) {}

  public prepareForDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    return this.enqueue(() => this.minimize(signal));
  }

  public restoreAfterDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    return this.enqueue(() => this.restore(signal));
  }

  public async cancelForDesktopSwitch(): Promise<void> {
    await this.enqueue(async () => {
      this.state = undefined;
      return { action: "unchanged" as const, changed: false };
    });
  }

  private enqueue(operation: () => Promise<BrowserWindowHandoffResult>): Promise<BrowserWindowHandoffResult> {
    const next = this.serial.then(operation, operation);
    this.serial = next.then(() => undefined, () => undefined);
    return next;
  }

  private async windowInfo(signal?: AbortSignal): Promise<{ readonly windowId: number; readonly state: WindowState; readonly bounds: Record<string, unknown> } | undefined> {
    const result = await this.control.command("Browser.getWindowForTarget", { targetId: this.targetId }, signal);
    const bounds = result.bounds && typeof result.bounds === "object" && !Array.isArray(result.bounds) ? result.bounds as Record<string, unknown> : undefined;
    const windowId = typeof result.windowId === "number" && Number.isSafeInteger(result.windowId) ? result.windowId : undefined;
    const state = bounds?.windowState;
    if (windowId === undefined || bounds === undefined || !isWindowState(state)) return undefined;
    return { windowId, state, bounds };
  }

  private async minimize(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    try {
      const info = await this.windowInfo(signal);
      if (info === undefined) return { action: "unchanged", changed: false, reason: "managed window bounds were unavailable" };
      if (info.state === "unknown") return { action: "unchanged", changed: false, reason: "managed window state was unknown" };
      if (this.state !== undefined) return { action: "unchanged", changed: false, reason: "managed window handoff is already active" };
      if (info.state === "minimized") {
        // Remember a user-minimized managed window so the explicit CUA -> Edge
        // return can still restore and activate this exact owned target.
        this.state = { windowId: info.windowId, previousState: "minimized", previousBounds: info.bounds };
        return { action: "unchanged", changed: false, reason: "managed window was already minimized" };
      }
      await this.control.command("Browser.setWindowBounds", { windowId: info.windowId, bounds: { windowState: "minimized" } }, signal);
      this.state = { windowId: info.windowId, previousState: info.state, previousBounds: info.bounds };
      return { action: "minimized", changed: true };
    } catch (error) {
      return { action: "unchanged", changed: false, reason: `managed window minimize unavailable: ${safeError(error)}` };
    }
  }

  private async restore(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    const state = this.state;
    let changed = false;
    try {
      const info = await this.windowInfo(signal);
      if (info === undefined) {
        this.state = undefined;
        return { action: "unchanged", changed: false, activated: false, reason: "managed window no longer exists" };
      }
      if (state !== undefined && info.windowId !== state.windowId) {
        this.state = undefined;
        return { action: "unchanged", changed: false, activated: false, reason: "managed window moved to a different window" };
      }
      if (state !== undefined && info.state !== "minimized") {
        this.state = undefined;
        await this.control.command("Target.activateTarget", { targetId: this.targetId }, signal);
        return { action: "unchanged", changed: false, ...await this.nativeActivation(info.windowId, signal), reason: "managed window state changed outside Host" };
      }
      if (info.state === "minimized") {
        const previousState = state?.previousState === "normal" || state?.previousState === "maximized" || state?.previousState === "fullscreen" || state?.previousState === "docked"
          ? state.previousState
          : "normal";
        // Chromium accepts geometry together with a normal window state. For
        // maximized/fullscreen/docked, restore only the state to avoid stale
        // geometry being rejected or disturbing the saved placement.
        const bounds: Record<string, unknown> = { windowState: previousState };
        if (previousState === "normal") {
          for (const key of ["left", "top", "width", "height"] as const) {
            if (state !== undefined && typeof state.previousBounds[key] === "number") bounds[key] = state.previousBounds[key];
          }
        }
        await this.control.command("Browser.setWindowBounds", { windowId: info.windowId, bounds }, signal);
        changed = true;
      }
      await this.control.command("Target.activateTarget", { targetId: this.targetId }, signal);
      const native = await this.nativeActivation(info.windowId, signal);
      this.state = undefined;
      return { action: changed ? "restored" : "unchanged", changed, ...native };
    } catch (error) {
      // Once bounds restoration succeeded, keep no stale handoff marker: the
      // next explicit return can retry activation against the same target
      // without replaying the window-state change.
      if (changed) this.state = undefined;
      return { action: changed ? "restored" : "unchanged", changed, activated: false, reason: `managed window restore unavailable: ${safeError(error)}` };
    }
  }

  private async nativeActivation(windowId: number, signal?: AbortSignal): Promise<Pick<BrowserWindowHandoffResult, "activated" | "visible" | "foreground" | "reason">> {
    if (this.ensureNativeVisible === undefined) return { activated: true };
    const state = await this.ensureNativeVisible(signal);
    if (!state?.found) {
      // If Windows process metadata isn't available, the owned target can
      // still confirm its own non-minimized bounds. This does not imply focus.
      const live = await this.windowInfo(signal);
      if (live?.windowId === windowId && ["normal", "maximized", "fullscreen"].includes(live.state)) {
        return { activated: false, visible: true, reason: "managed Edge window restored by CDP; native focus unverified" };
      }
      return { activated: false, reason: "managed Edge native window state could not be verified" };
    }
    const visible = state.found && state.visible && !state.minimized;
    const foreground = visible && state.foreground;
    if (!visible) return { activated: false, visible: false, foreground: false, reason: "managed Edge window is not visible" };
    if (!foreground) return { activated: false, visible: true, foreground: false, reason: "managed Edge window is visible but not foreground" };
    return { activated: true, visible: true, foreground: true };
  }
}

/** The process surface needed by the lifecycle cleanup. */
export interface ManagedBrowserChild {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: "exit", listener: () => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface ManagedBrowserShutdownPlan {
  /** The endpoint discovered after this host launched its browser. */
  readonly endpoint?: DevToolsEndpoint;
  /** The exact profile used by this launch; only its matching endpoint file may be removed. */
  readonly profileRoot?: string;
  /** True only after the profile-local endpoint has been re-read and matched. */
  readonly endpointOwned: boolean;
  readonly browserCdp?: ManagedBrowserControl;
  readonly child?: ManagedBrowserChild;
  /** Required ownership re-check before sending Browser.close. */
  readonly endpointStillOwned?: () => Promise<boolean>;
  /** Connect only to the already-owned endpoint; never discover a new one here. */
  readonly connectOwnedEndpoint?: (endpoint: DevToolsEndpoint) => Promise<ManagedBrowserControl>;
  readonly childGraceMs?: number;
  readonly childKillGraceMs?: number;
}

export type OwnedProfilePresence = "present" | "missing" | "unknown";

interface ProfileIdentity {
  readonly dev: number;
  readonly ino: number;
}

export interface OwnedProfileCleanupPlan {
  readonly profileRoot: string;
  /** Must reject symlinks/non-directories and distinguish inspection failure. */
  readonly inspect: () => Promise<OwnedProfilePresence>;
  /** Proves that the current directory is still the profile created by Host. */
  readonly verifyOwnership: () => Promise<boolean>;
  readonly remove: () => Promise<void>;
  readonly wait?: (milliseconds: number) => Promise<void>;
  readonly attempts?: number;
  readonly retryDelayMs?: number;
}

function errorWithCode(code: string, message: string): Error & { readonly code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isWindowState(value: unknown): value is WindowState {
  return value === "normal" || value === "minimized" || value === "maximized" || value === "fullscreen" || value === "docked" || value === "unknown";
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
  if (!["http:", "https:"].includes(parsed.protocol) || !origins.includes(parsed.origin)) throw errorWithCode("BROWSER_SOURCE_NOT_AUTHORIZED", `initial page origin is not approved: ${parsed.origin}`);
}

async function isFile(path: string): Promise<boolean> {
  try { await access(path, constants.F_OK); return true; }
  catch { return false; }
}

async function resolveExecutable(kind: BrowserKind, requested?: string): Promise<string> {
  if (requested !== undefined) {
    if (!(await isFile(requested))) throw errorWithCode("BROWSER_EXECUTABLE_MISSING", `browser executable does not exist: ${requested}`);
    return requested;
  }
  const programFiles = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter((value): value is string => typeof value === "string" && value.length > 0);
  const candidates = kind === "edge"
    ? programFiles.flatMap((root) => [join(root, "Microsoft", "Edge", "Application", "msedge.exe"), join(root, "Microsoft", "Edge", "Application", "msedge_proxy.exe")])
    : programFiles.flatMap((root) => [join(root, "Chromium", "Application", "chrome.exe"), join(root, "Google", "Chrome", "Application", "chrome.exe")]);
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  throw errorWithCode("BROWSER_EXECUTABLE_MISSING", `no ${kind} executable was found; pass executablePath explicitly`);
}

function profilePathSafe(path: string): string {
  const resolved = resolve(path);
  const root = parse(resolved).root;
  if (resolved === root || resolved.length <= root.length + 3) throw errorWithCode("UNSAFE_PROFILE_PATH", "browser profile path is too broad");
  return resolved;
}

function buildLaunchArgs(profileRoot: string, visible: boolean, url: string, publicWebProxyEndpoint?: string): readonly string[] {
  return [
    ...(visible ? [] : ["--headless=new"]),
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileRoot}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-gpu",
    ...(publicWebProxyEndpoint === undefined ? [] : ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", `--proxy-server=${publicWebProxyEndpoint}`]),
    "--disable-features=Translate,MediaRouter",
    "--window-size=1280,900",
    url,
  ];
}

/** Exposed for startup self-checks; it does not start a process. */
export function buildIsolatedBrowserLaunchArgs(profileRoot: string, visible = false, url = "about:blank", publicWebProxyEndpoint?: string): readonly string[] {
  return buildLaunchArgs(profileRoot, visible, url, publicWebProxyEndpoint);
}

export function sameDevToolsEndpoint(left: DevToolsEndpoint | undefined, right: DevToolsEndpoint | undefined): boolean {
  return left !== undefined && right !== undefined
    && left.port === right.port
    && left.browserPath === right.browserPath
    && left.browserWebSocketUrl === right.browserWebSocketUrl;
}

async function waitForExit(child: ManagedBrowserChild, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise<void>((resolve) => child.once("exit", () => resolve())),
    delay(timeoutMs),
  ]);
}

/**
 * Close resources belonging to one managed browser launch.
 *
 * The endpoint ownership check is deliberately required before Browser.close:
 * an old DevToolsActivePort or a changed profile must never become a reason to
 * close a user's browser.  A launcher can hand off to Edge and exit before the
 * first CDP connection is assigned, so this also retries a connection to the
 * already-proven endpoint before falling back to the child handle.
 */
export async function closeManagedBrowserResources(plan: ManagedBrowserShutdownPlan): Promise<void> {
  const endpointIsOwned = plan.endpointOwned && plan.endpoint !== undefined && plan.endpointStillOwned !== undefined
    ? await plan.endpointStillOwned().catch(() => false)
    : false;
  let shutdownRequested = false;
  let connection = plan.browserCdp;
  if (connection !== undefined) {
    const stillOwned = endpointIsOwned && plan.endpointStillOwned !== undefined
      ? await plan.endpointStillOwned().catch(() => false)
      : false;
    if (stillOwned) {
      try {
        await connection.command("Browser.close");
        shutdownRequested = true;
      } catch { /* retry the owned endpoint below */ }
    }
    try { connection.close(); } catch { /* already closed */ }
    connection = undefined;
  }
  if (endpointIsOwned && !shutdownRequested && plan.endpoint !== undefined && plan.connectOwnedEndpoint !== undefined) {
    for (let attempt = 0; attempt < 3 && !shutdownRequested; attempt += 1) {
      if (attempt > 0) await delay(100);
      const stillOwned = await plan.endpointStillOwned?.().catch(() => false) ?? false;
      if (!stillOwned) break;
      let retryConnection: ManagedBrowserControl | undefined;
      try {
        retryConnection = await plan.connectOwnedEndpoint(plan.endpoint);
        await retryConnection.command("Browser.close");
        shutdownRequested = true;
      } catch { /* the browser may be between launcher handoff and CDP readiness */ }
      finally {
        try { retryConnection?.close(); } catch { /* already closed */ }
      }
    }
  }
  const child = plan.child;
  if (child !== undefined) {
    await waitForExit(child, plan.childGraceMs ?? 3_000);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch { /* the process already exited */ }
      await waitForExit(child, plan.childKillGraceMs ?? 1_000);
    }
  }
  await removeOwnedDevToolsActivePort(plan);
}

async function removeOwnedDevToolsActivePort(plan: ManagedBrowserShutdownPlan): Promise<void> {
  if (plan.profileRoot === undefined || plan.endpointOwned !== true || plan.endpoint === undefined) return;
  const endpoint = await readDevToolsActivePort(plan.profileRoot).catch(() => undefined);
  if (endpoint === undefined || !sameDevToolsEndpoint(endpoint, plan.endpoint)) return;
  const endpointState = await probeDevToolsEndpoint(endpoint);
  if (endpointState !== "refused") throw errorWithCode("BROWSER_PROFILE_CLEANUP_UNCERTAIN", `owned browser DevTools endpoint cleanup is ${endpointState}; kept profile marker`);
  // The endpoint was re-read after the owned child had exited. Remove only
  // this exact profile-local marker; never touch a replaced or unknown file.
  await rm(join(plan.profileRoot, "DevToolsActivePort"), { force: true }).catch(() => undefined);
}

async function probeDevToolsEndpoint(endpoint: DevToolsEndpoint): Promise<"responding" | "refused" | "unknown"> {
  try {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/json/version`, { signal: AbortSignal.timeout(500) });
    if (!response.ok) return "unknown";
    const value = await response.json() as { readonly webSocketDebuggerUrl?: unknown };
    return value.webSocketDebuggerUrl === endpoint.browserWebSocketUrl ? "responding" : "unknown";
  } catch (error) {
    const cause = error && typeof error === "object" && "cause" in error
      ? (error as { readonly cause?: { readonly code?: unknown } }).cause?.code
      : undefined;
    const code = cause ?? (error && typeof error === "object" && "code" in error ? (error as { readonly code?: unknown }).code : undefined);
    return code === "ECONNREFUSED" || code === "ECONNRESET" ? "refused" : "unknown";
  }
}

/**
 * Remove exactly one profile that this Host created, and report uncertainty.
 * A failed final retry is not a successful close: callers must see the error
 * and keep the path for later inspection rather than deleting a broader target.
 */
export async function removeOwnedBrowserProfile(plan: OwnedProfileCleanupPlan): Promise<void> {
  const attempts = Math.max(1, Math.floor(plan.attempts ?? 80));
  const wait = plan.wait ?? ((milliseconds: number) => delay(milliseconds));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let presence: OwnedProfilePresence;
    try { presence = await plan.inspect(); }
    catch (error) {
      lastError = error;
      presence = "unknown";
    }
    if (presence === "missing") return;
    if (presence !== "present") {
      throw errorWithCode("BROWSER_PROFILE_CLEANUP_UNCERTAIN", `cannot confirm the owned browser profile before cleanup: ${plan.profileRoot}${lastError === undefined ? "" : ` (${safeError(lastError)})`}`);
    }
    const owned = await plan.verifyOwnership().catch((error: unknown) => {
      lastError = error;
      return false;
    });
    if (!owned) throw errorWithCode("BROWSER_PROFILE_CLEANUP_UNCERTAIN", `browser profile ownership could not be confirmed: ${plan.profileRoot}`);
    try { await plan.remove(); }
    catch (error) { lastError = error; }

    let after: OwnedProfilePresence;
    try { after = await plan.inspect(); }
    catch (error) {
      lastError = error;
      after = "unknown";
    }
    if (after === "missing") return;
    if (after === "unknown") {
      throw errorWithCode("BROWSER_PROFILE_CLEANUP_UNCERTAIN", `cannot determine whether the owned browser profile remains: ${plan.profileRoot}${lastError === undefined ? "" : ` (${safeError(lastError)})`}`);
    }
    if (attempt + 1 < attempts) await wait(plan.retryDelayMs ?? 100);
  }
  throw errorWithCode("BROWSER_PROFILE_CLEANUP_FAILED", `owned browser profile remains after ${attempts} cleanup attempts: ${plan.profileRoot}${lastError === undefined ? "" : ` (${safeError(lastError)})`}`);
}

async function inspectOwnedProfileRoot(profileRoot: string): Promise<OwnedProfilePresence> {
  try {
    const stats = await lstat(profileRoot);
    if (!stats.isDirectory() || stats.isSymbolicLink()) return "unknown";
    return "present";
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { readonly code?: unknown }).code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "unknown";
  }
}

export class ManagedBrowserSession implements BrowserSession {
  private closed = false;

  public constructor(
    private readonly host: ManagedBrowserHost,
    public readonly page: BrowserPage,
  ) {}

  public get environmentId(): string { return this.host.environmentId; }
  public get pageId(): string { return this.page.pageId; }
  public get profileRoot(): string { return this.host.profileRoot; }
  public get visible(): boolean { return this.host.visible; }
  public get needsReconnect(): boolean { return this.closed || this.page.needsReconnect || this.host.disconnected; }
  public async navigate(url: string, signal?: AbortSignal): Promise<BrowserObservation> { return this.page.navigate(url, signal); }
  public async observe(signal?: AbortSignal): Promise<BrowserObservation> { return this.page.observe(signal); }
  public async prepareForDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> { return this.host.prepareForDesktopSwitch(signal); }
  public async restoreAfterDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> { return this.host.restoreAfterDesktopSwitch(signal); }
  public async cancelForDesktopSwitch(): Promise<void> { return this.host.cancelForDesktopSwitch(); }
  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.host.close();
  }
}

export class ManagedBrowserHost {
  public get disconnected(): boolean { return this.closed || this.browserCdp?.isClosed === true; }
  public readonly environmentId: string;
  public readonly profileRoot: string;
  public readonly visible: boolean;

  private readonly options: ManagedBrowserHostOptions;
  private child: ChildProcess | undefined;
  private browserCdp: CdpClient | undefined;
  private page: BrowserPage | undefined;
  private endpoint: DevToolsEndpoint | undefined;
  private endpointOwned = false;
  private executablePath: string | undefined;
  private ownedProfile = false;
  private profileOwnershipMarker: string | undefined;
  private profileIdentity: ProfileIdentity | undefined;
  private windowController: ManagedBrowserWindowController | undefined;
  private publicWebProxy: PublicWebProxy | undefined;
  private closed = false;

  private constructor(options: ManagedBrowserHostOptions, profileRoot: string) {
    this.options = options;
    this.profileRoot = profileRoot;
    // Headless is the safe default for tests and background Host work.  A
    // visible window remains an explicit operator choice (`--visible`).
    this.visible = options.visible ?? false;
    this.environmentId = options.environmentId ?? `browser-${randomUUID()}`;
  }

  public static async start(options: ManagedBrowserHostOptions = {}, signal?: AbortSignal): Promise<ManagedBrowserSession> {
    const origins = normalizeOrigins(options.approvedOrigins);
    const url = options.url ?? "about:blank";
    if (options.publicWeb === true && url !== "about:blank") await resolveAndAssertPublicWebUrl(url, options.publicWebResolver);
    else assertInitialUrl(url, origins);
    signal?.throwIfAborted();
    let profileRoot: string;
    let ownedProfile = false;
    if (options.profileRoot === undefined) {
      profileRoot = await mkdtemp(join(tmpdir(), "lightspeaker-edge-"));
      ownedProfile = true;
    } else {
      profileRoot = profilePathSafe(options.profileRoot);
      const existedProfile = await isFile(profileRoot);
      if (existedProfile && options.cleanupProfile === true) throw errorWithCode("PROFILE_OWNERSHIP_REQUIRED", "cleanupProfile requires a newly created profile directory");
      const existed = await isFile(join(profileRoot, "DevToolsActivePort"));
      if (existed) throw errorWithCode("PROFILE_IN_USE", "the supplied browser profile already has a DevTools endpoint");
      await mkdir(profileRoot, { recursive: true });
      ownedProfile = options.cleanupProfile === true;
    }
    const host = new ManagedBrowserHost({ ...options, approvedOrigins: origins, url }, profileRoot);
    host.ownedProfile = ownedProfile;
    try {
      await host.writeOwnershipMarker();
      await host.launch(signal);
      return await host.openSession(origins, signal);
    } catch (error) {
      try { await host.close(); }
      catch (cleanupError) {
        if (error instanceof Error) {
          error.message = `${error.message}; browser cleanup failed: ${safeError(cleanupError)}`;
        }
      }
      throw error;
    }
  }

  public async status(): Promise<ManagedBrowserStatus> {
    if (this.endpoint === undefined || this.executablePath === undefined || this.page === undefined) throw new Error("browser host is not started");
    const observation = await this.page.observe();
    return { environmentId: this.environmentId, profileRoot: this.profileRoot, endpoint: this.endpoint, executablePath: this.executablePath, visible: this.visible, pageId: this.page.pageId, pageUrl: observation.url };
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.page?.close();
    this.page = undefined;
    const child = this.child;
    this.child = undefined;
    const browserCdp = this.browserCdp;
    this.browserCdp = undefined;
    this.windowController = undefined;
    try {
      await closeManagedBrowserResources({
        endpoint: this.endpoint,
        profileRoot: this.profileRoot,
        endpointOwned: this.endpointOwned,
        browserCdp,
        child,
        endpointStillOwned: () => this.endpointIsStillOwned(),
        // Cleanup must not inherit a caller's aborted startup signal, and a
        // failed endpoint should not hold Host shutdown for the full command
        // timeout on every retry.
        connectOwnedEndpoint: (endpoint) => CdpClient.connect(endpoint.browserWebSocketUrl, undefined, { timeoutMs: Math.min(this.options.commandTimeoutMs ?? 10_000, 1_000) }),
      });
      if (this.ownedProfile) await this.removeOwnedProfile();
    } finally {
      const proxy = this.publicWebProxy;
      this.publicWebProxy = undefined;
      await proxy?.close();
    }
  }

  private async launch(signal?: AbortSignal): Promise<void> {
    this.executablePath = await resolveExecutable(this.options.browser ?? "edge", this.options.executablePath);
    // Public-web startup is deliberately opened only after BrowserPage has
    // enabled Fetch interception.  Launching the requested URL as a process
    // argument would let its first redirect race the DNS/redirect guard.
    const launchUrl = this.options.publicWeb === true ? "about:blank" : this.options.url ?? "about:blank";
    if (this.options.publicWeb === true) this.publicWebProxy = await PublicWebProxy.start({ resolver: this.options.publicWebResolver });
    const args = buildLaunchArgs(this.profileRoot, this.visible, launchUrl, this.publicWebProxy?.endpoint);
    // `windowsHide` also applies to a visible GUI launch on Windows.  Keeping
    // it enabled there leaves the owned Edge window hidden/minimized even
    // though the launch arguments deliberately omit headless mode.  Hidden
    // isolation launches retain the old behavior; an explicitly visible
    // browser must be allowed to create a visible OS window.
    const child = spawn(this.executablePath, args, { stdio: "ignore", windowsHide: !this.visible });
    this.child = child;
    const startupTimeout = this.options.startupTimeoutMs ?? 15_000;
    let processError: Error | undefined;
    child.once("error", (error) => { processError = errorWithCode("BROWSER_START_FAILED", `browser process failed to start: ${error.message}`); });
    const endpointReady = waitForDevToolsActivePort(this.profileRoot, signal, startupTimeout);
    try { this.endpoint = await endpointReady; }
    catch (error) {
      if (processError !== undefined) throw processError;
      throw error;
    }
    // The profile-local file is the ownership boundary.  Do not trust a
    // stale or replaced endpoint merely because its HTTP endpoint responds.
    const currentEndpoint = await readDevToolsActivePort(this.profileRoot);
    if (!sameDevToolsEndpoint(currentEndpoint, this.endpoint)) throw errorWithCode("BROWSER_ENDPOINT_CHANGED", "browser DevTools endpoint changed during startup");
    this.endpointOwned = true;
    if (this.endpoint.browserWebSocketUrl !== `ws://127.0.0.1:${this.endpoint.port}${this.endpoint.browserPath}`) throw errorWithCode("BROWSER_ENDPOINT_UNSAFE", "browser endpoint did not stay on loopback");
    this.browserCdp = await CdpClient.connect(this.endpoint.browserWebSocketUrl, signal, { timeoutMs: this.options.commandTimeoutMs ?? 10_000 });
    await this.browserCdp.command("Browser.getVersion", {}, signal);
    await this.browserCdp.command("Browser.setDownloadBehavior", { behavior: "deny" }, signal).catch(() => undefined);
  }

  private async openSession(approvedOrigins: readonly string[], signal?: AbortSignal): Promise<ManagedBrowserSession> {
    if (this.browserCdp === undefined || this.endpoint === undefined) throw new Error("browser CDP is unavailable");
    const pages = await listDevToolsPages(this.endpoint.port, signal);
    const requestedUrl = this.options.url ?? "about:blank";
    let target = pages.find((item) => item.type === "page" && item.url === requestedUrl) ?? pages.find((item) => item.type === "page" && item.url === "about:blank") ?? pages.find((item) => item.type === "page");
    if (target === undefined) {
      const created = await this.browserCdp.command("Target.createTarget", { url: this.options.publicWeb === true ? "about:blank" : requestedUrl }, signal);
      const targetId = typeof created.targetId === "string" ? created.targetId : undefined;
      if (targetId === undefined) throw new Error("browser did not return a page target id");
      const deadline = Date.now() + (this.options.startupTimeoutMs ?? 15_000);
      while (Date.now() < deadline && target === undefined) {
        const next = await listDevToolsPages(this.endpoint.port, signal);
        target = next.find((item) => item.type === "page" && item.id === targetId);
        if (target === undefined) await delay(50, undefined, { signal });
      }
    }
    const pageId = typeof target?.id === "string" ? target.id : undefined;
    const webSocketDebuggerUrl = typeof target?.webSocketDebuggerUrl === "string" ? target.webSocketDebuggerUrl : undefined;
    if (pageId === undefined || webSocketDebuggerUrl === undefined) throw new Error("browser page target did not expose a websocket endpoint");
    assertLoopbackWebSocket(webSocketDebuggerUrl);
    const pageCdp = await CdpClient.connect(webSocketDebuggerUrl, signal, { timeoutMs: this.options.commandTimeoutMs ?? 10_000 });
    if (this.visible) this.windowController = new ManagedBrowserWindowController(this.browserCdp, pageId, (handoffSignal) => this.ensureNativeVisibleWindow(handoffSignal));
    const page = new BrowserPage({ environmentId: this.environmentId, pageId, approvedOrigins, cdp: pageCdp, initialUrl: requestedUrl, allowSensitiveFields: this.options.allowSensitiveFields === true, publicWeb: this.options.publicWeb === true, publicWebResolver: this.options.publicWebResolver });
    this.page = page;
    await page.initialize(signal);
    if (requestedUrl !== "about:blank") {
      const current = await page.observe(signal);
      if (current.url === "about:blank") await page.navigate(requestedUrl, signal);
    }
    if (this.visible) await this.verifyVisibleWindow(pageId, signal);
    await page.waitForReady(signal, page.generation);
    return new ManagedBrowserSession(this, page);
  }

  private async verifyVisibleWindow(targetId: string, signal?: AbortSignal): Promise<void> {
    if (this.browserCdp === undefined) return;
    // CDP activation selects a tab but does not guarantee that Windows has
    // restored or foregrounded the top-level window.  Scope the native action
    // to the PID spawned by this Host, then keep CDP's ownership check as the
    // authoritative target binding.  A focus refusal is best effort; an
    // otherwise healthy browser must still be usable.
    await this.ensureNativeVisibleWindow(signal);
    try {
      await activateOwnedVisibleWindow(this.browserCdp, targetId, signal);
    } catch (error) {
      const nativeState = await this.ensureNativeVisibleWindow(signal);
      if (nativeState?.found === true && nativeState.visible && !nativeState.minimized) await activateOwnedVisibleWindow(this.browserCdp, targetId, signal);
      else if (errorCode(error) !== "BROWSER_NOT_VISIBLE") throw error;
    }
    await this.ensureNativeVisibleWindow(signal);
  }

  private async ensureNativeVisibleWindow(signal?: AbortSignal): Promise<NativeManagedWindowState | undefined> {
    const processId = this.child?.pid;
    if (processId === undefined) return undefined;
    return showOwnedManagedEdgeWindow(processId, signal, this.profileRoot);
  }

  public async prepareForDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    if (!this.visible || this.windowController === undefined) return { action: "unchanged", changed: false, reason: "managed browser is not a visible self-owned window" };
    return this.windowController.prepareForDesktopSwitch(signal);
  }

  public async restoreAfterDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    if (!this.visible || this.windowController === undefined) return { action: "unchanged", changed: false, reason: "managed browser is not a visible self-owned window" };
    return this.windowController.restoreAfterDesktopSwitch(signal);
  }

  public async cancelForDesktopSwitch(): Promise<void> {
    if (!this.visible || this.windowController === undefined) return;
    await this.windowController.cancelForDesktopSwitch();
  }

  private async removeOwnedProfile(): Promise<void> {
    // Edge's launcher can return before its browser child releases the profile
    // lock. Retry only the exact directory whose private marker still proves
    // ownership; never broaden this target or silently claim success.
    await removeOwnedBrowserProfile({
      profileRoot: this.profileRoot,
      inspect: () => inspectOwnedProfileRoot(this.profileRoot),
      verifyOwnership: () => this.verifyProfileOwnership(),
      remove: () => rm(this.profileRoot, { recursive: true, force: true }),
      wait: (milliseconds) => delay(milliseconds),
    });
  }

  private async writeOwnershipMarker(): Promise<void> {
    if (!this.ownedProfile) return;
    const before = await lstat(this.profileRoot);
    if (!before.isDirectory() || before.isSymbolicLink()) throw errorWithCode("BROWSER_PROFILE_CLEANUP_UNCERTAIN", "new browser profile is not a real directory");
    const marker = randomUUID();
    await writeFile(join(this.profileRoot, ".lightspeaker-owned-profile"), marker, { encoding: "utf8", flag: "wx" });
    const after = await lstat(this.profileRoot);
    if (!after.isDirectory() || after.isSymbolicLink() || !sameProfileIdentity(before, after)) throw errorWithCode("BROWSER_PROFILE_CLEANUP_UNCERTAIN", "browser profile changed while ownership was being established");
    this.profileOwnershipMarker = marker;
    this.profileIdentity = { dev: Number(after.dev), ino: Number(after.ino) };
  }

  private async verifyProfileOwnership(): Promise<boolean> {
    if (!this.ownedProfile || this.profileOwnershipMarker === undefined || this.profileIdentity === undefined) return false;
    try {
      const stats = await lstat(this.profileRoot);
      if (!stats.isDirectory() || stats.isSymbolicLink() || !sameProfileIdentity(this.profileIdentity, stats)) return false;
      const marker = await readFile(join(this.profileRoot, ".lightspeaker-owned-profile"), "utf8");
      return marker === this.profileOwnershipMarker;
    } catch { return false; }
  }

  private async endpointIsStillOwned(): Promise<boolean> {
    if (!this.endpointOwned || this.endpoint === undefined) return false;
    return sameDevToolsEndpoint(await readDevToolsActivePort(this.profileRoot), this.endpoint);
  }
}

/**
 * A newly spawned visible browser can be healthy and non-minimized while
 * still sitting behind the window that launched Host. Activate it exactly
 * once after ownership and visibility have been verified. Handoff restores
 * use ManagedBrowserWindowController separately; headless sessions never call
 * this helper.
 */
export async function activateOwnedVisibleWindow(control: ManagedBrowserControl, targetId: string, signal?: AbortSignal): Promise<void> {
  const result = await control.command("Browser.getWindowForTarget", { targetId }, signal).catch((error: unknown) => {
    throw errorWithCode("BROWSER_VISIBILITY_UNKNOWN", `could not verify the isolated Edge window: ${safeError(error)}`);
  });
  const state = isRecord(result.bounds) && typeof result.bounds.windowState === "string" ? result.bounds.windowState : undefined;
  if (state === "minimized") throw errorWithCode("BROWSER_NOT_VISIBLE", "the isolated Edge window is minimized");
  await control.command("Target.activateTarget", { targetId }, signal).catch((error: unknown) => {
    throw errorWithCode("BROWSER_VISIBILITY_UNKNOWN", `could not activate the isolated Edge window: ${safeError(error)}`);
  });
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof (error as { readonly code?: unknown }).code === "string"
    ? (error as { readonly code: string }).code
    : undefined;
}

function sameProfileIdentity(left: ProfileIdentity | { readonly dev: number; readonly ino: number }, right: ProfileIdentity | { readonly dev: number; readonly ino: number }): boolean {
  // Some Windows filesystems report inode 0.  The device number plus private
  // marker still gives a safe fallback there; when an inode is available it is
  // part of the replacement check.
  return left.dev === right.dev && (left.ino === 0 || right.ino === 0 || left.ino === right.ino);
}

