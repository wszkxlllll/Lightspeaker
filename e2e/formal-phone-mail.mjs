#!/usr/bin/env node

/**
 * Drive one isolated mail task through the production web phone page.
 *
 * Business work is sent by DOM events on the formal page. This runner only
 * approves the local pairing request through the management API; it never
 * calls the phone task/command API, opens Roundcube controls, invents answers,
 * or prints task text, mailbox content, tokens, or credentials.
 */

import { access, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createPrivateWorkspace, closeOwnedEdge, spawnOwnedEdge } from "./support/lifecycle.mjs";

const args = parseArgs(process.argv.slice(2));
const baseUrl = String(args["base-url"] ?? "http://127.0.0.1:4780").replace(/\/$/u, "");
const task = required("task");
const correction = required("correction");
const decision = String(args.decision ?? "");
if (decision !== "approve" && decision !== "reject") fail("--decision must be approve or reject");
const expected = {
  to: optional("expected-to")?.trim().toLowerCase(),
  subject: optional("expected-subject"),
  body: optional("expected-body"),
};
if (!expected.to || !expected.subject || !expected.body) fail("both decisions require exact expected fields for strict confirmation-card comparison");
const timeoutMs = integer("timeout", 900_000);
const edge = String(args.edge ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe");
const workspace = await createPrivateWorkspace("lightspeaker-formal-mail-");
const profile = workspace.path("edge-profile");
await mkdir(profile);
const cdpModule = await import(await cdpModuleUrl());
const { CdpClient, listDevToolsPages, waitForDevToolsActivePort } = cdpModule;
let child;
let cdp;
let browserCdp;
const pageErrors = [];
let cleanupPromise;

function cleanupOwnedEdge() {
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
      console.error(`formal-phone-mail: owned Edge cleanup failed: ${closeError.message}`);
      process.exitCode = 1;
    } else {
      await workspace.cleanup();
    }
  })();
  return cleanupPromise;
}

const onSignal = (code) => {
  void cleanupOwnedEdge().then(() => process.exit(code), (error) => {
    console.error(`formal-phone-mail: signal cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
};
process.once("SIGINT", () => onSignal(130));
process.once("SIGTERM", () => onSignal(143));

try {
  const pairingUrl = await pairingPageUrl();
  if (!new URL(pairingUrl).searchParams.get("pair")) fail("pairing URL has no token");
  child = spawnOwnedEdge(edge, [
    ...(args.visible === true ? [] : ["--headless=new"]),
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-sync",
    "--disable-extensions", "--disable-background-networking", "--disable-gpu",
    "--autoplay-policy=no-user-gesture-required", "--window-size=390,844", pairingUrl,
  ], { profileRoot: profile, workspaceRoot: workspace.root });
  const endpoint = await waitForDevToolsActivePort(profile, undefined, 20_000);
  browserCdp = await CdpClient.connect(endpoint.browserWebSocketUrl);
  const target = await waitForPage(listDevToolsPages, endpoint.port, baseUrl, 20_000);
  cdp = await CdpClient.connect(String(target.webSocketDebuggerUrl));
  await cdp.command("Runtime.enable");
  await cdp.command("Log.enable");
  cdp.onEvent((event) => {
    if (event.method === "Runtime.exceptionThrown") pageErrors.push(event.params.exceptionDetails?.text ?? "runtime exception");
    if (event.method === "Log.entryAdded") pageErrors.push(event.params.entry?.text ?? "browser log entry");
  });
  const requestId = await pendingPairing(20_000);
  await request(`${baseUrl}/api/pairing/requests/${encodeURIComponent(requestId)}`, {
    method: "POST", headers: { Origin: new URL(baseUrl).origin }, body: { action: "approve" },
  });
  await waitForDom("document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", timeoutMs);

  const startedAt = Date.now();
  await submit(task);
  const progress = await usefulProgress(startedAt, timeoutMs);
  const initial = await approval(timeoutMs);
  const initialApprovalFingerprint = approvalFingerprint(initial);
  const correctionAt = Date.now();
  await submit(correction);
  const current = await approval(timeoutMs, initialApprovalFingerprint);
  const correctedApprovalFingerprint = approvalFingerprint(current);
  if (correctedApprovalFingerprint === initialApprovalFingerprint) fail("correction did not produce a changed confirmation card");
  const mismatches = fieldsDiffer(current, expected);
  if (mismatches.length) fail(`current confirmation does not match expected fields: ${mismatches.join(",")}`);
  const button = decision === "approve" ? "#approveButton" : "#rejectButton";
  if (await evaluate(`Boolean(document.querySelector(${JSON.stringify(button)})?.disabled)`)) fail(`${decision} button is disabled`);
  await evaluate(`document.querySelector(${JSON.stringify(button)})?.click()`);
  const afterDecision = await decisionProjection(decision, timeoutMs);
  console.log(JSON.stringify({
    formalPhonePage: true,
    businessCommandsViaDom: true,
    pairingApproved: true,
    decision,
    progressFromPhoneStateStream: progress,
    initialApproval: summarizeApproval(initial),
    correctedApproval: summarizeApproval(current),
    approvalChangedAfterCorrection: true,
    correctionToApprovalMs: Date.now() - correctionAt,
    fieldMismatches: mismatches,
    decisionProjected: afterDecision,
  }));
} finally {
  await cleanupOwnedEdge();
}

async function pairingPageUrl() {
  if (args["pairing-url"] !== undefined) return String(args["pairing-url"]);
  const result = await request(`${baseUrl}/api/pairing/challenge`);
  if (typeof result.pairingUrl !== "string") fail("Host did not return a pairing URL");
  return result.pairingUrl;
}

async function pendingPairing(timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await request(`${baseUrl}/api/pairing/sessions`);
    const pending = Array.isArray(result.pending) ? result.pending : [];
    const newest = pending.reduce((latest, item) => !latest || Number(item.createdAt ?? 0) > Number(latest.createdAt ?? 0) ? item : latest, undefined);
    if (newest?.requestId) return newest.requestId;
    await delay(150);
  }
  const diagnostic = await evaluate("({ href: location.href, title: document.title, pairingText: document.querySelector('#pairingProgress')?.textContent || '', pairingVisible: Boolean(document.querySelector('#pairingCard') && !document.querySelector('#pairingCard').classList.contains('hidden')) })").catch(() => ({}));
  diagnostic.pageErrors = pageErrors.slice(-8);
  fail(`formal phone pairing request did not arrive (${JSON.stringify(diagnostic)})`);
}

async function usefulProgress(startedAt, timeout) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await view();
    const text = last.status.trim();
    // This must be a public phone-state progress notice, not the final card,
    // a generic idle status, or a private Host event-log entry.
    const useful = text.length >= 5 && !last.approval && !last.result
      && !/^已连接/u.test(text) && !/^电脑正在处理/u.test(text);
    if (useful) return { elapsedMs: Date.now() - startedAt, textLength: text.length, timelineItems: last.timelineItems };
    if (last.result) fail("task reached a result before a confirmation card");
    if (last.question) fail("Host asked a clarification; no answer is invented by this runner");
    await delay(200);
  }
  fail(`no useful formal phone progress notice (statusLength=${last?.status.length ?? 0}, timelineItems=${last?.timelineItems ?? 0})`);
}

async function approval(timeout, previousFingerprint) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await view();
    if (last.approval && (previousFingerprint === undefined || approvalFingerprint(last) !== previousFingerprint)) return last;
    if (last.question) fail("Host asked a clarification; ordinary clarification is not a decision");
    if (last.result) fail("task reached a result without a current confirmation card");
    await delay(250);
  }
  fail(`timed out waiting for confirmation card (timelineItems=${last?.timelineItems ?? 0})`);
}

async function decisionProjection(kind, timeout) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await view();
    const rejectedEvent = last.timelineText.some((text) => /拒绝|不执行|decision\.recorded/iu.test(text));
    const verifiedResult = last.result && /已核验结果/u.test(last.resultText);
    if (!last.approval && ((kind === "reject" && rejectedEvent) || (kind === "approve" && verifiedResult))) {
      return { statusLength: last.status.length, resultVisible: last.result, timelineItems: last.timelineItems };
    }
    await delay(250);
  }
  fail(`formal ${kind} decision was not projected (statusLength=${last?.status.length ?? 0})`);
}

async function submit(text) {
  const ok = await evaluate(`(() => {
    const input = document.querySelector('#taskInput');
    const button = document.querySelector('#sendTaskButton');
    if (!input || !button) return false;
    const scope = document.querySelector('#taskScope');
    if (scope && !scope.disabled && [...scope.options].some((option) => option.value === 'ask_before_commit' && !option.disabled)) {
      scope.value = 'ask_before_commit';
      scope.dispatchEvent(new Event('change', { bubbles: true }));
    }
    input.focus(); input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    button.click(); return true;
  })()`);
  if (ok !== true) fail("formal phone task form is unavailable");
  await delay(100);
}

async function view() {
  return await evaluate(`(() => {
    const visible = (selector) => {
      const item = document.querySelector(selector);
      return Boolean(item && !item.classList.contains('hidden'));
    };
    const text = (selector) => document.querySelector(selector)?.textContent || '';
    return {
      status: text('#taskStatus'),
      timelineItems: document.querySelectorAll('#timeline li').length,
      approval: visible('#approvalCard'),
      result: visible('#resultCard'),
      resultText: text('#resultText'),
      question: /需要你补充/u.test(text('#taskStatus')),
      timelineText: [...document.querySelectorAll('#timeline li')].map((item) => item.textContent || ''),
      fields: [...document.querySelectorAll('#approvalFields .approval-field')].map((row) => ({
        label: row.querySelector('dt')?.textContent || '', value: row.querySelector('dd')?.textContent || '',
      })),
    };
  })()`);
}

function summarizeApproval(snapshot) {
  return {
    visible: snapshot.approval,
    fieldCount: snapshot.fields.length,
    fields: snapshot.fields.map((field) => ({ labelLength: field.label.length, valueLength: field.value.length })),
  };
}

function approvalFingerprint(snapshot) {
  return JSON.stringify(snapshot.fields.map((field) => [field.label, field.value]));
}

function fieldsDiffer(snapshot, expectedValue) {
  const fields = new Map(snapshot.fields.map((field) => [field.label, field.value]));
  const find = (needle) => [...fields].find(([label]) => label.includes(needle))?.[1] ?? "";
  const mismatch = [];
  const actualRecipients = emailSet(find("收件"));
  const expectedRecipients = new Set([expectedValue.to]);
  if (actualRecipients.size !== expectedRecipients.size || [...expectedRecipients].some((value) => !actualRecipients.has(value))) mismatch.push("recipients");
  if ([...fields].some(([label, value]) => (label.includes("抄送") || label.includes("密送")) && emailSet(value).size > 0)) mismatch.push("cc_or_bcc");
  if (find("主题") !== expectedValue.subject) mismatch.push("subject");
  if (find("正文") !== expectedValue.body) mismatch.push("body");
  return mismatch;
}

function emailSet(value) {
  return new Set((String(value).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu) ?? []).map((item) => item.toLowerCase()));
}

async function waitForPage(listPages, port, expectedBaseUrl, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const pages = await listPages(port);
    const page = pages.find((item) => item.type === "page" && typeof item.webSocketDebuggerUrl === "string" && typeof item.url === "string" && item.url.startsWith(expectedBaseUrl));
    if (page) return page;
    await delay(100);
  }
  fail("formal phone page did not become ready");
}

async function waitForDom(expression, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await delay(200);
  }
  fail(`browser condition timed out: ${expression}`);
}

async function evaluate(expression) {
  const result = await cdp.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    method: options.method ?? "GET",
    headers: { Origin: new URL(baseUrl).origin, ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.headers ?? {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: "no-store",
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${body?.error?.message ?? body?.error ?? "request_failed"}`);
  return body;
}

async function cdpModuleUrl() {
  const dist = resolve("dist/src/browser/cdp.js");
  try { await access(dist); return `file:///${dist.replaceAll("\\", "/")}`; }
  catch { return new URL("../.tmp-host-build/browser/cdp.js", import.meta.url).href; }
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`unexpected argument: ${item}`);
    const key = item.slice(2); const next = argv[index + 1];
    if (next && !next.startsWith("--")) { result[key] = next; index += 1; } else result[key] = true;
  }
  return result;
}

function required(name) { const value = optional(name); if (!value || !value.trim()) fail(`--${name} is required`); return value; }
function optional(name) { const value = args[name]; return value === undefined || value === true ? undefined : String(value); }
function integer(name, fallback) { const value = Number(args[name] ?? fallback); if (!Number.isSafeInteger(value) || value < 5_000) fail(`--${name} must be at least 5000`); return value; }
function delay(ms) { return new Promise((resolveDelay) => setTimeout(resolveDelay, ms)); }
function fail(message) { throw new Error(`formal-phone-mail: ${message}`); }
