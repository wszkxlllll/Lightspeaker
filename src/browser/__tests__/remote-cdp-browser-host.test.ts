import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BrowserPage } from "../page.js";
import {
  closeRemoteCdpResources,
  parseRemoteCdpEndpoint,
  RemoteCdpBrowserHost,
  type RemoteCdpConnection,
} from "../remote-cdp-browser-host.js";

test("remote CDP endpoints are explicit loopback browser websockets", () => {
  assert.deepEqual(parseRemoteCdpEndpoint("ws://127.0.0.1:9222/devtools/browser/tunnel-token"), {
    url: "ws://127.0.0.1:9222/devtools/browser/tunnel-token",
    port: 9222,
  });
  for (const value of [
    "http://127.0.0.1:9222/devtools/browser/tunnel-token",
    "ws://192.0.2.1:9222/devtools/browser/tunnel-token",
    "ws://127.0.0.1:9222/devtools/page/not-a-browser",
    "ws://user:password@127.0.0.1:9222/devtools/browser/tunnel-token",
    "ws://127.0.0.1:9222/devtools/browser/tunnel-token?secret=1",
  ]) assert.throws(() => parseRemoteCdpEndpoint(value), /remote CDP endpoint/u);
});

test("remote close only disposes the target and context it owns", async () => {
  const calls: string[] = [];
  const browser: RemoteCdpConnection = {
    command: async (method) => { calls.push(method); return {}; },
    close: () => { calls.push("socket.close"); },
  };
  await closeRemoteCdpResources({ browserCdp: browser, targetId: "target-owned", browserContextId: "context-owned", targetOwned: true, contextOwned: true });
  assert.deepEqual(calls, ["Target.closeTarget", "Target.disposeBrowserContext", "socket.close"]);
  assert.ok(!calls.includes("Browser.close"));
});
test("remote session creates one isolated context and one target, then closes only both", async () => {
  const browserCalls: string[] = [];
  const browser: RemoteCdpConnection = {
    command: async (method) => {
      browserCalls.push(method);
      if (method === "Target.createBrowserContext") return { browserContextId: "context-owned" };
      if (method === "Target.createTarget") return { targetId: "target-owned" };
      if (method === "Target.getTargetInfo") return { targetInfo: { type: "page", browserContextId: "context-owned" } };
      return {};
    },
    close: () => { browserCalls.push("socket.close"); },
  };
  const pageConnection: RemoteCdpConnection = { command: async () => ({}), close: () => undefined };
  const observation = { url: "https://example.test/", pageId: "target-owned" };
  const page = {
    pageId: "target-owned",
    generation: 0,
    initialize: async () => undefined,
    observe: async () => observation,
    waitForReady: async () => undefined,
    close: () => undefined,
  } as unknown as BrowserPage;
  let browserEndpoint = "";
  let pageEndpoint = "";
  const session = await RemoteCdpBrowserHost.start({
    endpoint: "ws://127.0.0.1:9222/devtools/browser/tunnel-token",
    url: "https://example.test/",
    approvedOrigins: ["https://example.test"],
  }, undefined, {
    connectBrowser: async (url) => { browserEndpoint = url; return browser; },
    connectPage: async (url) => { pageEndpoint = url; return pageConnection; },
    listPages: async () => [{ id: "target-owned", type: "page", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/target-owned" }],
    createPage: () => page,
  });
  assert.equal(browserEndpoint, "ws://127.0.0.1:9222/devtools/browser/tunnel-token");
  assert.equal(pageEndpoint, "ws://127.0.0.1:9222/devtools/page/target-owned");
  assert.deepEqual(browserCalls.slice(0, 3), ["Target.createBrowserContext", "Target.createTarget", "Target.getTargetInfo"]);
  await session.close();
  assert.deepEqual(browserCalls.slice(-3), ["Target.closeTarget", "Target.disposeBrowserContext", "socket.close"]);
  assert.ok(!browserCalls.includes("Browser.close"));
});

test("remote startup cancellation disposes a created context and never closes the outer browser", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const browser: RemoteCdpConnection = {
    command: async (method) => {
      calls.push(method);
      if (method === "Target.createBrowserContext") return { browserContextId: "context-owned" };
      if (method === "Target.createTarget") {
        controller.abort(new Error("cancelled"));
        throw controller.signal.reason;
      }
      return {};
    },
    close: () => { calls.push("socket.close"); },
  };
  await assert.rejects(
    RemoteCdpBrowserHost.start({ endpoint: "ws://127.0.0.1:9222/devtools/browser/tunnel-token", url: "https://example.test/", approvedOrigins: ["https://example.test"] }, controller.signal, {
      connectBrowser: async () => browser,
    }),
    /cancelled/u,
  );
  assert.deepEqual(calls, ["Target.createBrowserContext", "Target.createTarget", "Target.disposeBrowserContext", "socket.close"]);
  assert.ok(!calls.includes("Browser.close"));
});
