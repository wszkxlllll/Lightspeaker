#!/usr/bin/env node

/**
 * Formal phone voice smoke test. It never opens a real microphone: Edge uses
 * an explicitly supplied synthetic 16 kHz WAV through its fake media flag.
 * The script pairs against the running Host, approves that one device from the
 * loopback management API, clicks the production page's mic button, and reads
 * the resulting public transcript/status. It does not print tokens or keys.
 */
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { once } from "node:events";

const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args["base-url"] ?? "http://127.0.0.1:4790").replace(/\/$/u, "");
const audio = resolve(String(args.audio ?? "E:/Lightspeaker-asr-synthetic-20261219.wav"));
const timeoutMs = Number(args.timeout ?? 30_000);
if (!(await isFile(audio))) fail("synthetic WAV is missing; generate a 16 kHz mono PCM16 test file first");

const cdpModule = await import(await resolveCdpModule());
const { CdpClient, listDevToolsPages, waitForDevToolsActivePort } = cdpModule;
const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const profile = await mkdtemp("E:/Lightspeaker-fake-media-");
let child;
let cdp;
let port;
let removeDialogListener = () => undefined;
let disclosureShown = false;

try {
  const challenge = await request(`${baseUrl}/api/pairing/challenge`);
  const token = new URL(challenge.pairingUrl).searchParams.get("pair");
  if (!token) fail("Host did not return a pairing token");
  child = spawn(edge, [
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
  ], { stdio: "ignore", windowsHide: true });
  const endpoint = await waitForDevToolsActivePort(profile, undefined, 15_000);
  port = endpoint.port;
  const page = await waitForPageTarget(port, baseUrl, 15_000);
  cdp = await CdpClient.connect(String(page.webSocketDebuggerUrl));
  await cdp.command("Page.enable");
  removeDialogListener = cdp.onEvent((event) => {
    if (event.method !== "Page.javascriptDialogOpening") return;
    disclosureShown = true;
    void cdp.command("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
  });
  await cdp.command("Runtime.enable");
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  const requestId = await waitForPairingRequest(baseUrl, 10_000);
  await request(`${baseUrl}/api/pairing/requests/${encodeURIComponent(requestId)}`, { method: "POST", headers: { origin: new URL(baseUrl).origin }, body: { action: "approve" } });
  await waitForDom(cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", timeoutMs);

  // The normal path establishes a real Host task first so speech onset can
  // exercise pause. `--skip-task` keeps this run ASR-only: speech_final then
  // creates the first Host task, avoiding a model/browser scenario when the
  // purpose is only to verify audio -> Qwen -> transcript.
  if (!args["skip-task"]) {
    await evaluate(cdp, "document.querySelector('#taskInput').value = '合成语音链路测试，请等待我的下一条修改'; document.querySelector('#taskForm').requestSubmit();");
    await waitForDom(cdp, "sessionStorage.getItem('lightspeaker.phone.task.v1') && sessionStorage.getItem('lightspeaker.phone.task.v1') !== 'default'", timeoutMs);
  }

  const before = await evaluate(cdp, "({ voice: document.querySelector('#voiceStatus')?.textContent || '', task: document.querySelector('#taskStatus')?.textContent || '' })");
  await evaluate(cdp, "document.querySelector('#micButton')?.click()");
  const listening = await waitForDomValue(cdp, "document.querySelector('#voiceStatus')?.textContent || ''", /收音|转写|语音/u, timeoutMs);
  const partial = await waitForDomValue(cdp, "document.querySelector('#transcriptText')?.textContent || ''", /查|东|馆|参观|安排/u, timeoutMs);
  await delay(2_500);
  await evaluate(cdp, "document.querySelector('#micButton')?.click()");
  const finalVoice = await waitForDomValue(cdp, "document.querySelector('#voiceStatus')?.textContent || ''", /已收到完整转写|已转写/u, timeoutMs);
  const transcript = await waitForDomValue(cdp, "document.querySelector('#transcriptText')?.textContent || ''", /查|东|馆|参观|安排/u, timeoutMs);
  const status = await evaluate(cdp, "({ voice: document.querySelector('#voiceStatus')?.textContent || '', transcript: document.querySelector('#transcriptText')?.textContent || '', task: document.querySelector('#taskStatus')?.textContent || '', taskId: sessionStorage.getItem('lightspeaker.phone.task.v1') || '', viewport: { width: innerWidth, height: innerHeight }, metrics: window.__LIGHTSPEAKER_VOICE_METRICS__ || {} })");
  console.log(JSON.stringify({ syntheticAudio: true, fakeMediaFlag: true, paired: true, disclosureShown, before, listening, partial, finalVoice, transcript, status }));
} finally {
  removeDialogListener();
  cdp?.close();
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit").catch(() => undefined);
  }
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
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
