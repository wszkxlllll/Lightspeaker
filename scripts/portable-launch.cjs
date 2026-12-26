"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const readline = require("node:readline/promises");
const { spawn, spawnSync } = require("node:child_process");
const { createConnection, createServer } = require("node:net");
const { browserEndpointMatches, browserIdentityMatches, hostIdentityMatches } = require("./portable-stop-policy.cjs");
const { acquireLifecycleLock } = require("./portable-lifecycle-lock.cjs");
const { applyLaunchOptions, chooseBrowserMode, parseLaunchOptions } = require("./portable-launch-options.cjs");
const { applyNodeProxyEnv } = require("./proxy-env.cjs");

const root = path.resolve(__dirname, "..");
const runtimePath = path.join(root, "runtime", "node", "node.exe");
const configDirectory = path.join(root, "config");
const configPath = path.join(configDirectory, "user.json");
const runDirectory = path.join(root, "run");
const dataDirectory = path.join(root, "data");
const pidPath = path.join(runDirectory, "host.json");
const browserPidPath = path.join(runDirectory, "manage-browser.json");
const logPath = path.join(runDirectory, "host.log");
const lifecycleLockPath = path.join(runDirectory, "lifecycle.lock");
const command = process.argv[2] ?? "start";
const launchOptions = parseLaunchOptions(process.argv.slice(3));

if (require.main === module) {
  main().catch((error) => {
    console.error(`[portable] FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

async function main() {
  switch (command) {
    case "setup": await withLifecycleLock("setup", () => setup()); return;
    case "check": await check(launchOptions); return;
    case "start": await withLifecycleLock("start", () => start(false, launchOptions)); return;
    case "core": await withLifecycleLock("core", () => start(true, launchOptions)); return;
    case "stop": await withLifecycleLock("stop", () => stop()); return;
    case "restart": await withLifecycleLock("restart", async () => { if (!await stop()) throw new Error("本包 Host 未安全停止，未重启。"); await delay(300); await start(false, launchOptions); }); return;
    default: throw new Error(`未知命令: ${command}。可用命令：setup、check、start、core、stop、restart`);
  }
}

async function withLifecycleLock(operation, action) {
  const release = acquireLifecycleLock(lifecycleLockPath, { root, operation }, (pid) => processInfo(pid));
  try { return await action(); }
  finally { release(); }
}

async function setup() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("首次设置需要在可交互终端运行 setup.cmd；不会猜测 .env 或目标页面。");
  const current = readConfig() ?? {};
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("Lightspeaker 首次设置（只保存 .env 路径，不复制密钥内容）");
    const nextConfig = await collectSetupConfig(input, current);
    writeConfig(nextConfig);
    console.log(`已保存首次设置: ${configPath}`);
    console.log(nextConfig.backend === "cua"
      ? "已选择 CUA 前台全屏视觉。启动时直接观察当前桌面，不再要求选择窗口。"
      : `已选择执行后端：${nextConfig.backend}。`);
    console.log("安全默认值：仅监听本机、不开启 commit；手机可信 HTTPS 入口需单独配置 secure-entry。");
  } finally {
    input.close();
  }
}

/**
 * Collect the setup answers before writing anything.  Keeping this phase
 * separate makes Ctrl+C, EOF, and validation failures write-free and gives us
 * a deterministic seam for the portable setup regression tests.
 */
async function collectSetupConfig(input, current = {}) {
  const envAnswer = await input.question(`.env 文件（直接 Enter 保留当前；首次设置输入 b 点选，或粘贴路径；当前 ${current.envFile ?? "未设置"}）：`);
  const envFile = chooseEnvFile(envAnswer, current.envFile);
  if (envFile && !fs.existsSync(path.resolve(envFile))) throw new Error(`找不到 .env 文件: ${path.resolve(envFile)}`);
  const backendAnswer = await input.question(`执行后端 edge/cua/e2b（默认 edge，当前 ${current.backend ?? "edge"}）：`);
  const backend = validateBackend(backendAnswer.trim() || current.backend || "edge");
  const optionalBackend = backendRuntimeDefaults(backend);
  const desktopAnswer = backend === "edge" && optionalBackend.cuaDriverPath !== undefined && optionalBackend.cuaSdkEntryPath !== undefined
    ? await input.question("启用本机桌面视觉以支持 Edge 与 CUA 跨应用接续？输入 y 启用，直接 Enter 保持网页模式：")
    : undefined;
  const cuaDesktopMode = backend === "cua"
    ? true
    : desktopAnswer === undefined
      ? current.backend === "edge" && current.cuaDesktopMode === true
      : /^(?:y|yes|true)$/iu.test(desktopAnswer.trim());
  // E2B prompts are part of the same ordered interaction.  Do not let a
  // pending Promise race the target URL prompt or disappear when spread.
  const e2bSettings = backend === "e2b" ? await chooseE2bSettings(input, current) : {};
  const targetAnswer = await input.question(`目标页面 URL（可留空使用 about:blank，当前 ${current.browserUrl ?? "未设置"}）：`);
  const browserUrl = validateTarget(targetAnswer.trim() || current.browserUrl || "about:blank");
  const modelAnswer = await input.question(`模型标识（可留空沿用 .env/Host 默认，当前 ${current.model ?? "未选择"}）：`);
  const model = modelAnswer.trim() ? validateModel(modelAnswer.trim()) : undefined;
  const portAnswer = await input.question(`本机端口（默认 4780，当前 ${current.port ?? 4780}）：`);
  const port = parsePort(portAnswer.trim() || String(current.port ?? 4780));
  const browserModeAnswer = await input.question("浏览器模式 visible/headless（默认 visible；只有明确输入 headless 才无窗口）：");
  const browserMode = chooseBrowserMode(browserModeAnswer);
  return buildSetupConfig({
    current,
    envFile,
    backend,
    browserUrl,
    model,
    port,
    browserMode,
    cuaDesktopMode,
    optionalBackend,
    e2bSettings,
  });
}

function buildSetupConfig({ current = {}, envFile, backend, browserUrl, model, port, browserMode, cuaDesktopMode, optionalBackend = {}, e2bSettings = {} }) {
  const next = {
    ...current,
    backend,
    browserUrl,
    approvedOrigins: browserUrl.startsWith("http://") || browserUrl.startsWith("https://") ? [new URL(browserUrl).origin] : [],
    host: "127.0.0.1",
    port,
    browserMode,
    ...(cuaDesktopMode === undefined ? {} : { cuaDesktopMode }),
    ...(cuaDesktopMode === true ? { cuaAllowCoordinateInput: true } : {}),
    allowCommit: false,
    dataDir: current.dataDir ?? "data",
    phoneOrigin: `http://127.0.0.1:${port}`,
    ...optionalBackend,
  };
  if (envFile) next.envFile = path.resolve(envFile);
  else delete next.envFile;
  if (model) next.model = model;
  else delete next.model;
  if (backend === "e2b") {
    if (Object.prototype.hasOwnProperty.call(e2bSettings, "e2bTemplate")) next.e2bTemplate = e2bSettings.e2bTemplate;
    if (Object.prototype.hasOwnProperty.call(e2bSettings, "e2bInitialApplication")) next.e2bInitialApplication = e2bSettings.e2bInitialApplication;
    else delete next.e2bInitialApplication;
    if (Object.prototype.hasOwnProperty.call(e2bSettings, "e2bAllowCoordinateInput")) next.e2bAllowCoordinateInput = e2bSettings.e2bAllowCoordinateInput === true;
  } else {
    delete next.e2bAllowCoordinateInput;
  }
  return next;
}

async function check(options = {}) {
  const problems = [];
  const warnings = [];
  if (!fs.existsSync(runtimePath)) problems.push("包内 runtime/node/node.exe 不存在");
  else if (Number(process.versions.node.split(".")[0]) < 24) problems.push(`当前 Node 不是 24+: ${process.versions.node}`);
  const requiredFiles = [
    "dist/src/host/main.js",
    "dist/src/task/standalone.js",
    "scripts/run-host.cjs",
    "scripts/portable-launch.cjs",
    "web/index.html",
    "web/app.js",
    "web/manage.html",
    "web/manage.js",
    "web/styles.css",
    "web/mobile-feedback.js",
    "web/voice-confirmation.js",
    "web/mobile-feedback-presenter.js",
    "web/cloud-delivery.js",
  ];
  for (const relative of requiredFiles) {
    if (!fs.existsSync(path.join(root, relative))) problems.push(`缺少包文件: ${relative}`);
  }
  for (const relative of ["web/mobile-recap.js", "web/result-handoff.js"]) {
    if (!fs.existsSync(path.join(root, relative))) warnings.push(`可选手机模块缺失：${relative}；不影响 Host 启动、健康检查或停止`);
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
  if (storedConfig?.backend) {
    try { validateBackend(storedConfig.backend); } catch (error) { problems.push(error.message); }
  }
  const e2bRequired = options.requireE2b === true || storedConfig?.backend === "e2b";
  const e2bReadiness = config ? inspectE2bReadiness(config) : undefined;
  if (e2bReadiness) {
    const missing = missingE2bRequirements(e2bReadiness, { requireTemplate: e2bRequired });
    if (missing.length && e2bRequired) problems.push(`E2B 配置/运行能力不完整：${missing.join("、")}。未启动 Host，也未创建沙箱。`);
    else if (missing.length && (e2bReadiness.apiKeyConfigured || e2bReadiness.templateConfigured)) warnings.push(`E2B 可选能力尚未就绪：${missing.join("、")}；不会静默改回其他后端。`);
  }
  for (const field of ["autoStartBackend", "publicWeb"]) {
    if (storedConfig?.[field] !== undefined && typeof storedConfig[field] !== "boolean") {
      problems.push(`${field} 必须是 true 或 false`);
    }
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
    backendSelection: storedConfig?.backend ?? "edge",
    targetUrl: config?.browserUrl ?? null,
    managementUrl: config ? managementUrl(config) : null,
    host,
    phoneTransport: config?.phoneOrigin?.startsWith("https://") ? "https-configured" : "http-local-only",
    e2b: e2bReadiness ? { required: e2bRequired, runtimeComplete: e2bReadiness.runtimeComplete, apiKeyConfigured: e2bReadiness.apiKeyConfigured, templateConfigured: e2bReadiness.templateConfigured, moduleConfigured: e2bReadiness.moduleConfigured } : { required: e2bRequired, runtimeComplete: false, apiKeyConfigured: false, templateConfigured: false, moduleConfigured: false },
    problems,
    warnings,
  }, null, 2));
  if (problems.length) process.exitCode = 2;
}

async function start(coreOnly, options = {}) {
  ensureRuntime();
  const existing = readPidState();
  if (existing.state === "query-failed") throw new Error("无法确认已有 Host 的进程状态；未启动第二个 Host。");
  if (existing.state === "foreign") throw new Error("Host 记录对应的进程身份不匹配；未启动第二个 Host，也未清理记录。");
  if (existing.state === "invalid") throw new Error("本包 Host 记录损坏；未启动新的 Host。");
  if (existing.state === "owned") {
    console.log("Lightspeaker 已在运行；请使用 check.cmd 查看健康状态，或 restart.cmd 重开。");
    return;
  }
  if (existing.metadata) fs.rmSync(pidPath, { force: true });
  if (!readConfig() && !coreOnly) await setup();
  const storedConfig = readConfig() ?? { dataDir: "data" };
  const effectiveStoredConfig = applyLaunchOptions(storedConfig, options);
  let config = resolveRuntimeConfig(effectiveStoredConfig);
  if (options.requireE2b === true || config.backend === "e2b") {
    assertE2bReady(config, { requireTemplate: true });
  }
  if (!coreOnly && config.backend === "cua" && config.cuaDesktopMode === false) {
    const cuaTarget = chooseCuaTarget();
    config = {
      ...config,
      cuaTargetPid: cuaTarget.pid,
      cuaTargetWindowId: cuaTarget.windowId,
      cuaTargetDisplayName: cuaTarget.displayName,
      cuaAllowCoordinateInput: cuaTarget.allowCoordinateInput,
    };
  }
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
  const controlId = randomUUID();
  const controlPipe = process.platform === "win32"
    ? `\\\\.\\pipe\\lightspeaker-host-${randomUUID()}`
    : path.join(runDirectory, `host-control-${randomUUID()}.sock`);
  const args = [path.join(root, "scripts", "run-host.cjs"), entry, "--host", config.host ?? "127.0.0.1", "--port", String(config.port ?? 4780), "--data-dir", dataDirectory];
  if (config.envFile) args.push("--env-file", config.envFile);
  if (config.model) args.push("--model", config.model);
  if (config.backend) args.push("--backend", config.backend);
  if (config.autoStartBackend !== undefined) args.push("--auto-start-backend", String(config.autoStartBackend));
  if (config.publicWeb !== undefined) args.push("--public-web", String(config.publicWeb));
  if (config.cuaDriverPath) args.push("--cua-driver-path", config.cuaDriverPath);
  if (config.cuaSdkEntryPath) args.push("--cua-sdk-entry", config.cuaSdkEntryPath);
  if (config.cuaDesktopMode !== undefined) args.push("--cua-desktop-mode", String(config.cuaDesktopMode));
  if (config.cuaTargetPid !== undefined) args.push("--cua-pid", String(config.cuaTargetPid));
  if (config.cuaTargetWindowId !== undefined) args.push("--cua-window-id", String(config.cuaTargetWindowId));
  if (config.cuaTargetDisplayName) args.push("--cua-target-name", config.cuaTargetDisplayName);
  if (config.cuaAllowCoordinateInput !== undefined) args.push("--cua-allow-coordinate", String(config.cuaAllowCoordinateInput));
  if (config.e2bTemplate) args.push("--e2b-template", config.e2bTemplate);
  if (config.e2bInitialApplication) args.push("--e2b-initial-application", config.e2bInitialApplication);
  if (config.e2bAllowCoordinateInput !== undefined) args.push("--e2b-allow-coordinate", String(config.e2bAllowCoordinateInput));
  if (config.e2bModulePath) args.push("--e2b-module", config.e2bModulePath);
  if (config.browserUrl) args.push("--browser-url", config.browserUrl);
  for (const origin of config.approvedOrigins ?? []) args.push("--approved-origin", origin);
  if (config.browserMode === "visible") args.push("--visible");
  if (config.phoneMode) args.push("--phone-mode", config.phoneMode);
  if (config.phoneOrigin) args.push("--phone-origin", config.phoneOrigin);
  if (config.host) args.push("--bind-host", config.host);
  if (config.allowCommit === true) args.push("--allow-commit");
  const logFd = fs.openSync(logPath, "a");
  const childEnv = applyNodeProxyEnv({ ...process.env, LIGHTSPEAKER_HOST_CONTROL_PIPE: controlPipe, LIGHTSPEAKER_HOST_CONTROL_ID: controlId });
  const child = spawn(runtimePath, args, { cwd: root, env: childEnv, detached: true, windowsHide: true, stdio: ["ignore", logFd, logFd] });
  fs.closeSync(logFd);
  child.unref();
  const metadata = {
    pid: child.pid,
    root,
    entry,
    startedAt: new Date().toISOString(),
    logPath,
    control: { protocol: "lightspeaker-host-control-v1", pipe: controlPipe, controlId },
  };
  fs.writeFileSync(pidPath, JSON.stringify(metadata, null, 2), "utf8");
  console.log(`Lightspeaker 已启动，PID ${child.pid}。日志: ${logPath}`);
  const phoneUrl = `${(config.phoneOrigin ?? `http://${config.host ?? "127.0.0.1"}:${config.port ?? 4780}`).replace(/\/$/u, "")}/phone`;
  const manageUrl = `${managementUrl(config)}/manage`;
  console.log(`电脑管理入口: ${manageUrl}`);
  console.log(`手机入口（同机可用；LAN HTTPS 需手机与电脑同一受控网络）: ${phoneUrl}`);
  console.log("关闭：stop.cmd；重开：restart.cmd；健康检查：check.cmd");
  const healthResult = await waitForHealth(config, 8_000, child.pid, runtimePath, entry);
  if (healthResult.identity) {
    const current = readPidMetadata();
    if (current?.pid === child.pid) writeJsonAtomic(pidPath, { ...current, processIdentity: { executablePath: healthResult.identity.ExecutablePath, commandLine: healthResult.identity.CommandLine } });
  } else {
    throw new Error("Host 健康等待期间未能确认精确可执行文件和启动参数；保留运行记录供恢复，未报告启动成功。" );
  }
  const healthy = healthResult.healthy;
  const finalProcessQuery = child.pid === undefined ? { state: "query-failed" } : processInfo(child.pid);
  if (!healthy && finalProcessQuery.state === "absent") fs.rmSync(pidPath, { force: true });
  if (healthy && options.headless !== true) {
    const management = await openIsolatedManage(manageUrl);
    if (!management.opened && management.reason === "identity-timeout") throw new Error("管理页 Edge 已启动但本轮 PID/DevTools endpoint 未能确认；Host 保持运行，未猜测关闭任何窗口。");
  } else if (healthy) {
    console.log("本轮 headless 启动：未打开管理 Edge；Host 业务浏览器保持 headless，配置文件未修改。" );
  }
}

async function stop() {
  const stored = readPidMetadata();
  const metadata = readPidInfo();
  if (!metadata) {
    const processQuery = stored?.pid ? processInfo(stored.pid) : { state: "absent" };
    if (processQuery.state === "query-failed") {
      console.log("无法确认本包 Host 是否存在（CIM 查询失败）；未关闭、未删除任何记录。" );
      return false;
    }
    const info = processQuery.state === "present" ? processQuery.info : undefined;
    const closedBrowser = await closeManagedBrowser();
    if (stored && info !== undefined) {
      console.log("本包 Host 身份无法复核；未停止未知进程，也未删除 Host 记录。" );
      return false;
    }
    if (stored) fs.rmSync(pidPath, { force: true });
    console.log(closedBrowser ? "Host 已退出；已关闭本包仍可验证归属的管理页。" : "Lightspeaker 当前没有由本包登记的运行实例。" );
    return true;
  }
  if (!metadata.control || !metadata.processIdentity) {
    await closeManagedBrowser();
    console.log("缺少本轮 Host 身份或优雅控制通道；未强杀、未停止 Host。" );
    return false;
  }
  const graceful = await requestGracefulHostShutdown(metadata);
  if (!graceful) {
    console.log("Host 优雅关闭未获可信回执；未强杀进程，也未删除运行记录。" );
    return false;
  }
  const browserClosed = await closeManagedBrowser();
  if (!browserClosed && fs.existsSync(browserPidPath)) {
    console.log("Host 已优雅退出，但管理页身份无法复核；未关闭未知浏览器，保留浏览器记录。" );
    fs.rmSync(pidPath, { force: true });
    return true;
  }
  fs.rmSync(pidPath, { force: true });
  console.log(`已通过本轮本机控制通道优雅关闭 Host PID ${metadata.pid}；未强杀进程。`);
  return true;
}

function runForeground(args) {
  const result = spawnSync(runtimePath, args, { cwd: root, env: applyNodeProxyEnv(process.env), stdio: "inherit" });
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

function validateBackend(value) {
  const normalized = String(value).trim().toLowerCase();
  if (normalized !== "edge" && normalized !== "cua" && normalized !== "e2b") {
    throw new Error("执行后端只能选择 edge、cua 或 e2b");
  }
  return normalized;
}

async function chooseE2bSettings(input, current) {
  const templateAnswer = await input.question(`E2B 私有 prepared template（留空保留当前；当前 ${current.e2bTemplate ?? "未设置"}）：`);
  const templateValue = templateAnswer.trim() || current.e2bTemplate;
  const e2bTemplate = templateValue === undefined ? undefined : validateE2bTemplate(templateValue);
  const applicationAnswer = await input.question(`E2B 初始应用（默认 libreoffice-writer；输入 desktop 不初始化；当前 ${current.e2bInitialApplication ?? "默认 Writer"}）：`);
  const applicationValue = applicationAnswer.trim() || current.e2bInitialApplication || "libreoffice-writer";
  const e2bInitialApplication = /^(?:desktop|none)$/iu.test(applicationValue) ? undefined : validateE2bInitialApplication(applicationValue);
  const coordinateAnswer = await input.question(`启用云桌面坐标点击（仅当前截图绑定，仍经过 Review；输入 y 开启，直接 Enter 关闭；当前 ${current.e2bAllowCoordinateInput === true ? "开启" : "关闭"}）：`);
  const e2bAllowCoordinateInput = /^(?:y|yes|true)$/iu.test(coordinateAnswer.trim());
  return { ...(e2bTemplate === undefined ? {} : { e2bTemplate }), ...(e2bInitialApplication === undefined ? {} : { e2bInitialApplication }), e2bAllowCoordinateInput };
}

function validateE2bTemplate(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(value)) throw new Error("E2B template 只能包含有限的模板标识字符");
  return value;
}

function validateE2bInitialApplication(value) {
  const normalized = String(value).trim().toLowerCase();
  if (!/^(?:google-chrome|firefox|libreoffice|libreoffice-writer|libreoffice-calc|libreoffice-impress)$/u.test(normalized)) throw new Error("E2B 初始应用必须是白名单中的 Writer/浏览器/LibreOffice 应用");
  return normalized;
}

function backendRuntimeDefaults(backend) {
  if (backend === "cua" || backend === "edge") {
    const driver = firstExisting([
      path.join(root, "runtime", "optional", "cua", "cua-driver.exe"),
      path.join(root, "runtime", "optional", "cua", "bin", "cua-driver.exe"),
    ]);
    const sdk = firstExisting([
      path.join(root, "runtime", "optional", "cua", "dist", "index.js"),
      path.join(root, "runtime", "optional", "cua", "node_modules", "@trycua", "cua-driver", "dist", "index.js"),
    ]);
    return {
      ...(driver === undefined ? {} : { cuaDriverPath: driver }),
      ...(sdk === undefined ? {} : { cuaSdkEntryPath: sdk }),
      ...(backend === "cua" && driver !== undefined && sdk !== undefined ? { cuaDesktopMode: true } : {}),
    };
  }
  if (backend === "e2b") {
    const modulePath = firstExisting([
      path.join(root, "runtime", "optional", "e2b", "dist", "index.js"),
      path.join(root, "runtime", "optional", "e2b", "index.js"),
      path.join(root, "runtime", "optional", "e2b", "@e2b", "desktop", "dist", "index.js"),
      path.join(root, "runtime", "optional", "e2b", "node_modules", "@e2b", "desktop", "dist", "index.js"),
    ]);
    return modulePath === undefined ? {} : { e2bModulePath: modulePath };
  }
  return {};
}

/** Inspect optional E2B files and external env names without importing the SDK or allocating a sandbox. */
function inspectE2bReadiness(config = {}) {
  const e2bRoot = path.join(root, "runtime", "optional", "e2b");
  const moduleEntry = firstExisting([
    path.join(e2bRoot, "node_modules", "@e2b", "desktop", "dist", "index.js"),
    path.join(e2bRoot, "dist", "index.js"),
    path.join(e2bRoot, "index.js"),
  ]);
  const desktopPackage = path.join(e2bRoot, "node_modules", "@e2b", "desktop", "package.json");
  const sdkPackage = path.join(e2bRoot, "node_modules", "e2b", "package.json");
  const apiKeyConfigured = Boolean(readExternalEnvValue(config.envFile, "E2B_API_KEY") || process.env.E2B_API_KEY);
  const templateConfigured = Boolean((typeof config.e2bTemplate === "string" && config.e2bTemplate.trim()) || readExternalEnvValue(config.envFile, "LIGHTSPEAKER_E2B_TEMPLATE") || process.env.LIGHTSPEAKER_E2B_TEMPLATE);
  const moduleConfigured = Boolean((typeof config.e2bModulePath === "string" && config.e2bModulePath.trim()) || readExternalEnvValue(config.envFile, "LIGHTSPEAKER_E2B_MODULE") || process.env.LIGHTSPEAKER_E2B_MODULE);
  return { runtimeComplete: moduleEntry !== undefined && fs.existsSync(desktopPackage) && fs.existsSync(sdkPackage), apiKeyConfigured, templateConfigured, moduleConfigured: moduleConfigured || moduleEntry !== undefined };
}

function missingE2bRequirements(readiness, { requireTemplate = false } = {}) {
  const missing = [];
  if (!readiness.runtimeComplete) missing.push("包内 E2B Desktop 与 e2b 运行树");
  if (!readiness.apiKeyConfigured) missing.push("外部 env 的 E2B_API_KEY");
  if (requireTemplate && !readiness.templateConfigured) missing.push("外部配置中的 E2B prepared template");
  return missing;
}

function assertE2bReady(config, options = {}) {
  const readiness = inspectE2bReadiness(config);
  const missing = missingE2bRequirements(readiness, options);
  if (missing.length) throw new Error(`E2B 配置/运行能力不完整：${missing.join("、")}。未启动 Host，也未创建沙箱；请补齐后重试。`);
  return readiness;
}

function readExternalEnvValue(file, key) {
  if (typeof file !== "string" || !file.trim()) return undefined;
  const candidate = path.resolve(file);
  if (!fs.existsSync(candidate)) return undefined;
  let text;
  try { text = fs.readFileSync(candidate, "utf8"); } catch { return undefined; }
  const safeKey = String(key).replace(/[^A-Za-z0-9_]/gu, "\\$&");
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${safeKey}\\s*=\\s*(.*?)\\s*$`, "u");
  for (const line of text.split(/\r?\n/u)) {
    const match = pattern.exec(line);
    if (!match) continue;
    const value = stripQuotes(match[1]);
    if (value) return value;
  }
  return undefined;
}

function chooseCuaTarget() {
  const picker = path.join(root, "scripts", "portable-cua-picker.ps1");
  if (!fs.existsSync(picker)) throw new Error("缺少本机 CUA 窗口选择器；未启动 Host。");
  const shell = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
  const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", picker], {
    encoding: "utf8",
    windowsHide: false,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  if (result.status === 3) throw new Error("CUA 窗口授权已取消；未启动 Host，也未沿用旧窗口。");
  if (result.status !== 0) throw new Error(`CUA 窗口选择器失败（代码 ${result.status ?? "unknown"}）；未启动 Host。`);
  let value;
  try { value = JSON.parse(String(result.stdout ?? "").replace(/^\uFEFF/u, "").trim()); } catch { throw new Error("CUA 窗口选择器返回了无效结果；未启动 Host。"); }
  if (!value || value.ok !== true || !Number.isSafeInteger(value.pid) || value.pid < 1 || typeof value.windowId !== "string" || !/^\d+$/u.test(value.windowId) || typeof value.displayName !== "string" || !value.displayName.trim() || typeof value.allowCoordinateInput !== "boolean" || value.foregroundVerified !== true) {
    throw new Error("CUA 窗口授权结果不完整或未验证前台；未启动 Host。");
  }
  return { pid: value.pid, windowId: value.windowId, displayName: value.displayName.trim().slice(0, 512), allowCoordinateInput: value.allowCoordinateInput };
}

function firstExisting(candidates) {
  return candidates.find((candidate) => fs.existsSync(candidate));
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
  const mode = transport.LIGHTSPEAKER_PHONE_MODE ?? config.phoneMode;
  const port = Number(transport.LIGHTSPEAKER_PORT ?? config.port ?? 4780);
  const bindHost = transport.LIGHTSPEAKER_BIND_HOST ?? config.host ?? "127.0.0.1";
  const phoneOrigin = transport.LIGHTSPEAKER_PHONE_ORIGIN
    ?? (mode === "lan-https" ? `https://${formatOriginHost(bindHost)}:${port}` : config.phoneOrigin ?? `http://127.0.0.1:${port}`);
  const e2bModule = backendRuntimeDefaults("e2b");
  const e2bRequested = config.backend === "e2b" || config.e2bModulePath !== undefined || config.e2bTemplate !== undefined || Boolean(readExternalEnvValue(config.envFile, "E2B_API_KEY")) || Boolean(process.env.E2B_API_KEY);
  return { ...config, ...(e2bRequested && config.e2bModulePath === undefined ? e2bModule : {}), port, phoneOrigin };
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

async function openIsolatedManage(url) {
  const edge = findEdge();
  if (!edge) {
    console.log("未自动打开管理页：未找到 Microsoft Edge。请复制上方电脑管理入口，或设置 LIGHTSPEAKER_EDGE_PATH 后重开。");
    return { opened: false, reason: "edge-missing" };
  }
  const profile = path.join(runDirectory, "manage-profile");
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(edge, ["--new-window", "--no-first-run", "--no-default-browser-check", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", `--user-data-dir=${profile}`, url], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  const identity = Number.isInteger(child.pid) ? await waitForBrowserIdentity(child.pid, profile, 5_000) : await waitForBrowserIdentity(undefined, profile, 5_000);
  if (identity?.endpoint && identity.processIdentity) {
    fs.writeFileSync(browserPidPath, JSON.stringify({
      pid: identity.pid,
      profile: path.resolve(profile),
      startedAt: new Date().toISOString(),
      identity: identity.processIdentity,
      endpoint: identity.endpoint,
    }, null, 2), "utf8");
    console.log(`已用隔离 Edge 配置打开电脑管理页（不使用默认浏览器用户资料）：${url}`);
    return { opened: true };
  } else {
    fs.writeFileSync(browserPidPath, JSON.stringify({
      status: "unverified",
      launcherPid: child.pid,
      profile: path.resolve(profile),
      startedAt: new Date().toISOString(),
    }, null, 2), "utf8");
    console.log("管理页启动后 5 秒内未能确认本轮 Edge PID 与 DevTools endpoint；未登记、未猜测关闭任何窗口。" );
  }
  return { opened: false, reason: "identity-timeout" };
}

async function readBrowserEndpoint(profile) {
  const cdpModule = path.join(root, "dist", "src", "browser", "cdp.js");
  if (!fs.existsSync(cdpModule)) return undefined;
  try {
    const { readDevToolsActivePort } = await import(pathToFileURL(cdpModule).href);
    return await readDevToolsActivePort(profile);
  } catch { return undefined; }
}

async function waitForBrowserIdentity(pid, profile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const directQuery = pid === undefined ? { state: "absent" } : processInfo(pid);
    const directInfo = directQuery.state === "present" ? directQuery.info : undefined;
    const handedOff = findOwnedBrowserProcess(profile);
    const candidate = handedOff ?? (directInfo && isOwnedBrowserProcess(directInfo, profile) ? { pid, info: directInfo } : undefined);
    const endpoint = await readBrowserEndpoint(profile);
    if (candidate && endpoint) return { pid: candidate.pid, processIdentity: { executablePath: candidate.info.ExecutablePath, commandLine: candidate.info.CommandLine }, endpoint };
    await delay(100);
  }
  return undefined;
}

function findOwnedBrowserProcess(profile) {
  const script = `$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress -Depth 2`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return undefined;
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { return undefined; }
  const processes = Array.isArray(parsed) ? parsed : [parsed];
  const expected = `--user-data-dir=${path.resolve(profile).toLowerCase()}`;
  const matches = processes.filter((info) => isOwnedBrowserProcess(info, profile) && String(info.CommandLine ?? "").toLowerCase().includes(expected));
  const main = matches.find((info) => !String(info.CommandLine ?? "").toLowerCase().includes("--type=")) ?? matches[0];
  return main && Number.isInteger(main.ProcessId) ? { pid: main.ProcessId, info: main } : undefined;
}

async function closeManagedBrowser() {
  let metadata;
  if (fs.existsSync(browserPidPath)) {
    try { metadata = JSON.parse(fs.readFileSync(browserPidPath, "utf8")); } catch { metadata = undefined; }
  }
  const expectedProfile = path.resolve(path.join(runDirectory, "manage-profile"));
  const profile = metadata && typeof metadata.profile === "string" ? path.resolve(metadata.profile) : undefined;
  const closed = profile === expectedProfile && await closeManagedBrowserViaCdp(expectedProfile, metadata);
  if (!closed) {
    if (profile === expectedProfile) console.log("管理页身份或 endpoint 无法复核；未关闭该 Edge。" );
    return false;
  }
  fs.rmSync(browserPidPath, { force: true });
  if (closed) console.log("已关闭本包登记的隔离 Edge 管理页；未触碰默认浏览器用户资料。");
  return closed;
}

async function closeManagedBrowserViaCdp(profile, metadata) {
  const cdpModule = path.join(root, "dist", "src", "browser", "cdp.js");
  if (!fs.existsSync(cdpModule)) return false;
  if (!metadata?.pid || !metadata.identity || !metadata.endpoint) return false;
  const processQuery = processInfo(metadata.pid);
  if (processQuery.state !== "present" || !browserIdentityMatches(metadata, processQuery.info, profile)) return false;
  const currentEndpoint = await readBrowserEndpoint(profile);
  if (!browserEndpointMatches(metadata, currentEndpoint, profile)) return false;
  let client;
  try {
    const { CdpClient } = await import(pathToFileURL(cdpModule).href);
    client = await CdpClient.connect(metadata.endpoint.browserWebSocketUrl, undefined, { timeoutMs: 2_000 });
    await client.command("Browser.close", {}, AbortSignal.timeout(2_000)).catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (processInfo(metadata.pid).state === "absent") return true;
      await delay(100);
    }
    return processInfo(metadata.pid).state === "absent";
  } catch {
    return false;
  } finally {
    client?.close();
  }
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

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, file);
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
  const metadata = readPidMetadata();
  if (!metadata) return undefined;
  try {
    if (!metadata || !Number.isInteger(metadata.pid)) return undefined;
    const processQuery = processInfo(metadata.pid);
    if (processQuery.state !== "present" || !isOwnedProcess(processQuery.info, metadata)) return undefined;
    return metadata;
  } catch { return undefined; }
}

function readPidState() {
  const metadata = readPidMetadata();
  if (!metadata) return { state: "absent" };
  if (!Number.isInteger(metadata.pid)) return { state: "invalid", metadata };
  const processQuery = processInfo(metadata.pid);
  if (processQuery.state === "query-failed") return { state: "query-failed", metadata };
  if (processQuery.state === "absent") return { state: "absent", metadata };
  return isOwnedProcess(processQuery.info, metadata)
    ? { state: "owned", metadata, info: processQuery.info }
    : { state: "foreign", metadata, info: processQuery.info };
}

function readPidMetadata() {
  if (!fs.existsSync(pidPath)) return undefined;
  try {
    const metadata = JSON.parse(fs.readFileSync(pidPath, "utf8"));
    return metadata && typeof metadata === "object" ? metadata : undefined;
  } catch { return undefined; }
}

function processInfo(pid) {
  const script = `$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process -Filter \"ProcessId=${Number(pid)}\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) return { state: "query-failed", error: result.error?.message ?? result.stderr?.trim() ?? `CIM exit ${result.status}` };
  if (!result.stdout.trim()) return { state: "absent" };
  try {
    const info = JSON.parse(result.stdout);
    return info ? { state: "present", info } : { state: "absent" };
  } catch (error) {
    return { state: "query-failed", error: error instanceof Error ? error.message : String(error) };
  }
}

function isOwnedProcess(info, metadata = undefined) {
  const commandLine = String(info.CommandLine ?? "").toLowerCase();
  if (!commandLine.includes(root.toLowerCase()) || (!commandLine.includes("run-host.cjs") && !commandLine.includes("\\dist\\src\\host\\"))) return false;
  return metadata === undefined || hostIdentityMatches(metadata, info);
}

function hostLaunchIdentityMatches(info, executablePath, entry) {
  const commandLine = String(info?.CommandLine ?? "").toLowerCase();
  return Boolean(info && samePath(info.ExecutablePath, executablePath)
    && commandLine.includes(root.toLowerCase())
    && commandLine.includes(path.resolve(entry).toLowerCase())
    && commandLine.includes("run-host.cjs"));
}

async function requestGracefulHostShutdown(metadata) {
  if (!metadata?.control?.pipe || !metadata.control.controlId) return false;
  const processQuery = processInfo(metadata.pid);
  if (processQuery.state !== "present" || !isOwnedProcess(processQuery.info, metadata)) return false;
  const acknowledged = await new Promise((resolve) => {
    let settled = false;
    const socket = createConnection(metadata.control.pipe);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(2_000, () => finish(false));
    socket.on("error", () => finish(false));
    let body = "";
    socket.on("data", (chunk) => {
      body += chunk;
      if (body.includes("\nok\n") || body.trim() === "ok") finish(true);
      else if (body.includes("denied")) finish(false);
    });
    socket.on("connect", () => socket.write(`${JSON.stringify({ protocol: "lightspeaker-host-control-v1", controlId: metadata.control.controlId, command: "shutdown" })}\n`));
  });
  if (!acknowledged) return false;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (processInfo(metadata.pid).state === "absent") return true;
    await delay(100);
  }
  return processInfo(metadata.pid).state === "absent";
}

async function fetchHealth(config) {
  if (!config) return { health: "not-configured" };
  try {
    const origin = managementUrl(config);
    const response = await fetch(`${origin.replace(/\/$/u, "")}/api/health`);
    return { health: response.ok ? "ok" : `http-${response.status}` };
  } catch (error) { return { health: "starting-or-unavailable", detail: error instanceof Error ? error.message : String(error) }; }
}

async function waitForHealth(config, timeoutMs, expectedPid, expectedExecutable, expectedEntry) {
  const deadline = Date.now() + timeoutMs;
  let identity;
  while (Date.now() < deadline) {
    if (expectedPid !== undefined) {
      const processQuery = processInfo(expectedPid);
      if (processQuery.state === "absent") {
        console.log("Host 进程未保持运行；可能是端口已被其他程序占用。未打开管理页，请运行 check.cmd 查看。");
        return false;
      }
      if (processQuery.state === "query-failed") {
        await delay(250);
        continue;
      }
      if (!isOwnedProcess(processQuery.info) || (expectedExecutable !== undefined && expectedEntry !== undefined && !hostLaunchIdentityMatches(processQuery.info, expectedExecutable, expectedEntry))) {
        console.log("Host 进程身份无法复核；未打开管理页，请运行 check.cmd 查看。");
        return false;
      }
      identity = processQuery.info;
    }
    const result = await fetchHealth(config);
    if (result.health === "ok") { console.log("Host 健康检查通过。"); return { healthy: true, identity }; }
    await delay(250);
  }
  console.log("Host 已启动但健康接口尚未就绪；请运行 check.cmd 查看，或查看 run/host.log。");
  return { healthy: false, identity };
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

module.exports = { buildSetupConfig, chooseE2bSettings, collectSetupConfig };
