#!/usr/bin/env node

/**
 * voice-start-confirmation-e2e-v1
 *
 * Loads the production phone page in a hidden, isolated Edge and supplies a
 * local Host fixture.  The page, controls, feedback scheduler, and command
 * endpoint are real; microphone/ASR/TTS and business execution are explicit
 * fakes.  No audio is generated and no external API or desktop is touched.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const browserModule = pathToFileURL(join(projectRoot, "dist/src/browser/index.js")).href;
const { ManagedBrowserHost } = await import(browserModule);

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

function idleSnapshot() {
  return {
    protocol: 1,
    taskId: "default",
    revision: 0,
    controlGeneration: 0,
    status: "idle",
    connection: "connected",
    controlPending: false,
    eventSequence: 0,
  };
}

function createFixture() {
  let snapshot = idleSnapshot();
  let taskCounter = 0;
  let voiceAvailable = false;
  let voiceSessionCounter = 0;
  let nextVoiceTranscript;
  const voiceSessions = [];
  const commands = [];

  function reset({ serverVoice = false } = {}) {
    snapshot = idleSnapshot();
    taskCounter = 0;
    voiceAvailable = serverVoice === true;
    voiceSessionCounter = 0;
    nextVoiceTranscript = undefined;
    voiceSessions.length = 0;
    commands.length = 0;
  }

  function taskCommands() {
    return commands.filter((command) => command.kind === "speech_final" || command.kind === "text");
  }

  function responseFor(command) {
    commands.push({ ...command });
    const pause = command.kind === "urgent_stop";
    const revise = snapshot.status === "paused" && command.kind === "speech_final";
    if (pause || revise) {
      assert.equal(command.taskId, snapshot.taskId);
      snapshot = { ...snapshot, status: pause ? "paused" : "working",
        controlGeneration: snapshot.controlGeneration + 1, revision: snapshot.revision + Number(revise),
        progress: undefined, transcript: undefined, eventSequence: snapshot.eventSequence + 1 };
    } else if (command.kind === "speech_final" || command.kind === "text") {
      taskCounter += 1;
      snapshot = {
        ...snapshot,
        taskId: `task-voice-${taskCounter}`,
        status: "working",
        progress: { text: "已收到委托，隔离执行端已开始。" },
        eventSequence: snapshot.eventSequence + 1,
      };
    }
    return {
      receipt: {
        commandId: command.commandId,
        status: pause || revise ? "applied" : "accepted",
        message: "local fixture",
        eventSequence: snapshot.eventSequence,
      },
      snapshot,
      events: [],
    };
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const json = (status, value) => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(value));
    };

    if (url.pathname === "/api/phone/bootstrap") {
      return json(200, {
        pairingRequired: false,
        voice: { available: voiceAvailable, provider: voiceAvailable ? "local fixture ASR" : undefined },
        scope: { maxEffect: "read", allowCommit: false, explicit: true },
        startBackends: ["auto", "edge", "cua"],
      });
    }
    if (url.pathname === "/api/phone/state") return json(200, { snapshot, events: [] });
    if (url.pathname === "/api/phone/events") return json(200, { snapshot, events: [] });
    if (url.pathname === "/api/phone/playback" && request.method === "POST") return json(200, { snapshot, events: [] });
    if (voiceAvailable && url.pathname === "/api/voice/sessions" && request.method === "POST") {
      const session = { sessionId: `voice-session-${++voiceSessionCounter}`, chunks: 0, finished: false };
      voiceSessions.push(session);
      return json(200, { sessionId: session.sessionId, eventCursor: 0 });
    }
    const voiceMatch = /^\/api\/voice\/sessions\/([^/]+)\/(chunks|finish|cancel)$/u.exec(url.pathname);
    if (voiceAvailable && voiceMatch && request.method === "POST") {
      const session = voiceSessions.find((item) => item.sessionId === decodeURIComponent(voiceMatch[1]));
      if (!session) return json(404, { error: { code: "VOICE_SESSION_NOT_FOUND", message: "local voice fixture session missing" } });
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const action = voiceMatch[2];
      if (action === "chunks") {
        session.chunks += 1;
        return json(200, {
          eventCursor: session.chunks,
          events: [{ sequence: session.chunks, event: { type: "transcript_updated", segment: { state: "partial", text: "本地 ASR 正在转写公开查询" } } }],
        });
      }
      if (action === "cancel") {
        session.cancelled = true;
        return json(200, { eventCursor: session.chunks, events: [] });
      }
      session.finished = true;
      const transcript = nextVoiceTranscript ?? (voiceSessions.indexOf(session) === 0 ? "查服务器分支公开页面" : "确认");
      nextVoiceTranscript = undefined;
      return json(200, {
        eventCursor: session.chunks + 1,
        transcript,
        events: [{ sequence: session.chunks + 1, event: { type: "transcript_updated", segment: { state: "final", text: transcript } } }],
      });
    }
    if (url.pathname === "/api/phone/commands" && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return json(200, responseFor(command));
    }
    const receiptMatch = /^\/api\/phone\/commands\/([^/]+)$/u.exec(url.pathname);
    if (receiptMatch && request.method === "GET") {
      const command = commands.find((item) => item.commandId === decodeURIComponent(receiptMatch[1]));
      if (!command) return json(404, { error: { code: "COMMAND_NOT_FOUND", message: "local fixture receipt missing" } });
      return json(200, responseFor({ ...command, duplicate: true }));
    }

    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (!staticNames.has(file)) return response.writeHead(404).end();
    const body = await readFile(join(projectRoot, "web", file)).catch(() => undefined);
    if (body === undefined) return response.writeHead(404).end();
    const extension = extname(file);
    const contentType = extension === ".css"
      ? "text/css; charset=utf-8"
      : extension === ".js"
        ? "text/javascript; charset=utf-8"
        : "text/html; charset=utf-8";
    response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
    response.end(body);
  });

  return {
    server,
    reset,
    get commands() { return commands; },
    taskCommands,
    setNextVoiceTranscript(value) { nextVoiceTranscript = String(value); },
    get voiceSessions() { return voiceSessions; },
    get snapshot() { return snapshot; },
  };
}

const fixture = createFixture();
await once(fixture.server.listen(0, "127.0.0.1"), "listening");
const origin = `http://127.0.0.1:${fixture.server.address().port}`;

const preload = `(() => {
  sessionStorage.clear();
  const localSession = JSON.stringify({ sessionToken: "local-session", csrfToken: "local-csrf" });
  sessionStorage.setItem("lightspeaker.phone.session.v1", localSession);
  sessionStorage.setItem("lightspeaker.phone.session.v1:loopback", localSession);
  window.confirm = () => true;

  class FakeUtterance {
    constructor(text) { this.text = String(text || ""); this.volume = 1; }
  }
  class FakeSynthesis {
    constructor() { this.utterances = []; this.current = undefined; this.cancelCount = 0; }
    speak(utterance) {
      this.utterances.push(utterance);
      this.current = utterance;
      utterance.onstart?.();
    }
    cancel() {
      const current = this.current;
      this.current = undefined;
      this.cancelCount += 1;
      if (current && current.volume !== 0) current.onerror?.({ error: "canceled" });
    }
    endCurrent() {
      const current = this.current;
      this.current = undefined;
      current?.onend?.();
    }
  }
  const speech = new FakeSynthesis();
  Object.defineProperty(window, "SpeechSynthesisUtterance", { value: FakeUtterance, configurable: true });
  Object.defineProperty(window, "speechSynthesis", { value: speech, configurable: true });
  window.__fakeSpeech = speech;

  window.__mockRecognitions = [];
  window.__mockRecognitionStarts = 0;
  class MockRecognition {
    constructor() {
      this.started = false;
      window.__mockRecognitions.push(this);
      window.__mockRecognition = this;
    }
    start() {
      this.started = true;
      window.__mockRecognitionStarts += 1;
      this.onstart?.();
    }
    stop() { this.started = false; this.onend?.(); }
    abort() { this.started = false; this.onend?.(); }
  }
  window.SpeechRecognition = MockRecognition;
  window.webkitSpeechRecognition = MockRecognition;

  window.__fakeAudio = { processor: undefined, stream: undefined };
  const fakeStream = { getTracks() { return [{ stop() {} }]; } };
  const fakeMedia = { async getUserMedia() { window.__fakeAudio.stream = fakeStream; return fakeStream; } };
  try {
    if (!navigator.mediaDevices) Object.defineProperty(navigator, "mediaDevices", { value: fakeMedia, configurable: true });
    else navigator.mediaDevices.getUserMedia = fakeMedia.getUserMedia;
  } catch { /* browser may expose a non-configurable mediaDevices object */ }
  class FakeAudioContext {
    constructor() { this.sampleRate = 16_000; this.destination = {}; this.audioWorklet = undefined; }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      const processor = { onaudioprocess: undefined, connect() {}, disconnect() {} };
      window.__fakeAudio.processor = processor;
      return processor;
    }
    async resume() {}
    async close() {}
  }
  try {
    Object.defineProperty(window, "AudioContext", { value: FakeAudioContext, configurable: true });
    Object.defineProperty(window, "webkitAudioContext", { value: FakeAudioContext, configurable: true });
  } catch { /* keep the browser fallback if the property is not configurable */ }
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
const checks = [];

try {
  // Start on the fixture origin so the current managed-browser build can
  // verify its startup URL provenance.  Install fakes before the first
  // reload; every scenario below then gets a fresh page and fresh session.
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

  await runHappyPath();
  await runStartBackendPath();
  await runServerVoicePath();
  await runServerVoiceRespeakPath();
  await runTimeoutRetainsDraftPath();
  await runCancelAndReplayPath();
  await runRespeakPath();
  await runStrictPhrasePath();
  await runButtonPlaybackConflictPath();
  await runFeedbackModePath("silent");
  await runFeedbackModePath("screen-reader");
  await runDirectPath();

  const result = {
    ok: checks.every((item) => item.passed),
    testId: "voice-start-confirmation-e2e-v1",
    viewport: { width: 390, height: 844 },
    checks,
    boundaries: {
      real: ["production phone page", "hidden Edge mobile viewport", "local HTTP command endpoint"],
      simulated: ["SpeechRecognition events", "speechSynthesis callbacks", "Host execution result"],
      excluded: ["real microphone", "real ASR/TTS API", "real desktop", "real sending or business side effects"],
    },
  };
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await new Promise((resolveClose) => fixture.server.close(() => resolveClose()));
}

async function runHappyPath() {
  const text = "查上海图书馆东馆周末开放时间";
  await openFresh("happy");
  assert.equal(await evaluate("document.querySelector('#transcriptionConfirm')?.checked === true"), true, "transcription confirmation defaults on");
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => evaluate("Boolean(document.querySelector('#delegationCard') && !document.querySelector('#delegationCard').classList.contains('hidden'))"), "delegation card");
  assert.equal(fixture.taskCommands().length, 0, "final transcript must not create a task before confirmation");
  assert.equal(await evaluate("document.querySelector('#delegationDraft')?.textContent"), text, "card keeps the original transcript");
  const beforePlaybackEnd = await evaluate("({ starts: window.__mockRecognitionStarts, spoken: window.__fakeSpeech.utterances.filter((item) => item.text).map((item) => item.text) })");
  assert.equal(beforePlaybackEnd.starts, 1, "confirmation listening must wait for playback completion");
  assert.equal(beforePlaybackEnd.spoken.length, 1, "delegation is read once before confirmation");
  await evaluate("window.__fakeSpeech.endCurrent()");
  await waitFor(() => evaluate("window.__mockRecognitionStarts >= 2"), "automatic confirmation listening");
  await sleep(500);
  await emitFinal("确认");
  await waitFor(() => fixture.taskCommands().length === 1, "single started task");
  const task = fixture.taskCommands()[0];
  assert.equal(task.text, text, "confirmation does not replace the task with the word confirmation");
  assert.equal(fixture.commands.some((command) => command.kind === "approve" || command.kind === "reject"), false, "delegation confirmation is not business approval");
  await emitFinal("确认");
  await sleep(250);
  assert.equal(fixture.taskCommands().length, 1, "late/repeated confirmation cannot submit a second task");
  assert.equal(await evaluate("sessionStorage.getItem('lightspeaker.phone.task.v1') !== 'default'"), true, "confirmed delegation enters a real task state");
  const layout = await evaluate("(() => { const card = document.querySelector('#delegationCard')?.getBoundingClientRect(); const buttons = [...document.querySelectorAll('#delegationCard button')].map((item) => item.getBoundingClientRect()); return { width: innerWidth, height: innerHeight, cardInside: Boolean(card && card.left >= 0 && card.right <= innerWidth + 1), buttonsInside: buttons.every((item) => item.left >= 0 && item.right <= innerWidth + 1) }; })()");
  assert.equal(layout.cardInside, true, "delegation card stays inside the mobile viewport");
  assert.equal(layout.buttonsInside, true, "delegation controls stay inside the mobile viewport");
  checks.push({ name: "default-gate-playback-autolistens-and-confirms-once", passed: true });
}

async function runStartBackendPath() {
  const voiceText = "从本机入口开始公开查询";
  await openFresh("start-backend-voice");
  await selectStartBackend("cua");
  await startRecognition();
  await emitFinal(voiceText);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "backend voice delegation card");
  await evaluate("window.__fakeSpeech.endCurrent()");
  await waitFor(() => evaluate("window.__mockRecognitionStarts >= 2"), "backend voice confirmation listening");
  await sleep(500);
  await emitFinal("确认");
  await waitFor(() => fixture.taskCommands().length === 1, "backend voice task");
  assert.equal(fixture.taskCommands()[0].startBackend, "cua", "voice delegation forwards the selected start backend");

  await openFresh("start-backend-text");
  await selectStartBackend("edge");
  await evaluate(`(() => { const input = document.querySelector('#taskInput'); input.value = '文字入口公开查询'; document.querySelector('#taskForm').requestSubmit(); })()`);
  await waitFor(() => fixture.taskCommands().length === 1, "backend text task");
  assert.equal(fixture.taskCommands()[0].kind, "text", "text path keeps the normal text command");
  assert.equal(fixture.taskCommands()[0].startBackend, "edge", "text delegation forwards the selected start backend");
  checks.push({ name: "start-backend-forwarded-for-voice-and-text", passed: true });
}

async function runServerVoicePath() {
  const text = "查服务器分支公开页面";
  await openFresh("server-qwen", { serverVoice: true });
  await click("#micButton");
  await waitFor(() => evaluate("Boolean(window.__fakeAudio.processor?.onaudioprocess)"), "fake server capture");
  await evaluate("window.__fakeAudio.emit(0.12)");
  await waitFor(() => fixture.voiceSessions[0]?.chunks >= 1, "server voice chunk upload");
  await waitFor(() => evaluate("document.querySelector('#transcriptText')?.textContent.includes('本地 ASR')"), "server partial ASR event");
  await click("#micButton");
  await waitFor(() => fixture.voiceSessions[0]?.finished === true, "server voice finish");
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "server delegation card");
  assert.equal(fixture.taskCommands().length, 0, "Qwen/server final transcript must remain held before confirmation");
  assert.equal(await evaluate(`document.querySelector('#transcriptText')?.textContent === ${JSON.stringify(text)}`), true, "server finish transcript reaches the real transcript projection");
  await click("#delegationReplayButton");
  await sleep(150);
  assert.equal(fixture.voiceSessions.length, 1, "replaying a completed Qwen draft does not reopen the old ASR session");
  assert.equal(fixture.voiceSessions[0].finished, true, "the old Qwen session is released before replay");
  await evaluate("window.__fakeSpeech.endCurrent()");
  await waitFor(async () => fixture.voiceSessions.length >= 2 && await evaluate("Boolean(window.__fakeAudio.processor?.onaudioprocess)"), "automatic server confirmation capture");
  await sleep(500);
  await evaluate("window.__fakeAudio.emit(0.12)");
  await evaluate("window.__fakeAudio.emit(0)");
  await waitFor(() => fixture.voiceSessions[1]?.chunks >= 1, "confirmation chunk upload");
  await waitFor(() => fixture.voiceSessions[1]?.finished === true, "silence-triggered confirmation finish", 5_000);
  await waitFor(() => fixture.taskCommands().length === 1, "server confirmed task", 5_000);
  assert.equal(fixture.taskCommands()[0].text, text, "server confirmation submits the original transcript only");
  assert.equal(fixture.commands.some((command) => command.kind === "approve"), false, "server delegation confirmation is not business approval");
  checks.push({ name: "server-qwen-chunks-finish-silence-and-original-text", passed: true });
  // This path enters a readback without enqueuing the first ASR final. A
  // completed empty drain must not swallow the next correction.
  await waitFor(() => evaluate("document.querySelector('#delegationCard')?.classList.contains('hidden')"), "confirmed task view");
  const activeTask = fixture.snapshot.taskId;
  await click("#stopButton");
  await waitFor(() => evaluate("!document.querySelector('#resumeButton')?.classList.contains('hidden')"), "confirmed pause");
  const correction = "改为只看周日下午开放时间。";
  fixture.setNextVoiceTranscript(correction);
  await click("#micButton");
  await waitFor(() => evaluate("Boolean(window.__fakeAudio.processor?.onaudioprocess)"), "paused correction capture");
  await evaluate("window.__fakeAudio.emit(0.12)");
  await click("#micButton");
  await waitFor(() => fixture.taskCommands().length === 2, "new correction reaches the original task");
  assert.deepEqual(fixture.commands.map(command => command.kind), ["speech_final", "urgent_stop", "speech_final"]);
  assert.equal(fixture.snapshot.taskId, activeTask);
  assert.equal(fixture.snapshot.revision, 1);
  assert.equal(fixture.taskCommands()[1].text, correction);
  assert.notEqual(fixture.taskCommands()[0].utteranceId, fixture.taskCommands()[1].utteranceId);
  checks.push({ name: "server-readback-pause-and-correct-same-task", passed: true });
}

async function runServerVoiceRespeakPath() {
  const replacement = "改说服务器分支第二稿";
  await openFresh("server-qwen-respeak", { serverVoice: true });
  await click("#micButton");
  await waitFor(() => evaluate("Boolean(window.__fakeAudio.processor?.onaudioprocess)"), "fake Qwen re-record capture");
  await evaluate("window.__fakeAudio.emit(0.12)");
  await click("#micButton");
  await waitFor(() => fixture.voiceSessions[0]?.finished === true, "first Qwen draft finish");
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "first Qwen draft card");
  fixture.setNextVoiceTranscript(replacement);
  await click("#delegationRespeakButton");
  await waitFor(async () => fixture.voiceSessions.length >= 2 && await evaluate("Boolean(window.__fakeAudio.processor?.onaudioprocess)"), "Qwen re-record session");
  await evaluate("window.__fakeAudio.emit(0.12)");
  await waitFor(() => fixture.voiceSessions[1]?.chunks >= 1, "Qwen re-record chunk");
  await click("#micButton");
  await waitFor(() => fixture.voiceSessions[1]?.finished === true, "Qwen re-record finish");
  await waitFor(() => evaluate(`document.querySelector('#delegationDraft')?.textContent === ${JSON.stringify(replacement)}`), "Qwen replacement draft");
  assert.equal(fixture.taskCommands().length, 0, "Qwen re-record must remain a draft");
  assert.equal(fixture.voiceSessions[0].finished, true, "the previous Qwen session remains released");
  checks.push({ name: "qwen-respeak-releases-old-session-and-replaces-draft", passed: true });
}

async function runTimeoutRetainsDraftPath() {
  const text = "确认超时后仍保留的公开查询";
  await openFresh("timeout-retains-draft");
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "delegation card before timeout");
  await evaluate("window.__fakeSpeech.endCurrent()");
  await waitFor(() => evaluate("window.__mockRecognitionStarts >= 2"), "confirmation listening before timeout");
  await sleep(9_000);
  assert.equal(await evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), true, "confirmation timeout keeps the draft card available");
  assert.equal(await evaluate(`document.querySelector('#delegationDraft')?.textContent === ${JSON.stringify(text)}`), true, "confirmation timeout keeps the exact original draft");
  const spokenBeforeReplay = await evaluate("window.__fakeSpeech.utterances.filter((item) => item.text).length");
  await click("#delegationReplayButton");
  await waitFor(() => evaluate(`window.__fakeSpeech.utterances.filter((item) => item.text).length >= ${spokenBeforeReplay + 1}`), "timeout draft replay");
  await click("#delegationConfirmButton");
  await waitFor(() => fixture.taskCommands().length === 1, "timeout draft button confirmation");
  assert.equal(fixture.taskCommands()[0].text, text, "timeout recovery confirms the retained original draft");
  checks.push({ name: "confirmation-timeout-retains-draft-for-replay-and-button", passed: true });
}

async function runCancelAndReplayPath() {
  const text = "查公开测试页面";
  await openFresh("cancel-replay");
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "delegation card before replay");
  const spokenBeforeReplay = await evaluate("window.__fakeSpeech.utterances.filter((item) => item.text).length");
  await click("#delegationReplayButton");
  await waitFor(() => evaluate(`window.__fakeSpeech.utterances.filter((item) => item.text).length >= ${spokenBeforeReplay + 1}`), "delegation replay");
  assert.equal(fixture.taskCommands().length, 0, "replay must not start a task");
  await click("#delegationCancelButton");
  await waitFor(() => evaluate("document.querySelector('#delegationCard')?.classList.contains('hidden')"), "delegation cancellation");
  assert.equal(fixture.taskCommands().length, 0, "cancel must leave zero task commands");
  await sleep(250);
  assert.equal(fixture.taskCommands().length, 0, "cancelled playback cannot self-trigger a task");
  checks.push({ name: "replay-cancel-and-no-self-trigger", passed: true });
}

async function runRespeakPath() {
  const firstText = "先查第一个公开页面";
  const secondText = "改成查第二个公开页面";
  await openFresh("respeak");
  await startRecognition();
  await emitFinal(firstText);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "delegation card before re-record");
  await click("#delegationRespeakButton");
  await waitFor(() => evaluate("window.__mockRecognitionStarts >= 2"), "re-record listening");
  await emitFinal(secondText);
  await waitFor(() => evaluate(`document.querySelector('#delegationDraft')?.textContent === ${JSON.stringify(secondText)}`), "replacement delegation draft");
  await evaluate(`(() => { const old = window.__mockRecognitions[0]; old?.onend?.(); old?.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: ${JSON.stringify(firstText)} }, isFinal: true }] }); })()`);
  await sleep(250);
  assert.equal(await evaluate(`document.querySelector('#delegationDraft')?.textContent === ${JSON.stringify(secondText)}`), true, "late old recognition callback cannot replace the new draft");
  assert.equal(fixture.taskCommands().length, 0, "re-record must not start a task");
  await click("#delegationCancelButton");
  await waitFor(() => evaluate("document.querySelector('#delegationCard')?.classList.contains('hidden')"), "re-record cancellation");
  assert.equal(fixture.taskCommands().length, 0, "cancelled replacement must leave zero task commands");
  checks.push({ name: "respeak-replaces-draft-without-dispatch", passed: true });
}

async function runStrictPhrasePath() {
  const text = "查一个公开网页";
  await openFresh("strict-phrase");
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "delegation card before strict phrase");
  await evaluate("window.__fakeSpeech.endCurrent()");
  await waitFor(() => evaluate("window.__mockRecognitionStarts >= 2"), "strict phrase listening");
  await sleep(500);
  await emitFinal("不确认");
  await sleep(350);
  assert.equal(fixture.taskCommands().length, 0, "approval wording must not start a voice delegation");
  assert.equal(fixture.commands.some((command) => command.kind === "approve"), false, "approval wording must not create a business approval");
  await click("#delegationCancelButton");
  checks.push({ name: "strict-confirmation-phrase-does-not-mix-approval", passed: true });
}

async function runButtonPlaybackConflictPath() {
  const text = "按钮确认公开查询";
  await openFresh("button-conflict");
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), "delegation card before button confirmation");
  await click("#delegationConfirmButton");
  await waitFor(() => fixture.taskCommands().length === 1, "button-confirmed task");
  assert.equal(fixture.taskCommands()[0].text, text, "button confirmation sends the held original transcript");
  await evaluate("window.__fakeSpeech.endCurrent()");
  await sleep(250);
  assert.equal(fixture.taskCommands().length, 1, "late playback callback cannot duplicate button confirmation");
  assert.equal(fixture.commands.some((command) => command.kind === "approve"), false, "button delegation confirmation is not business approval");
  checks.push({ name: "button-and-playback-conflict-is-single-dispatch", passed: true });
}

async function runFeedbackModePath(mode) {
  const text = `${mode} 模式下的公开查询`;
  await openFresh(`feedback-${mode}`);
  await evaluate(`(() => { const select = document.querySelector('#feedbackMode'); select.value = ${JSON.stringify(mode)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => evaluate("!document.querySelector('#delegationCard')?.classList.contains('hidden')"), `${mode} delegation card`);
  const spoken = await evaluate("window.__fakeSpeech.utterances.filter((item) => item.text).length");
  assert.equal(spoken, 0, `${mode} mode must not use application speech synthesis`);
  assert.equal(await evaluate("window.__mockRecognitionStarts"), 1, `${mode} mode must not auto-open a second microphone without a real playback end`);
  assert.equal(fixture.taskCommands().length, 0, `${mode} mode still waits for an explicit delegation decision`);
  await click("#delegationCancelButton");
  checks.push({ name: `${mode}-mode-keeps-gate-visible-and-muted`, passed: true });
}

async function runDirectPath() {
  const text = "关闭确认后直接开始公开查询";
  await openFresh("direct");
  await click("#transcriptionConfirm");
  assert.equal(await evaluate("document.querySelector('#transcriptionConfirm')?.checked === false"), true, "setting can be disabled");
  await startRecognition();
  await emitFinal(text);
  await waitFor(() => fixture.taskCommands().length === 1, "direct task start");
  assert.equal(fixture.taskCommands()[0].text, text, "direct mode sends the original transcript once");
  assert.equal(await evaluate("document.querySelector('#delegationCard')?.classList.contains('hidden')"), true, "direct mode has no pending delegation card");
  checks.push({ name: "disabled-setting-direct-send", passed: true });
}

async function openFresh(label, { serverVoice = false } = {}) {
  fixture.reset({ serverVoice });
  await browser.page.options.cdp.command("Page.reload", { ignoreCache: true });
  await waitFor(() => evaluate("document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')"), "task view");
  await evaluate("window.__mockRecognitions.length = 0; window.__mockRecognition = undefined; window.__mockRecognitionStarts = 0; window.__fakeSpeech.utterances.length = 0; window.__fakeSpeech.current = undefined; window.__fakeSpeech.cancelCount = 0;");
}

async function startRecognition() {
  await click("#micButton");
  await waitFor(() => evaluate("window.__mockRecognition !== undefined && window.__mockRecognition.started === true"), "microphone fake");
}

async function emitFinal(text) {
  await evaluate("window.__mockRecognition?.onspeechstart?.()");
  const event = { resultIndex: 0, results: [{ 0: { transcript: text }, isFinal: true }] };
  await evaluate(`window.__mockRecognition?.onresult?.(${JSON.stringify(event)})`);
}

async function click(selector) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
}

async function selectStartBackend(value) {
  await evaluate(`(() => { const select = document.querySelector('#startBackend'); if (!select) throw new Error('start backend selector missing'); select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal(await evaluate("document.querySelector('#startBackend')?.value"), value, `selected start backend is ${value}`);
}

async function waitFor(read, label, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (last) return last;
    await sleep(50);
  }
  let diagnostics = "";
  if (label.includes("task") || label.includes("confirmation")) {
    const pageState = await evaluate("({ voice: document.querySelector('#voiceStatus')?.textContent || '', delegation: document.querySelector('#delegationStatus')?.textContent || '', delegationState: document.querySelector('#delegationCard')?.dataset.state || '', starts: window.__mockRecognitionStarts, recognitions: window.__mockRecognitions.length, currentStarted: window.__mockRecognition?.started || false, spoken: window.__fakeSpeech.utterances.filter((item) => item.text).map((item) => item.text) })").catch(() => undefined);
    diagnostics = `; commands=${JSON.stringify(fixture.commands)}; taskSnapshot=${JSON.stringify(fixture.snapshot)}; page=${JSON.stringify(pageState)}`;
  }
  throw new Error(`timed out waiting for ${label}; last=${String(last)}${diagnostics}`);
}

async function evaluate(expression) {
  const result = await browser.page.options.cdp.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result?.exceptionDetails) throw new Error(`browser evaluation failed: ${expression}`);
  return result?.result?.value;
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
