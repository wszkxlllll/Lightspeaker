#!/usr/bin/env node

/**
 * Formal phone-protocol smoke harness. It never invents a task, answer or
 * approval. Pairing approval is deliberately opt-in because it is a local
 * operator decision, not test-script assistance.
 */

const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args["base-url"] ?? "http://127.0.0.1:4780").replace(/\/$/u, "");
const taskText = String(args.task ?? "").trim();
if (!taskText) fail("Pass the operator's exact task with --task; this harness will not invent one.");
const pairingToken = pairingTokenFromArgs(args);
if (!pairingToken) fail("Pass --pairing-url from Host startup output, or --pairing-token. The formal pairing flow is required.");
const approvePairing = args["approve-pairing"] === true;
const taskScope = parseTaskScope(args.scope ?? args["task-scope"]);
const expectedApproval = ["expected-to", "expected-subject", "expected-body"].some((key) => args[key] !== undefined)
  ? {
      to: String(args["expected-to"] ?? "").trim().toLowerCase(),
      subject: String(args["expected-subject"] ?? ""),
      body: String(args["expected-body"] ?? ""),
    }
  : undefined;
if (expectedApproval !== undefined && (!expectedApproval.to || !expectedApproval.subject || !expectedApproval.body)) fail("approval oracle requires --expected-to, --expected-subject, and --expected-body");
const timeoutMs = Number(args.timeout ?? 900_000);
const stallTimeoutMs = Number(args["stall-timeout"] ?? 60_000);
const verificationGraceTimeoutMs = Number(args["verification-grace-timeout"] ?? 30_000);
if (!Number.isSafeInteger(stallTimeoutMs) || stallTimeoutMs < 5_000) fail("--stall-timeout must be at least 5000 ms");
if (!Number.isSafeInteger(verificationGraceTimeoutMs) || verificationGraceTimeoutMs < 5_000) fail("--verification-grace-timeout must be at least 5000 ms");
const decisionSequence = String(args.decisions ?? args.decision ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter((value) => value === "approve" || value === "reject");
// Clarification replies are explicit operator input. The harness never
// invents an answer; `||` separates multiple replies while preserving commas
// inside one natural-language reply.
const answerSequence = String(args.answers ?? args.answer ?? "")
  .split("||")
  .map((value) => value.trim())
  .filter(Boolean);

const health = await request("/api/health");
console.log(JSON.stringify({
  phase: "health",
  ok: health.ok,
  modelConfigured: health.modelConfigured ?? health.capabilities?.modelConfigured ?? false,
  execution: health.execution ?? health.capabilities?.execution ?? false,
  mailboxVerification: health.mailboxVerification ?? health.capabilities?.mailboxVerification ?? false,
}));

const pairingRequest = await request("/api/pairing/request", {
  method: "POST",
  body: { token: pairingToken, deviceName: "e2e-operator" },
});
console.log(JSON.stringify({ phase: "pairing-requested", status: pairingRequest.status }));
if (!approvePairing) {
  console.log(JSON.stringify({ phase: "pairing-waiting", requestId: pairingRequest.requestId, next: "Approve this request on the local Host page, then rerun with --approve-pairing or continue with a phone." }));
  process.exitCode = 3;
  process.exit();
}

await request(`/api/pairing/requests/${encodeURIComponent(pairingRequest.requestId)}`, {
  method: "POST",
  body: { action: "approve" },
});
const paired = await waitFor(async () => {
  const status = await request(`/api/pairing/requests/${encodeURIComponent(pairingRequest.requestId)}?token=${encodeURIComponent(pairingToken)}`);
  return status.session ? status : undefined;
}, timeoutMs, "formal pairing approval");
const session = paired.session;
const auth = { Authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
const bootstrap = await request("/api/phone/bootstrap", { headers: auth });
console.log(JSON.stringify({ phase: "paired", protocol: bootstrap.protocol, voiceAvailable: bootstrap.voice?.available === true }));

const created = await request("/api/phone/tasks/new", { method: "POST", headers: auth, body: taskScope === undefined ? {} : { scope: taskScope } });
let taskId = created.taskId;
console.log(JSON.stringify({ phase: "task-created", taskId }));
const submitted = await request("/api/phone/commands", {
  method: "POST",
  headers: auth,
  body: { taskId, kind: "text", commandId: crypto.randomUUID(), text: taskText, revision: 0, ...(taskScope === undefined ? {} : { scope: taskScope }) },
});
taskId = submitted.snapshot?.taskId ?? taskId;
const startedAt = Date.now();
let firstFeedbackAt;
let revisionChangedAt;
console.log(JSON.stringify({ phase: "task-submitted", taskId }));

const deadline = Date.now() + timeoutMs;
let cursor = 0;
let decisionSent = false;
let decisionIndex = 0;
let lastDecision;
let answerIndex = 0;
let lastProgressAt = Date.now();
let lastStateSignature = "";
let verificationWaitingAt;
while (Date.now() < deadline) {
  const state = await request(`/api/phone/state?taskId=${encodeURIComponent(taskId)}&after=${cursor}`, { headers: auth });
  const snapshot = state.snapshot;
  for (const event of state.events ?? []) {
    cursor = Math.max(cursor, event.sequence ?? 0);
    if (firstFeedbackAt === undefined && ["agent.proposal", "execution.observed", "task.waiting_for_user", "agent.failed", "notice", "playback.queued", "result"].includes(String(event.type))) firstFeedbackAt = Date.now();
    if (revisionChangedAt === undefined && event.type === "revision.changed") revisionChangedAt = Date.now();
    console.log(JSON.stringify({ phase: "event", type: event.type, sequence: event.sequence }));
  }
  const stateSignature = JSON.stringify({
    status: snapshot?.status,
    revision: snapshot?.revision,
    controlGeneration: snapshot?.controlGeneration,
    question: snapshot?.question?.question,
    approval: snapshot?.approval?.approvalId,
    result: snapshot?.result,
  });
  if ((state.events?.length ?? 0) > 0 || stateSignature !== lastStateSignature) {
    lastProgressAt = Date.now();
    lastStateSignature = stateSignature;
  }
  const question = snapshot?.question;
  if (question?.question && answerIndex < answerSequence.length) {
    const answer = answerSequence[answerIndex++];
    await request("/api/phone/commands", {
      method: "POST",
      headers: auth,
      body: {
        taskId,
        kind: "text",
        commandId: crypto.randomUUID(),
        text: answer,
        revision: snapshot.revision,
        controlGeneration: snapshot.controlGeneration,
        ...(question.questionId === undefined ? {} : { questionId: question.questionId }),
      },
    });
    console.log(JSON.stringify({ phase: "answer-sent", answerIndex }));
  }
  const approval = snapshot?.approval;
  const decision = decisionSequence[decisionIndex];
  if (approval && decision) {
    if (decision === "approve" && expectedApproval !== undefined) {
      const mismatches = approvalMismatches(approval, expectedApproval);
      if (mismatches.length > 0) {
        console.log(JSON.stringify({ phase: "approval-mismatch", taskId, approvalId: approval.approvalId, mismatches, next: "Approval was not sent; fix the draft or issue a new explicit request." }));
        process.exitCode = 2;
        process.exit();
      }
    }
    decisionSent = true;
    lastDecision = decision;
    decisionIndex += 1;
    await request("/api/phone/commands", {
      method: "POST",
      headers: auth,
      body: { taskId, kind: decision, commandId: crypto.randomUUID(), approvalId: approval.approvalId, revision: approval.revision },
    });
    console.log(JSON.stringify({ phase: "decision-sent", decision }));
  }
  // A rejection is an explicit user outcome, not a terminal success.  End the
  // harness after the Host has projected the paused/no-dispatch state so the
  // caller can independently verify that no mailbox side effect occurred.
  if (decisionSent && lastDecision === "reject" && decisionIndex >= decisionSequence.length && snapshot?.status === "paused" && !snapshot.approval) {
    console.log(JSON.stringify({ phase: "decision-terminal", taskId, status: snapshot.status, outcome: snapshot.result?.outcome ?? null }));
    process.exitCode = 0;
    process.exit();
  }
  if (["completed", "error"].includes(String(snapshot?.status))) {
    const terminalAt = Date.now();
    console.log(JSON.stringify({
      phase: "terminal",
      taskId,
      status: snapshot.status,
      outcome: snapshot.result?.outcome ?? null,
      metrics: {
        firstFeedbackMs: firstFeedbackAt === undefined ? null : firstFeedbackAt - startedAt,
        revisionToNewRequirementMs: revisionChangedAt === undefined ? null : revisionChangedAt - startedAt,
        totalMs: terminalAt - startedAt,
      },
    }));
    process.exitCode = snapshot.status === "completed" && snapshot.result?.outcome !== "unknown" ? 0 : 2;
    process.exit();
  }
  if (snapshot?.status === "waiting_verification") {
    if (verificationWaitingAt === undefined) {
      verificationWaitingAt = Date.now();
      console.log(JSON.stringify({ phase: "verification-waiting", taskId, graceTimeoutMs: verificationGraceTimeoutMs, next: "The Host is checking the already-dispatched operation; this harness will not replay it." }));
    }
    if (Date.now() - verificationWaitingAt < verificationGraceTimeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      continue;
    }
  } else {
    verificationWaitingAt = undefined;
  }
  if (Date.now() - lastProgressAt >= stallTimeoutMs) {
    console.log(JSON.stringify({
      phase: "stalled",
      taskId,
      status: snapshot?.status ?? null,
      question: snapshot?.question?.question ?? null,
      approval: snapshot?.approval?.approvalId ?? null,
      stallTimeoutMs,
      ...(verificationWaitingAt === undefined ? {} : { verificationGraceTimeoutMs }),
      next: "Inspect the Host state or stop it; the harness will not dispatch a browser action or invent a reply.",
    }));
    process.exitCode = 2;
    process.exit();
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}
fail(`Timed out after ${timeoutMs} ms. Task remains on Host for inspection: ${taskId}`);

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: { Origin: baseUrl, ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers ?? {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data?.error?.message ?? data?.error?.code ?? data?.error ?? response.status;
    throw new Error(`${response.status} ${detail}`);
  }
  return data;
}

async function waitFor(read, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  fail(`Timed out waiting for ${label}`);
}

function pairingTokenFromArgs(values) {
  if (values["pairing-token"]) return String(values["pairing-token"]);
  if (!values["pairing-url"]) return "";
  try { return new URL(String(values["pairing-url"])).searchParams.get("pair") ?? ""; } catch { return ""; }
}

function parseTaskScope(value) {
  if (value === undefined || value === true) return undefined;
  const mode = String(value);
  if (!["read", "draft", "ask_before_commit"].includes(mode)) fail("--scope must be read, draft, or ask_before_commit");
  return { mode, allowCommit: mode === "ask_before_commit", explicit: true };
}

function approvalMismatches(approval, expected) {
  const fields = Array.isArray(approval.fields) ? approval.fields : [];
  const field = (key) => fields.find((item) => item?.key === key || item?.label === key)?.value ?? "";
  const actualTo = String(field("recipients")).trim().toLowerCase();
  const mismatches = [];
  if (actualTo !== expected.to) mismatches.push({ field: "recipients", expected: expected.to, actual: actualTo });
  if (String(field("subject")) !== expected.subject) mismatches.push({ field: "subject", expected: expected.subject, actual: String(field("subject")) });
  if (String(field("body")) !== expected.body) mismatches.push({ field: "body", expected: expected.body, actual: String(field("body")) });
  return mismatches;
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`Unexpected argument: ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) result[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) result[item.slice(2)] = argv[++index];
    else result[item.slice(2)] = true;
  }
  return result;
}

function fail(message) {
  console.error(`host-smoke: ${message}`);
  process.exit(64);
}
