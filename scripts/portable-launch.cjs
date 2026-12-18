"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const readline = require("node:readline/promises");
const { spawn, spawnSync } = require("node:child_process");
const { createServer } = require("node:net");

const root = path.resolve(__dirname, "..");
const runtimePath = path.join(root, "runtime", "node", "node.exe");
const configDirectory = path.join(root, "config");
const configPath = path.join(configDirectory, "user.json");
const runDirectory = path.join(root, "run");
const dataDirectory = path.join(root, "data");
const pidPath = path.join(runDirectory, "host.json");
const browserPidPath = path.join(runDirectory, "manage-browser.json");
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
    case "stop": await stop(); return;
    case "restart": await stop(); await delay(300); await start(false); return;
    default: throw new Error(`未知命令: ${command}。可用命令：setup、check、start、core、stop、restart`);
  }
}

async function setup() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("首次设置需要在可交互终端运行 setup.cmd；不会猜测 .env 或目标页面。");
  const current = readConfig() ?? {};
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Lightspeaker 首次设置（只保存 .env 路径，不复制密钥内容）");
    const envAnswer = await input.question(`.env 文件（直接 Enter 保留当前；首次设置输入 b 点选，或粘贴路径；当前 ${current.envFile ?? "未设置"}）：`);
    const envFile = chooseEnvFile(envAnswer, current.envFile);
    if (envFile && !fs.existsSync(path.resolve(envFile))) throw new Error(`找不到 .env 文件: ${path.resolve(envFile)}`);
    const targetAnswer = await input.question(`目标页面 URL（可留空使用 about:blank，当前 ${current.browserUrl ?? "未设置"}）：`);
    const browserUrl = validateTarget(targetAnswer.trim() || current.browserUrl || "about:blank");
    const modelAnswer = await input.question(`模型标识（可留空沿用 .env/Host 默认，当前 ${current.model ?? "未选择"}）：`);
    const model = modelAnswer.trim() ? validateModel(modelAnswer.trim()) : undefined;
    const portAnswer = await input.question(`本机端口（默认 4780，当前 ${current.port ?? 4780}）：`);
    const port = parsePort(portAnswer.trim() || String(current.port ?? 4780));
    const browserModeAnswer = await input.question("浏览器模式 headless/visible（默认 headless）：");
    const browserMode = browserModeAnswer.trim().toLowerCase() === "visible" ? "visible" : "headless";
    const approvedOrigins = browserUrl.startsWith("http://") || browserUrl.startsWith("https://") ? [new URL(browserUrl).origin] : [];
    writeConfig({
      envFile: envFile ? path.resolve(envFile) : undefined,
      browserUrl,
      model,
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
  const warnings = [];
  if (!fs.existsSync(runtimePath)) problems.push("包内 runtime/node/node.exe 不存在");
  else if (Number(process.versions.node.split(".")[0]) < 24) problems.push(`当前 Node 不是 24+: ${process.versions.node}`);
  for (const relative of ["dist", "scripts/run-host.cjs", "scripts/portable-launch.cjs", "web/index.html"]) {
    if (!fs.existsSync(path.join(root, relative))) problems.push(`缺少包文件: ${relative}`);
  }
  const storedConfig = readConfig();
  if (!storedConfig) problems.push("尚未完成首次设置，请运行 setup.cmd");
  if (storedConfig?.envFile && !fs.existsSync(storedConfig.envFile)) problems.push(`.env 路径不存在（未读取内容）: ${storedConfig.envFile}`);
  const config = storedConfig ? resolveRuntimeConfig(storedConfig) : undefined;
  if (config?.browserUrl) {
    try { validateTarget(config.browserUrl); } catch (error) { problems.push(error.message); }
  }
  if (storedConfig?.model) {
    try { validateModel(storedConfig.model); } catch (error) { problems.push(error.message); }
  }
  if (containsSecretFile(root)) problems.push("包目录发现 .env 或密钥文件；请移出后再分发");
  const edge = findEdge();
  if (!edge) warnings.push("未找到 Microsoft Edge；Host 的浏览器执行和本机管理页自动打开不可用，可设置 LIGHTSPEAKER_EDGE_PATH 后重试");
  const metadata = readPidInfo();
  const host = metadata ? { running: true, pid: metadata.pid, ...(await fetchHealth(config)) } : { running: false };
  if (config && !metadata) problems.push("Host 尚未启动，请运行 start.cmd；本次 check 只完成了依赖预检");
  else if (metadata && host.health !== "ok") problems.push("Host 已登记但健康接口未通过，请查看 run/host.log 后重试");
  console.log(JSON.stringify({
    ok: problems.length === 0,
    runtime: { version: process.versions.node, path: process.execPath, packageOwned: samePath(process.execPath, runtimePath) },
    edge: edge ? { available: true, path: edge } : { available: false },
    packageRoot: root,
    configPath,
    envFileConfigured: Boolean(config?.envFile),
    modelSelection: storedConfig?.model ?? "env-file-or-host-default",
    targetUrl: config?.browserUrl ?? null,
    managementUrl: config ? managementUrl(config) : null,
    host,
    phoneTransport: config?.phoneOrigin?.startsWith("https://") ? "https-configured" : "http-local-only",
    problems,
    warnings,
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
  const storedConfig = readConfig() ?? { dataDir: "data" };
  const config = resolveRuntimeConfig(storedConfig);
  if (coreOnly) {
    const standalone = path.join(root, "dist", "src", "task", "standalone.js");
    if (!fs.existsSync(standalone)) throw new Error("缺少无驱动核心入口 dist/src/task/standalone.js");
    runForeground([standalone, "--data-dir", dataDirectory]);
    return;
  }
  const hostAddress = config.host ?? "127.0.0.1";
  const hostPort = Number(config.port ?? 4780);
  if (!await isPortAvailable(hostAddress, hostPort)) {
    throw new Error(`端口 ${hostAddress}:${hostPort} 已被其他程序占用；未启动本包 Host，也未打开管理页。请在 check.cmd 确认后更换端口或关闭占用者。`);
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
  if (config.model) args.push("--model", config.model);
  if (config.browserUrl) args.push("--browser-url", config.browserUrl);
  for (const origin of config.approvedOrigins ?? []) args.push("--approved-origin", origin);
  const transportEnv = readPortableTransportEnv(storedConfig);
  if (storedConfig.phoneOrigin && transportEnv.LIGHTSPEAKER_PHONE_ORIGIN === undefined && transportEnv.LIGHTSPEAKER_PHONE_MODE !== "lan-https") {
    args.push("--phone-origin", storedConfig.phoneOrigin);
  }
  if (config.browserMode === "visible") args.push("--visible");
  if (config.allowCommit === true) args.push("--allow-commit");
  const logFd = fs.openSync(logPath, "a");
  const child = spawn(runtimePath, args, { cwd: root, env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" }, detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd] });
  fs.closeSync(logFd);
  child.unref();
  fs.writeFileSync(pidPath, JSON.stringify({ pid: child.pid, root, entry, startedAt: new Date().toISOString(), logPath }, null, 2), "utf8");
  console.log(`Lightspeaker 已启动，PID ${child.pid}。日志: ${logPath}`);
  const phoneUrl = `${(config.phoneOrigin ?? `http://${config.host ?? "127.0.0.1"}:${config.port ?? 4780}`).replace(/\/$/u, "")}/phone`;
  const manageUrl = `${managementUrl(config)}/manage`;
  console.log(`电脑管理入口: ${manageUrl}`);
  console.log(`手机入口（同机可用；LAN HTTPS 需手机与电脑同一受控网络）: ${phoneUrl}`);
  console.log("关闭：stop.cmd；重开：restart.cmd；健康检查：check.cmd");
  const healthy = await waitForHealth(config, 8_000, child.pid);
  if (!healthy && !processInfo(child.pid)) fs.rmSync(pidPath, { force: true });
  if (healthy) openIsolatedManage(manageUrl);
}

async function stop() {
  const metadata = readPidInfo();
  if (!metadata) {
    await closeManagedBrowser();
    console.log("Lightspeaker 当前没有由本包登记的运行实例。");
    return;
  }
  // readPidInfo() already performed the exact executable/command-line
  // ownership check; avoid a second slow CIM query on the ordinary stop path.
  const result = spawnSync("taskkill.exe", ["/PID", String(metadata.pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
  if (result.status !== 0 && processInfo(metadata.pid)) throw new Error(result.stderr || `无法停止 PID ${metadata.pid}`);
  fs.rmSync(pidPath, { force: true });
  await closeManagedBrowser();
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

function findEdge() {
  const candidates = [
    process.env.LIGHTSPEAKER_EDGE_PATH,
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "Microsoft", "Edge", "Application", "msedge.exe") : undefined,
    process.env["ProgramFiles(x86)"] ? path.join(process.env["ProgramFiles(x86)"], "Microsoft", "Edge", "Application", "msedge.exe") : undefined,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Microsoft", "Edge", "Application", "msedge.exe") : undefined,
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

function samePath(left, right) {
  try { return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase(); }
  catch { return false; }
}

function validateModel(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(value)) throw new Error("模型标识只能包含字母、数字、点、下划线、冒号、斜线和连字符");
  return value;
}

function chooseEnvFile(answer, current) {
  const trimmed = answer.trim();
  if (trimmed.toLowerCase() === "b" || trimmed.toLowerCase() === "browse") {
    return browseEnvFile(current);
  }
  return trimmed || current;
}

function browseEnvFile(initialPath) {
  const script = [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;",
    "Add-Type -AssemblyName System.Windows.Forms;",
    "$dialog=New-Object System.Windows.Forms.OpenFileDialog;",
    "$dialog.Title='Select Lightspeaker .env file';",
    "$dialog.Filter='Environment files|.env*|All files|*.*';",
    "$dialog.CheckFileExists=$true;",
    "if($env:LIGHTSPEAKER_ENV_INITIAL -and (Test-Path -LiteralPath $env:LIGHTSPEAKER_ENV_INITIAL -PathType Leaf)){$dialog.FileName=$env:LIGHTSPEAKER_ENV_INITIAL};",
    "if($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){[Console]::Write($dialog.FileName)}",
  ].join("");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-STA", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: false,
    env: { ...process.env, LIGHTSPEAKER_ENV_INITIAL: initialPath ?? "" },
  });
  if (result.status !== 0) {
    console.log("未能打开文件选择器；可重新运行 setup.cmd 后粘贴 .env 路径。");
    return initialPath;
  }
  const selected = result.stdout.trim();
  return selected || initialPath;
}

function resolveRuntimeConfig(config) {
  const transport = readPortableTransportEnv(config);
  const mode = transport.LIGHTSPEAKER_PHONE_MODE;
  const port = Number(transport.LIGHTSPEAKER_PORT ?? config.port ?? 4780);
  const bindHost = transport.LIGHTSPEAKER_BIND_HOST ?? config.host ?? "127.0.0.1";
  const phoneOrigin = transport.LIGHTSPEAKER_PHONE_ORIGIN
    ?? (mode === "lan-https" ? `https://${formatOriginHost(bindHost)}:${port}` : config.phoneOrigin ?? `http://127.0.0.1:${port}`);
  return { ...config, port, phoneOrigin };
}

function readPortableTransportEnv(config) {
  const file = config?.envFile;
  if (!file || !fs.existsSync(file)) return {};
  const allowed = new Set(["LIGHTSPEAKER_PHONE_MODE", "LIGHTSPEAKER_PHONE_ORIGIN", "LIGHTSPEAKER_BIND_HOST", "LIGHTSPEAKER_PORT"]);
  const values = {};
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return values; }
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match || !allowed.has(match[1])) continue;
    const value = stripQuotes(match[2]);
    if (value) values[match[1]] = value;
  }
  return values;
}

function stripQuotes(value) {
  return (value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))
    ? value.slice(1, -1)
    : value;
}

function formatOriginHost(value) {
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}

function managementUrl(config) {
  const configured = config?.phoneOrigin ?? `http://${config?.host ?? "127.0.0.1"}:${config?.port ?? 4780}`;
  let parsed;
  try { parsed = new URL(configured); } catch { return configured.replace(/\/$/u, ""); }
  if (parsed.protocol === "https:") {
    const port = Number(config?.port ?? parsed.port);
    return `http://127.0.0.1:${port + 1}`;
  }
  return parsed.origin;
}

function openIsolatedManage(url) {
  const edge = findEdge();
  if (!edge) {
    console.log("未自动打开管理页：未找到 Microsoft Edge。请复制上方电脑管理入口，或设置 LIGHTSPEAKER_EDGE_PATH 后重开。");
    return false;
  }
  const profile = path.join(runDirectory, "manage-profile");
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(edge, ["--new-window", "--no-first-run", "--no-default-browser-check", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`, url], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  if (Number.isInteger(child.pid)) fs.writeFileSync(browserPidPath, JSON.stringify({ pid: child.pid, profile: path.resolve(profile), startedAt: new Date().toISOString() }, null, 2), "utf8");
  console.log(`已用隔离 Edge 配置打开电脑管理页（不使用默认浏览器用户资料）：${url}`);
  return true;
}

async function closeManagedBrowser() {
  let metadata;
  if (fs.existsSync(browserPidPath)) {
    try { metadata = JSON.parse(fs.readFileSync(browserPidPath, "utf8")); } catch { metadata = undefined; }
  }
  const expectedProfile = path.resolve(path.join(runDirectory, "manage-profile"));
  const profile = metadata && typeof metadata.profile === "string" ? path.resolve(metadata.profile) : undefined;
  let closed = profile === expectedProfile && await closeManagedBrowserViaCdp(expectedProfile);
  if (!closed && profile === expectedProfile) closed = stopManagedProfile(expectedProfile);
  fs.rmSync(browserPidPath, { force: true });
  if (closed) console.log("已关闭本包登记的隔离 Edge 管理页；未触碰默认浏览器用户资料。");
  return closed;
}

async function closeManagedBrowserViaCdp(profile) {
  const cdpModule = path.join(root, "dist", "src", "browser", "cdp.js");
  if (!fs.existsSync(cdpModule)) return false;
  let client;
  let requested = false;
  try {
    const { CdpClient, readDevToolsActivePort } = await import(pathToFileURL(cdpModule).href);
    const endpoint = await readDevToolsActivePort(profile);
    if (endpoint === undefined) return false;
    client = await CdpClient.connect(endpoint.browserWebSocketUrl, undefined, { timeoutMs: 2_000 });
    requested = true;
    await client.command("Browser.close", {}, AbortSignal.timeout(2_000)).catch(() => undefined);
    return true;
  } catch {
    return requested;
  } finally {
    client?.close();
  }
}

function stopManagedProfile(profile) {
  const script = "$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); $profile=$env:LIGHTSPEAKER_MANAGED_PROFILE; $items=@(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profile) -and $_.ExecutablePath -and $_.ExecutablePath.ToLower().EndsWith('\\msedge.exe') }); $ids=@($items | ForEach-Object { [int]$_.ProcessId }); foreach($id in $ids){ Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 150; $alive=@($ids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }); if($alive.Count -eq 0){ 'closed' } else { 'remaining' }";
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, env: { ...process.env, LIGHTSPEAKER_MANAGED_PROFILE: profile } });
  return result.status === 0 && result.stdout.trim().endsWith("closed");
}

function isOwnedBrowserProcess(info, profile) {
  const executable = String(info?.ExecutablePath ?? "").toLowerCase();
  const commandLine = String(info?.CommandLine ?? "");
  return executable.endsWith("\\msedge.exe") && commandLine.includes("--user-data-dir=") && commandLine.includes(profile);
}

function isPortAvailable(host, port) {
  return new Promise((resolve) => {
    const probe = createServer();
    const finish = (available) => {
      probe.removeAllListeners();
      if (probe.listening) probe.close(() => resolve(available));
      else resolve(available);
    };
    probe.once("error", () => finish(false));
    probe.listen({ host, port }, () => finish(true));
  });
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
    const origin = managementUrl(config);
    const response = await fetch(`${origin.replace(/\/$/u, "")}/api/health`);
    return { health: response.ok ? "ok" : `http-${response.status}` };
  } catch (error) { return { health: "starting-or-unavailable", detail: error instanceof Error ? error.message : String(error) }; }
}

async function waitForHealth(config, timeoutMs, expectedPid) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (expectedPid !== undefined) {
      const info = processInfo(expectedPid);
      if (!info || !isOwnedProcess(info)) {
        console.log("Host 进程未保持运行；可能是端口已被其他程序占用。未打开管理页，请运行 check.cmd 查看。");
        return false;
      }
    }
    const result = await fetchHealth(config);
    if (result.health === "ok") { console.log("Host 健康检查通过。"); return true; }
    await delay(250);
  }
  console.log("Host 已启动但健康接口尚未就绪；请运行 check.cmd 查看，或查看 run/host.log。");
  return false;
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
