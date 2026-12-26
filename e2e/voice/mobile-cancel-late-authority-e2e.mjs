#!/usr/bin/env node

/**
 * Isolated regression for one cancel click whose POST returns outcome_unknown,
 * followed by a temporary state outage and a later authoritative cancelled
 * snapshot.  The phone must not resend cancel, must keep the uncertainty/
 * connection feedback until polling recovers, and must let the terminal
 * snapshot replace the old active projection.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const files = new Map([
  ["/", "index.html"], ["/index.html", "index.html"], ["/styles.css", "styles.css"],
  ["/app.js", "app.js"], ["/mobile-feedback.js", "mobile-feedback.js"],
  ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"], ["/voice-confirmation.js", "voice-confirmation.js"],
  ["/mobile-recap.js", "mobile-recap.js"], ["/result-handoff.js", "result-handoff.js"], ["/saved-methods.js", "saved-methods.js"],
]);
const taskId = "task-search-cancel";
const commands = [];
let cancelRequestedAt;
let stateCallsAfterCancel = 0;
let snapshot = {
  taskId, status: "working", connection: "connected", revision: 0, controlGeneration: 0,
  controlPending: false, eventSequence: 1, userRequest: "搜索上海图书馆少儿区周六安排",
  scope: { mode: "read", maxEffect: "read", allowCommit: false, explicit: true },
};

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") return json(response, 200, { pairingRequired: false, voice: { available: false }, scope: { maxEffect: "read", allowCommit: false, explicit: true } });
  if (url.pathname === "/api/phone/state") {
    if (cancelRequestedAt !== undefined) {
      stateCallsAfterCancel += 1;
      if (Date.now() - cancelRequestedAt < 1_400) return json(response, 503, { error: { code: "HOST_UNREACHABLE", message: "连接暂时中断，正在等待电脑状态" } });
      snapshot = { ...snapshot, status: "cancelled", controlPending: false, connection: "connected", latestNotice: "任务已取消，电脑不会再继续操作。", eventSequence: 2 };
      if (stateCallsAfterCancel >= 3) {
        return json(response, 200, { snapshot: { ...snapshot, status: "working", controlPending: false, latestNotice: "旧 active 投影" , eventSequence: 1 }, events: [] });
      }
    }
    return json(response, 200, { snapshot: { ...snapshot }, events: [] });
  }
  const receiptMatch = /^\/api\/phone\/commands\/([^/]+)$/u.exec(url.pathname);
  if (receiptMatch && request.method === "GET") {
    return json(response, 404, { error: { code: "COMMAND_NOT_FOUND", message: "回执暂未保留" } });
  }
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    assert.equal(command.taskId, taskId);
    if (command.kind === "cancel") {
      cancelRequestedAt = Date.now();
      return json(response, 503, { error: { code: "COMMAND_IN_FLIGHT", message: "取消请求已发出，但电脑还没确认" } });
    }
    return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已收到" }, snapshot: { ...snapshot }, events: [] });
  }
  const file = files.get(url.pathname);
  if (!file) return response.writeHead(404).end();
  const body = await readFile(join(root, "web", file));
  const extension = extname(file);
  const contentType = extension === ".css" ? "text/css; charset=utf-8" : extension === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
});

await once(server.listen(0, "127.0.0.1"), "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await ManagedBrowserHost.start({ url: `${origin}/`, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  const cdp = browser.page.options.cdp;
  await cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    window.LIGHTSPEAKER_CONFIG = { storageNamespace: "cancel-late-authority-e2e", voiceTranscriptConfirmation: true };
    sessionStorage.setItem("lightspeaker.phone.session.v1:cancel-late-authority-e2e", JSON.stringify({ sessionToken: "fixture", csrfToken: "fixture", deviceId: "fixture-device", sessionId: "fixture-session" }));
    sessionStorage.setItem("lightspeaker.phone.task.v1:cancel-late-authority-e2e", "${taskId}");
    window.confirm = () => true;
  })()` });
  await cdp.command("Page.reload", { ignoreCache: true });
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'working'", "active search task");
  await waitFor(cdp, "document.querySelector('#cancelButton') && !document.querySelector('#cancelButton').disabled", "cancel button");
  await evaluate(cdp, "document.querySelector('#cancelButton').click()");
  await waitFor(() => commands.filter((command) => command.kind === "cancel").length === 1, "single cancel POST");
  await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('取消请求已发出')", "unknown cancel feedback");
  assert.equal(commands.filter((command) => command.kind === "cancel").length, 1, "one user click must not auto-resend cancel");
  await waitFor(cdp, "document.querySelector('#connectionPill')?.dataset.state === 'offline' || document.querySelector('#connectionPill')?.dataset.state === 'reconnecting'", "explicit offline/reconnecting feedback");
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'cancelled'", "late authoritative cancelled snapshot");
  assert.equal(commands.filter((command) => command.kind === "cancel").length, 1, "late authority must not create a second cancel");
  assert.equal(await evaluate(cdp, "document.querySelector('#cancelButton')?.classList.contains('hidden')"), true, "cancel control must close on terminal authority");
  assert.match(String(await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''")), /任务已取消/u, "authoritative cancelled status must replace unknown feedback");
  assert.ok(stateCallsAfterCancel >= 2, "browser must recover through state polling after the temporary outage");
  await delay(1_100);
  assert.equal(await evaluate(cdp, "document.querySelector('#phoneApp')?.dataset.taskState"), "cancelled", "a stale active snapshot must not reopen the cancelled task");
  console.log(JSON.stringify({ ok: true, testId: "mobile-cancel-late-authority-e2e-v1", viewport: { width: 390, height: 844 }, checks: ["single-cancel-click", "unknown-receipt-visible", "offline-reconnecting-visible", "late-cancelled-authority-wins", "no-auto-resend", "terminal-control-closure"], cancelCommands: commands.filter((command) => command.kind === "cancel").length, stateCallsAfterCancel }));
} finally {
  await browser?.close();
  await new Promise((resolveClose) => server.close(resolveClose));
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(clientOrRead, expressionOrLabel, maybeLabel) {
  const read = typeof clientOrRead === "function" ? clientOrRead : () => evaluate(clientOrRead, expressionOrLabel);
  const label = typeof clientOrRead === "function" ? expressionOrLabel : maybeLabel;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function delay(ms) { return new Promise((resolveDelay) => setTimeout(resolveDelay, ms)); }
