/**
 * Shared lifecycle primitives for E2E tests.
 *
 * Private roots live below the OS temp directory. Cleanup requires a marker
 * created by this module and a containment check. Edge is closed through its
 * owned browser-level CDP socket. Host shutdown requires its Node IPC channel
 * and the explicit lightspeaker.shutdown message; there is no arbitrary-port
 * or SIGTERM fallback.
 */
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";

const MARKER_NAME = ".lightspeaker-e2e-owned.json";
const SHUTDOWN_MESSAGE = Object.freeze({ type: "lightspeaker.shutdown" });

function ownedPath(root, candidate) {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const suffix = relative(resolvedRoot, resolvedCandidate);
  if (!suffix || suffix.startsWith("..") || isAbsolute(suffix)) {
    throw new Error("E2E lifecycle path is outside its owned root: " + resolvedCandidate);
  }
  return resolvedCandidate;
}

async function waitForExit(child, timeoutMs = 10_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([
    new Promise((resolvePromise) => child.once("exit", resolvePromise)),
    delay(timeoutMs),
  ]);
  if (child.exitCode === null && child.signalCode === null) throw new Error("owned process did not exit after graceful shutdown");
}

export async function createPrivateWorkspace(prefix = "lightspeaker-e2e-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const marker = join(root, MARKER_NAME);
  const token = randomUUID();
  await writeFile(marker, JSON.stringify({ purpose: "lightspeaker-e2e", token, createdAt: new Date().toISOString() }) + "\n", "utf8");
  return {
    root,
    marker,
    path(name) {
      if (typeof name !== "string" || name.length === 0 || name.includes("\0")) throw new Error("invalid E2E private path name");
      return ownedPath(root, join(root, name));
    },
    async cleanup() {
      const content = await readFile(marker, "utf8").catch(() => undefined);
      if (!content || !content.includes(token)) throw new Error("refusing to remove an unverified E2E private workspace");
      await rm(root, { recursive: true, force: false });
    },
  };
}

export function assertOwnedPath(root, candidate) {
  return ownedPath(root, candidate);
}

export function spawnOwnedHost(executable, args, { cwd, env = process.env } = {}) {
  return spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
}

export function spawnOwnedEdge(executable, args, { cwd, env = process.env, profileRoot, workspaceRoot } = {}) {
  if (workspaceRoot === undefined || profileRoot === undefined) throw new Error("owned Edge spawn requires workspaceRoot and profileRoot");
  assertOwnedPath(workspaceRoot, profileRoot);
  const expected = "--user-data-dir=" + resolve(profileRoot);
  if (!args.some((argument) => argument === expected)) throw new Error("owned Edge spawn must carry its exact owned user-data-dir");
  return spawn(executable, args, { cwd, env, windowsHide: true, stdio: "ignore" });
}

export async function requestOwnedHostShutdown(child, { timeoutMs = 10_000 } = {}) {
  if (!child || typeof child.send !== "function") throw new Error("owned Host was not started with a Node IPC channel");
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolvePromise, reject) => {
    child.send(SHUTDOWN_MESSAGE, (error) => error ? reject(error) : resolvePromise());
  });
  await waitForExit(child, timeoutMs);
}

export async function closeOwnedEdge({ browserCdp, child, profileRoot, workspaceRoot, timeoutMs = 10_000 }) {
  if (!browserCdp || typeof browserCdp.command !== "function") throw new Error("owned Edge browser CDP socket is required");
  if (!child) throw new Error("owned Edge child process is required");
  if (profileRoot === undefined) throw new Error("owned Edge profileRoot is required");
  if (workspaceRoot !== undefined) assertOwnedPath(workspaceRoot, profileRoot);
  try {
    await browserCdp.command("Browser.close", {}, AbortSignal.timeout(Math.min(timeoutMs, 2_000)));
  } catch (error) {
    throw new Error("owned Edge Browser.close failed: " + (error instanceof Error ? error.message : String(error)));
  } finally {
    browserCdp.close?.();
  }
  await waitForExit(child, timeoutMs);
  const activePort = await access(join(profileRoot, "DevToolsActivePort")).then(() => true).catch(() => false);
  if (activePort) throw new Error("owned Edge left DevToolsActivePort after Browser.close");
}

export async function closeManagedBrowserSession(session, { workspaceRoot, profileRoot, cleanupProfile = false } = {}) {
  if (!session || typeof session.close !== "function") throw new Error("ManagedBrowserSession is required");
  if (workspaceRoot !== undefined && profileRoot !== undefined) assertOwnedPath(workspaceRoot, profileRoot);
  await session.close();
  if (cleanupProfile && profileRoot !== undefined) {
    if (workspaceRoot !== undefined) assertOwnedPath(workspaceRoot, profileRoot);
    await rm(profileRoot, { recursive: true, force: false });
  }
}

export { MARKER_NAME, SHUTDOWN_MESSAGE, waitForExit };
