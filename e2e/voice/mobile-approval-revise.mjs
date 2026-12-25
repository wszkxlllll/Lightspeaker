#!/usr/bin/env node

/**
 * Button-only voice safety path.  A completed approval playback may be
 * interrupted by speech, but the onset is deliberately unbound from the
 * approval.  The Host must invalidate the old card first; the final transcript
 * is always an ordinary revision, including the word “同意”.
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
let revision = 0;
let controlGeneration = 0;
let currentApproval = "approval-old";
let currentTitle = "旧确认：保存上午安排";
let currentStatus = "waiting_user";

function approvalView(id, title) {
  return {
    approvalId: id,
    operationId: `operation-${id}`,
    title,
    consequence: "确认后会保存隔离测试安排。",
    fields: [{ label: "对象", value: "隔离测试安排" }],
    completeness: { complete: true, missing: [], uncertain: [] },
    speechComplete: true,
    buttonAvailable: true,
    voiceAvailable: false,
    expiresAt: Date.now() + 60_000,
  };
}

function snapshot() {
  return {
    taskId: "task-approval-revise",
    status: currentStatus,
    connection: "connected",
    revision,
    controlGeneration,
    approval: currentApproval ? approvalView(currentApproval, currentTitle) : undefined,
    playback: currentApproval ? { playbackId: `playback-${currentApproval}`, approvalId: currentApproval, revision, state: "ended", text: "请确认保存安排" } : undefined,
    eventSequence: commands.length,
  };
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") return json(response, 200, { pairingRequired: false, voice: { available: false }, scope: { maxEffect: "commit", allowCommit: true } });
  if (url.pathname === "/api/phone/state") return json(response, 200, { snapshot: snapshot(), events: [] });
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    if (command.kind === "speech_onset") {
      assert.equal(command.approvalId, undefined, "button-only revision onset must not bind approval");
      assert.equal(command.playbackId, undefined, "button-only revision onset must not bind playback");
      currentApproval = undefined;
      currentTitle = "";
      currentStatus = "paused";
      controlGeneration += 1;
    } else if (command.kind === "speech_final") {
      assert.equal(command.approvalId, undefined, "revision transcript must not carry approval id");
      assert.equal(command.playbackId, undefined, "revision transcript must not carry playback id");
      revision += 1;
      controlGeneration += 1;
      currentApproval = command.text === "改到明天" ? "approval-new" : "approval-after-agree";
      currentTitle = command.text === "改到明天" ? "新确认：改到明天" : "改口后的新确认";
      currentStatus = "waiting_user";
    }
    return json(response, 200, { receipt: { commandId: command.commandId, status: "accepted", message: "synthetic" }, snapshot: snapshot() });
  }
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
  await waitFor(browser.page.options.cdp, "document.querySelector('#approvalTitle')?.textContent.includes('旧确认')", "old approval card");
  await evaluate(browser.page.options.cdp, "document.querySelector('#micButton').click();");
  await waitFor(browser.page.options.cdp, "window.__mockRecognition !== undefined", "mock recognition");

  await speak(browser.page.options.cdp, "改到明天", 0);
  await waitFor(browser.page.options.cdp, "document.querySelector('#approvalTitle')?.textContent.includes('新确认')", "new revised approval");
  const firstOnset = commands.find((command) => command.kind === "speech_onset");
  const firstFinal = commands.find((command) => command.kind === "speech_final");
  assert.equal(firstOnset?.approvalId, undefined);
  assert.equal(firstOnset?.playbackId, undefined);
  assert.equal(firstFinal?.approvalId, undefined);
  assert.equal(firstFinal?.playbackId, undefined);
  assert.equal(commands.some((command) => command.kind === "approve"), false, "revision must not create an approval command");

  await speak(browser.page.options.cdp, "同意", 2);
  await waitFor(browser.page.options.cdp, "document.querySelector('#approvalTitle')?.textContent.includes('改口后的新确认')", "safe revision after agree");
  const agreeCommands = commands.slice(2);
  assert.equal(agreeCommands.some((command) => command.kind === "approve"), false, "同意 must remain a revision in button-only mode");
  assert.equal(agreeCommands.find((command) => command.kind === "speech_onset")?.approvalId, undefined);
  assert.equal(agreeCommands.find((command) => command.kind === "speech_final")?.approvalId, undefined);
  console.log(JSON.stringify({ ok: true, checks: ["ended-playback-revision-only-onset", "old-approval-invalidated", "new-revision-card", "agree-never-approves", "no-approval-binding"], commandKinds: commands.map((command) => command.kind), revision }));
} finally {
  await browser?.close();
  server.close();
}

async function speak(client, text, expectedOnsetIndex) {
  const before = commands.length;
  await evaluate(client, "window.__mockRecognition.onspeechstart?.();");
  await waitFor(() => commands.length > before, "speech onset command", 8_000);
  await evaluate(client, `window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: ${JSON.stringify(text)} }, isFinal: true }] });`);
  await waitFor(() => commands.slice(before).some((command) => command.kind === "speech_final"), "speech final command", 8_000);
  const onset = commands.slice(before).find((command) => command.kind === "speech_onset");
  if (!onset || expectedOnsetIndex < 0) throw new Error("speech onset was not recorded");
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(clientOrRead, expressionOrLabel, labelOrTimeout, maybeTimeout) {
  if (typeof clientOrRead === "function") {
    const read = clientOrRead;
    const label = expressionOrLabel;
    const timeout = labelOrTimeout;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await read()) return;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  }
  const client = clientOrRead;
  const expression = expressionOrLabel;
  const label = labelOrTimeout;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
