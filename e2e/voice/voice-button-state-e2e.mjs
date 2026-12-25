#!/usr/bin/env node

/**
 * Isolated recording-button state check.
 *
 * The phone page is real and Edge is headless; the Host voice endpoints,
 * microphone and ASR finish response are local fakes.  The finish response is
 * deliberately held open so the test can inspect the button between capture
 * stop and final transcript reconciliation.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const { ManagedBrowserHost } = await import(pathToFileURL(join(projectRoot, "dist", "src", "browser", "index.js")).href);
const staticNames = new Set([
  "index.html",
  "styles.css",
  "app.js",
  "mobile-feedback.js",
  "mobile-feedback-presenter.js",
  "voice-confirmation.js",
  "mobile-recap.js",
  "result-handoff.js",
  "saved-methods.js",
]);

const snapshot = {
  protocol: 1,
  taskId: "default",
  revision: 0,
  controlGeneration: 0,
  status: "idle",
  connection: "connected",
  controlPending: false,
  eventSequence: 0,
};
const sessions = [];
let finishRequests = 0;
let commandRequests = 0;
let releaseFinish;
let finishGate = new Promise((resolveGate) => { releaseFinish = resolveGate; });

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://127.0.0.1");
  if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    response.end(await readFile(join(projectRoot, "web", "index.html")));
    return;
  }
  if (request.method === "GET" && url.pathname.startsWith("/") && staticNames.has(url.pathname.slice(1))) {
    const fileName = url.pathname.slice(1);
    const type = extname(fileName) === ".css" ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
    response.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    response.end(await readFile(join(projectRoot, "web", fileName)));
    return;
  }
  if (url.pathname === "/api/phone/bootstrap" && request.method === "GET") {
    json(response, 200, {
      pairingRequired: false,
      scope: { maxEffect: "read", allowCommit: false },
      voice: { available: true, provider: "本地隔离语音服务" },
      startBackends: ["auto"],
    });
    return;
  }
  if (url.pathname === "/api/phone/state" && request.method === "GET") {
    json(response, 200, { snapshot, events: [] });
    return;
  }
  if (url.pathname === "/api/phone/events" && request.method === "GET") {
    json(response, 200, { snapshot, events: [] });
    return;
  }
  if (url.pathname === "/api/voice/sessions" && request.method === "POST") {
    const session = { sessionId: `voice-state-${sessions.length + 1}`, chunks: 0, finished: false };
    sessions.push(session);
    json(response, 200, { sessionId: session.sessionId, eventCursor: 0 });
    return;
  }
  const voiceMatch = /^\/api\/voice\/sessions\/([^/]+)\/(chunks|finish|cancel)$/u.exec(url.pathname);
  if (voiceMatch && request.method === "POST") {
    const session = sessions.find((item) => item.sessionId === decodeURIComponent(voiceMatch[1]));
    if (!session) {
      json(response, 404, { error: { code: "VOICE_SESSION_NOT_FOUND", message: "voice session missing" } });
      return;
    }
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const action = voiceMatch[2];
    if (action === "chunks") {
      session.chunks += 1;
      json(response, 200, { eventCursor: session.chunks, events: [] });
      return;
    }
    if (action === "cancel") {
      session.cancelled = true;
      json(response, 200, { eventCursor: session.chunks, events: [] });
      return;
    }
    finishRequests += 1;
    await finishGate;
    session.finished = true;
    json(response, 200, {
      eventCursor: session.chunks + 1,
      transcript: "查询本地隔离页面",
      events: [{ sequence: session.chunks + 1, event: { type: "transcript_updated", segment: { state: "final", text: "查询本地隔离页面" } } }],
    });
    return;
  }
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    commandRequests += 1;
    json(response, 200, {
      receipt: { commandId: `command-${commandRequests}`, status: "accepted", message: "accepted" },
      snapshot: { ...snapshot, taskId: "task-voice-state", status: "working", eventSequence: commandRequests },
      events: [],
    });
    return;
  }
  json(response, 404, { error: { code: "NOT_FOUND", message: "fixture route missing" } });
});

const preload = `(() => {
  sessionStorage.clear();
  const localSession = JSON.stringify({ sessionToken: "local-session", csrfToken: "local-csrf" });
  sessionStorage.setItem("lightspeaker.phone.session.v1", localSession);
  sessionStorage.setItem("lightspeaker.phone.session.v1:loopback", localSession);
  window.confirm = () => true;
  class FakeUtterance { constructor(text) { this.text = String(text || ""); this.volume = 1; } }
  class FakeSynthesis { speak(utterance) { utterance.onstart?.(); } cancel() {} }
  Object.defineProperty(window, "SpeechSynthesisUtterance", { value: FakeUtterance, configurable: true });
  Object.defineProperty(window, "speechSynthesis", { value: new FakeSynthesis(), configurable: true });
  window.__fakeAudio = { processor: undefined };
  const fakeStream = { getTracks() { return [{ stop() {} }]; } };
  const fakeMedia = { async getUserMedia() { return fakeStream; } };
  try {
    if (!navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: fakeMedia, configurable: true });
    else navigator.mediaDevices.getUserMedia = fakeMedia.getUserMedia;
  } catch {}
  class FakeAudioContext {
    constructor() { this.sampleRate = 16_000; this.destination = {}; this.audioWorklet = undefined; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      const processor = { onaudioprocess: undefined, connect() {}, disconnect() {} };
      window.__fakeAudio.processor = processor;
      return processor;
    }
    async resume() {}
    async close() {}
  }
  Object.defineProperty(window, "AudioContext", { value: FakeAudioContext, configurable: true });
  Object.defineProperty(window, "webkitAudioContext", { value: FakeAudioContext, configurable: true });
  window.__fakeAudio.emit = (level) => {
    const processor = window.__fakeAudio.processor;
    if (!processor?.onaudioprocess) return false;
    const samples = new Float32Array(2048);
    samples.fill(Number(level) || 0);
    processor.onaudioprocess({ inputBuffer: { getChannelData() { return samples; } } });
    return true;
  };
})();`;

let browser;
try {
  await once(server.listen(0, "127.0.0.1"), "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await ManagedBrowserHost.start({ url: `${origin}/`, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: preload });
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
    screenWidth: 390,
    screenHeight: 844,
  });
  await browser.page.options.cdp.command("Page.reload", { ignoreCache: true });
  await waitFor(() => evaluate("!document.querySelector('#taskCard')?.classList.contains('hidden')"), "task view");
  await evaluate("(() => { const checkbox = document.querySelector('#transcriptionConfirm'); if (checkbox?.checked) { checkbox.click(); } })()");
  await click("#micButton");
  await waitFor(() => evaluate("Boolean(window.__fakeAudio.processor?.onaudioprocess)"), "server capture");
  await waitFor(() => evaluate("document.querySelector('#micButton')?.getAttribute('aria-pressed') === 'true'"), "active recording button");
  await evaluate("window.__fakeAudio.emit(0.12)");
  const activeState = await buttonState();
  assert.equal(activeState.mainPressed, "true");
  assert.equal(activeState.mainDisabled, false);
  assert.equal(activeState.activeIcon, "block");
  assert.equal(activeState.idleIcon, "none");

  await click("#micButton");
  await waitFor(() => finishRequests === 1, "finish request started");
  const finishingState = await buttonState();
  assert.equal(finishingState.mainPressed, "false", "end click clears pressed state immediately");
  assert.equal(finishingState.mainDisabled, true, "main button is locked while finish is pending");
  assert.equal(finishingState.followupDisabled, true, "follow-up button shares the finish lock");
  assert.equal(finishingState.mainLabel, "正在结束语音委托…");
  assert.equal(finishingState.mainBusy, "true");
  assert.equal(finishingState.activeIcon, "none", "stop icon disappears immediately");
  assert.notEqual(finishingState.idleIcon, "none", "idle microphone returns immediately");
  await click("#micButton");
  await click("#followupMicButton");
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 120));
  assert.equal(finishRequests, 1, "a second tap cannot submit another finish");
  assert.equal(sessions.length, 1, "a second tap cannot start another session");

  releaseFinish();
  await waitFor(() => evaluate("document.querySelector('#micButton')?.getAttribute('aria-busy') === 'false' && !document.querySelector('#micButton')?.disabled"), "finish reconciliation");
  const idleState = await buttonState();
  assert.equal(idleState.mainPressed, "false");
  assert.equal(idleState.mainDisabled, false);
  assert.equal(idleState.followupDisabled, false);
  assert.equal(idleState.mainLabel, "点按说话");
  assert.equal(idleState.mainBusy, "false");
  assert.notEqual(idleState.idleIcon, "none");
  assert.equal(idleState.activeIcon, "none");
  assert.equal(sessions[0].finished, true);
  assert.equal(commandRequests, 1, "the final transcript is submitted once after finish");
  console.log(JSON.stringify({ ok: true, testId: "voice-button-state-e2e-v1", checks: ["active-stop-icon", "immediate-idle-icon", "finish-lock", "single-finish", "post-transcript-reset"], viewport: { width: 390, height: 844 } }));
} finally {
  await browser?.close();
  if (server.listening) server.close();
}

async function click(selector) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
}

async function buttonState() {
  return evaluate(`(() => {
    const main = document.querySelector('#micButton');
    const followup = document.querySelector('#followupMicButton');
    return {
      mainPressed: main?.getAttribute('aria-pressed'),
      mainDisabled: Boolean(main?.disabled),
      followupDisabled: Boolean(followup?.disabled),
      mainLabel: document.querySelector('#micButtonLabel')?.textContent,
      mainBusy: main?.getAttribute('aria-busy'),
      idleIcon: getComputedStyle(main?.querySelector('.voice-icon-idle')).display,
      activeIcon: getComputedStyle(main?.querySelector('.voice-icon-active')).display,
    };
  })()`);
}

async function waitFor(read, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (last) return last;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
  }
  throw new Error(`timed out waiting for ${label}; last=${String(last)}`);
}

async function evaluate(expression) {
  const result = await browser.page.options.cdp.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result?.exceptionDetails) throw new Error(`browser evaluation failed: ${expression}`);
  return result?.result?.value;
}
