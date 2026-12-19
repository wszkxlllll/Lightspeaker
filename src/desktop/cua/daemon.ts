import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createSdkInput, loadCuaSdkModule } from "./sdk.js";
import type { CuaDriverFactory, CuaSdkDriver, CuaSdkModule, CuaDesktopOptions } from "./types.js";

const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const MAX_LOG_BYTES = 16 * 1024;

export interface CuaDaemonHandle {
  readonly driver: CuaSdkDriver;
  readonly sdk: CuaSdkModule;
  readonly session: string;
  readonly socketPath: string;
  readonly daemonPid?: number;
  close(): Promise<void>;
}

/**
 * Owns only the CUA daemon and SDK session. It never starts, focuses, or kills
 * an application process. The daemon child is hidden; a selected target window
 * remains under Host ownership and is never closed by this lifecycle.
 */
export async function openCuaDaemon(options: CuaDesktopOptions, signal?: AbortSignal): Promise<CuaDaemonHandle> {
  if (process.platform !== "win32") throw new Error("CUA_WINDOWS_ONLY");
  const sdk = options.sdkLoader === undefined ? await loadCuaSdkModule(options.sdkEntryPath) : await options.sdkLoader(options.sdkEntryPath);
  const session = normalizeSessionLabel(options.sessionLabel);
  const socketPath = options.socketPath?.trim() || `\\\\.\\pipe\\lightspeaker-cua-${randomUUID()}`;
  const driverFactory = options.driverFactory ?? ((socket: string, module: CuaSdkModule) => module.CuaDriver.connect(socket));
  const daemon = options.driverFactory === undefined
    ? await spawnDaemon(options.driverExecutablePath, socketPath, options.daemonStartTimeoutMs ?? DEFAULT_START_TIMEOUT_MS, signal)
    : undefined;
  let driver: CuaSdkDriver | undefined;
  try {
    driver = driverFactory(socketPath, sdk);
    await waitForDriver(driver, options.daemonStartTimeoutMs ?? DEFAULT_START_TIMEOUT_MS, signal);
    const startInput = createSdkInput(sdk.StartSessionInput, { session });
    await driver.startSession(startInput, callOptions(signal));
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await closeCuaDaemon({ driver: driver!, sdk, session, socketPath, daemon }, options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS);
    };
    return {
      driver,
      sdk,
      session,
      socketPath,
      ...(daemon === undefined ? {} : { daemonPid: daemon.child.pid }),
      close,
    };
  } catch (error) {
    await closeCuaDaemon({ driver, sdk, session, socketPath, daemon }, options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS).catch(() => undefined);
    throw error;
  }
}

interface CloseInput {
  readonly driver?: CuaSdkDriver;
  readonly sdk: CuaSdkModule;
  readonly session: string;
  readonly socketPath: string;
  readonly daemon?: SpawnedDaemon;
}

async function closeCuaDaemon(input: CloseInput, timeoutMs: number): Promise<void> {
  const errors: unknown[] = [];
  if (input.driver !== undefined) {
    try {
      await withTimeout(input.driver.endSession(createSdkInput(input.sdk.EndSessionInput, { session: input.session })), timeoutMs, "CUA_END_SESSION_TIMEOUT");
    } catch (error) {
      errors.push(error);
    }
    try {
      await withTimeout(input.driver.shutdown(), timeoutMs, "CUA_SHUTDOWN_TIMEOUT");
    } catch (error) {
      errors.push(error);
    }
    try {
      input.driver.uniffiDestroy?.();
    } catch (error) {
      errors.push(error);
    }
  }
  if (input.daemon !== undefined) {
    try {
      await stopDaemon(input.daemon.options.driverExecutablePath, input.socketPath, timeoutMs);
    } catch (error) {
      errors.push(error);
    }
    await terminateOwnedDaemon(input.daemon.child, timeoutMs).catch((error: unknown) => errors.push(error));
  }
  if (errors.length > 0) throw new AggregateError(errors, "CUA daemon cleanup was not fully confirmed");
}

interface SpawnedDaemon {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly options: CuaDesktopOptions;
  readonly stderr: () => string;
}

async function spawnDaemon(executable: string, socketPath: string, timeoutMs: number, signal?: AbortSignal): Promise<SpawnedDaemon> {
  if (typeof executable !== "string" || executable.trim() === "") throw new Error("CUA_DRIVER_EXECUTABLE_REQUIRED");
  const child = spawn(executable, ["serve", "--socket", socketPath, "--no-overlay"], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = appendBounded(stderr, chunk);
  });
  child.stdout.resume();
  const options = { driverExecutablePath: executable } as CuaDesktopOptions;
  if (signal?.aborted) {
    child.kill();
    signal.throwIfAborted();
  }
  // Readiness is confirmed by a native metadata call after the SDK connects;
  // spawning itself must not create a long fixed delay.
  void timeoutMs;
  return { child, options, stderr: () => stderr };
}

async function waitForDriver(driver: CuaSdkDriver, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      await driver.metadata(callOptions(signal));
      return;
    } catch (error) {
      lastError = error;
      await delay(100, { signal }).catch((delayError: unknown) => {
        if (signal?.aborted) throw delayError;
      });
    }
  }
  throw new Error(`CUA_DRIVER_NOT_READY:${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function stopDaemon(executable: string, socketPath: string, timeoutMs: number): Promise<void> {
  const child = spawn(executable, ["stop", "--socket", socketPath], { windowsHide: true, stdio: ["ignore", "ignore", "ignore"] });
  await withTimeout(new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`CUA_DAEMON_STOP_FAILED:${code}`)));
  }), timeoutMs, "CUA_DAEMON_STOP_TIMEOUT");
}

async function terminateOwnedDaemon(child: ChildProcessByStdio<null, Readable, Readable>, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await withTimeout(new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  }), timeoutMs, "CUA_DAEMON_EXIT_TIMEOUT").catch(() => undefined);
}

function normalizeSessionLabel(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return `lightspeaker-cua-${randomUUID()}`;
  if (trimmed.length > 96 || !/^[A-Za-z0-9._:-]+$/u.test(trimmed)) throw new Error("CUA_SESSION_LABEL_INVALID");
  return trimmed;
}

function callOptions(signal: AbortSignal | undefined): { readonly signal?: AbortSignal } | undefined {
  return signal === undefined ? undefined : { signal };
}

function appendBounded(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length <= MAX_LOG_BYTES ? next : next.slice(next.length - MAX_LOG_BYTES);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(code)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
