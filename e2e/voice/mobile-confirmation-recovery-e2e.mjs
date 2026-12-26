#!/usr/bin/env node

/**
 * Isolated web regression for confirmation-capture recovery.  It feeds noise,
 * an empty final, and non-confirmation finals before a later exact “确认”, then
 * checks that only the explicit speech_final is sent.  It also checks that a
 * pause/cancel outcome_unknown receipt is retried only after a second explicit
 * button click.  No Host, microphone, account, or business side effect is used.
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
let snapshot = {
  taskId: "default", status: "idle", connection: "connected", revision: 0,
  controlGeneration: 0, controlPending: false, eventSequence: 0,
};
let pauseAttempts = 0;
let cancelAttempts = 0;

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") {
    return json(response, 200, { pairingRequired: false, voice: { available: false }, scope: { maxEffect: "commit", allowCommit: true, explicit: true } });
  }
  if (url.pathname === "/api/phone/state") return json(response, 200, { snapshot: { ...snapshot }, events: [] });
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    if (command.kind === "speech_final") {
      snapshot = {
        taskId: "confirmation-recovery-task", status: "working", connection: "connected", revision: 0,
        controlGeneration: 0, controlPending: false, eventSequence: 1,
        scope: { mode: command.scope?.mode, maxEffect: "commit", allowCommit: true, explicit: true },
      };
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "新任务已开始" }, snapshot: { ...snapshot }, events: [] });
    }
    if (command.kind === "urgent_stop") {
      pauseAttempts += 1;
      if (pauseAttempts === 1) {
        return json(response, 503, { error: { code: "COMMAND_IN_FLIGHT", message: "暂停回执暂未确认" } });
      }
      snapshot = { ...snapshot, status: "paused", controlPending: false, controlGeneration: 1, latestNotice: "任务已暂停。" };
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已暂停" }, snapshot: { ...snapshot }, events: [] });
    }
    if (command.kind === "cancel") {
      cancelAttempts += 1;
      if (cancelAttempts === 1) {
        return json(response, 503, { error: { code: "COMMAND_IN_FLIGHT", message: "结束回执暂未确认" } });
      }
      snapshot = { ...snapshot, status: "cancelled", controlPending: false, latestNotice: "任务已取消，电脑不会再继续操作。" };
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已结束" }, snapshot: { ...snapshot }, events: [] });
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
    window.LIGHTSPEAKER_CONFIG = { storageNamespace: "confirmation-recovery-e2e", voiceTranscriptConfirmation: true };
    sessionStorage.setItem("lightspeaker.phone.session.v1:confirmation-recovery-e2e", JSON.stringify({ sessionToken: "fixture", csrfToken: "fixture", deviceId: "fixture-device", sessionId: "fixture-session" }));
    sessionStorage.setItem("lightspeaker.phone.task.v1:confirmation-recovery-e2e", "default");
    window.confirm = () => true;
    class MockRecognition {
      constructor() { window.__recognitions = window.__recognitions || []; window.__recognitions.push(this); window.__mockRecognition = this; }
      start() { this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    window.SpeechRecognition = MockRecognition; window.webkitSpeechRecognition = MockRecognition;
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: {
      speak(utterance) { utterance.onstart?.(); queueMicrotask(() => utterance.onend?.()); },
      cancel() {}, getVoices() { return []; },
    } });
  })()` });
  await cdp.command("Page.reload", { ignoreCache: true });
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'idle'", "idle phone page");

  await evaluate(cdp, "(() => { const scope = document.querySelector('#taskScope'); scope.value = 'ask_before_commit'; scope.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#micButton').click(); })()");
  await waitFor(cdp, "window.__mockRecognition?.onresult !== undefined", "task recognition");
  await evaluate(cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '查询并整理一项任务' }, isFinal: true }] });");
  await waitFor(cdp, "!document.querySelector('#delegationCard')?.classList.contains('hidden')", "delegation confirmation card");
  await waitFor(cdp, "(window.__recognitions || []).length >= 2", "confirmation recognition after readback");
  await delay(550);

  const rejectedPhrases = ["嗯", "", "我确认一下", "确"];
  for (const phrase of rejectedPhrases) {
    const before = await evaluate(cdp, "(window.__recognitions || []).length");
    await evaluate(cdp, "window.__mockRecognition.onspeechstart?.();");
    const encoded = JSON.stringify(phrase);
    await evaluate(cdp, `window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: ${encoded} }, isFinal: true }] });`);
    await waitFor(cdp, `(window.__recognitions || []).length > ${before}`, `fresh recognition after rejected phrase ${JSON.stringify(phrase)}`);
    assert.equal(commands.filter((command) => command.kind === "speech_final").length, 0, "noise or a non-confirmation phrase must not submit a task command");
  }
  await evaluate(cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '确认' }, isFinal: true }] });");
  try {
    await waitFor(() => commands.filter((command) => command.kind === "speech_final").length === 1, "exact confirmation speech command");
  } catch (error) {
    const diagnostics = await evaluate(cdp, "JSON.stringify({ status: document.querySelector('#voiceStatus')?.textContent, delegation: document.querySelector('#delegationStatus')?.textContent, phase: document.querySelector('#delegationStateLabel')?.textContent, recognitions: (window.__recognitions || []).length, task: document.querySelector('#taskStatus')?.textContent })");
    throw new Error(`${error.message}; diagnostics=${diagnostics}`);
  }
  assert.equal(commands.at(-1)?.text, "查询并整理一项任务", "confirmation must submit the held delegation, not the phrase itself");

  await waitFor(cdp, "document.querySelector('#stopButton') && !document.querySelector('#stopButton').disabled", "pause button");
  await evaluate(cdp, "document.querySelector('#stopButton').click()");
  await waitFor(cdp, "document.querySelector('#stopButton') && !document.querySelector('#stopButton').disabled", "explicit pause retry after unknown receipt");
  assert.equal(commands.filter((command) => command.kind === "urgent_stop").length, 1, "pause must not auto-retry unknown receipt");
  await evaluate(cdp, "document.querySelector('#stopButton').click()");
  await waitFor(() => commands.filter((command) => command.kind === "urgent_stop").length === 2, "explicit pause retry");
  await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('任务已暂停')", "paused result");

  await waitFor(cdp, "document.querySelector('#cancelButton') && !document.querySelector('#cancelButton').disabled", "cancel button");
  await evaluate(cdp, "document.querySelector('#cancelButton').click()");
  await waitFor(cdp, "document.querySelector('#cancelButton') && !document.querySelector('#cancelButton').disabled", "explicit cancel retry after unknown receipt");
  assert.equal(commands.filter((command) => command.kind === "cancel").length, 1, "cancel must not auto-retry unknown receipt");
  await evaluate(cdp, "document.querySelector('#cancelButton').click()");
  await waitFor(() => commands.filter((command) => command.kind === "cancel").length === 2, "explicit cancel retry");
  await waitFor(cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('任务已取消')", "cancelled result");

  console.log(JSON.stringify({ ok: true, testId: "mobile-confirmation-recovery-e2e-v1", viewport: { width: 390, height: 844 }, checks: ["noise-restarts-confirmation-capture", "empty-final-restarts-capture", "nonconfirmation-finals-never-approve", "exact-confirmation-submits-held-delegation", "pause-outcome-unknown-explicit-retry", "cancel-outcome-unknown-explicit-retry"], rejectedPhrases: rejectedPhrases.length, pauseAttempts, cancelAttempts }));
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
