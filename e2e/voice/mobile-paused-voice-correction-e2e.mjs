#!/usr/bin/env node

/**
 * Isolated phone-page regression for correcting an already paused task.  The
 * original request remains task-owned; a paused correction binds locally to
 * that task and sends only speech_final after ASR.  Empty/error ASR paths keep
 * the task paused and leave a retry path.  No real phone, Host, account, or
 * business service is used.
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
const taskId = "task-shanghai-library";
const originalRequest = "查询上海图书馆东馆少儿区周六开放时间，保留原任务";
const commands = [];
let speechFinalCount = 0;
let snapshot = {
  taskId,
  status: "working",
  connection: "connected",
  revision: 0,
  controlGeneration: 0,
  controlPending: false,
  eventSequence: 1,
  userRequest: originalRequest,
  transcript: { utteranceId: "original-utterance", revision: 0, text: originalRequest, final: true },
  scope: { mode: "ask_before_commit", maxEffect: "commit", allowCommit: true, explicit: true },
};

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
    assert.equal(command.taskId, taskId, "paused voice correction must stay on the original task");
    if (command.kind === "urgent_stop") {
      snapshot = { ...snapshot, status: "paused", controlPending: false, controlGeneration: 1, latestNotice: "任务已暂停。" };
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "任务已暂停" }, snapshot: { ...snapshot }, events: [] });
    }
    if (command.kind === "speech_onset") {
      return json(response, 409, { error: { code: "UNEXPECTED_PAUSE_ONSET", message: "暂停后的改口不应再次发送暂停控制" } });
    }
    if (command.kind === "speech_final") {
      speechFinalCount += 1;
      assert.equal(command.text, "周六少儿区改为下午开放，并保留原任务", "correction transcript must be the new requirement");
      snapshot = {
        ...snapshot,
        status: "working",
        revision: 1,
        controlGeneration: 2,
        controlPending: false,
        eventSequence: 2,
        transcript: { utteranceId: command.utteranceId, revision: 1, text: command.text, final: true },
        latestNotice: "已收到改口，正在继续原任务。",
      };
      return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已按改口继续原任务" }, snapshot: { ...snapshot }, events: [] });
    }
    return json(response, 200, { receipt: { commandId: command.commandId, status: "applied", message: "已收到" }, snapshot: { ...snapshot }, events: [] });
  }
  if (url.pathname === "/api/phone/tasks/new" && request.method === "POST") {
    return json(response, 409, { error: { code: "UNEXPECTED_NEW_TASK", message: "暂停改口不应创建新任务" } });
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
    window.LIGHTSPEAKER_CONFIG = { storageNamespace: "paused-voice-correction-e2e", voiceTranscriptConfirmation: true };
    sessionStorage.setItem("lightspeaker.phone.session.v1:paused-voice-correction-e2e", JSON.stringify({ sessionToken: "fixture", csrfToken: "fixture", deviceId: "fixture-device", sessionId: "fixture-session" }));
    sessionStorage.setItem("lightspeaker.phone.task.v1:paused-voice-correction-e2e", "${taskId}");
    window.confirm = () => true;
    class MockRecognition {
      constructor() { window.__recognitions = window.__recognitions || []; window.__recognitions.push(this); window.__mockRecognition = this; }
      start() { this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    window.SpeechRecognition = MockRecognition; window.webkitSpeechRecognition = MockRecognition;
  })()` });
  await cdp.command("Page.reload", { ignoreCache: true });
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'working'", "original working task");
  assert.equal(await evaluate(cdp, "document.querySelector('#taskTitle')?.textContent || ''"), "正在处理");

  await evaluate(cdp, "document.querySelector('#stopButton').click()");
  await waitFor(cdp, "document.querySelector('#phoneApp')?.dataset.taskState === 'paused'", "durable paused task");
  assert.equal(commands.filter((command) => command.kind === "urgent_stop").length, 1);

  await evaluate(cdp, "document.querySelector('#micButton').click()");
  await waitFor(cdp, "window.__mockRecognition?.onresult !== undefined", "paused correction recognition");
  await evaluate(cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '' }, isFinal: true }] });");
  await delay(150);
  assert.equal(speechFinalCount, 0, "empty ASR final must not revise or cancel the paused task");
  assert.equal(snapshot.status, "paused");
  assert.match(String(await evaluate(cdp, "document.querySelector('#voiceStatus')?.textContent || ''")), /没有得到完整转写/u);

  await evaluate(cdp, "window.__mockRecognition.onerror?.({ error: 'network' })");
  await waitFor(cdp, "(document.querySelector('#voiceStatus')?.textContent || '').includes('语音不可用')", "ASR error fallback");
  await evaluate(cdp, "document.querySelector('#micButton').click()");
  await waitFor(cdp, "(window.__recognitions || []).length >= 2 && window.__mockRecognition?.onresult !== undefined", "retry correction recognition");
  await evaluate(cdp, "window.__mockRecognition.onspeechstart?.(); window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '周六少儿区改为下午开放，并保留原任务' }, isFinal: true }] });");
  await waitFor(() => speechFinalCount === 1, "paused correction speech_final");
  assert.equal(commands.filter((command) => command.kind === "speech_onset").length, 0, "paused correction must not send a second pause control");
  assert.equal(commands.filter((command) => command.kind === "speech_final").length, 1);
  assert.equal(commands.filter((command) => command.kind === "text").length, 0);
  assert.equal(snapshot.taskId, taskId);
  assert.equal(snapshot.userRequest, originalRequest, "original task request remains task-owned");
  assert.equal(snapshot.status, "working", "Host continues the original task after correction");
  assert.equal(snapshot.revision, 1, "correction advances the original task revision");
  console.log(JSON.stringify({ ok: true, testId: "mobile-paused-voice-correction-e2e-v1", viewport: { width: 390, height: 844 }, checks: ["original-task-kept", "pause-before-correction", "empty-asr-keeps-paused", "asr-error-retry", "no-second-speech-onset-pause", "speech-final-same-task", "original-request-preserved", "revision-advanced"], commandKinds: commands.map((command) => command.kind), taskId, speechFinalCount }));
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
