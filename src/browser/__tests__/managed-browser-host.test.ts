import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  buildIsolatedBrowserLaunchArgs,
  closeManagedBrowserResources,
  sameDevToolsEndpoint,
  type ManagedBrowserControl,
  type ManagedBrowserChild,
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

test("browser launch defaults to headless and keeps visible mode explicit", () => {
  const headless = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-profile");
  const visible = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-profile", true);
  assert.ok(headless.includes("--headless=new"));
  assert.ok(!visible.includes("--headless=new"));
});

test("endpoint matching includes the profile token, not only the port", () => {
  assert.equal(sameDevToolsEndpoint(endpoint, { ...endpoint }), true);
  assert.equal(sameDevToolsEndpoint(endpoint, { ...endpoint, browserPath: "/devtools/browser/other" }), false);
});
