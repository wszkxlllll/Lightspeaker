import { createRequire } from "node:module";
import { E2B_DESKTOP_BACKEND_ID, E2B_DESKTOP_BACKEND_VERSION, type E2bComputerLike, type E2bDesktopDriverOptions } from "./contracts.js";
import { E2bDesktopDriverImpl } from "./facade.js";

/** Versions intentionally pinned for the production Host package. */
export const E2B_DESKTOP_SDK_PACKAGE = "@e2b/desktop" as const;
export const E2B_DESKTOP_SDK_VERSION = "2.5.0" as const;
/** Compatibility identity retained for callers that used the old field name. */
export const COMPUTER_CLOUD_PACKAGE = E2B_DESKTOP_SDK_PACKAGE;
export const COMPUTER_CLOUD_PACKAGE_VERSION = E2B_DESKTOP_SDK_VERSION;

export interface E2bComputerFactoryOptions {
  readonly apiKey?: string;
  readonly template?: string;
  readonly timeoutMs?: number;
  readonly resolution?: readonly [number, number];
  readonly operationTimeoutMs?: number;
  readonly openTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly fileTransferTimeoutMs?: number;
  readonly prepareDesktop?: boolean;
  readonly managedBrowser?: unknown;
}

export interface E2bDesktopDriverFactoryOptions extends Omit<E2bDesktopDriverOptions, "computer"> {
  readonly computer?: E2bComputerLike;
  readonly computerOptions?: E2bComputerFactoryOptions;
  /** Host packaging may provide a private module name without changing the adapter. */
  readonly computerCloudModule?: string;
  readonly moduleLoader?: (moduleName: string) => unknown;
}

/**
 * Construct the mature computer-cloud adapter without importing it during
 * normal module loading. The package is expected to be bundled with the Host;
 * this function never falls back to a user's unrelated V1 checkout.
 */
export function createE2bComputer(options: E2bComputerFactoryOptions = {}, moduleName: string = E2B_DESKTOP_SDK_PACKAGE, moduleLoader?: (moduleName: string) => unknown): E2bComputerLike {
  const loaded = moduleLoader?.(moduleName) ?? loadModule(moduleName);
  if (!loaded || typeof loaded !== "object") throw new Error("E2B_COMPUTER_CLOUD_MODULE_INVALID");
  const Constructor = (loaded as { readonly E2bComputer?: new (options?: Record<string, unknown>) => unknown }).E2bComputer;
  if (typeof Constructor === "function") return new Constructor(Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))) as E2bComputerLike;
  const Sandbox = (loaded as { readonly Sandbox?: { readonly create?: (...args: unknown[]) => Promise<unknown> } }).Sandbox;
  if (typeof Sandbox?.create === "function") return new DirectE2bComputer({ create: Sandbox.create.bind(Sandbox) }, options);
  throw new Error("E2B_DESKTOP_SDK_ADAPTER_UNAVAILABLE");
}

/** Build the E2B Desktop driver used by Host backend wiring. Construction is lazy; allocation begins on observe(). */
export function createE2bDesktopDriver(options: E2bDesktopDriverFactoryOptions): E2bDesktopDriverImpl {
  const computer = options.computer ?? createE2bComputer(options.computerOptions, options.computerCloudModule ?? E2B_DESKTOP_SDK_PACKAGE, options.moduleLoader);
  return new E2bDesktopDriverImpl({
    computer,
    ...(options.initialApplication === undefined ? {} : { initialApplication: options.initialApplication }),
    ...(options.environmentId === undefined ? {} : { environmentId: options.environmentId }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.observationIdFactory === undefined ? {} : { observationIdFactory: options.observationIdFactory }),
    ...(options.maxScreenshotBytes === undefined ? {} : { maxScreenshotBytes: options.maxScreenshotBytes }),
    ...(options.coordinateMode === undefined ? {} : { coordinateMode: options.coordinateMode }),
    ...(options.isolation === undefined ? {} : { isolation: options.isolation }),
    ...(options.authorizeCoordinateClick === undefined ? {} : { authorizeCoordinateClick: options.authorizeCoordinateClick }),
  });
}

interface E2bSdkSandbox {
  readonly sandboxId?: string;
  screenshot(): Promise<Uint8Array>;
  getScreenSize?(): Promise<{ readonly width: number; readonly height: number }>;
  leftClick(x?: number, y?: number): Promise<void>;
  doubleClick(x?: number, y?: number): Promise<void>;
  rightClick(x?: number, y?: number): Promise<void>;
  middleClick(x?: number, y?: number): Promise<void>;
  moveMouse(x: number, y: number): Promise<void>;
  scroll(direction?: "up" | "down", amount?: number): Promise<void>;
  write(text: string): Promise<void>;
  press(key: string | string[]): Promise<void>;
  drag(from: [number, number], to: [number, number]): Promise<void>;
  wait(ms: number): Promise<void>;
  launch(application: string, uri?: string): Promise<void>;
  readonly commands: {
    run(command: string, options?: { background?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>;
  };
  readonly files: {
    write(path: string, data: string | Uint8Array, options?: { signal?: AbortSignal }): Promise<unknown>;
    read(path: string, options?: { format?: "bytes"; signal?: AbortSignal }): Promise<Uint8Array | ArrayBuffer>;
  };
  kill(): Promise<void>;
}

class DirectE2bComputer implements E2bComputerLike {
  private readonly sessions = new Map<string, E2bSdkSandbox>();
  public readonly host = { launchApplication: async (session: import("./contracts.js").E2bComputerSession, application: import("./contracts.js").E2bAllowedApplication, signal: AbortSignal, uri?: string) => {
    signal.throwIfAborted();
    const allowed = new Set(["google-chrome", "firefox", "libreoffice", "libreoffice-writer", "libreoffice-calc", "libreoffice-impress"]);
    if (!allowed.has(application)) throw new Error("E2B_APPLICATION_NOT_ALLOWED");
    const sandbox = this.require(session);
    if (application === "libreoffice-writer" && uri !== undefined) {
      if (!/^\/home\/user\/task\/(?:input|output)\/[^/]+$/u.test(uri)) throw new Error("E2B_HOST_FILE_PATH_INVALID");
      // Trusted Host initialization only. The model receives no command
      // string; the filename is validated to one task child before quoting.
      await assertDesktopSession(sandbox, signal);
      const process = await sandbox.commands.run(
        `DISPLAY=:0 /usr/bin/libreoffice --writer --norestore --nofirststartwizard -env:UserInstallation=file:///tmp/lightspeaker-lo-profile ${shellQuote(uri)} >/tmp/lightspeaker-libreoffice.log 2>&1 &`,
        { background: true, timeoutMs: 30_000, signal },
      ) as { readonly disconnect?: () => Promise<void> };
      await process.disconnect?.();
      await waitForVisibleApplication(sandbox, "libreoffice", signal);
    } else {
      await sandbox.launch(application, uri);
      await waitForVisibleApplication(sandbox, application === "libreoffice" || application.startsWith("libreoffice-") ? "libreoffice" : application, signal);
    }
    signal.throwIfAborted();
  }, writeFile: async (session: import("./contracts.js").E2bComputerSession, path: string, data: Uint8Array | string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!/^\/home\/user\/task\/(?:input|output)\/[^/]+$/u.test(path)) throw new Error("E2B_HOST_FILE_PATH_INVALID");
    await this.require(session).files.write(path, data, { signal });
  }, readFile: async (session: import("./contracts.js").E2bComputerSession, path: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    if (!/^\/home\/user\/task\/(?:input|output)\/[^/]+$/u.test(path)) throw new Error("E2B_HOST_FILE_PATH_INVALID");
    const value = await this.require(session).files.read(path, { format: "bytes", signal });
    return value instanceof Uint8Array ? value : new Uint8Array(value);
  } };
  public constructor(private readonly Sandbox: { readonly create: (...args: unknown[]) => Promise<unknown> }, private readonly options: E2bComputerFactoryOptions) {}

  public async open(_options: { readonly viewport?: { readonly width: number; readonly height: number; readonly coordinateSpace: "physical" } }, signal: AbortSignal): Promise<import("./contracts.js").E2bComputerSession> {
    signal.throwIfAborted();
    const createOptions = Object.fromEntries(Object.entries({ apiKey: this.options.apiKey, timeoutMs: this.options.timeoutMs, resolution: this.options.resolution }).filter(([, value]) => value !== undefined));
    const sandbox = await this.Sandbox.create(this.options.template?.trim() || "desktop", createOptions) as E2bSdkSandbox;
    const id = typeof sandbox.sandboxId === "string" && sandbox.sandboxId.trim() ? sandbox.sandboxId : `e2b-sdk-${Date.now()}`;
    this.sessions.set(id, sandbox);
    const size = await screenSize(sandbox);
    return { id, backend: "@e2b/desktop", viewport: { width: size.width, height: size.height, coordinateSpace: "physical" }, openedAt: new Date().toISOString() };
  }

  public async observe(session: import("./contracts.js").E2bComputerSession, _observationId: string, signal: AbortSignal): Promise<import("./contracts.js").E2bComputerObservationCapture> {
    signal.throwIfAborted();
    const data = await this.require(session).screenshot();
    signal.throwIfAborted();
    return { capturedAt: new Date().toISOString(), viewport: session.viewport, screenshot: { mediaType: "image/png", data } };
  }

  public async execute(session: import("./contracts.js").E2bComputerSession, action: import("./contracts.js").E2bComputerAction, signal: AbortSignal): Promise<import("./contracts.js").E2bComputerActionReceipt> {
    signal.throwIfAborted();
    const sandbox = this.require(session);
    try {
      // The official SDK's positional click helpers only move when both
      // coordinates are truthy (`if (x && y)` in @e2b/desktop@2.5.0).  Move
      // explicitly and invoke the no-argument click so screenshot coordinates
      // on the top/left edge are not silently sent to the previous pointer
      // position.  This also makes the action boundary consistent with the
      // hover and scroll implementations below.
      if (action.kind === "click") {
        await sandbox.moveMouse(action.point.x, action.point.y);
        signal.throwIfAborted();
        await sandbox.leftClick();
      }
      else if (action.kind === "double_click") {
        await sandbox.moveMouse(action.point.x, action.point.y);
        signal.throwIfAborted();
        await sandbox.doubleClick();
      }
      else if (action.kind === "right_click") {
        await sandbox.moveMouse(action.point.x, action.point.y);
        signal.throwIfAborted();
        await sandbox.rightClick();
      }
      else if (action.kind === "middle_click") {
        await sandbox.moveMouse(action.point.x, action.point.y);
        signal.throwIfAborted();
        await sandbox.middleClick();
      }
      else if (action.kind === "hover") await sandbox.moveMouse(action.point.x, action.point.y);
      else if (action.kind === "type") await sandbox.write(action.text);
      else if (action.kind === "keypress") await sandbox.press(action.keys as string[]);
      else if (action.kind === "scroll") {
        // E2B scrolls at the current pointer position; unlike the model-facing
        // action, the SDK has no coordinate parameter.  Bind the wheel event
        // to the observed point before sending it.
        await sandbox.moveMouse(action.point.x, action.point.y);
        signal.throwIfAborted();
        await sandbox.scroll(action.direction, action.ticks);
      }
      else if (action.kind === "drag") await sandbox.drag([action.from.x, action.from.y], [action.to.x, action.to.y]);
      else if (action.kind === "wait") await sandbox.wait(action.durationMs);
      else return { actionId: (action as { readonly actionId?: string }).actionId ?? "e2b-unsupported", status: "refused", driverCode: "E2B_ACTION_UNSUPPORTED" };
      return { actionId: action.actionId, status: "completed" };
    } catch (error) {
      return { actionId: action.actionId, status: signal.aborted ? "cancelled" : "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  public async close(session: import("./contracts.js").E2bComputerSession): Promise<void> {
    const sandbox = this.sessions.get(session.id);
    this.sessions.delete(session.id);
    await sandbox?.kill();
  }

  public async dispose(): Promise<void> {
    for (const sandbox of this.sessions.values()) await sandbox.kill().catch(() => undefined);
    this.sessions.clear();
  }

  private require(session: import("./contracts.js").E2bComputerSession): E2bSdkSandbox {
    const sandbox = this.sessions.get(session.id);
    if (sandbox === undefined) throw new Error("E2B_SESSION_NOT_OPEN");
    return sandbox;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

async function assertDesktopSession(sandbox: E2bSdkSandbox, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  try {
    // Sandbox.create() starts Xfce on :0. Keep this check host-only and fixed;
    // it is a readiness guard, never a model-facing command facility.
    await sandbox.commands.run(
      "test -x /usr/bin/libreoffice && pgrep -x xfce4-session >/dev/null && pgrep -x xfwm4 >/dev/null && pgrep -x xfdesktop >/dev/null && printf 'DISPLAY=%s XAUTHORITY_SET=%s\\n' \"${DISPLAY:-}\" \"${XAUTHORITY:+yes}\"",
      { timeoutMs: 10_000, signal },
    );
  } catch {
    throw new Error("E2B_DESKTOP_SESSION_NOT_READY");
  }
}

async function waitForVisibleApplication(sandbox: E2bSdkSandbox, applicationClass: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 20_000;
  const classes = applicationWindowClasses(applicationClass);
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    for (const windowClass of classes) {
      try {
        const result = await sandbox.commands.run(`DISPLAY=:0 xdotool search --onlyvisible --class ${shellQuote(windowClass)}`, { timeoutMs: 5_000, signal });
        const stdout = commandStdout(result);
        const windowId = stdout.split(/\s+/u).find((value) => /^\d+$/u.test(value));
        if (windowId !== undefined) {
          await sandbox.commands.run(`DISPLAY=:0 xdotool windowactivate --sync ${windowId}`, { timeoutMs: 5_000, signal });
          return;
        }
      } catch {
        // xdotool exits non-zero until the application has a visible window.
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`E2B_APPLICATION_WINDOW_NOT_READY:${applicationClass}`);
}

function applicationWindowClasses(applicationClass: string): readonly string[] {
  if (applicationClass === "google-chrome") return ["google-chrome", "Google-chrome", "Chrome"];
  if (applicationClass === "firefox") return ["firefox", "Firefox", "Navigator"];
  if (applicationClass === "libreoffice") return ["libreoffice", "LibreOffice"];
  return [applicationClass];
}

function commandStdout(result: unknown): string {
  if (result === null || typeof result !== "object") return "";
  const stdout = (result as { readonly stdout?: unknown }).stdout;
  return typeof stdout === "string" ? stdout : "";
}

async function screenSize(sandbox: E2bSdkSandbox): Promise<{ readonly width: number; readonly height: number }> {
  const size = await sandbox.getScreenSize?.();
  return size && Number.isSafeInteger(size.width) && Number.isSafeInteger(size.height) && size.width > 0 && size.height > 0
    ? size
    : { width: 1280, height: 800 };
}

function loadModule(moduleName: string): unknown {
  try {
    const require = createRequire(import.meta.url);
    return require(moduleName) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`E2B_COMPUTER_CLOUD_MODULE_UNAVAILABLE:${moduleName}:${message}`);
  }
}

export const E2B_DESKTOP_DRIVER_IDENTITY = Object.freeze({
  backendId: E2B_DESKTOP_BACKEND_ID,
  version: E2B_DESKTOP_BACKEND_VERSION,
  sdk: E2B_DESKTOP_SDK_PACKAGE,
  sdkVersion: E2B_DESKTOP_SDK_VERSION,
  computerCloud: COMPUTER_CLOUD_PACKAGE,
  computerCloudVersion: COMPUTER_CLOUD_PACKAGE_VERSION,
});
