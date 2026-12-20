#!/usr/bin/env node

// Owns one synthetic mail lab and one isolated Lightspeaker Host round.
// Passwords stay in this process environment and are never part of argv,
// metadata, logs, or evidence. This entry never performs a mail task.
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { hostIdentityMatches } = require("../../scripts/portable-stop-policy.cjs");

const scriptPath = fileURLToPath(import.meta.url);
const mailScript = path.join(path.dirname(scriptPath), "mail-lab.mjs");
const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? "health";

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(scriptPath)) {
  main().catch((error) => {
    console.error(`portable-mail-drill: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

async function main() {
  const config = loadConfig();
  if (command === "start" || command === "smart-start") {
    await startRound(config);
    await waitForStopSignal(config);
    return;
  }
  if (command === "reset" || command === "restart" || command === "smart-reset") {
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
  const intelligent = args.mode === "smart" || args.mode === "intelligent" || command === "smart-start" || command === "smart-reset";
  const envProfile = intelligent ? inspectModelEnv(args["env-file"] ?? process.env.LIGHTSPEAKER_ENV_FILE, args["require-voice"] === true) : { model: undefined, voiceConfigured: false, envFile: undefined };
  const openManage = resolveOpenManage({ intelligent, open: args.open === true, noOpen: args["no-open"] === true });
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
    history: path.join(runRoot, "round-history.jsonl"),
    hostData: path.join(runRoot, "data"),
    hostLog: path.join(runRoot, "host.stderr.log"),
    mailLog: path.join(runRoot, "mail.stdout.log"),
    intelligent,
    envFile: envProfile.envFile,
    model: envProfile.model,
    voiceConfigured: envProfile.voiceConfigured,
    openManage,
  };
}

function inspectModelEnv(value, requireVoice) {
  if (!value) throw new Error("Smart mail drill requires --env-file pointing to an authorized external model/voice environment file");
  const envFile = path.resolve(String(value));
  if (!existsSync(envFile)) throw new Error(`Smart mail drill env file was not found: ${envFile}`);
  const selected = {};
  const text = readFileSync(envFile, "utf8");
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match) continue;
    const key = match[1];
    if (["OPENAI_API_KEY", "OPENAI_BASE_URL", "LIGHTSPEAKER_MODEL", "DASHSCOPE_API_KEY", "DASHSCOPE_WORKSPACE_ID", "DASHSCOPE_REALTIME_ASR_ENDPOINT"].includes(key)) selected[key] = match[2].trim().replace(/^(['"])(.*)\1$/u, "$2");
    if (["MAIL_LAB_PASSWORD", "LIGHTSPEAKER_MAIL_PASSWORD", "LIGHTSPEAKER_MAIL_IMAP_PORT", "LIGHTSPEAKER_MAIL_IMAP_HOST", "LIGHTSPEAKER_MAIL_ACCOUNTS", "LIGHTSPEAKER_ALLOW_COMMIT", "LIGHTSPEAKER_BROWSER_URL", "LIGHTSPEAKER_APPROVED_ORIGINS"].includes(key)) throw new Error(`Smart mail drill env file must not contain ${key}; mail and drill scope are injected by this selected loopback round`);
  }
  if (!selected.OPENAI_API_KEY) throw new Error("Smart mail drill env file must define OPENAI_API_KEY; no model credential was exposed or copied");
  const voiceConfigured = Boolean(selected.DASHSCOPE_API_KEY && (selected.DASHSCOPE_REALTIME_ASR_ENDPOINT || selected.DASHSCOPE_WORKSPACE_ID));
  if (requireVoice && !voiceConfigured) throw new Error("Smart mail drill requested voice, but DASHSCOPE_API_KEY plus workspace or realtime endpoint is missing");
  return { envFile, model: selected.LIGHTSPEAKER_MODEL || "gpt-6.1-terra", voiceConfigured };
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
  const hostControl = createHostControl(config.runRoot);
  const mailChild = spawn(env.NODE ?? config.node, mailArgs(config), { cwd: config.labRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  pipeToLog(mailChild, config.mailLog);
  let hostChild;
  const hostState = { info: undefined };
  try {
    await waitForMail(config, mailChild);
    const hostEnv = { ...env, LIGHTSPEAKER_HOST_CONTROL_PIPE: hostControl.pipe, LIGHTSPEAKER_HOST_CONTROL_ID: hostControl.controlId };
    hostChild = spawn(config.node, hostArgs(config, roundData), { cwd: config.hostRoot, env: hostEnv, windowsHide: true, stdio: ["ignore", config.intelligent ? "pipe" : "ignore", "pipe"] });
    hostState.info = hostChild.pid === undefined ? undefined : processInfo(hostChild.pid);
    pipeToLog(hostChild, config.hostLog, true);
    const hostOutput = [];
    if (config.intelligent) hostChild.stdout.on("data", (chunk) => { hostOutput.push(chunk.toString("utf8")); if (hostOutput.join("").length > 20_000) hostOutput.splice(0, hostOutput.length - 1); });
    const metadata = roundMetadata(config, roundId, roundData, mailChild, hostChild, hostControl, hostState.info);
    writeJsonAtomically(config.metadata, metadata);
    const ready = await waitForHost(config, hostChild, hostState);
    const confirmedMetadata = roundMetadata(config, roundId, roundData, mailChild, hostChild, hostControl, ready.info);
    writeJsonAtomically(config.metadata, confirmedMetadata);
    writeFileSync(config.history, JSON.stringify({ ...confirmedMetadata, hostPid: undefined, mailPid: undefined }) + "\n", { encoding: "utf8", flag: "a" });
    console.log(JSON.stringify({ ok: true, mode: config.intelligent ? "smart" : "offline", roundId, host: `http://127.0.0.1:${config.hostPort}/`, manage: `http://127.0.0.1:${config.hostPort}/manage`, phone: `http://127.0.0.1:${config.hostPort}/phone`, pairingUrl: parsePairingUrl(hostOutput.join("")), roundcube: `http://127.0.0.1:${config.httpPort}/`, smtp: `127.0.0.1:${config.smtpPort}`, imap: `127.0.0.1:${config.imapPort}`, mailboxVerification: true, modelConfigured: config.intelligent, model: config.model, voiceConfigured: config.voiceConfigured, visibleBrowser: config.intelligent, commitScope: config.intelligent ? "loopback Roundcube origin only; Review/Execution/Verifier gates remain active" : "disabled", loopbackOnly: true }, null, 2));
    watchChild(hostChild, config, "host", roundId);
    watchChild(mailChild, config, "mail", roundId);
  } catch (error) {
    const failures = [];
    if (hostChild !== undefined && processAlive(hostChild.pid)) {
      try {
        const hostStopped = await requestGracefulHostShutdown({
          hostPid: hostChild.pid,
          root: config.hostRoot,
          entry: config.hostEntry,
          control: hostControl,
        ...(hostState.info ? { processIdentity: { executablePath: hostState.info.ExecutablePath, commandLine: hostState.info.CommandLine } } : {}),
        });
        if (!hostStopped) failures.push("Host graceful shutdown was not confirmed");
      } catch (stopError) {
        failures.push(`Host shutdown request failed: ${stopError instanceof Error ? stopError.message : String(stopError)}`);
      }
    }
    try {
      if (processAlive(mailChild.pid) || (await mailHealth(config)).running) await requestMailStop(config);
      await waitForProcessExit(mailChild.pid, 10_000);
      if (processAlive(mailChild.pid)) failures.push("mail-lab supervisor shutdown was not confirmed");
      if (!(await waitForMailStopped(config, 10_000))) failures.push("mail-lab runtime shutdown was not confirmed");
    } catch (stopError) {
      failures.push(`mail-lab shutdown failed: ${stopError instanceof Error ? stopError.message : String(stopError)}`);
    }
    if (failures.length) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; cleanup not confirmed: ${failures.join("; ")}`);
    }
    await fs.rm(config.metadata, { force: true });
    throw error;
  }
}

function mailArgs(config) {
  return [config.mailScript, "start", "--lab-root", config.labRoot, "--java", config.java, "--smtp-port", String(config.smtpPort), "--imap-port", String(config.imapPort), "--http-port", String(config.httpPort)];
}

function hostArgs(config, dataDir) {
  const values = [config.hostRunner, config.hostEntry, "--host", "127.0.0.1", "--port", String(config.hostPort), "--data-dir", dataDir, "--max-turns", config.intelligent ? "40" : "8"];
  if (config.intelligent) values.push("--env-file", config.envFile, "--model", config.model, "--model-usage-file", path.join(config.runRoot, "model-usage.jsonl"), "--agent-trace-file", path.join(config.runRoot, "agent-trace.jsonl"), "--browser-url", `http://127.0.0.1:${config.httpPort}/`, "--approved-origin", `http://127.0.0.1:${config.httpPort}`, ...(config.openManage ? ["--visible", "--open"] : ["--no-open"]), "--allow-commit", "--allow-sensitive-fields");
  else values.push("--browser-url", "about:blank", "--no-open");
  return values;
}

export function resolveOpenManage({ intelligent = false, open = false, noOpen = false } = {}) {
  if (noOpen === true) return false;
  return open === true;
}

function createHostControl(runRoot) {
  return {
    protocol: "lightspeaker-host-control-v1",
    pipe: process.platform === "win32" ? `\\\\.\\pipe\\lightspeaker-mail-drill-${randomUUID()}` : path.join(runRoot, `host-control-${randomUUID()}.sock`),
    controlId: randomUUID(),
  };
}

/** Request the Host's own graceful shutdown after verifying its process identity. */
async function requestGracefulHostShutdown(metadata, options = {}) {
  if (!metadata?.control?.pipe || !metadata.control.controlId || !Number.isSafeInteger(metadata.hostPid)) return false;
  const inspect = options.processInfo ?? processInfo;
  const info = await inspect(metadata.hostPid);
  if (!info || !hostIdentityMatches({ root: metadata.root ?? metadata.hostRoot, entry: metadata.entry ?? metadata.hostEntry, processIdentity: metadata.processIdentity }, info)) return false;
  const connect = options.connect ?? ((pipe) => net.connect(pipe));
  const acknowledged = await sendHostShutdown(metadata.control, connect);
  if (!acknowledged) return false;
  const wait = options.waitForExit ?? ((pid, timeout) => waitForProcessExit(pid, timeout, options.processAlive ?? processAlive));
  return wait(metadata.hostPid, options.timeoutMs ?? 8_000);
}

async function sendHostShutdown(control, connect) {
  return await new Promise((resolve) => {
    let settled = false;
    const socket = connect(control.pipe);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    socket.setEncoding?.("utf8");
    socket.setTimeout?.(2_000, () => finish(false));
    socket.once?.("error", () => finish(false));
    socket.on?.("data", (chunk) => {
      const body = String(chunk);
      if (body.includes("\nok\n") || body.trim() === "ok") finish(true);
      else if (body.includes("denied")) finish(false);
    });
    socket.once?.("connect", () => socket.write(`${JSON.stringify({ protocol: control.protocol, controlId: control.controlId, command: "shutdown" })}\n`));
  });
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
  if (config.intelligent) env.LIGHTSPEAKER_ALLOW_SENSITIVE_FIELDS = "true";
  return env;
}

function roundMetadata(config, roundId, roundData, mailChild, hostChild, hostControl, hostInfo) {
  return {
    schemaVersion: 1,
    roundId,
    mode: config.intelligent ? "smart" : "offline",
    model: config.model,
    voiceConfigured: config.voiceConfigured,
    hostPid: hostChild.pid,
    mailPid: mailChild.pid,
    hostPort: config.hostPort,
    mailPorts: { smtp: config.smtpPort, imap: config.imapPort, http: config.httpPort },
    hostRoot: config.hostRoot,
    hostEntry: config.hostEntry,
    root: config.hostRoot,
    entry: config.hostEntry,
    control: hostControl,
    ...(hostInfo ? { processIdentity: { executablePath: hostInfo.ExecutablePath, commandLine: hostInfo.CommandLine } } : {}),
    labRoot: config.labRoot,
    dataDir: roundData,
    startedAt: new Date().toISOString(),
  };
}

function writeJsonAtomically(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    try { renameSync(temporary, file); }
    catch (error) {
      // Windows can reject replacing an existing file with rename. The target
      // is this drill's own metadata, so replace only that exact file and keep
      // the temp cleanup bounded to the same directory.
      if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
      try { unlinkSync(file); } catch (removeError) { if (removeError?.code !== "ENOENT") throw removeError; }
      renameSync(temporary, file);
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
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

async function waitForHost(config, child, hostState, options = {}) {
  const inspect = options.processInfo ?? processInfo;
  const probe = options.fetchHealth ?? (async (port) => fetch(`http://127.0.0.1:${port}/api/health`));
  const wait = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? 45_000);
  while (now() < deadline) {
    if (child.exitCode !== null) throw new Error("Host exited before becoming healthy; inspect run/mail-drill/host.stderr.log");
    const currentInfo = child.pid === undefined ? undefined : await inspect(child.pid);
    let identityConfirmed = false;
    if (currentInfo !== undefined) {
      if (!hostProcessBelongsToRound(config, currentInfo)) throw new Error("Host process identity did not match this portable round; refusing to report health");
      if (hostState.info === undefined) hostState.info = currentInfo;
      else if (!hostIdentityMatches({ root: config.hostRoot, entry: config.hostEntry, processIdentity: { executablePath: hostState.info.ExecutablePath, commandLine: hostState.info.CommandLine } }, currentInfo)) {
        throw new Error("Host process identity changed while waiting for health; refusing to report success");
      }
      identityConfirmed = true;
    }
    try {
      const response = await probe(config.hostPort);
      const body = await response.json();
      if (identityConfirmed && response.ok && body.ok === true && body.capabilities?.mailboxVerification === true && (!config.intelligent || body.capabilities?.modelConfigured === true)) return { body, info: hostState.info };
    } catch {}
    await wait(250);
  }
  if (hostState.info === undefined) throw new Error("Host identity was not confirmed before the health timeout; refusing to report success");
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
      host = { ok: response.ok && body.ok === true && body.capabilities?.mailboxVerification === true && (!config.intelligent || body.capabilities?.modelConfigured === true), running: true, mailboxVerification: Boolean(body.capabilities?.mailboxVerification), modelConfigured: Boolean(body.capabilities?.modelConfigured) };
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
  const failures = [];
  if (processAlive(metadata.hostPid)) {
    try {
      const stopped = await requestGracefulHostShutdown({ ...metadata, root: metadata.root ?? config.hostRoot, entry: metadata.entry ?? config.hostEntry });
      if (!stopped) failures.push("Host graceful shutdown was not confirmed; no process-tree kill was attempted");
    } catch (error) {
      failures.push(`Host shutdown request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (processAlive(metadata.mailPid)) {
    try { await requestMailStop(config); }
    catch (error) { failures.push(`mail-lab stop request failed: ${error instanceof Error ? error.message : String(error)}`); }
    await waitForProcessExit(metadata.mailPid, 10_000);
    if (await mailHealth(config).then((status) => status.running)) failures.push("mail-lab runtime shutdown was not confirmed");
  } else if ((await mailHealth(config)).running) {
    try { await requestMailStop(config); }
    catch (error) { failures.push(`mail-lab stop request failed: ${error instanceof Error ? error.message : String(error)}`); }
    if (await mailHealth(config).then((status) => status.running)) failures.push("mail-lab runtime shutdown was not confirmed");
  }
  if (processAlive(metadata.hostPid) || processAlive(metadata.mailPid) || failures.length) throw new Error(failures.join("; ") || "round shutdown was not confirmed");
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
  const stop = async () => {
    try {
      await stopRound(config);
      process.exit(0);
    } catch (error) {
      console.error(`portable-mail-drill: graceful stop failed: ${error instanceof Error ? error.message : String(error)}`);
      // Keep the orchestrator alive with its control handles intact. A failed
      // graceful stop must remain retryable; exiting here could strand Java,
      // PHP, or an isolated Host child without a control owner.
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  while (true) {
    const status = await health(config);
    if (!status.ok) {
      const metadata = readMetadata(config);
      if (!metadata || !(processAlive(metadata.hostPid) || processAlive(metadata.mailPid) || status.mail.running)) return;
      // Keep the orchestrator alive while a failed health probe still has
      // owned children; a later stop command can retry their control paths.
      await sleep(1000);
      continue;
    }
    await sleep(1000);
  }
}

function watchChild(child, config, label, roundId) {
  child.once("exit", () => {
    const current = readMetadata(config);
    if (label === "host" && current?.roundId === roundId) void stopRound(config).catch((error) => console.error(`portable-mail-drill: child exit cleanup failed: ${error instanceof Error ? error.message : String(error)}`));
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
function parsePairingUrl(text) { return text.match(/Phone pairing:\s*(\S+)/u)?.[1] ?? null; }
function processAlive(pid) { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
function processInfo(pid) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter \"ProcessId=${Number(pid)}\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`], { encoding: "utf8", windowsHide: true });
  try { return JSON.parse(result.stdout); } catch { return undefined; }
}
function hostProcessBelongsToRound(config, info) {
  const executable = normalizePath(info?.ExecutablePath);
  const commandLine = normalizePath(info?.CommandLine);
  return executable === normalizePath(config.node)
    && commandLine.includes(normalizePath(config.hostRoot))
    && commandLine.includes(normalizePath(config.hostEntry))
    && commandLine.includes("run-host.cjs");
}
function normalizePath(value) { return typeof value === "string" ? value.replace(/[\\/]+/gu, "\\").replace(/\\$/u, "").toLowerCase() : ""; }
async function waitForProcessExit(pid, timeout, isAlive = processAlive) { const end = Date.now() + timeout; while (pid && isAlive(pid) && Date.now() < end) await sleep(100); return !(pid && isAlive(pid)); }
async function waitForMailStopped(config, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (!(await mailHealth(config)).running) return true;
    await sleep(100);
  }
  return !(await mailHealth(config)).running;
}
async function isFree(port) { return await new Promise((resolve) => { const server = net.createServer(); server.once("error", () => resolve(false)); server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true))); }); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function numberArg(value, envValue, fallback) { return Number(value ?? envValue ?? fallback); }
function parseArgs(argv) { const result = { _: [] }; for (let i = 0; i < argv.length; i += 1) { const item = argv[i]; if (!item.startsWith("--")) { result._.push(item); continue; } const eq = item.indexOf("="); if (eq > 2) result[item.slice(2, eq)] = item.slice(eq + 1); else if (argv[i + 1] && !argv[i + 1].startsWith("--")) result[item.slice(2)] = argv[++i]; else result[item.slice(2)] = true; } return result; }

export { createHostControl, hostProcessBelongsToRound, requestGracefulHostShutdown, sendHostShutdown, waitForHost };
