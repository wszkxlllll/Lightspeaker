"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { spawn, spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const runtimePath = path.join(root, "runtime", "node", "node.exe");
const configDirectory = path.join(root, "config");
const configPath = path.join(configDirectory, "user.json");
const runDirectory = path.join(root, "run");
const dataDirectory = path.join(root, "data");
const pidPath = path.join(runDirectory, "host.json");
const logPath = path.join(runDirectory, "host.log");
const command = process.argv[2] ?? "start";

main().catch((error) => {
  console.error(`[portable] FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

async function main() {
  switch (command) {
    case "setup": await setup(); return;
    case "check": await check(); return;
    case "start": await start(false); return;
    case "core": await start(true); return;
    case "stop": stop(); return;
    case "restart": stop(); await delay(300); await start(false); return;
    default: throw new Error(`未知命令: ${command}。可用命令：setup、check、start、core、stop、restart`);
  }
}

async function setup() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("首次设置需要在可交互终端运行 setup.cmd；不会猜测 .env 或目标页面。");
  const current = readConfig() ?? {};
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Lightspeaker 首次设置（只保存 .env 路径，不复制密钥内容）");
    const envAnswer = await input.question(`.env 文件路径（可留空，当前 ${current.envFile ?? "未设置"}）：`);
    const envFile = envAnswer.trim() || current.envFile;
    if (envFile && !fs.existsSync(path.resolve(envFile))) throw new Error(`找不到 .env 文件: ${path.resolve(envFile)}`);
    const targetAnswer = await input.question(`目标页面 URL（可留空使用 about:blank，当前 ${current.browserUrl ?? "未设置"}）：`);
    const browserUrl = validateTarget(targetAnswer.trim() || current.browserUrl || "about:blank");
    const portAnswer = await input.question(`本机端口（默认 4780，当前 ${current.port ?? 4780}）：`);
    const port = parsePort(portAnswer.trim() || String(current.port ?? 4780));
    const browserModeAnswer = await input.question("浏览器模式 headless/visible（默认 headless）：");
    const browserMode = browserModeAnswer.trim().toLowerCase() === "visible" ? "visible" : "headless";
    const approvedOrigins = browserUrl.startsWith("http://") || browserUrl.startsWith("https://") ? [new URL(browserUrl).origin] : [];
    writeConfig({
      envFile: envFile ? path.resolve(envFile) : undefined,
      browserUrl,
      approvedOrigins,
      host: "127.0.0.1",
      port,
      browserMode,
      allowCommit: false,
      dataDir: "data",
      phoneOrigin: `http://127.0.0.1:${port}`,
    });
    console.log(`已保存首次设置: ${configPath}`);
    console.log("安全默认值：仅监听本机、不开启 commit；手机可信 HTTPS 入口需单独配置 secure-entry。");
  } finally {
    input.close();
  }
}

async function check() {
  const problems = [];
  if (!fs.existsSync(runtimePath)) problems.push("包内 runtime/node/node.exe 不存在");
  else if (Number(process.versions.node.split(".")[0]) < 24) problems.push(`当前 Node 不是 24+: ${process.versions.node}`);
  for (const relative of ["dist", "scripts/run-host.cjs", "scripts/portable-launch.cjs", "web/index.html"]) {
    if (!fs.existsSync(path.join(root, relative))) problems.push(`缺少包文件: ${relative}`);
  }
  const config = readConfig();
  if (!config) problems.push("尚未完成首次设置，请运行 setup.cmd");
  if (config?.envFile && !fs.existsSync(config.envFile)) problems.push(`.env 路径不存在（未读取内容）: ${config.envFile}`);
  if (config?.browserUrl) {
    try { validateTarget(config.browserUrl); } catch (error) { problems.push(error.message); }
  }
  if (containsSecretFile(root)) problems.push("包目录发现 .env 或密钥文件；请移出后再分发");
  const metadata = readPidInfo();
  const host = metadata ? { running: true, pid: metadata.pid, ...(await fetchHealth(config)) } : { running: false };
  console.log(JSON.stringify({
    ok: problems.length === 0,
    runtime: process.versions.node,
    packageRoot: root,
    configPath,
    envFileConfigured: Boolean(config?.envFile),
    targetUrl: config?.browserUrl ?? null,
    host,
    phoneTransport: config?.phoneOrigin?.startsWith("https://") ? "https-configured" : "http-local-only",
    problems,
  }, null, 2));
  if (problems.length) process.exitCode = 2;
}

async function start(coreOnly) {
  ensureRuntime();
  if (readPidInfo()) {
    console.log("Lightspeaker 已在运行；请使用 check.cmd 查看健康状态，或 restart.cmd 重开。");
    return;
  }
  if (!readConfig() && !coreOnly) await setup();
  const config = readConfig() ?? { dataDir: "data" };
  if (coreOnly) {
    const standalone = path.join(root, "dist", "src", "task", "standalone.js");
    if (!fs.existsSync(standalone)) throw new Error("缺少无驱动核心入口 dist/src/task/standalone.js");
    runForeground([standalone, "--data-dir", dataDirectory]);
    return;
  }
  // secure-entry is a policy module consumed by Host; it is not itself a
  // process entry and intentionally does not export main().
  const entry = [path.join(root, "dist", "src", "host", "cli.js"), path.join(root, "dist", "src", "host", "main.js")]
    .find((candidate) => fs.existsSync(candidate));
  if (!entry) throw new Error("缺少正式 Host 入口；请先完成产品构建");
  fs.mkdirSync(runDirectory, { recursive: true });
  fs.mkdirSync(dataDirectory, { recursive: true });
  const args = [path.join(root, "scripts", "run-host.cjs"), entry, "--host", config.host ?? "127.0.0.1", "--port", String(config.port ?? 4780), "--data-dir", dataDirectory];
  if (config.envFile) args.push("--env-file", config.envFile);
  if (config.browserUrl) args.push("--browser-url", config.browserUrl);
  for (const origin of config.approvedOrigins ?? []) args.push("--approved-origin", origin);
  if (config.phoneOrigin) args.push("--phone-origin", config.phoneOrigin);
  if (config.browserMode === "visible") args.push("--visible");
  if (config.allowCommit === true) args.push("--allow-commit");
  const logFd = fs.openSync(logPath, "a");
  const child = spawn(runtimePath, args, { cwd: root, env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" }, detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd] });
  fs.closeSync(logFd);
  child.unref();
  fs.writeFileSync(pidPath, JSON.stringify({ pid: child.pid, root, entry, startedAt: new Date().toISOString(), logPath }, null, 2), "utf8");
  console.log(`Lightspeaker 已启动，PID ${child.pid}。日志: ${logPath}`);
  console.log(`电脑/手机入口: ${(config.phoneOrigin ?? `http://${config.host ?? "127.0.0.1"}:${config.port ?? 4780}`).replace(/\/$/u, "")}/`);
  console.log("关闭：stop.cmd；重开：restart.cmd；健康检查：check.cmd");
  await waitForHealth(config, 8_000);
}

function stop() {
  const metadata = readPidInfo();
  if (!metadata) { console.log("Lightspeaker 当前没有由本包登记的运行实例。"); return; }
  const info = processInfo(metadata.pid);
  if (!info || !isOwnedProcess(info)) throw new Error(`PID ${metadata.pid} 不是可确认的本包 Host，已拒绝停止`);
  const result = spawnSync("taskkill.exe", ["/PID", String(metadata.pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0 && processInfo(metadata.pid)) throw new Error(result.stderr || `无法停止 PID ${metadata.pid}`);
  fs.rmSync(pidPath, { force: true });
  console.log(`已关闭本包登记的 Host PID ${metadata.pid}；外部业务变化不会因关闭而回滚。`);
}

function runForeground(args) {
  const result = spawnSync(runtimePath, args, { cwd: root, env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" }, stdio: "inherit" });
  process.exitCode = result.status ?? 1;
}

function ensureRuntime() {
  if (!fs.existsSync(runtimePath)) throw new Error("找不到包内 Node24 runtime；请重新生成便携包");
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error(`包内 Node 版本异常: ${process.versions.node}`);
}

function readConfig() {
  if (!fs.existsSync(configPath)) return undefined;
  const value = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return value && typeof value === "object" ? value : undefined;
}

function writeConfig(config) {
  fs.mkdirSync(configDirectory, { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function validateTarget(value) {
  if (value === "about:blank") return value;
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error("目标页面必须是 HTTP(S) URL 或 about:blank"); }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error("目标页面不得携带凭据、查询参数或片段");
  return parsed.href;
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("端口必须是 1 到 65535 的整数");
  return port;
}

function readPidInfo() {
  if (!fs.existsSync(pidPath)) return undefined;
  try {
    const metadata = JSON.parse(fs.readFileSync(pidPath, "utf8"));
    if (!metadata || !Number.isInteger(metadata.pid)) return undefined;
    const info = processInfo(metadata.pid);
    if (!info || !isOwnedProcess(info)) return undefined;
    return metadata;
  } catch { return undefined; }
}

function processInfo(pid) {
  const script = `$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process -Filter \"ProcessId=${Number(pid)}\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0 || !result.stdout.trim()) return undefined;
  try { return JSON.parse(result.stdout); } catch { return undefined; }
}

function isOwnedProcess(info) {
  const commandLine = String(info.CommandLine ?? "").toLowerCase();
  return commandLine.includes(root.toLowerCase()) && (commandLine.includes("run-host.cjs") || commandLine.includes("\\dist\\src\\host\\"));
}

async function fetchHealth(config) {
  if (!config) return { health: "not-configured" };
  try {
    const origin = config.phoneOrigin ?? `http://${config.host ?? "127.0.0.1"}:${config.port ?? 4780}`;
    const response = await fetch(`${origin.replace(/\/$/u, "")}/api/health`);
    return { health: response.ok ? "ok" : `http-${response.status}` };
  } catch (error) { return { health: "starting-or-unavailable", detail: error instanceof Error ? error.message : String(error) }; }
}

async function waitForHealth(config, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fetchHealth(config);
    if (result.health === "ok") { console.log("Host 健康检查通过。"); return; }
    await delay(250);
  }
  console.log("Host 已启动但健康接口尚未就绪；请运行 check.cmd 查看，或查看 run/host.log。");
}

function containsSecretFile(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "data" || entry.name === "run") continue;
    if (entry.isFile() && /^\.env(?:\.|$)/u.test(entry.name)) return true;
    if (entry.isDirectory() && containsSecretFile(path.join(directory, entry.name))) return true;
  }
  return false;
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
