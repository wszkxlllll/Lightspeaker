#!/usr/bin/env node

/**
 * Formal Host working-task interruption run.
 *
 * The Host, PhoneApi, Interaction, browser execution and real Qwen voice
 * adapter are production implementations. Only the OpenAI Responses HTTP
 * endpoint is controlled: its first response is delayed so a real phone voice
 * onset can cancel it; the next response returns a valid structured finish.
 * No external write or mailbox is used.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrivateWorkspace, requestOwnedHostShutdown, spawnOwnedHost } from "../support/lifecycle.mjs";
import { CONTROLLED_RESPONSES_PATH, CONTROLLED_SAMPLE_FACTS, controlledAnswerForContext, controlledModelEnvironment, controlledResponsesEndpoint, inspectControlledContext, readSelectedEnvironment, summarizeErrorMessage, summarizeProcessOutput, waitForUnansweredRequest } from "../support/controlled-responses.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const args = parseArgs(process.argv.slice(2));
const node = String(args.node ?? process.env.LIGHTSPEAKER_NODE ?? process.execPath);
const hostEntry = String(args["host-entry"] ?? process.env.LIGHTSPEAKER_HOST_ENTRY ?? "dist/src/host/main.js");
const tsxLoader = String(args["tsx-loader"] ?? process.env.LIGHTSPEAKER_TSX_LOADER ?? "");
const envFile = String(args["env-file"] ?? process.env.LIGHTSPEAKER_ENV_FILE ?? "");
const audio = String(args.audio ?? process.env.LIGHTSPEAKER_SYNTHETIC_AUDIO ?? "");
if (!envFile) throw new Error("mobile-host-slow-controlled: pass --env-file or LIGHTSPEAKER_ENV_FILE; no private path is embedded");
if (!audio) throw new Error("mobile-host-slow-controlled: pass --audio or LIGHTSPEAKER_SYNTHETIC_AUDIO for the synthetic WAV");
const hostEntryIsTypeScript = /\.tsx?$/iu.test(hostEntry);
if (hostEntryIsTypeScript && !tsxLoader) throw new Error("mobile-host-slow-controlled: a TypeScript Host entry requires --tsx-loader or LIGHTSPEAKER_TSX_LOADER");
const selectedEnvironment = readSelectedEnvironment(await readFile(envFile, "utf8"), ["DASHSCOPE_API_KEY", "DASHSCOPE_WORKSPACE_ID", "DASHSCOPE_REALTIME_ASR_ENDPOINT"]);
if (!selectedEnvironment.DASHSCOPE_API_KEY || (!selectedEnvironment.DASHSCOPE_WORKSPACE_ID && !selectedEnvironment.DASHSCOPE_REALTIME_ASR_ENDPOINT)) {
  throw new Error("mobile-host-slow-controlled: env file has no complete Qwen realtime ASR configuration");
}
const workspace = await createPrivateWorkspace("lightspeaker-mobile-working-");
const outputDir = workspace.path("artifacts");
await mkdir(outputDir, { recursive: true });
const hostData = workspace.path("host-data");
const hostTrace = workspace.path("host-trace.jsonl");
const modelUsage = workspace.path("model-usage.jsonl");
const evidencePath = workspace.path("evidence.json");
const releaseFile = workspace.path("model-gate.txt");
const requests = [];
const unexpectedRequests = [];
const contextEvidence = [];
let host;
let fakeMedia;
let modelServer;
let pageServer;
let hostPort;
let modelPort;
let pagePort;
let phase = "startup";
let fakeOutput = { stdout: "", stderr: "" };
let testSucceeded = false;
let fakeExit;

function delay(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
function collect(child, { retainStdout = false, retainStderr = false } = {}) {
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  child.stdout?.on("data", (chunk) => {
    const text = String(chunk);
    stdoutBytes += Buffer.byteLength(text, "utf8");
    if (retainStdout) stdout += text;
  });
  child.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    stderrBytes += Buffer.byteLength(text, "utf8");
    if (retainStderr) stderr += text;
  });
  return { get stdout() { return stdout; }, get stderr() { return stderr; }, get stdoutBytes() { return stdoutBytes; }, get stderrBytes() { return stderrBytes; } };
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch { /* Host is still starting */ }
    await delay(250);
  }
  throw new Error("timed out waiting for " + url);
}

function controlledResponse(index) {
  const summary = index === 1 ? "旧受控响应（若仍被采纳则说明暂停失败）" : undefined;
  return {
    id: "controlled-response-" + index,
    object: "response",
    status: "completed",
    output: [{
      type: "message",
      content: [{ type: "output_text", text: JSON.stringify({ kind: "finish", status: "success", summary }) }],
    }],
    usage: { input_tokens: 10, output_tokens: 12, total_tokens: 22 },
  };
}

async function listenLocal(server) {
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address !== "object" || !Number.isInteger(address.port)) throw new Error("local test server did not expose an ephemeral port");
  return address.port;
}

async function reservePort() {
  const probe = createServer();
  const port = await listenLocal(probe);
  await new Promise((resolvePromise, reject) => probe.close((error) => error ? reject(error) : resolvePromise()));
  return port;
}

try {
  phase = "model-server-starting";
  modelServer = createServer(async (request, response) => {
    const requestPath = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method !== "POST" || requestPath !== CONTROLLED_RESPONSES_PATH) {
      unexpectedRequests.push({ method: request.method ?? "", path: requestPath });
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* provider will see a valid response below */ }
    const index = requests.length + 1;
    const record = {
      index,
      receivedAt: new Date().toISOString(),
      path: requestPath,
      model: typeof body.model === "string" ? body.model : "unknown",
      inputCount: Array.isArray(body.input) ? body.input.length : 0,
      hasTools: Array.isArray(body.tools) && body.tools.length > 0,
      aborted: false,
      clientClosed: false,
      responseSent: false,
    };
    requests.push(record);
    request.on("aborted", () => { record.aborted = true; });
    response.on("close", () => { if (!response.writableEnded) record.clientClosed = true; });
    if (index === 1) await delay(8_000);
    else await delay(100);
    if (record.aborted || record.clientClosed) return;
    const context = inspectControlledContext(body.input);
    contextEvidence.push({ index, ...context });
    const answer = index === 1 ? "旧受控响应（若仍被采纳则说明暂停失败）" : controlledAnswerForContext(context);
    if (answer === undefined) {
      response.writeHead(422, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: { code: "CONTROLLED_CONTEXT_MISSING" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    record.responseSent = true;
    const payload = controlledResponse(index);
    payload.output[0].content[0].text = JSON.stringify({ kind: "finish", status: "success", summary: answer });
    response.end(JSON.stringify(payload));
  });
  modelPort = await listenLocal(modelServer);
  const modelOrigin = `http://127.0.0.1:${modelPort}`;
  const expectedModelEndpoint = controlledResponsesEndpoint(modelOrigin);
  phase = "page-server-starting";
  pageServer = createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://127.0.0.1").pathname !== "/") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>受控慢推理公开页面</title></head><body><main><h1>${CONTROLLED_SAMPLE_FACTS.place}参观安排</h1><p id="notice">公开示例信息：${CONTROLLED_SAMPLE_FACTS.place}的参观时间为${CONTROLLED_SAMPLE_FACTS.schedule}，入口在${CONTROLLED_SAMPLE_FACTS.entrance}。</p><p id="status">查询页面已就绪。</p></main></body></html>`);
  });
  pagePort = await listenLocal(pageServer);
  hostPort = await reservePort();

  phase = "host-starting";
  const hostArgs = [
    ...(hostEntryIsTypeScript ? ["--import", tsxLoader] : []),
    "scripts/run-host.cjs", hostEntry,
    "--port", String(hostPort),
    "--data-dir", hostData,
    "--model", "gpt-6.1-terra",
    "--max-turns", "4",
    "--browser-url", "http://127.0.0.1:" + pagePort + "/",
    "--approved-origin", "http://127.0.0.1:" + pagePort,
    "--agent-trace-file", hostTrace,
    "--model-usage-file", modelUsage,
  ];
  host = spawnOwnedHost(node, hostArgs, {
    cwd: root,
    env: { ...controlledModelEnvironment(process.env, selectedEnvironment, expectedModelEndpoint), NODE_USE_ENV_PROXY: "0", HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
  });
  collect(host);
  await waitForHttp("http://127.0.0.1:" + hostPort + "/api/pairing/challenge", 30_000);

  phase = "fake-media-starting";
  fakeMedia = spawn(node, ["e2e/voice/formal-host-fake-media.mjs", "--base-url", "http://127.0.0.1:" + hostPort, "--audio", audio, "--release-file", releaseFile, "--wait-result", "--timeout", "90000"], {
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  fakeOutput = collect(fakeMedia, { retainStdout: true, retainStderr: true });
  phase = "fake-media-running";
  const fakeExitPromise = once(fakeMedia, "exit").then(([code]) => code);
  const gateOutcome = await Promise.race([
    waitForUnansweredRequest(requests, 30_000).then(() => "first-request"),
    fakeExitPromise.then((code) => ({ kind: "exit", code })),
    delay(120_000).then(() => "timeout"),
  ]);
  if (gateOutcome === "first-request") {
    phase = "first-model-request-received";
    await writeFile(releaseFile, "go\n", "utf8");
    phase = "voice-gate-released";
    fakeExit = await fakeExitPromise;
  } else if (gateOutcome === "timeout") {
    await writeFile(releaseFile, "abort\n", "utf8").catch(() => undefined);
    throw new Error("formal fake-media first-model-request gate timed out");
  } else {
    fakeExit = gateOutcome.code;
  }
  phase = "fake-media-finished";
  const outputLine = fakeOutput.stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1) ?? "{}";
  const fakeResult = parseFakeResult(outputLine);
  if (fakeExit !== 0) throw new Error(`formal fake-media failed: ${fakeResult.errorCode ?? "UNKNOWN_STAGE"}`);
  const commandKinds = fakeResult?.status?.commands?.map((command) => command.kind) ?? [];
  const evidence = {
    controlledModel: true,
    hostImplementation: "src/host/main.ts + HostRuntime + PhoneApi + Interaction + BrowserExecution",
    voiceImplementation: "real Qwen provider configured from the explicit environment file",
    media: "Edge fake-device-for-media-stream with generated public Chinese WAV",
    hostPort,
    modelPort,
    pagePort,
    modelEndpoint: expectedModelEndpoint,
    hostExit: fakeExit,
    modelRequests: requests,
    contextEvidence,
    unexpectedModelRequests: unexpectedRequests,
    commandKinds,
    fakeResult,
    fakeDiagnostics: summarizeProcessOutput(fakeOutput.stderr),
    assertions: {
      atLeastTwoModelRequests: requests.length >= 2,
      oldRequestAborted: requests[0]?.aborted === true || requests[0]?.clientClosed === true,
      realSpeechOnsetReachedPhone: commandKinds.includes("speech_onset"),
      reviseReachedHost: commandKinds.includes("speech_final"),
      latestResultVisible: typeof fakeResult?.status?.result === "string" && fakeResult.status.result.includes("故宫博物院") && fakeResult.status.result.includes("午门"),
      contextBoundAnswer: contextEvidence.some((item) => item.index === 2 && item.hasRevisionRequirement && item.hasObservationFacts),
    },
  };
  phase = "evidence-written";
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + "\n", "utf8");
  assert.equal(evidence.assertions.atLeastTwoModelRequests, true, "controlled Host did not issue a second model request");
  assert.equal(evidence.assertions.oldRequestAborted, true, "old delayed model request was not observed as aborted/closed");
  assert.equal(evidence.assertions.realSpeechOnsetReachedPhone, true, "phone did not send a speech onset during working task");
  assert.equal(evidence.assertions.reviseReachedHost, true, "voice revision did not reach Host");
  assert.equal(evidence.assertions.latestResultVisible, true, "latest controlled result was not visible on the phone");
  assert.equal(evidence.assertions.contextBoundAnswer, true, "second model request did not contain the revised requirement and current page facts");
  testSucceeded = true;
  console.log(JSON.stringify({ ok: true, evidence: evidencePath, assertions: evidence.assertions, modelRequests: requests.map(({ index, model, inputCount, hasTools, aborted, clientClosed }) => ({ index, model, inputCount, hasTools, aborted, clientClosed })), commandKinds }));
} catch (error) {
  if (fakeMedia && fakeMedia.exitCode === null) {
    await writeFile(releaseFile, "abort\n", "utf8").catch(() => undefined);
    await Promise.race([once(fakeMedia, "exit"), delay(10_000)]).catch(() => undefined);
  }
  const fakeDiagnostic = parseFakeResult(fakeOutput.stdout.trim().split(/\r?\n/u).filter(Boolean).at(-1) ?? "{}");
  const failure = {
    ok: false,
    phase,
    error: summarizeErrorMessage(error),
    modelServerListening: modelPort !== undefined,
    modelEndpointPath: CONTROLLED_RESPONSES_PATH,
    modelRequestsObserved: requests.length,
    unexpectedModelRequests: unexpectedRequests,
    modelRequestDiagnostics: requests.map(({ index, path, model, inputCount, hasTools, aborted, clientClosed, responseSent }) => ({ index, path, model, inputCount, hasTools, aborted, clientClosed, responseSent })),
    hostExit: host?.exitCode ?? null,
    fakeExit: fakeExit ?? fakeMedia?.exitCode ?? null,
    fakeStage: fakeDiagnostic.stage ?? null,
    fakeErrorCode: fakeDiagnostic.errorCode ?? null,
    fakeDiagnostics: summarizeProcessOutput(fakeOutput.stderr),
    evidence: evidencePath,
  };
  await writeFile(evidencePath, JSON.stringify(failure, null, 2) + "\n", "utf8").catch(() => undefined);
  console.error(JSON.stringify(failure));
  process.exitCode = 1;
} finally {
  if (fakeMedia && fakeMedia.exitCode === null) {
    await writeFile(releaseFile, "abort\n", "utf8").catch(() => undefined);
    await Promise.race([once(fakeMedia, "exit"), delay(10_000)]).catch(() => undefined);
  }
  if (fakeMedia && fakeMedia.exitCode === null) {
    console.error("mobile-host-slow-controlled: fake-media runner did not exit; no force-kill was attempted");
  }
  let hostShutdownError;
  if (host && host.exitCode === null) {
    try {
      await requestOwnedHostShutdown(host);
    } catch (error) {
      hostShutdownError = error instanceof Error ? error : new Error(String(error));
      console.error(`mobile-host-slow-controlled: graceful Host IPC shutdown failed: ${hostShutdownError.message}`);
    }
  }
  await new Promise((resolvePromise) => pageServer?.close(() => resolvePromise())).catch(() => undefined);
  await new Promise((resolvePromise) => modelServer?.close(() => resolvePromise())).catch(() => undefined);
  if (hostShutdownError === undefined && testSucceeded && (!fakeMedia || fakeMedia.exitCode !== null)) {
    await workspace.cleanup();
  } else {
    console.error(`mobile-host-slow-controlled: retaining owned workspace for manual recovery: ${workspace.root}`);
  }
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) throw new Error(`unexpected argument: ${item}`);
    const key = item.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) { result[key] = next; index += 1; }
    else result[key] = true;
  }
  return result;
}

function parseFakeResult(line) {
  try { return JSON.parse(line); } catch { return { ok: false, stage: "fake-output-invalid", errorCode: "FAKE_OUTPUT_INVALID" }; }
}
