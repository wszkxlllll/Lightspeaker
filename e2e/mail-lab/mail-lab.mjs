#!/usr/bin/env node

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, createReadStream, createWriteStream, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, cpSync, copyFileSync, statSync, realpathSync, lstatSync } from "node:fs";
import { promises as fs } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const DEFAULT_PORTS = Object.freeze({ smtp: 15225, imap: 15143, http: 15180 });
const HASHES = Object.freeze({
  roundcube: "cc9358a27cda7b3e62c4b6758897bc0f132fe58420d02b2e842be7e10a1dd3fb",
  php: "c1f9280588b7b6ad7b518969022f0b0175f106fab9d0639ad0e4ce7cd47ac1ed",
  greenmail: "8f019f365616fd530a0ca68460a29bd65df646301f89ac4b762981813f0d1387",
});

const parsed = parseArgs(process.argv.slice(2));
const command = parsed._[0] ?? "help";

async function main() {
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  const config = loadConfig(parsed, { requireSource: command === "prepare" || command === "smoke" });
  if (command === "prepare") {
    const manifest = await prepare(config);
    console.log(JSON.stringify({ ok: true, prepared: true, assets: manifest }, null, 2));
    return;
  }
  if (command === "start") {
    await prepareIfNeeded(config);
    await startAndWait(config);
    return;
  }
  if (command === "stop") {
    await stopService(config);
    console.log(JSON.stringify({ ok: true, stopped: true }));
    return;
  }
  if (command === "health") {
    console.log(JSON.stringify(await health(config), null, 2));
    return;
  }
  if (command === "reset") {
    await prepareIfNeeded(config);
    await resetService(config);
    return;
  }
  if (command === "verify") {
    await verifyCommand(config);
    return;
  }
  if (command === "smoke") {
    await prepareIfNeeded(config);
    await smoke(config);
    return;
  }
  throw new Error(`Unknown command ${command}. Use help for usage.`);
}

function loadConfig(args, { requireSource }) {
  const labValue = args["lab-root"] ?? process.env.MAIL_LAB_ROOT;
  if (!labValue) throw new Error("--lab-root or MAIL_LAB_ROOT is required");
  const labRoot = path.resolve(String(labValue));
  // The external Java/PHP/tar boundary receives only this runtime tree. Keeping
  // it ASCII avoids Windows code-page surprises even if the source path is not.
  if (process.platform === "win32" && /[^\x00-\x7f]/u.test(labRoot)) {
    throw new Error("The isolated lab root must use an ASCII-only Windows path");
  }
  const sourceValue = args["source-root"] ?? process.env.MAIL_LAB_SOURCE_ROOT;
  const runtimePrepared = existsSync(path.join(labRoot, "runtime", "assets", "roundcubemail-1.7.7", "public_html", "index.php"))
    && existsSync(path.join(labRoot, "runtime", "assets", "php", "php.exe"))
    && existsSync(path.join(labRoot, "runtime", "assets", "greenmail-standalone-2.1.18.jar"));
  if (requireSource && !sourceValue && !runtimePrepared) throw new Error("--source-root or MAIL_LAB_SOURCE_ROOT is required until the isolated runtime assets have been prepared");
  const sourceRoot = sourceValue ? resolveSourceRoot(String(sourceValue)) : undefined;
  const java = String(args.java ?? process.env.MAIL_LAB_JAVA ?? "java");
  if (process.platform === "win32" && /[^\x00-\x7f]/u.test(java)) {
    throw new Error("The JDK executable path must use an ASCII-only Windows path");
  }
  const ports = {
    smtp: portValue(args, "smtp-port", "MAIL_LAB_SMTP_PORT", DEFAULT_PORTS.smtp),
    imap: portValue(args, "imap-port", "MAIL_LAB_IMAP_PORT", DEFAULT_PORTS.imap),
    http: portValue(args, "http-port", "MAIL_LAB_HTTP_PORT", DEFAULT_PORTS.http),
  };
  for (const [name, port] of Object.entries(ports)) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`Invalid ${name} port ${port}`);
  }
  const runtime = path.join(labRoot, "runtime");
  return {
    labRoot,
    sourceRoot,
    runtime,
    assets: path.join(runtime, "assets"),
    roundcube: path.join(runtime, "assets", "roundcubemail-1.7.7"),
    php: path.join(runtime, "assets", "php"),
    greenmail: path.join(runtime, "assets", "greenmail-standalone-2.1.18.jar"),
    greenmailServerSource: path.join(runtime, "GreenMailServer.java"),
    initializeDbSource: path.join(runtime, "initialize-db.php"),
    state: path.join(labRoot, "state"),
    rounds: path.join(labRoot, "state", "rounds"),
    logs: path.join(labRoot, "state", "logs"),
    evidence: path.join(labRoot, "evidence"),
    supervisor: path.join(labRoot, "state", "supervisor.json"),
    service: path.join(labRoot, "state", "service.json"),
    pipe: `\\\\.\\pipe\\lightspeaker-mail-lab-${createHash("sha256").update(labRoot.toLowerCase()).digest("hex").slice(0, 20)}`,
    ports,
    java,
  };
}

function resolveSourceRoot(value) {
  const candidate = path.resolve(value);
  const nested = path.join(candidate, "runs", "exhibition");
  if (existsSync(path.join(candidate, "downloads"))) return candidate;
  if (existsSync(path.join(nested, "downloads"))) return nested;
  throw new Error(`Cannot find an exhibition asset directory below ${candidate}`);
}

function portValue(args, option, envName, fallback) {
  const value = args[option] ?? process.env[envName] ?? String(fallback);
  return Number(value);
}

async function prepare(config) {
  if (!config.sourceRoot) throw new Error("A source root is required to prepare the lab");
  mkdirSync(config.assets, { recursive: true });
  mkdirSync(config.state, { recursive: true });
  mkdirSync(config.rounds, { recursive: true });
  mkdirSync(config.logs, { recursive: true });
  mkdirSync(config.evidence, { recursive: true });

  const sourceDownloads = path.join(config.sourceRoot, "downloads");
  const sourceTools = path.join(config.sourceRoot, "tools");
  const archiveRoundcube = path.join(sourceDownloads, "roundcubemail-1.7.7-complete.tar.gz");
  const archivePhp = path.join(sourceDownloads, "php-8.4.28-nts-Win32-vs17-x64.zip");
  const sourceGreenmail = path.join(sourceDownloads, "greenmail-standalone-2.1.18.jar");
  for (const file of [archiveRoundcube, archivePhp, sourceGreenmail]) {
    if (!existsSync(file)) throw new Error(`Missing reusable asset ${path.basename(file)}`);
  }
  const hashes = {
    roundcube: await sha256(archiveRoundcube),
    php: await sha256(archivePhp),
    greenmail: await sha256(sourceGreenmail),
  };
  if (hashes.roundcube !== HASHES.roundcube || hashes.php !== HASHES.php || hashes.greenmail !== HASHES.greenmail) {
    throw new Error("Reusable archive SHA-256 does not match the pinned open-source release");
  }
  const localDownloads = path.join(config.assets, ".downloads");
  mkdirSync(localDownloads, { recursive: true });
  const localRoundcubeArchive = path.join(localDownloads, path.basename(archiveRoundcube));
  const localPhpArchive = path.join(localDownloads, path.basename(archivePhp));
  if (!existsSync(localRoundcubeArchive)) copyFileSync(archiveRoundcube, localRoundcubeArchive);
  if (!existsSync(localPhpArchive)) copyFileSync(archivePhp, localPhpArchive);

  if (!existsSync(config.roundcube)) {
    const extracted = path.join(sourceTools, "roundcubemail-1.7.7");
    if (existsSync(path.join(extracted, "public_html", "index.php"))) {
      cpSync(extracted, config.roundcube, { recursive: true, errorOnExist: true });
    } else {
      await extractTar(localRoundcubeArchive, config.assets);
    }
  }
  if (!existsSync(path.join(config.roundcube, "public_html", "index.php"))) {
    throw new Error("Roundcube source was not prepared");
  }

  if (!existsSync(config.php)) {
    const extracted = path.join(sourceTools, "php");
    if (existsSync(path.join(extracted, "php.exe"))) {
      cpSync(extracted, config.php, { recursive: true, errorOnExist: true });
    } else {
      const extractDir = path.join(config.assets, "php-extract");
      mkdirSync(extractDir, { recursive: true });
      await extractTar(localPhpArchive, extractDir);
      const candidate = findFile(extractDir, "php.exe");
      if (!candidate) throw new Error("PHP runtime was not prepared");
      cpSync(path.dirname(candidate), config.php, { recursive: true, errorOnExist: true });
    }
  }
  if (!existsSync(path.join(config.php, "php.exe"))) throw new Error("PHP runtime was not prepared");

  if (!existsSync(config.greenmail)) copyFileSync(sourceGreenmail, config.greenmail);
  if ((await sha256(config.greenmail)) !== HASHES.greenmail) throw new Error("Cached GreenMail JAR hash mismatch");

  ensureGeneratedRuntimeFiles(config, true);
  writeFileSync(path.join(config.runtime, "asset-manifest.json"), JSON.stringify({
    schemaVersion: 1,
    releases: { roundcube: HASHES.roundcube, php: HASHES.php, greenmail: HASHES.greenmail },
    isolated: true,
  }, null, 2) + "\n");
  return { releases: hashes, isolatedRuntime: config.runtime };
}

async function prepareIfNeeded(config) {
  if (!existsSync(path.join(config.roundcube, "public_html", "index.php")) || !existsSync(path.join(config.php, "php.exe")) || !existsSync(config.greenmail)) {
    await prepare(config);
  }
  // The three large assets are the only user-supplied runtime inputs. These
  // small launch helpers belong to this exact script version. Missing files
  // are restored from the in-process templates; a stale canonical file is
  // preserved and the controlled sibling is used instead, so user data and
  // symlink targets are never overwritten on the assets-only fast path.
  ensureGeneratedRuntimeFiles(config, false);
  mkdirSync(config.state, { recursive: true });
  mkdirSync(config.rounds, { recursive: true });
  mkdirSync(config.logs, { recursive: true });
  mkdirSync(config.evidence, { recursive: true });
}

function ensureGeneratedRuntimeFiles(config, overwrite) {
  mkdirSync(config.runtime, { recursive: true });
  const generated = [
    ["GreenMailServer.java", greenMailSource()],
    ["initialize-db.php", initializeDbSource()],
  ];
  const selected = {};
  for (const [name, contents] of generated) {
    const file = path.join(config.runtime, name);
    const sibling = path.join(config.runtime, name.replace(/\.(java|php)$/u, ".lightspeaker-generated.$1"));
    selected[name] = ensureGeneratedFile(file, sibling, contents, overwrite);
  }
  config.greenmailServerSource = selected["GreenMailServer.java"];
  config.initializeDbSource = selected["initialize-db.php"];
  return selected;
}

function normalizeGeneratedText(value) {
  return String(value).replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
}

function ensureGeneratedFile(file, sibling, contents, overwrite) {
  const expected = normalizeGeneratedText(contents);
  if (!existsSync(file)) {
    try {
      writeFileSync(file, contents, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  if (existsSync(file)) {
    let existing;
    try { existing = normalizeGeneratedText(readFileSync(file, "utf8")); } catch { existing = undefined; }
    if (existing === expected) return file;
    if (overwrite && !lstatSync(file).isSymbolicLink()) {
      writeFileSync(file, contents, "utf8");
      return file;
    }
  }
  if (existsSync(sibling)) {
    if (lstatSync(sibling).isSymbolicLink()) throw new Error(`Controlled runtime helper is a symbolic link: ${sibling}`);
    if (normalizeGeneratedText(readFileSync(sibling, "utf8")) !== expected) writeFileSync(sibling, contents, "utf8");
    return sibling;
  }
  try {
    writeFileSync(sibling, contents, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  return sibling;
}

async function startAndWait(config) {
  const password = requirePassword();
  const runtime = await startService(config, password);
  console.log(JSON.stringify(readySummary(config, runtime.roundId), null, 2));
  await waitForShutdown(runtime);
}

async function startService(config, password) {
  if (!password || password.length < 12) throw new Error("MAIL_LAB_PASSWORD must be at least 12 characters and is never written to disk");
  const live = await readLiveSupervisor(config);
  if (live) throw new Error(`Mail lab is already running with PID ${live.pid}; use health or stop, never start a second instance`);
  for (const port of Object.values(config.ports)) {
    if (!(await isFree(port))) throw new Error(`Port ${port} is already in use; inspect ownership before choosing another isolated port`);
  }
  await prepareIfNeeded(config);
  const roundId = randomUUID();
  const roundState = path.join(config.rounds, roundId);
  for (const directory of ["logs", "temp", "sessions"]) mkdirSync(path.join(roundState, directory), { recursive: true });
  const phpConfig = path.join(config.roundcube, "config", "config.inc.php");
  writeFileSync(phpConfig, roundcubeConfig(config, roundState), "utf8");
  const token = randomBytes(32).toString("hex");
  const control = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk;
      if (input.length > 128) return socket.destroy();
      if (!input.endsWith("\n")) return;
      if (input.trim() !== token) return socket.destroy();
      socket.end("stopping\n");
      void stopRuntime(runtime);
    });
    socket.on("error", () => undefined);
  });
  const runtime = { config, roundId, roundState, token, control, children: [], stopping: false, closed: false };
  await listenControl(control, config.pipe);
  try {
    writeFileSync(config.supervisor, JSON.stringify({ pid: process.pid, token, roundId, ports: config.ports }, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  } catch (error) {
    control.close();
    throw new Error(`Cannot claim the isolated supervisor state: ${error.message}`);
  }
  writeFileSync(config.service, JSON.stringify({ roundId, ports: config.ports, loopbackOnly: true }, null, 2) + "\n", "utf8");

  const childEnv = minimalChildEnv();
  const javaLog = createWriteStream(path.join(config.logs, `${roundId}-greenmail.log`), { flags: "a" });
  const phpLog = createWriteStream(path.join(config.logs, `${roundId}-roundcube.log`), { flags: "a" });
  const java = spawn(config.java, ["--class-path", config.greenmail, config.greenmailServerSource], {
    cwd: config.runtime,
    env: { ...childEnv, MAIL_LAB_PASSWORD: password, MAIL_LAB_SMTP_PORT: String(config.ports.smtp), MAIL_LAB_IMAP_PORT: String(config.ports.imap) },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const phpArgs = phpArguments(config);
  const php = spawn(path.join(config.php, "php.exe"), [...phpArgs, "-S", `127.0.0.1:${config.ports.http}`, "-t", path.join(config.roundcube, "public_html")], {
    cwd: config.runtime,
    env: { ...childEnv, MAIL_LAB_STATE: roundState, MAIL_LAB_ROUNDCUBE_KEY: randomBytes(12).toString("hex"), http_proxy: "http://127.0.0.1:1", https_proxy: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "" },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  java.stdout.pipe(javaLog);
  java.stderr.pipe(javaLog);
  php.stdout.pipe(phpLog);
  php.stderr.pipe(phpLog);
  runtime.children.push(java, php);
  java.once("error", () => { if (!runtime.stopping) void stopRuntime(runtime); });
  php.once("error", () => { if (!runtime.stopping) void stopRuntime(runtime); });
  java.once("exit", () => { if (!runtime.stopping) void stopRuntime(runtime); });
  php.once("exit", () => { if (!runtime.stopping) void stopRuntime(runtime); });
  try {
    const ready = await waitForReady(config);
    if (!ready) throw new Error("Roundcube/GreenMail did not become ready within 30 seconds");
  } catch (error) {
    await stopRuntime(runtime);
    throw error;
  }
  return runtime;
}

async function waitForShutdown(runtime) {
  const onSignal = () => { void stopRuntime(runtime); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  while (!runtime.closed) await sleep(250);
}

async function stopRuntime(runtime) {
  if (!runtime || runtime.stopping) return;
  runtime.stopping = true;
  try { runtime.control.close(); } catch {}
  await Promise.all(runtime.children.map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("close", resolve);
    child.kill();
  })));
  try {
    const state = JSON.parse(readFileSync(runtime.config.supervisor, "utf8"));
    if (state.token === runtime.token) rmSync(runtime.config.supervisor, { force: true });
  } catch {}
  runtime.closed = true;
}

async function stopService(config) {
  if (!existsSync(config.supervisor)) return;
  const state = JSON.parse(readFileSync(config.supervisor, "utf8"));
  if (!Number.isSafeInteger(state.pid) || state.pid <= 0 || typeof state.token !== "string") throw new Error("Invalid isolated supervisor state");
  const socket = net.connect(config.pipe);
  await new Promise((resolve, reject) => {
    socket.once("connect", () => socket.write(state.token + "\n"));
    socket.once("data", (data) => String(data).includes("stopping") ? resolve() : reject(new Error("Stop request was rejected")));
    socket.once("error", reject);
    socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("Stop request timed out")); });
  });
  await waitForFileGone(config.supervisor, 10_000);
}

async function resetService(config) {
  const password = requirePassword();
  if (existsSync(config.supervisor)) await stopService(config);
  await fs.rm(config.rounds, { recursive: true, force: true });
  mkdirSync(config.rounds, { recursive: true });
  const runtime = await startService(config, password);
  console.log(JSON.stringify({ ok: true, reset: true, ...readySummary(config, runtime.roundId) }, null, 2));
  await waitForShutdown(runtime);
}

async function health(config) {
  const state = existsSync(config.supervisor) ? safeJson(config.supervisor) : undefined;
  const running = Boolean(state && processAlive(state.pid));
  const probes = {
    smtp: running && await probeTcp(config.ports.smtp),
    imap: running && await probeTcp(config.ports.imap),
    roundcube: running && await probeHttp(config.ports.http),
  };
  return {
    ok: running && Object.values(probes).every(Boolean),
    running,
    loopbackOnly: true,
    endpoints: { roundcube: `http://127.0.0.1:${config.ports.http}/`, smtp: `127.0.0.1:${config.ports.smtp}`, imap: `127.0.0.1:${config.ports.imap}` },
    probes,
    roundId: state?.roundId ?? null,
  };
}

async function verifyCommand(config) {
  const expectedFile = parsed["expect-file"];
  if (!expectedFile) throw new Error("verify requires --expect-file with the caller's current expected result");
  const expectedPath = path.resolve(String(expectedFile));
  if (!isWithin(expectedPath, config.labRoot)) throw new Error("--expect-file must be inside the isolated lab root");
  const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
  const password = requirePassword();
  const result = await verifyMailboxes(config, password, expected);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 2;
}

async function smoke(config) {
  const password = randomBytes(24).toString("hex");
  const childEnv = { ...process.env, MAIL_LAB_PASSWORD: password };
  const childArgs = [scriptPath, "start", `--lab-root=${config.labRoot}`, `--java=${config.java}`, `--smtp-port=${config.ports.smtp}`, `--imap-port=${config.ports.imap}`, `--http-port=${config.ports.http}`];
  if (config.sourceRoot) childArgs.push(`--source-root=${config.sourceRoot}`);
  const child = spawn(process.execPath, childArgs, { cwd: config.labRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });
  const summary = { started: false, roundcubeLogin: false, compose: false, sent: false, verified: false, reset: false, emptyAfterReset: false };
  try {
    summary.started = await waitForChildReady(child, outputRef(() => output));
    if (!summary.started) throw new Error("smoke startup failed");
    const page = await roundcubeLoginAndCompose(config, password);
    summary.roundcubeLogin = page.login;
    summary.compose = page.compose;
    const marker = randomUUID();
    const expected = {
      "lin@exhibit.test": { subject: `Mail lab smoke ${marker}`, body: `Synthetic loopback message ${marker} for lin.` },
      "chen@exhibit.test": { subject: `Mail lab smoke ${marker}`, body: `Synthetic loopback message ${marker} for chen.` },
    };
    await smtpSend(config, "sender@exhibit.test", "lin@exhibit.test", expected["lin@exhibit.test"]);
    await smtpSend(config, "sender@exhibit.test", "chen@exhibit.test", expected["chen@exhibit.test"]);
    summary.sent = true;
    const checked = await verifyMailboxes(config, password, expected);
    summary.verified = checked.ok;
    if (!checked.ok) throw new Error("independent dual-inbox verification failed");

    await stopChildService(config, child);
    await waitForFileGone(config.supervisor, 10_000);
    await fs.rm(config.rounds, { recursive: true, force: true });
    mkdirSync(config.rounds, { recursive: true });
    const child2 = spawn(process.execPath, childArgs, { cwd: config.labRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let output2 = "";
    child2.stdout.on("data", (chunk) => { output2 += chunk.toString("utf8"); });
    child2.stderr.on("data", (chunk) => { output2 += chunk.toString("utf8"); });
    try {
      summary.reset = await waitForChildReady(child2, outputRef(() => output2));
      const empty = await verifyMailboxes(config, password, { "lin@exhibit.test": null, "chen@exhibit.test": null });
      summary.emptyAfterReset = empty.ok;
    } finally {
      await stopChildService(config, child2);
    }
  } finally {
    if (existsSync(config.supervisor)) await stopService(config).catch(() => undefined);
    const evidence = { schemaVersion: 1, generatedAt: new Date().toISOString(), ports: config.ports, loopbackOnly: true, ...summary };
    mkdirSync(config.evidence, { recursive: true });
    writeFileSync(path.join(config.evidence, `smoke-${Date.now()}.json`), JSON.stringify(evidence, null, 2) + "\n", "utf8");
  }
  console.log(JSON.stringify({ ok: Object.values(summary).every(Boolean), ...summary }, null, 2));
  if (!Object.values(summary).every(Boolean)) process.exitCode = 2;
}

function outputRef(getter) { return getter; }

async function stopChildService(config, child) {
  if (existsSync(config.supervisor)) await stopService(config).catch(() => undefined);
  await waitForExit(child, 10_000);
}

async function waitForChildReady(child, getOutput) {
  const start = Date.now();
  while (Date.now() - start < 35_000) {
    if (/"roundcube"\s*:/u.test(getOutput())) return true;
    if (child.exitCode !== null) return false;
    await sleep(100);
  }
  return false;
}

async function roundcubeLoginAndCompose(config, password) {
  const client = new HttpClient(config.ports.http);
  const login = await client.request("/");
  const token = login.body.match(/name="_token"[^>]*value="([^"]+)"/u)?.[1];
  if (login.status !== 200 || !token) throw new Error("Roundcube login form unavailable");
  const form = new URLSearchParams({ _token: token, _task: "login", _action: "login", _user: "sender@exhibit.test", _pass: password });
  const submitted = await client.request("/?_task=login", { method: "POST", body: form.toString(), contentType: "application/x-www-form-urlencoded" });
  if (submitted.status < 300 || submitted.status >= 400) throw new Error("Roundcube login did not redirect");
  const compose = await client.follow(submitted);
  const page = await client.follow(await client.request("/?_task=mail&_action=compose"));
  return { login: true, compose: page.status === 200 && page.body.includes('name="_subject"') && page.body.includes('name="_message"') && compose.status === 200 };
}

class HttpClient {
  constructor(port) { this.port = port; this.cookies = new Map(); }
  async request(pathname, options = {}) {
    const body = options.body;
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await new Promise((resolve, reject) => {
      const headers = { ...(cookie ? { cookie } : {}) };
      if (body !== undefined) { headers["content-type"] = options.contentType ?? "application/x-www-form-urlencoded"; headers["content-length"] = Buffer.byteLength(body); }
      const request = http.request({ host: "127.0.0.1", port: this.port, path: pathname, method: options.method ?? "GET", headers, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      });
      request.setTimeout(10_000, () => request.destroy(new Error("HTTP timeout")));
      request.once("error", reject);
      request.end(body);
    });
    for (const header of response.headers["set-cookie"] ?? []) {
      const pair = header.split(";", 1)[0];
      const index = pair.indexOf("=");
      if (index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return response;
  }
  async follow(response) {
    let current = response;
    for (let count = 0; count < 5 && current.status >= 300 && current.status < 400; count += 1) {
      const target = new URL(current.headers.location ?? "/", `http://127.0.0.1:${this.port}/`);
      if (target.hostname !== "127.0.0.1" || target.port !== String(this.port)) throw new Error("Roundcube redirected outside the loopback endpoint");
      current = await this.request(target.pathname + target.search);
    }
    return current;
  }
}

async function smtpSend(config, sender, recipient, content) {
  const socket = net.connect(config.ports.smtp, "127.0.0.1");
  const reader = new LineReader(socket);
  await reader.until((line) => /^220\b/u.test(line));
  await smtpCommand(socket, reader, `EHLO mail-lab\r\n`, /^250(?: |$)/u);
  await smtpCommand(socket, reader, `MAIL FROM:<${sender}>\r\n`, /^250(?: |$)/u);
  await smtpCommand(socket, reader, `RCPT TO:<${recipient}>\r\n`, /^250(?: |$)/u);
  await smtpCommand(socket, reader, "DATA\r\n", /^354\b/u);
  const message = `From: ${sender}\r\nTo: ${recipient}\r\nSubject: ${content.subject}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${content.body.replace(/\r?\n/gu, "\r\n")}\r\n.\r\n`;
  socket.write(message);
  await reader.until((line) => /^250(?: |$)/u.test(line));
  socket.write("QUIT\r\n");
  socket.destroy();
}

async function smtpCommand(socket, reader, commandText, expected) {
  socket.write(commandText);
  await reader.until((line) => expected.test(line));
}

async function verifyMailboxes(config, password, expected) {
  const mailboxes = {};
  for (const recipient of ["lin@exhibit.test", "chen@exhibit.test"]) {
    mailboxes[recipient] = await inspectInbox(config.ports.imap, recipient, password, expected[recipient]);
  }
  return { ok: Object.values(mailboxes).every((value) => value.matchesExpected), mailboxes };
}

async function inspectInbox(port, recipient, password, expectation) {
  const session = await ImapSession.connect(port);
  try {
    await session.command(`LOGIN ${imapQuote(recipient)} ${imapQuote(password)}`);
    await session.command("SELECT INBOX");
    const search = await session.command("UID SEARCH ALL");
    const searchLine = search.toString("utf8").match(/\* SEARCH([^\r\n]*)/u)?.[1]?.trim() ?? "";
    const uids = searchLine ? searchLine.split(/\s+/u).filter(Boolean) : [];
    const messages = [];
    for (const uid of uids) {
      const fetched = await session.command(`UID FETCH ${uid} BODY.PEEK[]`);
      messages.push(...extractLiterals(fetched).map(parseMessage));
    }
    const matches = expectation === null ? messages.length === 0 : messages.some((message) => message.to === recipient && message.subject === expectation.subject && message.body === expectation.body);
    return { total: messages.length, matchesExpected: matches };
  } finally {
    session.close();
  }
}

class ImapSession {
  constructor(socket) { this.socket = socket; this.buffer = Buffer.alloc(0); this.counter = 0; this.waiters = []; socket.on("data", (chunk) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.flush(); }); }
  static async connect(port) {
    const socket = net.connect(port, "127.0.0.1");
    const session = new ImapSession(socket);
    await session.readUntilText(/^\* OK\b/mu, 5000);
    return session;
  }
  command(line) {
    const tag = `A${String(++this.counter).padStart(3, "0")}`;
    this.socket.write(`${tag} ${line}\r\n`);
    return this.readUntilText(new RegExp(`(?:^|\\r\\n)${tag} `, "u"), 5000).then((data) => {
      if (!new RegExp(`(?:^|\\r\\n)${tag} OK\\b`, "u").test(data.toString("utf8"))) throw new Error(`IMAP command ${line.split(" ", 1)[0]} failed`);
      return data;
    });
  }
  readUntilText(pattern, timeout) {
    return new Promise((resolve, reject) => {
      const waiter = { pattern, resolve, reject, timer: setTimeout(() => { this.waiters = this.waiters.filter((item) => item !== waiter); reject(new Error("IMAP response timeout")); }, timeout) };
      this.waiters.push(waiter);
      this.flush();
    });
  }
  flush() {
    for (const waiter of [...this.waiters]) {
      if (!waiter.pattern.test(this.buffer.toString("utf8"))) continue;
      clearTimeout(waiter.timer);
      this.waiters = this.waiters.filter((item) => item !== waiter);
      const data = this.buffer;
      this.buffer = Buffer.alloc(0);
      waiter.resolve(data);
    }
  }
  close() { this.socket.destroy(); }
}

class LineReader {
  constructor(socket) { this.socket = socket; this.buffer = ""; this.waiters = []; socket.setEncoding("utf8"); socket.on("data", (chunk) => { this.buffer += chunk; this.flush(); }); }
  until(predicate) { return new Promise((resolve, reject) => { const waiter = { predicate, resolve, reject, timer: setTimeout(() => reject(new Error("SMTP response timeout")), 5000) }; this.waiters.push(waiter); this.flush(); }); }
  flush() { let index; while ((index = this.buffer.indexOf("\r\n")) >= 0) { const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 2); const waiters = [...this.waiters]; for (const waiter of waiters) { if (!waiter.predicate(line)) continue; clearTimeout(waiter.timer); this.waiters = this.waiters.filter((item) => item !== waiter); waiter.resolve(line); break; } } }
}

function extractLiterals(buffer) {
  const output = [];
  const marker = /\{(\d+)\}\r\n/gu;
  const text = buffer.toString("latin1");
  let match;
  while ((match = marker.exec(text)) !== null) {
    const length = Number(match[1]);
    const start = match.index + match[0].length;
    output.push(Buffer.from(text.slice(start, start + length), "latin1"));
  }
  return output;
}

function parseMessage(raw) {
  const separator = raw.indexOf(Buffer.from("\r\n\r\n"));
  const headerText = (separator < 0 ? raw : raw.subarray(0, separator)).toString("utf8");
  const body = (separator < 0 ? Buffer.alloc(0) : raw.subarray(separator + 4)).toString("utf8").replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").replace(/\n+$/u, "");
  const unfolded = headerText.replace(/\r\n[ \t]+/gu, " ");
  const header = (name) => unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, "imu"))?.[1]?.trim() ?? "";
  return { to: header("To").toLowerCase(), subject: decodeHeader(header("Subject")), body };
}

function decodeHeader(value) {
  const joined = value.replace(/\?=\s+(?==\?)/gu, "?=");
  return joined.replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/gu, (_match, charset, encoding, payload) => {
    const bytes = encoding.toLowerCase() === "b"
      ? Buffer.from(payload, "base64")
      : Buffer.from(payload.replace(/_/gu, " ").replace(/=([0-9A-F]{2})/giu, (_hex, pair) => String.fromCharCode(Number.parseInt(pair, 16))), "binary");
    return bytes.toString(String(charset).toLowerCase().replace(/[-_]/gu, "") === "utf8" ? "utf8" : "latin1");
  });
}

function imapQuote(value) { return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`; }

function phpArguments(config) {
  const extensionDir = path.join(config.php, "ext");
  return ["-n", "-d", `extension_dir=${extensionDir}`, ...["mbstring", "intl", "pdo_sqlite", "sqlite3", "fileinfo", "openssl", "curl"].flatMap((name) => ["-d", `extension=${name}`]), "-d", "allow_url_fopen=0", "-d", "allow_url_include=0", "-d", "display_errors=0", "-d", "disable_functions=mail,exec,system,shell_exec,passthru,popen,proc_open"];
}

function roundcubeConfig(config, roundState) {
  const phpString = (value) => `'${String(value).replace(/\\/gu, "\\\\").replace(/'/gu, "\\'")}'`;
  const state = roundState.replace(/\\/gu, "/");
  const round = config.roundcube.replace(/\\/gu, "/");
  return `<?php\n// Generated by the isolated Lightspeaker mail lab.\n$config = [];\n$round = ${phpString(state)};\n$config['db_dsnw'] = 'sqlite:///' . ltrim($round, '/') . '/roundcube.sqlite';\n$config['des_key'] = ${phpString(randomBytes(12).toString("hex"))};\n$config['log_dir'] = $round . '/logs/';\n$config['temp_dir'] = $round . '/temp/';\n$config['imap_host'] = ${phpString(`127.0.0.1:${config.ports.imap}`)};\n$config['smtp_host'] = ${phpString(`127.0.0.1:${config.ports.smtp}`)};\n$config['smtp_user'] = '';\n$config['smtp_pass'] = '';\n$config['language'] = 'zh_CN';\n$config['default_charset'] = 'UTF-8';\n$config['product_name'] = 'Roundcube Webmail';\n$config['plugins'] = [];\n$config['htmleditor'] = 0;\n$config['enable_spellcheck'] = false;\n$config['enable_installer'] = false;\n$config['show_images'] = 0;\n$config['send_format_flowed'] = false;\n$config['keep_formatting_default'] = true;\n$config['dont_override'] = ['keep_formatting_default', 'send_format_flowed'];\n?>\n`.replace(`$round = ${phpString(state)};`, `$round = ${phpString(state)};\n// Roundcube source: ${round}\n`);
}

function greenMailSource() {
  return `import com.icegreen.greenmail.util.GreenMail;\nimport com.icegreen.greenmail.util.ServerSetup;\nimport java.util.concurrent.CountDownLatch;\n\nclass GreenMailServer {\n  public static void main(String[] args) throws Exception {\n    String password = System.getenv("MAIL_LAB_PASSWORD");\n    if (password == null || password.isBlank()) throw new IllegalStateException("Mail password is required");\n    int smtp = Integer.parseInt(System.getenv().getOrDefault("MAIL_LAB_SMTP_PORT", "15225"));\n    int imap = Integer.parseInt(System.getenv().getOrDefault("MAIL_LAB_IMAP_PORT", "15143"));\n    GreenMail mail = new GreenMail(new ServerSetup[] {\n      new ServerSetup(smtp, "127.0.0.1", ServerSetup.PROTOCOL_SMTP),\n      new ServerSetup(imap, "127.0.0.1", ServerSetup.PROTOCOL_IMAP)\n    });\n    for (String name : new String[] {"sender", "lin", "chen"}) {\n      String address = name + "@exhibit.test";\n      mail.setUser(address, address, password);\n    }\n    Runtime.getRuntime().addShutdownHook(new Thread(mail::stop));\n    mail.start();\n    new CountDownLatch(1).await();\n  }\n}\n`;
}

function initializeDbSource() {
  return `<?php\nif ($argc !== 3 || file_exists($argv[1])) exit(2);\ntry {\n  $sql = file_get_contents($argv[2]);\n  if ($sql === false) throw new RuntimeException('Cannot read schema');\n  $db = new PDO('sqlite:' . $argv[1]);\n  $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);\n  $db->exec($sql);\n} catch (Throwable $error) {\n  fwrite(STDERR, "Database initialization failed\\n");\n  exit(1);\n}\n`;
}

function minimalChildEnv() {
  return Object.fromEntries(["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE"].filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
}

async function waitForReady(config) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await probeTcp(config.ports.smtp) && await probeTcp(config.ports.imap) && (await probeHttp(config.ports.http))) return true;
    await sleep(200);
  }
  return false;
}

function readySummary(config, roundId) {
  return { ready: true, loopbackOnly: true, roundId, endpoints: { roundcube: `http://127.0.0.1:${config.ports.http}/`, smtp: `127.0.0.1:${config.ports.smtp}`, imap: `127.0.0.1:${config.ports.imap}` }, accounts: ["sender@exhibit.test", "lin@exhibit.test", "chen@exhibit.test"] };
}

async function readLiveSupervisor(config) {
  if (!existsSync(config.supervisor)) return undefined;
  const value = safeJson(config.supervisor);
  if (value && processAlive(value.pid)) return value;
  await fs.rm(config.supervisor, { force: true });
  return undefined;
}

function safeJson(file) { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } }
function processAlive(pid) { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
function requirePassword() { const value = process.env.MAIL_LAB_PASSWORD; if (!value) throw new Error("MAIL_LAB_PASSWORD must be supplied in the current process; it is never stored by this tool"); return value; }

async function listenControl(server, pipe) { await new Promise((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); }); }
async function waitForFileGone(file, timeout) { const end = Date.now() + timeout; while (existsSync(file) && Date.now() < end) await sleep(100); if (existsSync(file)) throw new Error("Supervisor did not stop in time"); }
async function waitForExit(child, timeout) { if (child.exitCode !== null) return; await new Promise((resolve) => { const timer = setTimeout(resolve, timeout); child.once("exit", () => { clearTimeout(timer); resolve(); }); }); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function probeTcp(port) { return await new Promise((resolve) => { const socket = net.connect(port, "127.0.0.1"); const done = (value) => { socket.destroy(); resolve(value); }; socket.once("connect", () => done(true)); socket.once("error", () => done(false)); socket.setTimeout(700, () => done(false)); }); }
async function probeHttp(port) { return await new Promise((resolve) => { const request = http.get({ host: "127.0.0.1", port, path: "/", agent: false }, (response) => { response.resume(); response.once("end", () => resolve((response.statusCode ?? 0) >= 200 && (response.statusCode ?? 0) < 500)); }); request.setTimeout(1000, () => { request.destroy(); resolve(false); }); request.once("error", () => resolve(false)); }); }
async function isFree(port) { return await new Promise((resolve) => { const server = net.createServer(); server.once("error", () => resolve(false)); server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true))); }); }

async function extractTar(archive, destination) {
  mkdirSync(destination, { recursive: true });
  const result = spawnSync("tar", ["-xf", archive, "-C", destination], { cwd: destination, windowsHide: true, encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error(`tar extraction failed for ${path.basename(archive)}`);
}

function findFile(root, name) {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(candidate);
      else if (entry.name.toLowerCase() === name.toLowerCase()) return candidate;
    }
  }
  return undefined;
}

async function sha256(file) {
  return await new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

function isWithin(candidate, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function parseArgs(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) { result._.push(item); continue; }
    const separator = item.indexOf("=");
    if (separator > 2) result[item.slice(2, separator)] = item.slice(separator + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) result[item.slice(2)] = argv[++index];
    else result[item.slice(2)] = true;
  }
  return result;
}

function printHelp() {
  console.log(`mail-lab.mjs prepare|start|health|verify|reset|stop|smoke\n\nRequired environment or options:\n  MAIL_LAB_ROOT / --lab-root       ASCII-only isolated runtime directory\n  MAIL_LAB_SOURCE_ROOT / --source-root  old exhibition asset root, only read during prepare\n  MAIL_LAB_PASSWORD                 synthetic process-local mailbox password for start/reset/verify\n  MAIL_LAB_JAVA / --java            JDK 23 java executable\n\nDefault loopback ports (override with MAIL_LAB_*_PORT or options):\n  Roundcube HTTP 15180, SMTP 15225, IMAP 15143\n\nverify requires --expect-file. The file is supplied by the caller after the current\nuser decision; the tool never creates an approval, answer, or recipient choice.`);
}

export { ensureGeneratedRuntimeFiles, loadConfig, prepare, prepareIfNeeded };

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(process.argv[1]);
    const current = realpathSync(scriptPath);
    return process.platform === "win32"
      ? invoked.toLowerCase() === current.toLowerCase()
      : invoked === current;
  } catch {
    const invoked = path.resolve(process.argv[1]);
    const current = path.resolve(scriptPath);
    return process.platform === "win32"
      ? invoked.toLowerCase() === current.toLowerCase()
      : invoked === current;
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error(`mail-lab: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
