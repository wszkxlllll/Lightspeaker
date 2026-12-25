#!/usr/bin/env node

/**
 * Isolated mobile regression for default-task materialization and command
 * receipt recovery. It uses the production phone page and a local HTTP
 * fixture; no real Host, account, microphone, or business side effect.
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
const commands = [];
let mode = "idle";
let receiptReady = false;
let materialized = false;
let reservations = 0;
let firstDefaultCommandId;
const canonicalTaskId = "canonical-receipt-task";

function snapshot() {
  if (mode === "terminal") return {
    taskId: canonicalTaskId, status: "completed", connection: "connected", revision: 1, controlGeneration: 0,
    controlPending: false, scope: { mode: "ask_before_commit", maxEffect: "commit", allowCommit: true, explicit: true },
    result: { outcome: "succeeded", text: "已完成隔离查询", verified: true }, eventSequence: 3,
  };
  if (mode === "canonical" || materialized) return {
    taskId: canonicalTaskId, status: "working", connection: "connected", revision: 0, controlGeneration: 0,
    controlPending: false, scope: { mode: "ask_before_commit", maxEffect: "commit", allowCommit: true, explicit: true }, eventSequence: 2,
  };
  return { taskId: "default", status: "idle", connection: "connected", revision: 0, controlGeneration: 0, controlPending: false, eventSequence: 0 };
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") return json(response, 200, { pairingRequired: false, voice: { available: false }, scope: { maxEffect: "commit", allowCommit: true, explicit: true } });
  if (url.pathname === "/api/phone/state") return json(response, 200, { snapshot: snapshot(), events: [] });
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    if (!firstDefaultCommandId && command.taskId === "default" && (command.kind === "text" || command.kind === "speech_final")) {
      firstDefaultCommandId = command.commandId;
      materialized = true;
      return json(response, 503, { error: { code: "COMMAND_IN_FLIGHT", message: "isolated receipt is delayed" } });
    }
    if (command.taskId === "default" && command.kind === "text") {
      materialized = true;
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "new task accepted" }, snapshot: snapshot(), events: [] });
    }
    return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "normal command accepted" }, snapshot: snapshot(), events: [] });
  }
  const receiptMatch = /^\/api\/phone\/commands\/([^/]+)$/u.exec(url.pathname);
  if (receiptMatch && request.method === "GET") {
    if (!receiptReady || receiptMatch[1] !== firstDefaultCommandId) return json(response, 404, { error: { code: "COMMAND_NOT_FOUND", message: "receipt delayed" } });
    return json(response, 200, { receipt: { commandId: firstDefaultCommandId, status: "applied", message: "canonical task recovered" }, snapshot: snapshot(), events: [] });
  }
  if (url.pathname === "/api/phone/tasks/new" && request.method === "POST") {
    reservations += 1;
    return json(response, 201, { taskId: "unexpected-reservation" });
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
    window.LIGHTSPEAKER_CONFIG = { storageNamespace: "default-receipt-e2e", voiceTranscriptConfirmation: false };
    sessionStorage.setItem("lightspeaker.phone.session.v1:default-receipt-e2e", JSON.stringify({ sessionToken: "fixture", csrfToken: "fixture", deviceId: "fixture-device", sessionId: "fixture-session" }));
    sessionStorage.setItem("lightspeaker.phone.task.v1:default-receipt-e2e", "default");
    window.confirm = () => true;
    class MockRecognition { constructor() { window.__mockRecognition = this; } start() { this.onstart?.(); } stop() { this.onend?.(); } abort() { this.onend?.(); } }
    window.SpeechRecognition = MockRecognition; window.webkitSpeechRecognition = MockRecognition;
  })()` });
  await cdp.command("Page.reload", { ignoreCache: true });
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'idle'", "idle default page");
  await evaluate(cdp, "(() => { const scope = document.querySelector('#taskScope'); scope.value = 'ask_before_commit'; scope.dispatchEvent(new Event('change', { bubbles: true })); const input = document.querySelector('#taskInput'); input.value = '首次隔离委托'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#taskForm').requestSubmit(); })()");
  await waitFor(() => commands.length === 1, "first default command");
  const firstId = commands[0].commandId;
  assert.equal(commands[0].taskId, "default");
  assert.equal(commands[0].scope?.mode, "ask_before_commit");

  await evaluate(cdp, "(() => { const input = document.querySelector('#taskInput'); input.value = '改写但不应重复创建'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#taskForm').requestSubmit(); })()");
  await evaluate(cdp, "document.querySelector('#micButton').click();");
  await waitFor(cdp, "window.__mockRecognition !== undefined", "mock recognition retry");
  await evaluate(cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '语音也不能重复创建' }, isFinal: true }] });");
  await delay(250);
  assert.equal(commands.length, 1, "text/voice retries must not create another default command while receipt is unknown");
  assert.equal(commands[0].commandId, firstId);

  receiptReady = true;
  await waitFor(cdp, `sessionStorage.getItem('lightspeaker.phone.task.v1:default-receipt-e2e') === '${canonicalTaskId}'`, "canonical task receipt recovery");
  assert.equal(firstDefaultCommandId, firstId, "receipt lookup must use the original command id");
  assert.equal(commands.length, 1, "receipt recovery must not replay the command");

  mode = "canonical";
  await evaluate(cdp, "(() => { const input = document.querySelector('#taskInput'); input.value = '正常后续要求'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#taskForm').requestSubmit(); })()");
  await waitFor(() => commands.length === 2, "normal canonical revision");
  assert.equal(commands[1].taskId, canonicalTaskId, "normal path remains bound to canonical task");

  mode = "terminal";
  await cdp.command("Page.reload", { ignoreCache: true });
  await waitFor(cdp, "document.querySelector('#newTaskButton') && !document.querySelector('#newTaskButton').disabled", "terminal new-task control");
  await evaluate(cdp, "document.querySelector('#newTaskButton').click()");
  await waitFor(cdp, "document.querySelector('#taskScope') && !document.querySelector('#taskScope').disabled", "terminal scope selector");
  await evaluate(cdp, "(() => { const scope = document.querySelector('#taskScope'); scope.value = 'ask_before_commit'; scope.dispatchEvent(new Event('change', { bubbles: true })); const input = document.querySelector('#taskInput'); input.value = '终态后的提交前确认委托'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#taskForm').requestSubmit(); })()");
  await waitFor(() => commands.length === 3, "terminal new task command");
  assert.equal(reservations, 0, "idle/terminal flows must not make an early read reservation");
  assert.equal(commands[2].taskId, "default");
  assert.equal(commands[2].scope?.mode, "ask_before_commit");
  console.log(JSON.stringify({ ok: true, testId: "mobile-default-command-receipt-e2e-v1", viewport: { width: 390, height: 844 }, checks: ["idle-scope-before-first-command", "unknown-receipt-no-text-replay", "unknown-receipt-no-voice-replay", "same-command-receipt-recovers-canonical-task", "normal-canonical-path", "terminal-scope-before-first-command", "no-early-read-reservation"], commandCount: commands.length, receiptCommandIdMatched: firstDefaultCommandId === firstId }));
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
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (await read()) return;
    await delay(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function delay(ms) { return new Promise((resolveDelay) => setTimeout(resolveDelay, ms)); }
