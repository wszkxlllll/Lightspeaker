#!/usr/bin/env node

// Owns one synthetic mail lab and one isolated Lightspeaker Host round.
// Passwords stay in this process environment and are never part of argv,
// metadata, logs, or evidence. This entry never performs a mail task.
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const mailScript = path.join(path.dirname(scriptPath), "mail-lab.mjs");
const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? "health";

main().catch((error) => {
  console.error(`portable-mail-drill: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

async function main() {
  const config = loadConfig();
  if (command === "start") {
    await startRound(config);
    await waitForStopSignal(config);
    return;
  }
  if (command === "reset" || command === "restart") {
    await stopRound(config);
    await resetMailState(config);
    await startRound(config);
    await waitForStopSignal(config);
    return;
  }
  if (command === "stop") {
    await stopRound(config);
    console.log(JSON.stringify({ ok: true, stopped: true }));
    return;
  }
  if (command === "health") {
    console.log(JSON.stringify(await health(config), null, 2));
    return;
  }
  throw new Error(`Unknown command ${command}; use start, reset, restart, stop, or health`);
}

function loadConfig() {
  const hostRoot = path.resolve(String(args["host-root"] ?? process.env.LIGHTSPEAKER_PORTABLE_ROOT ?? process.cwd()));
  const labRoot = path.resolve(String(args["lab-root"] ?? process.env.MAIL_LAB_ROOT ?? "E:\\Lightspeaker-Acceptance-20261219\\mail-lab"));
  const node = path.resolve(String(args.node ?? process.env.MAIL_LAB_NODE ?? process.execPath));
  const java = String(args.java ?? process.env.MAIL_LAB_JAVA ?? "java");
  const hostPort = numberArg(args["host-port"], process.env.LIGHTSPEAKER_DRILL_HOST_PORT, 14890);
  const smtpPort = numberArg(args["smtp-port"], process.env.MAIL_LAB_SMTP_PORT, 15125);
  const imapPort = numberArg(args["imap-port"], process.env.MAIL_LAB_IMAP_PORT, 15143);
  const httpPort = numberArg(args["http-port"], process.env.MAIL_LAB_HTTP_PORT, 15180);
  for (const [name, value] of Object.entries({ hostPort, smtpPort, imapPort, httpPort })) {
    if (!Number.isInteger(value) || value < 1024 || value > 65535) throw new Error(`Invalid ${name}`);
  }
  if (hostPort === smtpPort || hostPort === imapPort || hostPort === httpPort || smtpPort === imapPort || smtpPort === httpPort || imapPort === httpPort) {
    throw new Error("Host and mail ports must be distinct");
  }
  const runRoot = path.join(hostRoot, "run", "mail-drill");
  return {
    hostRoot,
    labRoot,
    node,
    java,
    mailScript,
    hostRunner: path.join(hostRoot, "scripts", "run-host.cjs"),
    hostEntry: path.join(hostRoot, "dist", "src", "host", "main.js"),
    hostPort,
    smtpPort,
    imapPort,
    httpPort,
    runRoot,
    metadata: path.join(runRoot, "round.json"),
    hostData: path.join(runRoot, "data"),
    hostLog: path.join(runRoot, "host.stderr.log"),
    mailLog: path.join(runRoot, "mail.stdout.log"),
  };
}

async function startRound(config) {
  const password = process.env.MAIL_LAB_PASSWORD;
  if (!password || password.length < 12) throw new Error("MAIL_LAB_PASSWORD must be supplied in the current process and be at least 12 characters");
  if (!existsSync(config.hostRunner) || !existsSync(config.hostEntry)) throw new Error("Portable Host package is incomplete: run-host.cjs or dist/src/host/main.js is missing");
  if (!existsSync(config.mailScript)) throw new Error("e2e/mail-lab/mail-lab.mjs is missing from this package");
  mkdirSync(config.runRoot, { recursive: true });
  const existing = readMetadata(config);
  if (existing && (processAlive(existing.hostPid) || processAlive(existing.mailPid))) throw new Error("This portable drill is already running; use health or stop");
  const supervisorPath = path.join(config.labRoot, "state", "supervisor.json");
  if (existsSync(supervisorPath)) {
    const supervisor = safeJson(supervisorPath);
    if (supervisor && processAlive(supervisor.pid)) throw new Error("The selected mail-lab already belongs to another round; refusing to stop it");
  }
  for (const port of [config.hostPort, config.smtpPort, config.imapPort, config.httpPort]) {
    if (!(await isFree(port))) throw new Error(`Port ${port} is already occupied; no existing process was stopped`);
  }
  const roundId = randomUUID();
  const roundData = path.join(config.hostData, roundId);
  mkdirSync(roundData, { recursive: true });
  const env = safeChildEnv(config, password);
  const mailChild = spawn(env.NODE ?? config.node, mailArgs(config), { cwd: config.labRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  pipeToLog(mailChild, config.mailLog);
  let hostChild;
  try {
    await waitForMail(config, mailChild);
    hostChild = spawn(config.node, hostArgs(config, roundData), { cwd: config.hostRoot, env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    pipeToLog(hostChild, config.hostLog, true);
    const metadata = { schemaVersion: 1, roundId, hostPid: hostChild.pid, mailPid: mailChild.pid, hostPort: config.hostPort, mailPorts: { smtp: config.smtpPort, imap: config.imapPort, http: config.httpPort }, hostRoot: config.hostRoot, labRoot: config.labRoot, dataDir: roundData, startedAt: new Date().toISOString() };
    writeFileSync(config.metadata, JSON.stringify(metadata, null, 2) + "\n", "utf8");
    await waitForHost(config, hostChild);
    console.log(JSON.stringify({ ok: true, roundId, host: `http://127.0.0.1:${config.hostPort}/`, roundcube: `http://127.0.0.1:${config.httpPort}/`, smtp: `127.0.0.1:${config.smtpPort}`, imap: `127.0.0.1:${config.imapPort}`, mailboxVerification: true, modelConfigured: false, loopbackOnly: true }, null, 2));
    watchChild(hostChild, config, "host", roundId);
    watchChild(mailChild, config, "mail", roundId);
  } catch (error) {
    await terminateProcess(hostChild);
    await terminateProcess(mailChild);
    await fs.rm(config.metadata, { force: true });
    throw error;
  }
}

function mailArgs(config) {
  return [config.mailScript, "start", "--lab-root", config.labRoot, "--java", config.java, "--smtp-port", String(config.smtpPort), "--imap-port", String(config.imapPort), "--http-port", String(config.httpPort)];
}

function hostArgs(config, dataDir) {
  return [config.hostRunner, config.hostEntry, "--host", "127.0.0.1", "--port", String(config.hostPort), "--data-dir", dataDir, "--browser-url", "about:blank", "--no-open", "--max-turns", "8"];
}

function safeChildEnv(config, password) {
  const env = {};
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.NODE = config.node;
  env.MAIL_LAB_PASSWORD = password;
  env.MAIL_LAB_ROOT = config.labRoot;
  env.MAIL_LAB_JAVA = config.java;
  env.MAIL_LAB_SMTP_PORT = String(config.smtpPort);
  env.MAIL_LAB_IMAP_PORT = String(config.imapPort);
  env.MAIL_LAB_HTTP_PORT = String(config.httpPort);
  env.LIGHTSPEAKER_MAIL_IMAP_HOST = "127.0.0.1";
  env.LIGHTSPEAKER_MAIL_IMAP_PORT = String(config.imapPort);
  env.LIGHTSPEAKER_MAIL_PASSWORD = password;
  env.LIGHTSPEAKER_MAIL_CHANNEL = "greenmail";
  env.LIGHTSPEAKER_MAIL_ACCOUNTS = "sender@exhibit.test,lin@exhibit.test,chen@exhibit.test";
  return env;
}

async function waitForMail(config, child) {
  const deadline = Date.now() + 35_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("mail-lab exited before becoming ready");
    const status = await mailHealth(config);
    if (status.ok) return;
    await sleep(250);
  }
  throw new Error("mail-lab did not become healthy within 35 seconds");
}

async function waitForHost(config, child) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("Host exited before becoming healthy; inspect run/mail-drill/host.stderr.log");
    try {
      const response = await fetch(`http://127.0.0.1:${config.hostPort}/api/health`);
      const body = await response.json();
      if (response.ok && body.ok === true && body.capabilities?.mailboxVerification === true) return body;
    } catch {}
    await sleep(250);
  }
  throw new Error("Host did not expose a healthy mailbox-enabled API within 45 seconds");
}

async function health(config) {
  const metadata = readMetadata(config);
  const mail = await mailHealth(config);
  let host = { ok: false, running: Boolean(metadata && processAlive(metadata.hostPid)), mailboxVerification: false };
  if (host.running) {
    try {
      const response = await fetch(`http://127.0.0.1:${config.hostPort}/api/health`);
      const body = await response.json();
      host = { ok: response.ok && body.ok === true && body.capabilities?.mailboxVerification === true, running: true, mailboxVerification: Boolean(body.capabilities?.mailboxVerification), modelConfigured: Boolean(body.capabilities?.modelConfigured) };
    } catch {}
  }
  return { ok: mail.ok && host.ok, loopbackOnly: true, host, mail: { ok: mail.ok, running: mail.running, endpoints: { roundcube: `http://127.0.0.1:${config.httpPort}/`, smtp: `127.0.0.1:${config.smtpPort}`, imap: `127.0.0.1:${config.imapPort}` } }, roundId: metadata?.roundId ?? null };
}

async function mailHealth(config) {
  const result = spawnSync(config.node, [config.mailScript, "health", "--lab-root", config.labRoot, "--smtp-port", String(config.smtpPort), "--imap-port", String(config.imapPort), "--http-port", String(config.httpPort)], { cwd: config.labRoot, env: safeChildEnv(config, process.env.MAIL_LAB_PASSWORD ?? "synthetic-health-only"), windowsHide: true, encoding: "utf8" });
  try { return JSON.parse(result.stdout); } catch { return { ok: false, running: false }; }
}

async function stopRound(config) {
  const metadata = readMetadata(config);
  if (!metadata) {
    const mail = await mailHealth(config);
    if (mail.running) throw new Error("A mail-lab is running without this drill's ownership record; refusing to stop it");
    return;
  }
  if (metadata.hostRoot !== config.hostRoot || metadata.labRoot !== config.labRoot) throw new Error("Ownership metadata does not match this drill");
  if (processAlive(metadata.hostPid)) {
    const info = processInfo(metadata.hostPid);
    if (!info || !String(info.CommandLine ?? "").toLowerCase().includes(config.hostRoot.toLowerCase())) throw new Error("Host PID ownership could not be verified; refusing to stop it");
    const killed = spawnSync("taskkill.exe", ["/PID", String(metadata.hostPid), "/T", "/F"], { windowsHide: true, encoding: "utf8" });
    if (killed.status !== 0 && processAlive(metadata.hostPid)) throw new Error("Could not stop the drill Host");
  }
  if (processAlive(metadata.mailPid)) {
    await requestMailStop(config);
    await waitForProcessExit(metadata.mailPid, 10_000);
  } else if ((await mailHealth(config)).running) {
    await requestMailStop(config);
  }
  await fs.rm(config.metadata, { force: true });
}

async function requestMailStop(config) {
  const result = spawnSync(config.node, [config.mailScript, "stop", "--lab-root", config.labRoot], { cwd: config.labRoot, env: safeChildEnv(config, process.env.MAIL_LAB_PASSWORD ?? "synthetic-stop-only"), windowsHide: true, encoding: "utf8" });
  if (result.status !== 0 && (await mailHealth(config)).running) throw new Error("mail-lab stop was rejected");
}

async function resetMailState(config) {
  const rounds = path.join(config.labRoot, "state", "rounds");
  await fs.rm(rounds, { recursive: true, force: true });
  mkdirSync(rounds, { recursive: true });
  await fs.rm(config.metadata, { force: true });
}

async function waitForStopSignal(config) {
  const stop = async () => { await stopRound(config).catch(() => undefined); process.exit(0); };
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  while (true) {
    const status = await health(config);
    if (!status.ok) return;
    await sleep(1000);
  }
}

function watchChild(child, config, label, roundId) {
  child.once("exit", () => {
    const current = readMetadata(config);
    if (label === "host" && current?.roundId === roundId) void stopRound(config).catch(() => undefined);
  });
}

function pipeToLog(child, file, stderrOnly = false) {
  mkdirSync(path.dirname(file), { recursive: true });
  const stream = createWriteStream(file, { flags: "a" });
  if (!stderrOnly) child.stdout.pipe(stream);
  child.stderr.pipe(stream);
}

function readMetadata(config) { try { return JSON.parse(readFileSync(config.metadata, "utf8")); } catch { return undefined; } }
function safeJson(file) { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } }
function processAlive(pid) { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
function processInfo(pid) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter \"ProcessId=${Number(pid)}\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`], { encoding: "utf8", windowsHide: true });
  try { return JSON.parse(result.stdout); } catch { return undefined; }
}
async function terminateProcess(child) { if (child && child.exitCode === null) child.kill(); await waitForProcessExit(child?.pid, 5000); }
async function waitForProcessExit(pid, timeout) { const end = Date.now() + timeout; while (pid && processAlive(pid) && Date.now() < end) await sleep(100); }
async function isFree(port) { return await new Promise((resolve) => { const server = net.createServer(); server.once("error", () => resolve(false)); server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true))); }); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function numberArg(value, envValue, fallback) { return Number(value ?? envValue ?? fallback); }
function parseArgs(argv) { const result = { _: [] }; for (let i = 0; i < argv.length; i += 1) { const item = argv[i]; if (!item.startsWith("--")) { result._.push(item); continue; } const eq = item.indexOf("="); if (eq > 2) result[item.slice(2, eq)] = item.slice(eq + 1); else if (argv[i + 1] && !argv[i + 1].startsWith("--")) result[item.slice(2)] = argv[++i]; else result[item.slice(2)] = true; } return result; }
