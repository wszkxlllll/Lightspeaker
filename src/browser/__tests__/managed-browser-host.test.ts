import { strict as assert } from "node:assert";
import { test } from "node:test";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateOwnedVisibleWindow,
  buildIsolatedBrowserLaunchArgs,
  closeManagedBrowserResources,
  removeOwnedBrowserProfile,
  sameDevToolsEndpoint,
  type ManagedBrowserControl,
  type ManagedBrowserChild,
  type OwnedProfilePresence,
} from "../managed-browser-host.js";
import type { DevToolsEndpoint } from "../cdp.js";

const endpoint: DevToolsEndpoint = {
  port: 43123,
  browserPath: "/devtools/browser/owned-instance",
  browserWebSocketUrl: "ws://127.0.0.1:43123/devtools/browser/owned-instance",
};

function exitedChild(): ManagedBrowserChild {
  return {
    exitCode: 0,
    signalCode: null,
    once: () => undefined,
    kill: () => false,
  };
}

test("startup cleanup reconnects only to the endpoint owned by this launch", async () => {
  const calls: string[] = [];
  const connection: ManagedBrowserControl = {
    command: async (method) => {
      calls.push(method);
      return {};
    },
    close: () => calls.push("socket.close"),
  };
  let connected = 0;
  await closeManagedBrowserResources({
    endpoint,
    endpointOwned: true,
    endpointStillOwned: async () => true,
    connectOwnedEndpoint: async () => {
      connected += 1;
      return connection;
    },
    child: exitedChild(),
    childGraceMs: 0,
    childKillGraceMs: 0,
  });
  assert.equal(connected, 1);
  assert.deepEqual(calls, ["Browser.close", "socket.close"]);
});

test("a stale or replaced endpoint is never sent Browser.close", async () => {
  let commandCount = 0;
  let socketClosed = false;
  let connected = false;
  const existing: ManagedBrowserControl = {
    command: async () => {
      commandCount += 1;
      return {};
    },
    close: () => { socketClosed = true; },
  };
  await closeManagedBrowserResources({
    endpoint,
    endpointOwned: true,
    endpointStillOwned: async () => false,
    browserCdp: existing,
    connectOwnedEndpoint: async () => {
      connected = true;
      return existing;
    },
    child: exitedChild(),
    childGraceMs: 0,
    childKillGraceMs: 0,
  });
  assert.equal(commandCount, 0);
  assert.equal(connected, false);
  assert.equal(socketClosed, true);
});

test("owned endpoint marker is released after the exact child exits", async () => {
  const profileRoot = await mkdtemp(join(tmpdir(), "lightspeaker-endpoint-release-"));
  const endpointFile = join(profileRoot, "DevToolsActivePort");
  await writeFile(endpointFile, `${endpoint.port}\n${endpoint.browserPath}\n`, { encoding: "utf8" });
  try {
    await closeManagedBrowserResources({
      endpoint,
      profileRoot,
      endpointOwned: true,
      endpointStillOwned: async () => true,
      child: exitedChild(),
      childGraceMs: 0,
      childKillGraceMs: 0,
    });
    await assert.rejects(() => access(endpointFile));
  } finally {
    await rm(profileRoot, { recursive: true, force: true });
  }
});

test("live owned endpoint is kept when Browser.close cannot prove the browser stopped", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ webSocketDebuggerUrl: liveEndpoint.browserWebSocketUrl }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { readonly port: number }).port;
  const liveEndpoint: DevToolsEndpoint = {
    port,
    browserPath: "/devtools/browser/live-instance",
    browserWebSocketUrl: `ws://127.0.0.1:${port}/devtools/browser/live-instance`,
  };
  const profileRoot = await mkdtemp(join(tmpdir(), "lightspeaker-live-endpoint-"));
  const endpointFile = join(profileRoot, "DevToolsActivePort");
  await writeFile(endpointFile, `${liveEndpoint.port}\n${liveEndpoint.browserPath}\n`, { encoding: "utf8" });
  try {
    const error = await closeManagedBrowserResources({
      endpoint: liveEndpoint,
      profileRoot,
      endpointOwned: true,
      endpointStillOwned: async () => true,
      connectOwnedEndpoint: async () => ({ command: async () => { throw new Error("Browser.close failed"); }, close: () => undefined }),
      child: exitedChild(),
      childGraceMs: 0,
      childKillGraceMs: 0,
    }).then(() => undefined, (value: unknown) => value);
    assert.equal((error as { readonly code?: unknown }).code, "BROWSER_PROFILE_CLEANUP_UNCERTAIN");
    await access(endpointFile);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(profileRoot, { recursive: true, force: true });
  }
});

test("browser launch defaults to headless and keeps visible mode explicit", () => {
  const headless = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-profile");
  const visible = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-profile", true);
  assert.ok(headless.includes("--headless=new"));
  assert.ok(!visible.includes("--headless=new"));
});

test("first visible managed Edge activation verifies the owned window and brings only its target forward", async () => {
  const calls: string[] = [];
  const control: ManagedBrowserControl = {
    async command(method, params) {
      calls.push(`${method}:${String(params?.targetId ?? "")}`);
      if (method === "Browser.getWindowForTarget") return { windowId: 7, bounds: { windowState: "normal" } };
      return {};
    },
    close: () => undefined,
  };
  await activateOwnedVisibleWindow(control, "owned-page");
  assert.deepEqual(calls, ["Browser.getWindowForTarget:owned-page", "Target.activateTarget:owned-page"]);
});

test("first visible managed Edge activation refuses a minimized owned window", async () => {
  const calls: string[] = [];
  const control: ManagedBrowserControl = {
    async command(method) {
      calls.push(method);
      return { bounds: { windowState: "minimized" } };
    },
    close: () => undefined,
  };
  await assert.rejects(() => activateOwnedVisibleWindow(control, "owned-page"), (error: unknown) => (error as { readonly code?: string }).code === "BROWSER_NOT_VISIBLE");
  assert.deepEqual(calls, ["Browser.getWindowForTarget"]);
});

test("endpoint matching includes the profile token, not only the port", () => {
  assert.equal(sameDevToolsEndpoint(endpoint, { ...endpoint }), true);
  assert.equal(sameDevToolsEndpoint(endpoint, { ...endpoint, browserPath: "/devtools/browser/other" }), false);
});

test("owned profile cleanup reports a locked profile after the final retry", async () => {
  let removeCalls = 0;
  const error = await removeOwnedBrowserProfile({
    profileRoot: "C:/temp/lightspeaker-owned-profile",
    inspect: async (): Promise<OwnedProfilePresence> => "present",
    verifyOwnership: async () => true,
    remove: async () => { removeCalls += 1; },
    wait: async () => undefined,
    attempts: 2,
  }).then(() => undefined, (value: unknown) => value);
  assert.equal(removeCalls, 2);
  assert.equal((error as { readonly code?: unknown }).code, "BROWSER_PROFILE_CLEANUP_FAILED");
});

test("owned profile cleanup refuses to delete when directory ownership is uncertain", async () => {
  let removeCalls = 0;
  const error = await removeOwnedBrowserProfile({
    profileRoot: "C:/temp/replaced-profile",
    inspect: async (): Promise<OwnedProfilePresence> => "present",
    verifyOwnership: async () => false,
    remove: async () => { removeCalls += 1; },
    wait: async () => undefined,
    attempts: 3,
  }).then(() => undefined, (value: unknown) => value);
  assert.equal(removeCalls, 0);
  assert.equal((error as { readonly code?: unknown }).code, "BROWSER_PROFILE_CLEANUP_UNCERTAIN");
});

test("owned profile cleanup succeeds only after the exact directory disappears", async () => {
  let present = true;
  let removeCalls = 0;
  await removeOwnedBrowserProfile({
    profileRoot: "C:/temp/lightspeaker-owned-profile",
    inspect: async (): Promise<OwnedProfilePresence> => present ? "present" : "missing",
    verifyOwnership: async () => true,
    remove: async () => { removeCalls += 1; present = false; },
    wait: async () => undefined,
    attempts: 2,
  });
  assert.equal(removeCalls, 1);
});
