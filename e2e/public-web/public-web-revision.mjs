#!/usr/bin/env node

/**
 * Formal public-web read-only acceptance harness. It only submits operator
 * text through the real phone protocol; it never supplies answers, selectors,
 * click sequences, approval, or a source to the model.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args["base-url"] ?? "http://127.0.0.1:4791").replace(/\/$/u, "");
const pairingToken = String(args["pairing-token"] ?? tokenFromUrl(String(args["pairing-url"] ?? "")));
const initialTask = await textArgument(args.task, args["task-file"]);
const revisedTask = await textArgument(args.revision, args["revision-file"]);
const outputDir = path.resolve(String(args["output-dir"] ?? path.join("acceptance-data", "public-web")));
const browserUrl = String(args["browser-url"] ?? "");
const timeoutMs = boundedTimeout(args.timeout);
const usageFile = path.resolve(String(args["usage-file"] ?? path.join(outputDir, "model-usage.jsonl")));
if (!pairingToken) fail("需要启动输出中的 --pairing-url 或 --pairing-token。");
if (!initialTask) fail("需要操作者提供 --task；脚本不会替模型编写任务或答案。");
if (!revisedTask) fail("需要操作者提供 --revision；脚本不会替用户设计改口内容。");

await mkdir(outputDir, { recursive: true });
const evidence = {
  schemaVersion: 1,
  runId: randomUUID(),
  startedAt: new Date().toISOString(),
  baseUrl,
  browserUrl,
  modelUsageFile: usageFile,
  initialTask,
  revisedTask,
  pairing: { requested: false, approved: false, session: false },
  commands: [],
  hostHealth: [],
  snapshots: [],
  events: [],
  revision: { sent: false, commandId: undefined, sentAt: undefined, priorEventCount: 0 },
  final: undefined,
};
const evidencePath = path.join(outputDir, `run-${evidence.runId}.json`);
await saveEvidence();

const healthBefore = await request("/api/health");
evidence.hostHealth.push({ at: new Date().toISOString(), ...redactHealth(healthBefore) });
  if ((healthBefore.modelConfigured ?? healthBefore.capabilities?.modelConfigured) !== true) fail("Host 未配置真实模型；本次不把离线路径记为通过。");
await saveEvidence();

const pairingRequest = await request("/api/pairing/request", { method: "POST", body: { token: pairingToken, deviceName: "public-web-acceptance" } });
evidence.pairing.requested = true;
evidence.pairing.requestId = pairingRequest.requestId;
await saveEvidence();
await request(`/api/pairing/requests/${encodeURIComponent(pairingRequest.requestId)}`, { method: "POST", body: { action: "approve" } });
evidence.pairing.approved = true;
const paired = await waitFor(async () => {
  const state = await request(`/api/pairing/requests/${encodeURIComponent(pairingRequest.requestId)}?token=${encodeURIComponent(pairingToken)}`);
  return state.session === undefined ? undefined : state;
}, timeoutMs, "正式配对会话");
const session = paired.session;
evidence.pairing.session = true;
evidence.pairing.deviceId = session.deviceId;
const auth = { Authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
const bootstrap = await request("/api/phone/bootstrap", { headers: auth });
evidence.protocol = { name: bootstrap.protocol, capabilities: bootstrap.capabilities, voice: bootstrap.voice };

const reserved = await request("/api/phone/tasks/new", { method: "POST", headers: auth, body: {} });
let taskId = reserved.taskId;
const initialCommandId = randomUUID();
const submitted = await request("/api/phone/commands", {
  method: "POST",
  headers: auth,
  body: { taskId, kind: "text", commandId: initialCommandId, text: initialTask, revision: 0 },
});
taskId = submitted.snapshot?.taskId ?? taskId;
evidence.commands.push({ at: new Date().toISOString(), kind: "text", commandId: initialCommandId, accepted: submitted.receipt?.status, taskId });
await saveEvidence();

const deadline = Date.now() + timeoutMs;
let cursor = 0;
let revisionSent = false;
let firstModelTurnSeen = false;
while (Date.now() < deadline) {
  const health = await request("/api/health");
  evidence.hostHealth.push({ at: new Date().toISOString(), ...redactHealth(health) });
  const state = await request(`/api/phone/state?taskId=${encodeURIComponent(taskId)}&after=${cursor}`, { headers: auth });
  const snapshot = state.snapshot;
  evidence.snapshots.push({ at: new Date().toISOString(), snapshot: redactSnapshot(snapshot) });
  for (const event of state.events ?? []) {
    cursor = Math.max(cursor, Number(event.sequence ?? 0));
    evidence.events.push(redactEvent(event));
  }
  if (!firstModelTurnSeen && (await readUsage()).length > 0) {
    firstModelTurnSeen = true;
    evidence.firstModelTurnAt = new Date().toISOString();
  }
  if (!revisionSent && firstModelTurnSeen && !["completed", "error"].includes(String(snapshot?.status))) {
    const commandId = randomUUID();
    const beforeCount = evidence.events.length;
    try {
      const revised = await request("/api/phone/commands", {
        method: "POST",
        headers: auth,
        body: { taskId, kind: "text", commandId, text: revisedTask, revision: snapshot.revision, controlGeneration: snapshot.controlGeneration },
      });
      revisionSent = true;
      evidence.revision = { sent: true, commandId, sentAt: new Date().toISOString(), priorEventCount: beforeCount, receipt: redactReceipt(revised.receipt) };
      evidence.commands.push({ at: new Date().toISOString(), kind: "revision", commandId, accepted: revised.receipt?.status, taskId });
      await saveEvidence();
    } catch (error) {
      evidence.revision = { sent: false, attempted: true, commandId, attemptedAt: new Date().toISOString(), priorEventCount: beforeCount, error: { status: error.status, body: error.responseBody ?? String(error) } };
      evidence.commands.push({ at: new Date().toISOString(), kind: "revision", commandId, accepted: "error", taskId });
      await saveEvidence();
      fail(`改口命令未获 Host 确认；证据=${evidencePath}`);
    }
  }
  if (["completed", "error"].includes(String(snapshot?.status))) {
    evidence.final = {
      at: new Date().toISOString(),
      taskId,
      status: snapshot.status,
      outcome: snapshot.result?.outcome ?? null,
      text: snapshot.result?.text ?? null,
      revision: snapshot.revision,
      controlGeneration: snapshot.controlGeneration,
      firstModelTurnSeen,
      revisionSent,
      modelUsage: await readUsage(),
      sourceCheck: await checkSource(),
    };
    await saveEvidence();
    // A read can be a valid terminal report while explicitly marking one
    // unavailable sub-fact (for example, a future temporary closure) as
    // unverified. Unknown/error is never accepted here.
    const reportAccepted = snapshot.result?.outcome === "succeeded" || snapshot.result?.outcome === "partial";
    process.exitCode = snapshot.status === "completed" && reportAccepted && revisionSent ? 0 : 2;
    console.log(JSON.stringify({ evidencePath, taskId, status: snapshot.status, outcome: snapshot.result?.outcome ?? null, revisionSent, firstModelTurnSeen }));
    process.exit();
  }
  await saveEvidence();
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}

evidence.final = { at: new Date().toISOString(), taskId, status: "timeout", firstModelTurnSeen, revisionSent, modelUsage: await readUsage(), sourceCheck: await checkSource() };
await saveEvidence();
fail(`正式任务在 ${timeoutMs}ms 内未结案；taskId=${taskId}，证据=${evidencePath}`);

async function saveEvidence() {
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { encoding: "utf8" });
}

async function readUsage() {
  try {
    const text = await readFile(usageFile, "utf8");
    return text.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function checkSource() {
  if (!browserUrl) return { skipped: true };
  try {
    const response = await fetch(browserUrl, { headers: { "user-agent": "Lightspeaker public-web acceptance" } });
    const body = await response.arrayBuffer();
    return { status: response.status, finalUrl: response.url, bytes: body.byteLength };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function textArgument(value, file) {
  if (value !== undefined) return String(value).trim();
  if (file === undefined) return "";
  return (await readFile(path.resolve(String(file)), "utf8")).trim();
}

async function request(route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: options.method ?? "GET",
    headers: { origin: new URL(baseUrl).origin, ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.headers ?? {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`${response.status} ${body?.error?.code ?? body?.error?.message ?? "Host request failed"}`);
    error.status = response.status;
    error.responseBody = body;
    throw error;
  }
  return body;
}

async function waitFor(read, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail(`等待${label}超时。`);
}

function redactHealth(value) {
  return {
    modelConfigured: value.modelConfigured === true || value.capabilities?.modelConfigured === true,
    model: typeof value.model === "string" ? value.model : undefined,
    browserMode: value.browserMode,
    ready: value.ready,
    capabilities: value.capabilities,
    execution: value.execution && { available: value.execution.available, started: value.execution.started, url: value.execution.url, latestEvent: value.execution.latestEvent },
    latestEvent: value.execution?.latestEvent,
  };
}

function redactSnapshot(value) {
  if (!value || typeof value !== "object") return value;
  return {
    protocol: value.protocol,
    taskId: value.taskId,
    revision: value.revision,
    controlGeneration: value.controlGeneration,
    status: value.status,
    connection: value.connection,
    controlPending: value.controlPending,
    approval: value.approval ? { approvalId: value.approval.approvalId, operationId: value.approval.operationId, revision: value.approval.revision, title: value.approval.title } : undefined,
    result: value.result ? { outcome: value.result.outcome, text: value.result.text, checkedAt: value.result.checkedAt } : undefined,
    eventSequence: value.eventSequence,
  };
}

function redactEvent(event) {
  return { sequence: event.sequence, type: event.type, revision: event.revision, controlGeneration: event.controlGeneration, at: event.at, data: redactEventData(event.data) };
}

function redactEventData(data) {
  if (!data || typeof data !== "object") return data;
  const output = {};
  for (const [key, value] of Object.entries(data)) {
    if (/token|password|secret|authorization|csrf|session/iu.test(key)) continue;
    output[key] = typeof value === "string" && key === "text" ? value.slice(0, 500) : value;
  }
  return output;
}

function redactReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") return receipt;
  return { status: receipt.status, message: receipt.message, eventSequence: receipt.eventSequence, duplicate: receipt.duplicate === true };
}

function tokenFromUrl(value) {
  if (!value) return "";
  try { return new URL(value).searchParams.get("pair") ?? ""; } catch { return ""; }
}

function boundedTimeout(value) {
  const parsed = Number(value ?? 300_000);
  if (!Number.isSafeInteger(parsed) || parsed < 30_000 || parsed > 900_000) fail("--timeout 必须在 30000 到 900000 毫秒之间。");
  return parsed;
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`未知参数 ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) values[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) values[item.slice(2)] = argv[++index];
    else values[item.slice(2)] = true;
  }
  return values;
}

function fail(message) {
  console.error(`public-web-acceptance: ${message}`);
  process.exitCode = 64;
  process.exit();
}
