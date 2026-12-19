#!/usr/bin/env node

/**
 * Formal phone voice smoke test. It never opens a real microphone: Edge uses
 * an explicitly supplied synthetic 16 kHz WAV through its fake media flag.
 * The script pairs against the running Host, approves that one device from the
 * loopback management API, clicks the production page's mic button, and reads
 * the resulting public transcript/status. It does not print tokens or keys.
 */
import { access, mkdir, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createPrivateWorkspace, closeOwnedEdge, spawnOwnedEdge } from "../support/lifecycle.mjs";

const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args["base-url"] ?? "http://127.0.0.1:4790").replace(/\/$/u, "");
const audio = resolve(String(args.audio ?? "E:/Lightspeaker-asr-synthetic-20261219.wav"));
const releaseFile = args["release-file"] === undefined ? undefined : resolve(String(args["release-file"]));
const timeoutMs = Number(args.timeout ?? 30_000);
if (!(await isFile(audio))) fail("synthetic WAV is missing; generate a 16 kHz mono PCM16 test file first");

const cdpModule = await import(await resolveCdpModule());
const { CdpClient, listDevToolsPages, waitForDevToolsActivePort } = cdpModule;
const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const workspace = await createPrivateWorkspace("lightspeaker-fake-media-");
const profile = workspace.path("edge-profile");
await mkdir(profile);
let child;
let cdp;
let browserCdp;
let port;
let removeDialogListener = () => undefined;
let disclosureShown = false;
let cleanupPromise;
let phase = "startup";

function cleanupOwnedEdge() {
  if (cleanupPromise !== undefined) return cleanupPromise;
  cleanupPromise = (async () => {
    removeDialogListener();
    cdp?.close();
    let closeError;
    try {
      if (!browserCdp && child && child.exitCode === null) {
        const endpoint = await waitForDevToolsActivePort(profile, undefined, 2_000);
        browserCdp = await CdpClient.connect(endpoint.browserWebSocketUrl);
      }
      if (browserCdp) await closeOwnedEdge({ browserCdp, child, profileRoot: profile, workspaceRoot: workspace.root });
      else if (child && child.exitCode === null) throw new Error("owned Edge has no browser CDP socket for graceful shutdown");
    } catch (error) {
      closeError = error instanceof Error ? error : new Error(String(error));
    }
    if (closeError !== undefined) {
      console.error(`formal-host-fake-media: owned Edge cleanup failed: ${closeError.message}`);
      process.exitCode = 1;
    } else {
      await workspace.cleanup();
    }
  })();
  return cleanupPromise;
}

const onSignal = (code) => {
  void cleanupOwnedEdge().then(() => process.exit(code), (error) => {
    console.error(`formal-host-fake-media: signal cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
};
process.once("SIGINT", () => onSignal(130));
process.once("SIGTERM", () => onSignal(143));

try {
  phase = "pairing";
  const challenge = await request(`${baseUrl}/api/pairing/challenge`);
  const token = new URL(challenge.pairingUrl).searchParams.get("pair");
  if (!token) fail("Host did not return a pairing token");
  child = spawnOwnedEdge(edge, [
    "--headless=new",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-gpu",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${audio}`,
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=390,844",
    `${baseUrl}/?pair=${encodeURIComponent(token)}&voiceSource=synthetic`,
  ], { profileRoot: profile, workspaceRoot: workspace.root });
  const endpoint = await waitForDevToolsActivePort(profile, undefined, 15_000);
  port = endpoint.port;
  browserCdp = await CdpClient.connect(endpoint.browserWebSocketUrl);
  const page = await waitForPageTarget(port, baseUrl, 15_000);
  cdp = await CdpClient.connect(String(page.webSocketDebuggerUrl));
  await cdp.command("Page.enable");
  removeDialogListener = cdp.onEvent((event) => {
    if (event.method !== "Page.javascriptDialogOpening") return;
    disclosureShown = true;
    void cdp.command("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
  });
  await cdp.command("Runtime.enable");
  await cdp.command("Runtime.evaluate", { expression: `(() => {
    window.__LIGHTSPEAKER_PHONE_COMMANDS__ = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const request = args[0];
      const init = args[1];
      const url = typeof request === 'string' ? request : request?.url || '';
      if (String(url).includes('/api/phone/commands') && init?.body) {
        try {
          const body = JSON.parse(init.body);
          window.__LIGHTSPEAKER_PHONE_COMMANDS__.push({ kind: body.kind, taskId: body.taskId, approvalId: body.approvalId, playbackId: body.playbackId, revision: body.revision, controlGeneration: body.controlGeneration });
        } catch { /* command body is not part of this diagnostic */ }
      }
      return originalFetch(...args);
    };
  })()` });
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  const requestId = await waitForPairingRequest(baseUrl, 10_000);
  await request(`${baseUrl}/api/pairing/requests/${encodeURIComponent(requestId)}`, { method: "POST", headers: { origin: new URL(baseUrl).origin }, body: { action: "approve" } });
  await waitForDom(cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", timeoutMs);
  phase = "paired";

  // The normal path establishes a real Host task first so speech onset can
  // exercise pause. `--skip-task` keeps this run ASR-only: speech_final then
  // creates the first Host task, avoiding a model/browser scenario when the
  // purpose is only to verify audio -> Qwen -> transcript.
  if (!args["skip-task"]) {
    await evaluate(cdp, "document.querySelector('#taskInput').value = '合成语音链路测试，请等待我的下一条修改'; document.querySelector('#taskForm').requestSubmit();");
    await waitForDom(cdp, "sessionStorage.getItem('lightspeaker.phone.task.v1') && sessionStorage.getItem('lightspeaker.phone.task.v1') !== 'default'", timeoutMs);
    phase = "task-submitted";
  }

  if (releaseFile !== undefined) {
    phase = "waiting-for-first-model-request";
    await waitForRelease(releaseFile, timeoutMs);
  }

  const before = await evaluate(cdp, "({ voice: document.querySelector('#voiceStatus')?.textContent || '', task: document.querySelector('#taskStatus')?.textContent || '' })");
  const voiceStartedAt = await evaluate(cdp, "performance.now()");
  phase = "microphone-starting";
  await evaluate(cdp, "document.querySelector('#micButton')?.click()");
  const listening = await waitForDomValue(cdp, "document.querySelector('#voiceStatus')?.textContent || ''", /收音|转写|语音/u, timeoutMs);
  phase = "transcription-listening";
  const partial = await waitForDomValue(cdp, "document.querySelector('#transcriptText')?.textContent || ''", /查|东|馆|参观|安排/u, timeoutMs);
  phase = "transcription-partial";
  await delay(2_500);
  await evaluate(cdp, "document.querySelector('#micButton')?.click()");
  const finalVoice = await waitForDomValue(cdp, "document.querySelector('#voiceStatus')?.textContent || ''", /已收到完整转写|已转写/u, timeoutMs);
  phase = "transcription-final";
  const finalTranscriptAt = await evaluate(cdp, "performance.now()");
  const transcript = await waitForDomValue(cdp, "document.querySelector('#transcriptText')?.textContent || ''", /查|东|馆|参观|安排/u, timeoutMs);
  if (args["wait-result"]) {
    phase = "result-waiting";
    await waitForResultProjection(cdp, timeoutMs);
  }
  const status = await evaluate(cdp, `({ voice: document.querySelector('#voiceStatus')?.textContent || '', transcript: document.querySelector('#transcriptText')?.textContent || '', task: document.querySelector('#taskStatus')?.textContent || '', result: document.querySelector('#resultText')?.textContent || '', taskId: sessionStorage.getItem('lightspeaker.phone.task.v1') || '', viewport: { width: innerWidth, height: innerHeight }, metrics: window.__LIGHTSPEAKER_VOICE_METRICS__ || {}, commands: window.__LIGHTSPEAKER_PHONE_COMMANDS__ || [], pageVoiceStartAt: ${Number(voiceStartedAt) || 0}, pageFinalTranscriptAt: ${Number(finalTranscriptAt) || 0}, pageOnsetToFinalMs: ${(Number(finalTranscriptAt) || 0) - (Number(voiceStartedAt) || 0)} })`);
  phase = "success";
  console.log(JSON.stringify({ ok: true, stage: phase, syntheticAudio: true, fakeMediaFlag: true, paired: true, disclosureShown, before, listening, partial, finalVoice, transcript, status }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, stage: phase, errorCode: classifyFakeError(error) }));
  process.exitCode = 1;
} finally {
  await cleanupOwnedEdge();
}

async function waitForPairingRequest(base, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await request(`${base}/api/pairing/sessions`);
    const pending = Array.isArray(result.pending) ? result.pending : [];
    const newest = pending.reduce((latest, item) => !latest || Number(item.createdAt ?? 0) > Number(latest.createdAt ?? 0) ? item : latest, undefined);
    if (newest?.requestId) return newest.requestId;
    await delay(150);
  }
  fail("phone pairing request did not arrive");
}

async function waitForPageTarget(portNumber, expectedBaseUrl, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const pages = await listDevToolsPages(portNumber);
    const page = pages.find((item) => item.type === "page" && typeof item.webSocketDebuggerUrl === "string" && typeof item.url === "string" && item.url.startsWith(expectedBaseUrl));
    if (page) return page;
    await delay(100);
  }
  fail("browser page target did not become ready");
}

async function waitForDom(client, expression, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await evaluate(client, expression);
    if (value) return value;
    await delay(200);
  }
  fail(`browser condition timed out: ${expression}`);
}

async function waitForResultProjection(client, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await evaluate(client, "({ resultVisible: Boolean(document.querySelector('#resultCard') && !document.querySelector('#resultCard').classList.contains('hidden')), status: document.querySelector('#taskStatus')?.textContent || '', result: document.querySelector('#resultText')?.textContent || '' })");
    if (state?.resultVisible) return state;
    const status = String(state?.status ?? "");
    if (/partial|部分/u.test(status)) fail("result partial: terminal status was partial");
    if (/failed|失败|不足|错误/u.test(status)) fail("result failed: terminal status was failed");
    await delay(200);
  }
  fail("result projection timed out");
}

async function waitForDomValue(client, expression, pattern, timeout) {
  const deadline = Date.now() + timeout;
  let value = "";
  while (Date.now() < deadline) {
    value = String(await evaluate(client, expression) ?? "");
    if (pattern.test(value)) return value;
    await delay(250);
  }
  fail(`browser text timed out: ${expression}; last=${value.slice(0, 120)}`);
}

async function waitForRelease(file, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const marker = await readFile(file, "utf8").catch(() => "");
    if (marker.trim() === "go") return;
    if (marker.trim() === "abort") fail("first model request was not received before the voice gate closed");
    await delay(100);
  }
  fail("first model request release timed out");
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function request(url, options = {}) {
  const response = await fetch(url, { method: options.method ?? "GET", headers: options.body === undefined ? options.headers : { "content-type": "application/json", ...(options.headers ?? {}) }, body: options.body === undefined ? undefined : JSON.stringify(options.body), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${body?.error?.message ?? body?.error ?? "request_failed"}`);
  return body;
}

async function resolveCdpModule() {
  const dist = resolve("dist/src/browser/cdp.js");
  try { await access(dist); return `file:///${dist.replaceAll("\\", "/")}`; } catch { return new URL("../../.tmp-host-build/browser/cdp.js", import.meta.url).href; }
}

async function isFile(path) { try { return (await stat(path)).isFile(); } catch { return false; } }
function delay(ms) { return new Promise((resolveDelay) => setTimeout(resolveDelay, ms)); }
function parseArgs(argv) { const result = {}; for (let i = 0; i < argv.length; i += 1) { const item = argv[i]; if (!item.startsWith("--")) fail(`unexpected argument: ${item}`); const key = item.slice(2); const next = argv[i + 1]; if (next && !next.startsWith("--")) { result[key] = next; i += 1; } else result[key] = true; } return result; }
function fail(message) { throw new Error(`formal-host-fake-media: ${message}`); }
function classifyFakeError(error) {
  const message = String(error instanceof Error ? error.message : error);
  if (phase === "pairing" || phase === "startup") return message.includes("pairing") ? "PAIRING_FAILED" : "FAKE_MEDIA_START_FAILED";
  if (phase === "waiting-for-first-model-request") return "FIRST_MODEL_REQUEST_GATE_FAILED";
  if (phase.startsWith("transcription") || phase === "microphone-starting") return "TRANSCRIPTION_FAILED";
  if (/partial|部分/u.test(message)) return "RESULT_PARTIAL";
  if (/failed|失败|不足|错误/u.test(message)) return "RESULT_FAILED";
  if (phase === "result-waiting") return "RESULT_WAIT_TIMEOUT";
  return "FORMAL_FAKE_MEDIA_FAILED";
}
