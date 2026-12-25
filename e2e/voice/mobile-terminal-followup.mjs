#!/usr/bin/env node

/**
 * Browser-level mobile regression: a completed task starts a fresh read-only
 * task when the user submits a follow-up, and a new approval moves focus to
 * the accessible card instead of leaving focus in the old composer.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const staticFiles = new Map([
  ["/", "index.html"], ["/index.html", "index.html"], ["/styles.css", "styles.css"],
  ["/app.js", "app.js"], ["/mobile-feedback.js", "mobile-feedback.js"], ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"], ["/voice-confirmation.js", "voice-confirmation.js"],
]);
const commands = [];
let taskCreated = false;
let reservationCount = 0;
const approval = {
  approvalId: "approval-followup",
  operationId: "operation-followup",
  title: "确认保存新安排",
  consequence: "确认后会保存隔离测试安排。",
  fields: [{ label: "对象", value: "隔离测试安排" }],
  completeness: { complete: true, missing: [], uncertain: [] },
  speechComplete: false,
  buttonAvailable: true,
  voiceAvailable: false,
  expiresAt: Date.now() + 60_000,
};
const oldSnapshot = {
  taskId: "task-old",
  status: "completed",
  connection: "connected",
  revision: 1,
  controlGeneration: 0,
  scope: { mode: "ask_before_commit", maxEffect: "commit", allowCommit: true, explicit: true },
  result: { outcome: "succeeded", text: "上一项已完成", verified: true },
  eventSequence: 0,
};

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") return json(response, 200, { pairingRequired: false, voice: { available: false }, scope: { maxEffect: "commit", allowCommit: true } });
  if (url.pathname === "/api/phone/state") {
    return json(response, 200, { snapshot: taskCreated ? { ...oldSnapshot, taskId: "task-new", status: "waiting_user", revision: 0, controlGeneration: 0, scope: { mode: "read", maxEffect: "commit", allowCommit: false, explicit: true }, approval } : oldSnapshot, events: [] });
  }
  if (url.pathname === "/api/phone/tasks/new" && request.method === "POST") {
    reservationCount += 1;
    taskCreated = true;
    return json(response, 201, { taskId: "pending-followup" });
  }
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    taskCreated = true;
    return json(response, 200, {
      receipt: { commandId: command.commandId, status: "accepted", message: "synthetic" },
      snapshot: { ...oldSnapshot, taskId: "task-new", status: "waiting_user", revision: 0, controlGeneration: 0, scope: { mode: "read", maxEffect: "commit", allowCommit: false, explicit: true }, approval },
    });
  }
  if (url.pathname === "/api/phone/playback" && request.method === "POST") return json(response, 200, { applied: true, snapshot: { ...oldSnapshot, taskId: "task-new", status: "waiting_user", approval } });
  const file = staticFiles.get(url.pathname);
  if (!file) return response.writeHead(404).end();
  const body = await readFile(join(projectRoot, "web", file));
  const extension = extname(file);
  const contentType = extension === ".css" ? "text/css; charset=utf-8" : extension === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  browser = await ManagedBrowserHost.start({ url: "about:blank", approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    sessionStorage.setItem("lightspeaker.phone.session.v1", JSON.stringify({ sessionToken: "synthetic-session", csrfToken: "synthetic-csrf" }));
    sessionStorage.setItem("lightspeaker.phone.feedback-mode.v1", "silent");
    window.confirm = () => true;
    class MockRecognition {
      constructor() { window.__mockRecognition = this; }
      start() { this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    window.SpeechRecognition = MockRecognition;
    window.webkitSpeechRecognition = MockRecognition;
  })()` });
  await browser.page.navigate(`${origin}/`);
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(browser.page.options.cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", "task page");

  await evaluate(browser.page.options.cdp, "document.querySelector('#micButton').click();");
  await waitFor(browser.page.options.cdp, "window.__mockRecognition !== undefined", "mock recognition");
  await evaluate(browser.page.options.cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '上一项之后只查看新内容' }, isFinal: true }] });");
  await waitFor(() => commands.find((command) => command.kind === "speech_final"), Boolean, 8_000, "terminal voice follow-up");
  const voiceCommand = commands.find((command) => command.kind === "speech_final");
  assert.equal(voiceCommand.taskId, "task-old", "terminal voice follow-up must use the finished task id");
  assert.equal(voiceCommand.scope, undefined, "terminal voice follow-up must not carry the old scope");
  assert.equal(reservationCount, 0, "terminal voice follow-up must not reserve a separate task");

  taskCreated = false;
  commands.length = 0;
  reservationCount = 0;
  await evaluate(browser.page.options.cdp, "sessionStorage.removeItem('lightspeaker.phone.task.v1'); location.reload();");
  await waitFor(browser.page.options.cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", "task page after voice reset");
  await evaluate(browser.page.options.cdp, "document.querySelector('#taskInput').value='结果后的新查看要求'; document.querySelector('#taskForm').requestSubmit();");
  await waitFor(() => commands.find((command) => command.kind === "text"), Boolean, 8_000, "follow-up command");
  const textCommand = commands.find((command) => command.kind === "text");
  assert.equal(textCommand.taskId, "task-old", "terminal follow-up must send directly to the finished task id");
  assert.equal(textCommand.scope, undefined, "terminal follow-up must not carry the old scope");
  assert.equal(reservationCount, 0, "terminal follow-up must not reserve a separate task first");
  await waitFor(browser.page.options.cdp, "document.querySelector('#approvalCard') && !document.querySelector('#approvalCard').classList.contains('hidden')", "approval card");
  const focus = await evaluate(browser.page.options.cdp, "({ id: document.activeElement?.id || '', title: document.querySelector('#approvalTitle')?.textContent || '', approveDisabled: document.querySelector('#approveButton')?.disabled, reviseLabel: document.querySelector('#approvalReviseButton')?.textContent || '' })");
  assert.equal(focus.id, "approvalTitle", "new approval must be reachable by focus");
  assert.equal(focus.approveDisabled, false, "complete approval must keep the explicit button available");
  assert.match(focus.reviseLabel, /改口/u);
  console.log(JSON.stringify({ ok: true, checks: ["terminal-text-follow-up-direct-command", "terminal-voice-follow-up-direct-command", "old-scope-not-forwarded", "no-reservation-before-follow-up", "approval-focus", "explicit-approval-button", "accessible-revise-control"], focus }));
} finally {
  await browser?.close();
  server.close();
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(clientOrRead, expressionOrPredicate, labelOrTimeout, maybeLabel) {
  if (typeof clientOrRead === "function") {
    const read = clientOrRead;
    const predicate = expressionOrPredicate;
    const timeout = labelOrTimeout;
    const label = maybeLabel;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await read();
      if (predicate(value)) return value;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  }
  const client = clientOrRead;
  const expression = expressionOrPredicate;
  const label = labelOrTimeout;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
