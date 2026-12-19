#!/usr/bin/env node

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import { createPrivateWorkspace, closeManagedBrowserSession, closeOwnedEdge, requestOwnedHostShutdown, SHUTDOWN_MESSAGE } from "./lifecycle.mjs";

const workspace = await createPrivateWorkspace("lightspeaker-e2e-lifecycle-mock-");
try {
  const profile = workspace.path("edge-profile");
  await mkdir(profile);
  assert.throws(() => workspace.path("..\\outside"), /outside its owned root/u);

  const host = new EventEmitter();
  host.exitCode = null;
  host.signalCode = null;
  let shutdownMessage;
  host.send = (message, callback) => {
    shutdownMessage = message;
    callback?.();
    queueMicrotask(() => { host.exitCode = 0; host.emit("exit", 0, null); });
  };
  await requestOwnedHostShutdown(host);
  assert.deepEqual(shutdownMessage, SHUTDOWN_MESSAGE);

  const browser = new EventEmitter();
  const commands = [];
  browser.command = async (method) => { commands.push(method); };
  const edge = new EventEmitter();
  edge.exitCode = null;
  edge.signalCode = null;
  queueMicrotask(() => { edge.exitCode = 0; edge.emit("exit", 0, null); });
  await closeOwnedEdge({ browserCdp: browser, child: edge, profileRoot: profile, workspaceRoot: workspace.root });
  assert.deepEqual(commands, ["Browser.close"]);

  let sessionClosed = false;
  await closeManagedBrowserSession({ close: async () => { sessionClosed = true; } }, { workspaceRoot: workspace.root, profileRoot: profile });
  assert.equal(sessionClosed, true);
  console.log(JSON.stringify({ ok: true, checks: ["private-root-containment", "host-ipc-shutdown", "browser-close-before-exit", "managed-session-close"] }));
} finally {
  await workspace.cleanup();
}
