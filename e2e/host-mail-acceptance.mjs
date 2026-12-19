#!/usr/bin/env node

/**
 * One isolated formal-Host mailbox round. The caller supplies the exact user
 * task and the phone decision; this runner only creates the local lab,
 * performs the explicitly documented login precondition, and independently
 * reads IMAP after the formal phone protocol returns.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureMailboxBaselineSnapshot, readIsolatedMailbox } from "../dist/src/verify/isolated-mailbox.js";
import { createPrivateWorkspace, requestOwnedHostShutdown, waitForExit, spawnOwnedHost } from "./support/lifecycle.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = parseArgs(process.argv.slice(2));
const node = path.resolve(String(args.node ?? process.execPath));
const lifecycleWorkspace = await createPrivateWorkspace("lightspeaker-host-mail-");
const labRoot = path.resolve(String(args["lab-root"] ?? lifecycleWorkspace.path("mail-lab")));
const runRoot = path.resolve(String(args["run-root"] ?? lifecycleWorkspace.path("host-mail-formal-round")));
const hostPort = numberArg(args["host-port"], 4780);
const smtpPort = numberArg(args["smtp-port"], 15225);
const imapPort = numberArg(args["imap-port"], 15143);
const httpPort = numberArg(args["http-port"], 15180);
const decision = String(args.decision ?? "");
const task = String(args.task ?? "").trim();
const correction = String(args.correction ?? "").trim();
const expectedTo = String(args["expected-to"] ?? "lin@exhibit.test").trim().toLowerCase();
const expectedSubject = String(args["expected-subject"] ?? "");
const expectedBody = String(args["expected-body"] ?? "");
const retainEvidence = args["retain-evidence"] === true || args["retain-evidence"] === "true";
if (!task) fail("--task is required; this runner never invents model work");
if (!correction) fail("--correction is required; the formal mail round must exercise a user revision");
if (decision !== "approve" && decision !== "reject") fail("--decision must be approve or reject");
if (!/^[^@\s]+@exhibit\.test$/u.test(expectedTo)) fail("--expected-to must be an isolated exhibit.test address");
if (!expectedSubject || !expectedBody) fail("both decisions require --expected-subject and --expected-body for strict confirmation-card comparison");
for (const port of [hostPort, smtpPort, imapPort, httpPort]) if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("port is invalid");

mkdirSync(runRoot, { recursive: true });
const password = process.env.MAIL_LAB_PASSWORD ?? `${randomBytes(24).toString("hex")}Ls!A9zQ`;
process.env.MAIL_LAB_PASSWORD = password;
process.env.MAIL_LAB_SMTP_PORT = String(smtpPort);
process.env.MAIL_LAB_IMAP_PORT = String(imapPort);
process.env.MAIL_LAB_HTTP_PORT = String(httpPort);
process.env.LIGHTSPEAKER_MAIL_IMAP_HOST = "127.0.0.1";
process.env.LIGHTSPEAKER_MAIL_IMAP_PORT = String(imapPort);
process.env.LIGHTSPEAKER_MAIL_PASSWORD = password;
process.env.LIGHTSPEAKER_MAIL_USERNAME = "sender@exhibit.test";
process.env.LIGHTSPEAKER_MAIL_ACCOUNTS = "sender@exhibit.test,lin@exhibit.test,chen@exhibit.test";
process.env.LIGHTSPEAKER_MAIL_CHANNEL = "greenmail";
process.env.LIGHTSPEAKER_ALLOW_COMMIT = "true";
process.env.LIGHTSPEAKER_MODEL = process.env.LIGHTSPEAKER_MODEL ?? "gpt-6.1-terra";
process.env.NODE_USE_ENV_PROXY = process.env.NODE_USE_ENV_PROXY ?? "1";

const systemEnvironment = pickEnvironment([
  "SystemRoot", "WINDIR", "PATH", "Path", "PATHEXT", "COMSPEC", "SystemDrive",
  "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "TEMP", "TMP",
]);
const providerEnvironment = pickEnvironment([
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "LIGHTSPEAKER_MODEL", "NODE_USE_ENV_PROXY",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
]);
const mailLabEnvironment = {
  ...systemEnvironment,
  MAIL_LAB_PASSWORD: password,
  MAIL_LAB_SMTP_PORT: String(smtpPort),
  MAIL_LAB_IMAP_PORT: String(imapPort),
  MAIL_LAB_HTTP_PORT: String(httpPort),
};
const hostEnvironment = {
  ...systemEnvironment,
  ...providerEnvironment,
  MAIL_LAB_PASSWORD: password,
  MAIL_LAB_IMAP_PORT: String(imapPort),
  LIGHTSPEAKER_MAIL_IMAP_HOST: "127.0.0.1",
  LIGHTSPEAKER_MAIL_IMAP_PORT: String(imapPort),
  LIGHTSPEAKER_MAIL_PASSWORD: password,
  LIGHTSPEAKER_MAIL_USERNAME: "sender@exhibit.test",
  LIGHTSPEAKER_MAIL_ACCOUNTS: "sender@exhibit.test,lin@exhibit.test,chen@exhibit.test",
  LIGHTSPEAKER_MAIL_CHANNEL: "greenmail",
};
const preseedEnvironment = { ...systemEnvironment, MAIL_LAB_SMTP_PORT: String(smtpPort) };
const formalPhoneEnvironment = { ...systemEnvironment };
const stopEnvironment = { ...systemEnvironment };

const mailboxConfig = {
  host: "127.0.0.1",
  port: imapPort,
  password,
  accounts: ["sender@exhibit.test", "lin@exhibit.test", "chen@exhibit.test"].map((address) => ({ address })),
};
const baselineAddresses = ["sender@exhibit.test", "lin@exhibit.test", "chen@exhibit.test"];
let mail;
let host;
let phase = "initialization";
let retainWorkspaceOnFailure = false;
try {
  phase = "start-mail-lab";
  const mailArgs = [path.join(root, "e2e/mail-lab/mail-lab.mjs"), "start", `--lab-root=${labRoot}`, `--smtp-port=${smtpPort}`, `--imap-port=${imapPort}`, `--http-port=${httpPort}`];
  if (args["source-root"] !== undefined) mailArgs.push(`--source-root=${path.resolve(String(args["source-root"]))}`);
  if (args.java !== undefined) mailArgs.push(`--java=${String(args.java)}`);
  mail = startProcess(node, mailArgs, { env: mailLabEnvironment });
  phase = "wait-mail-lab";
  await waitFor(async () => (await httpReady(httpPort) && await tcpReady("127.0.0.1", smtpPort) && await tcpReady("127.0.0.1", imapPort)) ? true : undefined, 60_000, "isolated mail lab");
  phase = "preseed-mailbox";
  const seed = await runNode(node, [path.join(root, "e2e/mail-preseed.mjs"), "--host", "127.0.0.1", "--port", String(smtpPort), "--from", "lin@exhibit.test", "--to", "sender@exhibit.test", "--subject", "Synthetic isolated notice", "--body", "A local notification for the formal model to read."], { env: preseedEnvironment });
  if (seed.code !== 0) fail(`mail preseed failed: ${trimOutput(seed.stderr)}`);
  phase = "capture-mailbox-baseline";
  const baseline = await captureMailboxBaselineSnapshot(mailboxConfig, baselineAddresses);

  process.env.LIGHTSPEAKER_PORT = String(hostPort);
  process.env.LIGHTSPEAKER_DATA_DIR = path.join(runRoot, "data");
  process.env.LIGHTSPEAKER_AGENT_TRACE_FILE = path.join(runRoot, "agent-trace.jsonl");
  process.env.LIGHTSPEAKER_MODEL_USAGE_FILE = path.join(runRoot, "model-usage.jsonl");
  process.env.LIGHTSPEAKER_BROWSER_PROFILE_ROOT = path.join(runRoot, "browser-profile");
  phase = "start-host-preauth";
  const hostVisibility = args.visible === true ? ["--open"] : ["--no-open"];
  host = startProcess(node, [path.join(root, "e2e/host-preauth-run.mjs"), ...hostVisibility, "--max-turns", "80", `--port=${hostPort}`, `--data-dir=${process.env.LIGHTSPEAKER_DATA_DIR}`, `--agent-trace-file=${process.env.LIGHTSPEAKER_AGENT_TRACE_FILE}`, `--model-usage-file=${process.env.LIGHTSPEAKER_MODEL_USAGE_FILE}`, `--browser-profile-root=${process.env.LIGHTSPEAKER_BROWSER_PROFILE_ROOT}`, `--browser-url=http://127.0.0.1:${httpPort}/?_task=mail&_action=compose`, `--approved-origin=http://127.0.0.1:${httpPort}`, "--allow-commit"], { ipc: true, env: hostEnvironment });
  phase = "wait-host-pairing";
  const startup = await waitFor(async () => {
    if (host.child.exitCode !== null || host.child.signalCode !== null) {
      fail(`formal Host exited before pairing (code=${host.child.exitCode ?? "null"}, signal=${host.child.signalCode ?? "null"}): ${host.stderrTail()}`);
    }
    return host.pairingUrl;
  }, 120_000, "formal Host pairing URL");
  console.log(JSON.stringify({ phase: "ready", decision, host: `http://127.0.0.1:${hostPort}`, roundcube: `http://127.0.0.1:${httpPort}/`, pairingUrl: "redacted", loginPrecondition: "completed outside the model", mailboxVerification: true }));

  phase = "formal-phone-round";
  const formalArgs = [path.join(root, "e2e/formal-phone-mail.mjs"), "--base-url", `http://127.0.0.1:${hostPort}`, "--pairing-url", startup, "--task", task, "--correction", correction, "--decision", decision, "--timeout", String(args.timeout ?? 420_000)];
  formalArgs.push("--expected-to", expectedTo, "--expected-subject", expectedSubject, "--expected-body", expectedBody);
  if (args.visible === true) formalArgs.push("--visible");
  if (args.answers !== undefined || args.answer !== undefined) fail("formal web mail acceptance does not invent clarification answers; rerun with a task that reaches a confirmation card");
  const smoke = await runNode(node, formalArgs, { env: formalPhoneEnvironment });
  console.log(JSON.stringify({ phase: "formal-phone-page-finished", exitCode: smoke.code }));
  phase = "post-decision-mailbox-check";
  const after = await captureMailboxBaselineSnapshot(mailboxConfig, baselineAddresses);
  if (decision === "reject") {
    const unchanged = baselineAddresses.every((address) => JSON.stringify(baseline[address]?.uids ?? []) === JSON.stringify(after[address]?.uids ?? []));
    console.log(JSON.stringify({ phase: "independent-reject-check", unchanged, senderNew: difference(after["sender@exhibit.test"]?.uids, baseline["sender@exhibit.test"]?.uids), linNew: difference(after["lin@exhibit.test"]?.uids, baseline["lin@exhibit.test"]?.uids), chenNew: difference(after["chen@exhibit.test"]?.uids, baseline["chen@exhibit.test"]?.uids) }));
    if (smoke.code !== 0 || !unchanged) {
      retainWorkspaceOnFailure = true;
      process.exitCode = 2;
    }
  } else {
    const expectation = {
      taskId: "host-mail-acceptance",
      expected: {
        operationId: "host-mail-acceptance-send",
        action: "send",
        target: { kind: "mailbox", identity: `inbox:${expectedTo}`, account: expectedTo, proof: "account-record" },
        fields: [
          { key: "recipients", label: "recipients", value: [expectedTo], comparison: "set", required: true },
          { key: "subject", label: "subject", value: expectedSubject, comparison: "equal", required: true },
          { key: "body", label: "body", value: expectedBody, comparison: "equal", required: true },
        ],
      },
      baselineUids: Object.fromEntries(Object.entries(baseline).map(([address, snapshot]) => [address, snapshot.uids])),
      baselineUidValidity: Object.fromEntries(Object.entries(baseline).filter(([, snapshot]) => snapshot.uidValidity !== undefined).map(([address, snapshot]) => [address, snapshot.uidValidity])),
      expectedRecipients: [expectedTo],
      forbiddenRecipients: baselineAddresses.filter((address) => address !== expectedTo),
    };
    const checked = await readIsolatedMailbox(mailboxConfig, expectation);
    const afterSnapshot = await captureMailboxBaselineSnapshot(mailboxConfig, baselineAddresses);
    let parserDiagnostic;
    if (!checked.evidence.completeness.complete) {
      const parsed = await readIsolatedMailbox(mailboxConfig, { ...expectation, expected: { ...expectation.expected, fields: [] } });
      parserDiagnostic = parsed.evidence.fields.map((field) => ({ key: field.key, publicValue: field.publicValue ?? null }));
    }
    console.log(JSON.stringify({ phase: "independent-approve-check", status: checked.dispatch.status, complete: checked.evidence.completeness.complete, missing: checked.evidence.completeness.missing, uncertain: checked.evidence.completeness.uncertain, uidCounts: Object.fromEntries(Object.entries(afterSnapshot).map(([address, snapshot]) => [address, snapshot.uids.length])), fields: checked.evidence.fields.map((field) => field.key), publicValues: checked.evidence.fields.map((field) => ({ key: field.key, publicValue: field.publicValue ?? null })), ...(parserDiagnostic === undefined ? {} : { parserDiagnostic }) }));
    if (smoke.code !== 0 || checked.dispatch.status !== "accepted" || !checked.evidence.completeness.complete) {
      retainWorkspaceOnFailure = true;
      process.exitCode = 2;
    }
  }
} catch (error) {
  retainWorkspaceOnFailure = true;
  try {
    writeFileSync(path.join(runRoot, "failure.json"), JSON.stringify({
      phase,
      error: redactFailure(error),
      recordedAt: new Date().toISOString(),
    }, null, 2) + "\n", "utf8");
  } catch {
    // Preserve the original failure if the diagnostic record itself cannot be written.
  }
  throw error;
} finally {
  let cleanupSafe = true;
  try {
    await stopProcess(host);
  } catch (error) {
    cleanupSafe = false;
    process.exitCode = 1;
    console.error("host-mail-acceptance: graceful Host shutdown failed; details withheld");
  }
  if (mail?.child.exitCode === null) {
    await runNode(node, [path.join(root, "e2e/mail-lab/mail-lab.mjs"), "stop", `--lab-root=${labRoot}`, `--smtp-port=${smtpPort}`, `--imap-port=${imapPort}`, `--http-port=${httpPort}`], { env: stopEnvironment }).catch((error) => {
      cleanupSafe = false;
      process.exitCode = 1;
      console.error("host-mail-acceptance: mail lab stop request failed; details withheld");
    });
    await waitForExit(mail.child).catch((error) => {
      cleanupSafe = false;
      process.exitCode = 1;
      console.error("host-mail-acceptance: mail lab did not exit gracefully; details withheld");
    });
  }
  if (cleanupSafe && !retainWorkspaceOnFailure && !retainEvidence) await lifecycleWorkspace.cleanup().catch((error) => {
    process.exitCode = 1;
    console.error("host-mail-acceptance: private workspace cleanup failed; details withheld");
  });
  else console.error("host-mail-acceptance: retaining owned workspace for manual recovery; path withheld");
}

function redactFailure(error) {
  let message = error instanceof Error ? error.message : String(error);
  for (const value of [process.env.MAIL_LAB_PASSWORD, task, correction, expectedSubject, expectedBody]) {
    if (value) message = message.split(value).join("[redacted]");
  }
  return message.replace(/(?:password|api[_-]?key|pairing(?:Url|Code)?)[^\s,;]*/giu, "[redacted]");
}

function pickEnvironment(keys) {
  return Object.fromEntries(keys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
}

function startProcess(executable, childArgs, options = {}) {
  const child = options.ipc
    ? spawnOwnedHost(executable, childArgs, { cwd: root, env: options.env ?? systemEnvironment })
    : spawn(executable, childArgs, { cwd: root, env: options.env ?? systemEnvironment, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let lineBuffer = "";
  let pairingUrl;
  let stderrBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (pairingUrl !== undefined) return;
    lineBuffer += String(chunk);
    const lines = lineBuffer.split(/\r?\n/u);
    lineBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const match = /^Phone pairing:\s*(\S+)/u.exec(line);
      if (match) {
        pairingUrl = match[1];
        lineBuffer = "";
        break;
      }
    }
    if (lineBuffer.length > 16_384) lineBuffer = lineBuffer.slice(-1_024);
  });
  child.stderr.on("data", (chunk) => {
    stderrBuffer += String(chunk);
    if (stderrBuffer.length > 16_384) stderrBuffer = stderrBuffer.slice(-8_192);
  });
  child.stderr.resume();
  return {
    child,
    get pairingUrl() { return pairingUrl; },
    stderrTail() { return redactFailure(stderrBuffer).slice(-4_000); },
  };
}

async function runNode(executable, childArgs, options = {}) {
  const child = spawn(executable, childArgs, { cwd: root, env: options.env ?? systemEnvironment, windowsHide: true, stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
  if (options.inherit) return await waitForChild(child);
  child.stdout.resume();
  child.stderr.resume();
  return { ...(await waitForChild(child)), stdout: "", stderr: "" };
}

function waitForChild(child) { return new Promise((resolve) => child.once("close", (code, signal) => resolve({ code: code ?? 1, signal }))); }

async function httpReady(port) {
  try { const response = await fetch(`http://127.0.0.1:${port}/`); return response.ok; } catch { return false; }
}

async function tcpReady(host, port) {
  return await new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

async function waitFor(read, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail(`timed out waiting for ${label}`);
}

async function stopProcess(wrapper) {
  if (!wrapper || wrapper.child.exitCode !== null) return;
  if (!wrapper.child.send) throw new Error("host-mail-acceptance: Host was not started with the owned Node IPC channel");
  await requestOwnedHostShutdown(wrapper.child);
}

function difference(after, before) {
  const oldValues = new Set((before ?? []).map(String));
  return (after ?? []).map(String).filter((value) => !oldValues.has(value));
}

function numberArg(value, fallback) { const number = Number(value ?? fallback); return number; }

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`unexpected argument ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) values[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) values[item.slice(2)] = argv[++index];
    else values[item.slice(2)] = true;
  }
  return values;
}

function trimOutput(value) { return String(value ?? "").trim().slice(-500); }

function fail(message) { throw new Error(`host-mail-acceptance: ${message}`); }
