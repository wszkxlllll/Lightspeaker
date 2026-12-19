#!/usr/bin/env node

/**
 * Controlled formal-page approval evidence. It uses a local fake Host runtime
 * only to publish public confirmation facts; it never sends mail, opens an
 * account, or pretends that a real side effect happened.
 */
import { access, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createPrivateWorkspace, closeOwnedEdge, spawnOwnedEdge } from "../support/lifecycle.mjs";

const node = process.env.LIGHTSPEAKER_NODE || "E:/DeskLatch/runtime/node/node-v24.22.3-win-x64/node.exe";
const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const port = Number(process.env.LIGHTSPEAKER_APPROVAL_PORT || 4795);
const baseUrl = `http://127.0.0.1:${port}`;
const cdpModule = await import(await resolveCdpModule());
const { CdpClient, listDevToolsPages, waitForDevToolsActivePort } = cdpModule;
const { createPhoneBridge } = await import("../../dist/src/host/phone-bridge.js");
const { startHostServer } = await import("../../dist/src/host/server.js");
const { createSecureEntry } = await import("../../dist/src/host/secure-entry.js");

const views = new Map();
const commands = [];
const clarificationAnswers = [];
const createdScopes = [];
let createdCount = 0;
const taskId = "task-controlled-card";
const baseView = (id, status = "active", revision = 0, controlGeneration = 0) => ({ taskId: id, status, revision, controlGeneration, userRequest: "controlled approval card" });
views.set(taskId, baseView(taskId));

const fakeTask = {
  async create(input) { const id = createdCount === 0 ? taskId : `${taskId}-${createdCount + 1}`; createdCount += 1; createdScopes.push({ taskId: id, scope: input.scope }); const view = { ...baseView(id), userRequest: input.text, ...(input.scope === undefined ? {} : { scope: input.scope }) }; views.set(id, view); return view; },
  async view(id) { return views.get(id); },
  async answerClarification(input) {
    const current = views.get(input.taskId) || baseView(input.taskId);
    if (current.pendingQuestion?.questionId !== input.questionId) return { accepted: false, reason: "CLARIFICATION_NOT_CURRENT", view: current };
    clarificationAnswers.push({ taskId: input.taskId, questionId: input.questionId, text: input.text, pairingId: input.pairingId });
    const next = { ...current, status: "active", revision: current.revision + 1, controlGeneration: current.controlGeneration + 1, pendingQuestion: undefined };
    views.set(input.taskId, next);
    return { accepted: true, view: next };
  },
  async command(command) {
    commands.push({ type: command.type, taskId: command.taskId, pairingId: command.pairingId });
    const current = views.get(command.taskId) || baseView(command.taskId);
    const next = {
      ...current,
      status: command.type === "approve" ? "completed" : command.type === "reject" ? "paused" : command.type === "pause" ? "paused" : command.type === "resume" ? "active" : command.type === "cancel" ? "cancelled" : command.type === "revise" ? "active" : current.status,
      ...(command.type === "revise" ? { revision: current.revision + 1, controlGeneration: current.controlGeneration + 1 } : {}),
      ...(command.type === "pause" || command.type === "resume" ? { controlGeneration: current.controlGeneration + 1 } : {}),
    };
    views.set(command.taskId, next);
    return { accepted: true, view: next };
  },
  async requestApproval() {},
  async close() {},
};
const services = {
  task: fakeTask,
  agent: { cancel() {}, async close() {}, async next() { return { proposal: { kind: "finish", taskId, revision: 0, generation: 0, result: { status: "success", summary: "controlled" } } }; } },
  review: { async evaluate() { return { kind: "stop", reason: "controlled" }; }, async decide() { return { accepted: true }; } },
  execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" }; }, async health() { return {}; }, async close() {} },
  verifier: { async verify() { return { status: "unconfirmed" }; } },
};
const runtime = {
  async createTask(input) { const view = await fakeTask.create(input); await services.interaction?.publish(view); return view; },
  async view(id) { return fakeTask.view(id); },
  async command(command) { const result = await fakeTask.command(command); await services.interaction?.publish(result.view); return result; },
  async answerClarification(input) { const result = await fakeTask.answerClarification(input); await services.interaction?.publish(result.view); return result; },
  async health() { return {}; },
};
const config = {
  host: "127.0.0.1", port, phoneOrigin: baseUrl, model: "controlled-local", browserMode: "headless", maxTurns: 2,
  openBrowser: false, checkOnly: false, approvedOrigins: [], allowCommit: false,
  secureEntry: createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port, publicOrigin: baseUrl }),
};
const bridge = createPhoneBridge({ runtime, services, config });
const host = await startHostServer(runtime, config, bridge.interaction, (pathname) => bridge.staticAsset(pathname));
const workspace = await createPrivateWorkspace("lightspeaker-approval-");
const profile = workspace.path("edge-profile");
await mkdir(profile);
let child;
let cdp;
let browserCdp;
let cleanupPromise;

function cleanupOwnedResources() {
  if (cleanupPromise !== undefined) return cleanupPromise;
  cleanupPromise = (async () => {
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
      console.error(`formal-host-approval: owned Edge cleanup failed: ${closeError.message}`);
      process.exitCode = 1;
    } else {
      try {
        await workspace.cleanup();
      } catch (error) {
        const cleanupFailure = error instanceof Error ? error : new Error(String(error));
        process.exitCode = 1;
        console.error(`formal-host-approval: private workspace cleanup failed: ${cleanupFailure.message}`);
      }
    }
    const localCleanup = await Promise.allSettled([host.close(), bridge.close()]);
    const localFailures = localCleanup.filter((result) => result.status === "rejected").map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason));
    if (localFailures.length) {
      process.exitCode = 1;
      console.error(`formal-host-approval: local Host cleanup failed: ${localFailures.join("; ")}`);
    }
  })();
  return cleanupPromise;
}

const onSignal = (code) => {
  void cleanupOwnedResources().then(() => process.exit(code), (error) => {
    console.error(`formal-host-approval: signal cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
};
process.once("SIGINT", () => onSignal(130));
process.once("SIGTERM", () => onSignal(143));

try {
  const challenge = await request(`${baseUrl}/api/pairing/challenge`);
  const token = new URL(challenge.pairingUrl).searchParams.get("pair");
  if (!token) throw new Error("challenge did not return a token");
  child = spawnOwnedEdge(edge, ["--headless=new", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking", "--disable-gpu", `${baseUrl}/?pair=${encodeURIComponent(token)}`], { profileRoot: profile, workspaceRoot: workspace.root });
  const endpoint = await waitForDevToolsActivePort(profile, undefined, 15_000);
  browserCdp = await CdpClient.connect(endpoint.browserWebSocketUrl);
  const page = await waitForPageTarget(endpoint.port, baseUrl, 15_000);
  cdp = await CdpClient.connect(String(page.webSocketDebuggerUrl));
  await cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  const pairingRequest = await waitForPairingRequest();
  await request(`${baseUrl}/api/pairing/requests/${encodeURIComponent(pairingRequest)}`, { method: "POST", headers: { origin: baseUrl }, body: { action: "approve" } });
  await waitForDom(cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", 15_000);
  await evaluate(cdp, "document.querySelector('#taskScope').value='draft'; document.querySelector('#taskInput').value='受控确认卡片测试'; document.querySelector('#taskForm').requestSubmit()");
  await waitForDom(cdp, `sessionStorage.getItem('lightspeaker.phone.task.v1') === '${taskId}'`, 15_000);
  const selectedScope = await evaluate(cdp, "({ value: document.querySelector('#taskScope')?.value || '', disabled: document.querySelector('#taskScope')?.disabled })");
  const initialRevision = bridge.interaction.controller(taskId).snapshot().revision;
  await evaluate(cdp, "document.querySelector('#taskInput').value='受控改口后的查看要求'; document.querySelector('#taskForm').requestSubmit()");
  await waitFor(async () => bridge.interaction.controller(taskId).snapshot().revision, (value) => value === 1, 5_000, "first explicit revision");
  const revisedRevision = bridge.interaction.controller(taskId).snapshot().revision;
  await evaluate(cdp, "document.querySelector('#stopButton').click()");
  await waitForDom(cdp, "document.querySelector('#taskStatus')?.textContent.includes('已暂停')", 15_000);
  const pausedText = await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''");
  await waitForDom(cdp, "!document.querySelector('#resumeButton')?.classList.contains('hidden') && !document.querySelector('#resumeButton')?.disabled", 15_000);
  await evaluate(cdp, "document.querySelector('#resumeButton').click()");
  await waitForDom(cdp, "document.querySelector('#taskStatus')?.textContent.includes('电脑正在处理')", 15_000);
  const resumedText = await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''");

  await bridge.interaction.publish({ taskId, status: "waiting_approval", revision: 1, controlGeneration: 3, pendingApproval: richApproval("approval-card-1", 1, 3) });
  await waitForDom(cdp, "document.querySelector('#approvalCard') && !document.querySelector('#approvalCard').classList.contains('hidden')", 15_000);
  const card = await evaluate(cdp, "({ title: document.querySelector('#approvalTitle').textContent, consequence: document.querySelector('#approvalConsequence').textContent, fields: document.querySelector('#approvalFields').innerText, approveDisabled: document.querySelector('#approveButton').disabled, replayDisabled: document.querySelector('#replayButton').disabled, viewport: { width: innerWidth, height: innerHeight } })");
  await evaluate(cdp, "document.querySelector('#replayButton').click()");
  await sleep(250);
  const replayVisible = await evaluate(cdp, "document.querySelector('#playbackText').textContent");
  await evaluate(cdp, "document.querySelector('#approveButton').click()");
  await waitFor(() => commands.some((item) => item.type === "approve"), Boolean, 5_000, "button approval");

  await bridge.interaction.publish({ taskId, status: "waiting_approval", revision: 2, controlGeneration: 4, pendingApproval: richApproval("approval-card-2", 2, 4, "第二张") });
  await waitForDom(cdp, "document.querySelector('#approvalTitle').textContent.includes('第二张')", 15_000);
  await evaluate(cdp, "document.querySelector('#rejectButton').click()");
  await waitFor(() => commands.some((item) => item.type === "reject"), Boolean, 5_000, "button rejection");
  await bridge.interaction.publish({ taskId, status: "waiting_approval", revision: 3, controlGeneration: 4, pendingApproval: richApproval("approval-card-incomplete", 3, 4, "不完整", false) });
  await waitForDom(cdp, "document.querySelector('#approvalTitle')?.textContent.includes('不完整')", 15_000);
  const decisionsBeforeIncompleteApprove = commands.filter((item) => item.type === "approve").length;
  const incompleteCard = await evaluate(cdp, "({ approveDisabled: document.querySelector('#approveButton')?.disabled, availability: document.querySelector('#approvalAvailability')?.textContent || '' })");
  await evaluate(cdp, "document.querySelector('#approveButton').click()");
  await sleep(250);
  const incompleteApproveBlocked = commands.filter((item) => item.type === "approve").length === decisionsBeforeIncompleteApprove;
  const reviseCommandsBeforeQuestion = commands.filter((item) => item.type === "revise").length;
  const pendingQuestion = { questionId: "question-controlled-1", question: "要查上午场还是下午场？", revision: 4, controlGeneration: 4 };
  views.set(taskId, { ...views.get(taskId), status: "waiting_user", revision: 4, controlGeneration: 4, pendingQuestion });
  await bridge.interaction.publish({ taskId, status: "waiting_user", revision: 4, controlGeneration: 4, pendingQuestion });
  await waitForDom(cdp, "document.querySelector('#taskStatus')?.textContent.includes('上午场')", 15_000);
  const questionText = await evaluate(cdp, "document.querySelector('#taskStatus')?.textContent || ''");
  await evaluate(cdp, "document.querySelector('#taskInput').value='下午场'; document.querySelector('#taskForm').requestSubmit()");
  await waitFor(() => clarificationAnswers.length, (value) => value === 1, 5_000, "clarification answer through formal page");
  await waitForDom(cdp, "document.querySelector('#taskStatus')?.textContent.includes('电脑正在处理')", 15_000);
  const answerEvidence = { answer: clarificationAnswers[0], originalRequest: views.get(taskId)?.userRequest, reviseCommandsBeforeQuestion, reviseCommandsAfterAnswer: commands.filter((item) => item.type === "revise").length, revision: bridge.interaction.controller(taskId).snapshot().revision, controlGeneration: bridge.interaction.controller(taskId).snapshot().controlGeneration };
  await bridge.interaction.publish({ taskId, status: "completed", revision: 5, controlGeneration: 5, lastResult: { status: "verified", outcome: "succeeded", text: "受控结果已核验", source: "verifier" } });
  await waitForDom(cdp, "document.querySelector('#resultCard') && !document.querySelector('#resultCard').classList.contains('hidden') && document.querySelector('#resultText')?.textContent.includes('已核验')", 15_000);
  const verifiedResult = await evaluate(cdp, "document.querySelector('#resultText')?.textContent || ''");
  const replayQueued = bridge.interaction.controller(taskId).events().filter((event) => event.type === "playback.queued").length;
  await evaluate(cdp, "document.querySelector('#nextTaskButton').click()");
  await waitForDom(cdp, "sessionStorage.getItem('lightspeaker.phone.task.v1')?.startsWith('pending-')", 15_000);
  await evaluate(cdp, "document.querySelector('#taskInput').value='第二项受控查看'; document.querySelector('#taskForm').requestSubmit()");
  await waitFor(async () => createdScopes[1]?.taskId, Boolean, 5_000, "second task creation");
  const secondTaskId = createdScopes[1].taskId;
  await waitForDom(cdp, `sessionStorage.getItem('lightspeaker.phone.task.v1') === '${secondTaskId}'`, 15_000);
  const secondInitialRevision = bridge.interaction.controller(secondTaskId).snapshot().revision;
  await bridge.interaction.publish({ taskId: secondTaskId, status: "completed", revision: 0, controlGeneration: 0, lastResult: { status: "verified", outcome: "succeeded", text: "第二项已核验", source: "verifier" } });
  await waitForDom(cdp, "document.querySelector('#resultText')?.textContent.includes('第二项已核验')", 15_000);
  const secondFinal = await evaluate(cdp, "({ taskId: sessionStorage.getItem('lightspeaker.phone.task.v1'), status: document.querySelector('#taskStatus')?.textContent || '', result: document.querySelector('#resultText')?.textContent || '' })");
  console.log(JSON.stringify({ controlledEvidence: true, paired: true, selectedScope, createdScopes, initialRevision, revisedRevision, pausedText, resumedText, card, replayVisible, replayQueued, incompleteCard, incompleteApproveBlocked, questionText, answerEvidence, verifiedResult, secondInitialRevision, secondFinal, decisions: commands.filter((item) => item.type === "approve" || item.type === "reject"), externalWrite: false }));
} finally {
  await cleanupOwnedResources();
}

function richApproval(approvalId, revision, controlGeneration, suffix = "", complete = true) {
  return {
    approvalId, operationId: `operation-${approvalId}`, title: `确认发送${suffix}通知`, action: "发送",
    target: { kind: "mail-compose", displayName: "隔离测试联系人" },
    fields: [{ key: "recipient", label: "收件人", value: complete ? "隔离测试联系人" : "[已隐藏]", ...(complete ? {} : { redacted: true }) }, { key: "subject", label: "主题", value: "受控安排", changed: true }],
    differences: [{ key: "subject", label: "主题", kind: "changed", before: "旧安排", after: "受控安排" }],
    consequences: [{ kind: "notification", label: "通知", value: "仅受控证据，不会外发", status: "possible", requiresSeparateDecision: false }],
    completeness: { complete, missing: complete ? [] : ["收件人"], uncertain: [] },
    speech: { text: "请确认发送受控安排", segments: ["请确认", "发送受控安排"], complete: true },
    summary: "请确认发送受控安排", revision, controlGeneration,
  };
}

async function waitForPairingRequest() {
  return waitFor(async () => (await request(`${baseUrl}/api/pairing/sessions`)).pending?.at(-1)?.requestId, Boolean, 10_000, "pairing request");
}
async function waitForPageTarget(portNumber, expected, timeout) { return waitFor(async () => (await listDevToolsPages(portNumber)).find((item) => item.type === "page" && typeof item.webSocketDebuggerUrl === "string" && String(item.url || "").startsWith(expected)), Boolean, timeout, "browser page"); }
async function waitForDom(client, expression, timeout) { return waitFor(async () => evaluate(client, expression), Boolean, timeout, expression); }
async function waitFor(read, predicate, timeout, label) { const deadline = Date.now() + timeout; while (Date.now() < deadline) { const value = await read(); if (predicate(value) || (predicate === undefined && value)) return value; await sleep(100); } throw new Error(`timed out waiting for ${label}`); }
async function evaluate(client, expression) { const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); return result?.result?.value; }
async function request(url, options = {}) { const response = await fetch(url, { method: options.method ?? "GET", headers: options.body === undefined ? (options.headers ?? {}) : { "content-type": "application/json", ...(options.headers ?? {}) }, body: options.body === undefined ? undefined : JSON.stringify(options.body) }); const body = await response.json().catch(() => ({})); if (!response.ok) throw new Error(`${response.status} ${body?.error?.message ?? "request_failed"}`); return body; }
async function resolveCdpModule() { const path = resolve("dist/src/browser/cdp.js"); try { await access(path); return `file:///${path.replaceAll("\\", "/")}`; } catch { return new URL("../../.tmp-host-build/browser/cdp.js", import.meta.url).href; } }
function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
