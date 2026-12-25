#!/usr/bin/env node

/**
 * Formal phone-path acceptance against the real Host, management page and
 * public website browser backend.
 *
 * This harness deliberately does not call the phone command API to submit a
 * task.  Pairing is performed through /manage and all user requirements are
 * entered through the rendered phone page.  The only browser-side inspection
 * used by the harness is read-only DOM/sessionStorage evidence; it never
 * clicks or types on the public website on behalf of the agent.
 */

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { requestOwnedHostShutdown, spawnOwnedHost } from "../support/lifecycle.mjs";

class AcceptanceError extends Error {}

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const executionRuntime = process.execPath;
const args = parseArgs(process.argv.slice(2));
if (Number(process.versions.node.split(".")[0]) < 24) fail("必须使用 Node 24 启动此验收；脚本不会替换为机器上的其他 Node 路径。");
const acceptanceRoot = path.join(tmpdir(), "lightspeaker-acceptance");
const runId = randomUUID();
const outputDir = path.resolve(String(args["output-dir"] ?? path.join(acceptanceRoot, `phone-path-${stamp()}-${runId.slice(0, 8)}`)));
const buildDir = path.join(outputDir, "build-dist");
const dataDir = path.join(outputDir, "host-data");
const hostProfile = path.join(outputDir, "host-edge-profile");
const managementProfile = path.join(outputDir, "management-edge-profile");
const phoneProfileA = path.join(outputDir, "phone-user-a-profile");
const phoneProfileB = path.join(outputDir, "phone-user-b-profile");
const usageFile = path.join(outputDir, "model-usage.jsonl");
const traceFile = path.join(outputDir, "agent-trace.jsonl");
const evidencePath = path.join(outputDir, "phone-path-evidence.json");
const browserUrl = String(args["browser-url"] ?? "").trim();
const envFileArgument = args["env-file"];
if (typeof envFileArgument !== "string" || !envFileArgument.trim()) fail("必须显式提供 --env-file；脚本不读取默认私人配置。");
const envFile = path.resolve(envFileArgument);
if (args.visible === true) fail("本验收脚本已禁止可见浏览器；不要使用 --visible。默认只启动独立 headless 实例。");
const initialTask = await requiredText(args["initial-task-file"], args.initial);
const revisionTask = await requiredText(args["revision-task-file"], args.revision);
const followupText = String(args.followup ?? "刚才这个结论的出处呢？").trim();
const nextTask = await requiredText(args["next-task-file"], args.next);
const switchTask = await requiredText(args["switch-task-file"], args.switch);
const timeoutMs = boundedTimeout(args.timeout, 900_000);
const stepTimeoutMs = boundedTimeout(args["step-timeout"], 240_000);

if (!browserUrl) fail("必须提供 --browser-url，并且应是公开官网的正式入口。");
if (!/^https?:\/\//iu.test(browserUrl)) fail("--browser-url 必须是 HTTP(S) 官网地址。");
if (path.basename(outputDir).startsWith("phone-path-") === false) fail("验收输出目录必须以 phone-path- 开头，以免覆盖其他验收。");
const evidence = {
  schemaVersion: 1,
  runId,
  startedAt: new Date().toISOString(),
  scope: "real public website, read-only phone-path acceptance",
  browserUrl: redactUrl(browserUrl),
  model: "gpt-6.1-terra",
  envFile: "[provided --env-file]",
  outputDir: redactPath(outputDir),
  build: undefined,
  host: undefined,
  browserProfiles: {
    host: redactPath(hostProfile),
    management: redactPath(managementProfile),
    phoneUserA: redactPath(phoneProfileA),
    phoneUserB: redactPath(phoneProfileB),
  },
  pairing: [],
  phases: [],
  source: undefined,
  isolation: undefined,
  failure: undefined,
  finishedAt: undefined,
};

let hostProcess;
let managementSession;
let phoneSessionA;
let phoneSessionB;
let managementCdp;
let phoneCdpA;
let phoneCdpB;
let runError;
let signalCleanupStarted = false;
const cleanupErrors = [];

const stopOnSignal = () => {
  if (signalCleanupStarted) return;
  signalCleanupStarted = true;
  void emergencyCleanup();
};
process.once("SIGINT", stopOnSignal);
process.once("SIGTERM", stopOnSignal);

await mkdir(outputDir, { recursive: true });
await saveEvidence();

try {
  const build = compileIndependent();
  await writeFile(path.join(buildDir, "package.json"), JSON.stringify({ type: "module" }) + "\n", { encoding: "utf8" });
  build.runtimePackage = redactPath(path.join(buildDir, "package.json"));
  evidence.build = build;
  await saveEvidence();

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const approvedOrigin = new URL(browserUrl).origin;
  const hostArgs = [
    path.join(root, "scripts", "run-host.cjs"),
    path.join(buildDir, "src", "host", "main.js"),
    "--env-file", envFile,
    "--model", "gpt-6.1-terra",
    "--no-open",
    "--port", String(port),
    "--browser-url", browserUrl,
    "--approved-origin", approvedOrigin,
    "--data-dir", dataDir,
    "--browser-profile-root", hostProfile,
    "--model-usage-file", usageFile,
    "--agent-trace-file", traceFile,
  ];
  hostProcess = spawnOwnedHost(executionRuntime, hostArgs, {
    cwd: root,
    env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" },
  });
  // Drain and discard Host diagnostics. Raw stdout/stderr can contain
  // pairing material, credentials, or machine paths; it is never persisted.
  hostProcess.stdout?.resume();
  hostProcess.stderr?.resume();
  const baseUrl = origin;
  await waitFor(async () => {
    if (hostProcess?.exitCode !== null && hostProcess?.exitCode !== undefined) {
      throw new AcceptanceError(`Host 子进程提前退出，退出码 ${hostProcess.exitCode}。`);
    }
    const health = await request(baseUrl, "/api/health").catch(() => undefined);
    return health?.capabilities?.modelConfigured === true ? health : undefined;
  }, timeoutMs, "Host health with configured model");
  evidence.host = {
    baseUrl,
    port,
    browserMode: "headless",
    model: "gpt-6.1-terra",
    modelConfigured: true,
    officialOrigin: approvedOrigin,
    status: "ready",
  };
  evidence.formalAssets = await checkFormalEntryAssets(baseUrl);
  await saveEvidence();

  const { ManagedBrowserHost } = await import(pathToFileURL(path.join(buildDir, "src", "browser", "index.js")).href);
  managementSession = await ManagedBrowserHost.start({
    url: `${baseUrl}/manage`,
    approvedOrigins: [baseUrl],
    visible: false,
    browser: "edge",
    profileRoot: managementProfile,
    cleanupProfile: false,
  });
  managementCdp = await attachPageCdp(managementSession);
  const manageReady = await readUi(managementCdp);
  recordPhase("management-page-loaded", { page: redactUrl(manageReady.url), title: manageReady.title });

  const firstPair = await pairThroughFormalPages({
    ManagedBrowserHost,
    baseUrl,
    managementSession,
    managementCdp,
    phoneProfile: phoneProfileA,
    deviceLabel: "user-a",
    evidenceLabel: "userA",
  });
  phoneSessionA = firstPair.session;
  phoneCdpA = firstPair.cdp;
  evidence.pairing.push(firstPair.evidence);
  await saveEvidence();

  const initial = await runInitialAndRevision({
    page: phoneSessionA.page,
    cdp: phoneCdpA,
    text: initialTask,
    revision: revisionTask,
    timeoutMs: stepTimeoutMs,
    label: "initial-and-revision",
  });
  evidence.phases.push(initial.phaseEvidence);
  await saveEvidence();

  const followup = await submitAndWait({
    page: phoneSessionA.page,
    cdp: phoneCdpA,
    text: followupText,
    timeoutMs: stepTimeoutMs,
    label: "source-followup",
    screenshotName: "phone-source-followup.png",
  });
  evidence.phases.push(followup.phaseEvidence);
  const carriedSources = intersect(initial.sources, followup.sources);
  const sourceHosts = [...new Set(initial.sources.map((value) => safeHostname(value)).filter(Boolean))];
  const hostCarried = sourceHosts.filter((host) => followup.resultText.toLocaleLowerCase().includes(host.toLocaleLowerCase()));
  const sourceReadback = await readOfficialSource(browserUrl);
  evidence.source = {
    initialResult: initial.resultText,
    followupText,
    followupResult: followup.resultText,
    initialUrls: initial.sources,
    followupUrls: followup.sources,
    carriedUrls: carriedSources,
    carriedHosts: hostCarried,
    sourceContinuation: carriedSources.length > 0 || hostCarried.length > 0,
    independentReadback: sourceReadback,
    evidenceBasis: "phone DOM result text plus independent GET of the approved official URL",
  };
  await saveEvidence();
  if (carriedSources.length === 0 && hostCarried.length === 0) throw new AcceptanceError("完成后的出处追问没有在手机可见回答中接续到上一结果的来源 URL 或官网主机名。");

  const next = await runExplicitNextTask({
    page: phoneSessionA.page,
    cdp: phoneCdpA,
    text: nextTask,
    timeoutMs: stepTimeoutMs,
  });
  evidence.phases.push(next.phaseEvidence);
  await saveEvidence();
  if (next.beforeTaskId === next.afterTaskId) throw new AcceptanceError("显式“开始下一项任务”没有建立新的任务编号。");
  if (next.beforeResultText && next.newTaskResultText.includes(next.beforeResultText)) throw new AcceptanceError("显式下一项仍显示上一项结果，存在任务串线。");

  const secondPair = await pairThroughFormalPages({
    ManagedBrowserHost,
    baseUrl,
    managementSession,
    managementCdp,
    phoneProfile: phoneProfileB,
    deviceLabel: "user-b",
    evidenceLabel: "userB",
  });
  phoneSessionB = secondPair.session;
  phoneCdpB = secondPair.cdp;
  evidence.pairing.push(secondPair.evidence);
  const secondInitialUi = await readUi(phoneCdpB);
  const oldResultLeaked = Boolean(initial.resultText && `${secondInitialUi.taskStatus} ${secondInitialUi.resultText} ${secondInitialUi.timeline.join(" ")}`.includes(initial.resultText));
  if (oldResultLeaked || secondInitialUi.resultText) throw new AcceptanceError("换人后的新手机在尚未委托时看到了上一人的结果。");
  const switched = await submitAndWait({
    page: phoneSessionB.page,
    cdp: phoneCdpB,
    text: switchTask,
    timeoutMs: stepTimeoutMs,
    label: "user-switch",
    screenshotName: "phone-user-b-result.png",
  });
  const firstAfterSwitch = await readUi(phoneCdpA);
  const secondResultLeakedBack = Boolean(switched.resultText && `${firstAfterSwitch.taskStatus} ${firstAfterSwitch.resultText} ${firstAfterSwitch.timeline.join(" ")}`.includes(switched.resultText));
  evidence.isolation = {
    userAInitialTaskId: initial.taskId,
    userANextTaskId: next.afterTaskId,
    userBTaskId: switched.taskId,
    deviceIdsDistinct: new Set(evidence.pairing.map((item) => item.deviceIdHash).filter(Boolean)).size === evidence.pairing.filter((item) => item.deviceIdHash).length,
    taskIdsDistinct: new Set([initial.taskId, next.afterTaskId, switched.taskId].filter(Boolean)).size === 3,
    userBStartedWithoutUserAResult: !oldResultLeaked,
    userAResultUnaffectedByUserB: !secondResultLeakedBack,
    userBInitialUi: redactUi(secondInitialUi),
    userAAfterUserB: redactUi(firstAfterSwitch),
  };
  evidence.phases.push(switched.phaseEvidence);
  if (secondResultLeakedBack) throw new AcceptanceError("换人后的第二项结果串回了第一台手机的可见页面。");

  evidence.finishedAt = new Date().toISOString();
  evidence.status = "passed";
} catch (error) {
  evidence.failure = { message: redactText(error instanceof Error ? error.message : String(error)), name: error?.constructor?.name ?? "Error" };
  evidence.status = "failed";
  runError = error;
} finally {
  await emergencyCleanup();
  if (cleanupErrors.length) {
    const cleanupFailure = new AcceptanceError(`资源清理未被证明完成：${cleanupErrors.map((error) => redactText(error.message ?? String(error))).join("；")}`);
    evidence.failure ??= { message: cleanupFailure.message, name: cleanupFailure.constructor.name };
    evidence.status = "failed";
    runError ??= cleanupFailure;
  }
  evidence.finishedAt ??= new Date().toISOString();
  evidence.hostLogs = {
    rawLogsPersisted: false,
    stdout: "discarded",
    stderr: "discarded",
    files: { usage: redactPath(usageFile), trace: redactPath(traceFile) },
  };
  await saveEvidence();
  try {
    await assertNoSecrets();
  } catch (error) {
    evidence.failure = { message: redactText(error instanceof Error ? error.message : String(error)), name: error?.constructor?.name ?? "Error" };
    evidence.status = "failed";
    runError ??= error;
    await saveEvidence();
  }
}

console.log(JSON.stringify({ status: evidence.status, evidencePath, outputDir: evidence.outputDir, sourceContinuation: evidence.source?.sourceContinuation ?? false, ...(runError ? { error: evidence.failure?.message } : {}) }));
if (runError) process.exitCode = 2;

function compileIndependent() {
  const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
  const project = path.join(root, "e2e", "public-web", "phone-path-tsconfig.json");
  const result = spawnSync(executionRuntime, [tsc, "-p", project, "--outDir", buildDir], {
    cwd: root,
    env: { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" },
    encoding: "utf8",
    windowsHide: true,
  });
  const stdout = redactText(result.stdout ?? "");
  const stderr = redactText(result.stderr ?? "");
  const buildEvidence = { project: redactPath(project), outDir: redactPath(buildDir), exitCode: result.status, stdout, stderr };
  if (result.status !== 0) throw new AcceptanceError(`独立 TypeScript 构建失败，退出码 ${result.status}。${stderr.slice(-1_000)}`);
  return buildEvidence;
}

async function pairThroughFormalPages({ ManagedBrowserHost, baseUrl, managementSession, managementCdp, phoneProfile, deviceLabel, evidenceLabel }) {
  const challenge = await createChallengeThroughManage(managementSession.page, managementCdp);
  const session = await ManagedBrowserHost.start({
    url: challenge.url,
    approvedOrigins: [baseUrl],
    visible: false,
    browser: "edge",
    profileRoot: phoneProfile,
    cleanupProfile: false,
  });
  const cdp = await attachPageCdp(session);
  const pairingPage = await waitFor(async () => {
    const ui = await readUi(cdp);
    return ui.pairingVisible || ui.taskCardVisible ? ui : undefined;
  }, 15_000, `${evidenceLabel} 手机配对页面`);
  recordPhase(`${evidenceLabel}-phone-pairing-page`, {
    page: redactUi(pairingPage),
    resources: await readPageResources(cdp),
  });
  await session.page.screenshot().then((bytes) => writeFile(path.join(outputDir, `${evidenceLabel}-phone-pairing.png`), bytes));
  let lastPairingDebug;
  const approved = await waitFor(async () => {
    const manageUi = await readUi(managementCdp);
    const pairingState = await request(baseUrl, "/api/pairing/sessions").catch((error) => ({ error: redactText(error instanceof Error ? error.message : String(error)) }));
    const pending = Array.isArray(pairingState?.pending) ? pairingState.pending[0] : undefined;
    lastPairingDebug = { manage: redactUi(manageUi), pairingState: redactValue(pairingState) };
    if (!pending?.requestId) return undefined;
    const requestId = String(pending.requestId);
    const selector = `button[aria-label^='允许']`;
    const rowSelector = `.request-row[data-request-id='${requestId}']`;
    await managementCdp.evaluate(`document.querySelector(${JSON.stringify(rowSelector)})?.scrollIntoView({ block: "center", inline: "nearest" })`).catch(() => undefined);
    const click = await managementSession.page.click({ locator: { kind: "css", selector: `${rowSelector} ${selector}` } }).catch((error) => ({ status: "error", reason: redactText(error instanceof Error ? error.message : String(error)) }));
    lastPairingDebug = { ...lastPairingDebug, requestId, rowSelector, click: redactValue(click) };
    const status = await request(baseUrl, `/api/pairing/requests/${encodeURIComponent(requestId)}`).catch(() => undefined);
    if (status?.status === "approved") return { manage: manageUi, requestId, status, click: redactValue(click) };
    return undefined;
  }, 30_000, `${evidenceLabel} 管理页允许配对`).catch((error) => {
    if (lastPairingDebug) recordPhase(`${evidenceLabel}-management-pairing-timeout`, lastPairingDebug);
    throw error;
  });
  const phoneReady = await waitFor(async () => {
    const ui = await readUi(cdp);
    return ui.taskCardVisible && !ui.pairingVisible && ui.taskStatus.includes("已连接") ? ui : undefined;
  }, 30_000, `${evidenceLabel} 手机进入任务页`);
  const taskId = await readTaskId(cdp);
  const deviceIdHash = await readDeviceIdHash(cdp);
  const evidenceValue = {
    label: evidenceLabel,
    deviceLabel,
    pairingUrlHash: challenge.urlHash,
    pairingOrigin: challenge.origin,
    managementUsed: true,
    managementButton: "button[aria-label^='允许']",
    approvalObserved: Boolean(approved),
    phoneTaskPage: true,
    initialTaskId: taskId,
    deviceIdHash,
    phoneReady: redactUi(phoneReady),
  };
  return { session, cdp, evidence: evidenceValue };
}

async function createChallengeThroughManage(page, cdp) {
  const before = await readUi(cdp);
  if (!before.managePage) throw new AcceptanceError("正式管理页未加载，不能生成配对链接。");
  const click = await page.click({ locator: { kind: "css", selector: "#newChallengeButton" } });
  if (click.status !== "performed") throw new AcceptanceError("管理页“生成新链接”没有完成。");
  const after = await waitFor(async () => {
    const ui = await readUi(cdp);
    return ui.challengeUrl ? ui : undefined;
  }, 15_000, "管理页生成一次性链接");
  let url;
  try { url = new URL(after.challengeUrl); } catch { throw new AcceptanceError("管理页生成的手机链接不是有效 URL。"); }
  if (url.origin !== before.urlOrigin || !url.searchParams.get("pair")) throw new AcceptanceError("管理页生成的配对链接来源或参数不符合正式路径。");
  return { url: url.href, origin: url.origin, urlHash: createHash("sha256").update(url.href, "utf8").digest("hex") };
}

async function runInitialAndRevision({ page, cdp, text, revision, timeoutMs: limit, label }) {
  const before = await readUi(cdp);
  const taskIdBefore = await readTaskId(cdp);
  await enterTextAndSubmit(page, cdp, text);
  const feedback = await waitFor(async () => {
    const ui = await readUi(cdp);
    if (isTerminalUi(ui)) return ui;
    if (ui.taskStatus !== before.taskStatus || ui.timeline.length > before.timeline.length || /处理中|处理|收到|查询|正在/iu.test(ui.taskStatus)) return ui;
    return undefined;
  }, limit, "首次手机可见进度");
  if (isTerminalUi(feedback)) throw new AcceptanceError("首次可见手机进度到达前任务已经完成，无法验证中途改口。");
  const taskIdAfterInitial = await readTaskId(cdp);
  if (!taskIdAfterInitial) throw new AcceptanceError("首次手机委托没有建立 Host 任务编号。");
  await page.screenshot().then((bytes) => writeFile(path.join(outputDir, "phone-first-visible-progress.png"), bytes));
  const revisionAt = new Date().toISOString();
  await enterTextAndSubmit(page, cdp, revision);
  const revised = await waitFor(async () => {
    const ui = await readUi(cdp);
    return /最新要求|改口|旧确认内容作废/iu.test(`${ui.taskStatus} ${ui.timeline.join(" ")}`) ? ui : undefined;
  }, 30_000, "手机页面确认改口已进入当前任务");
  if (revised.taskId !== taskIdAfterInitial) throw new AcceptanceError("中途改口建立了新任务，而不是更新当前任务。");
  const completed = await waitFor(async () => {
    const ui = await readUi(cdp);
    return isTerminalUi(ui) ? ui : undefined;
  }, limit, "改口后的手机结果");
  await page.screenshot().then((bytes) => writeFile(path.join(outputDir, "phone-revised-result.png"), bytes));
  if (completed.taskStatus.includes("错误") || !completed.resultText) throw new AcceptanceError("改口后的任务没有形成可见成功结果。");
  return {
    taskId: taskIdAfterInitial,
    resultText: completed.resultText,
    sources: extractSources(`${completed.resultText}\n${completed.resultSourceUrl || ""}`),
    phaseEvidence: {
      label,
      submittedThrough: "phone DOM #taskInput + #sendTaskButton",
      firstVisibleFeedbackAt: feedback.capturedAt,
      firstVisibleFeedback: redactUi(feedback),
      revisionAt,
      revisionVisible: redactUi(revised),
      completed: redactUi(completed),
      feedbackBasis: "rendered phone #taskStatus and #timeline, not private Host events",
    },
  };
}

async function submitAndWait({ page, cdp, text, timeoutMs: limit, label, screenshotName }) {
  const before = await readUi(cdp);
  const beforeTaskId = await readTaskId(cdp);
  await enterTextAndSubmit(page, cdp, text);
  const progress = await waitFor(async () => {
    const ui = await readUi(cdp);
    if (ui.taskStatus !== before.taskStatus || ui.timeline.length > before.timeline.length || /处理中|处理|收到|查询|正在/iu.test(ui.taskStatus)) return ui;
    return undefined;
  }, Math.min(limit, 45_000), `${label} 首次可见进度`);
  const completed = await waitFor(async () => {
    const ui = await readUi(cdp);
    return isTerminalUi(ui) ? ui : undefined;
  }, limit, `${label} 结果`);
  if (screenshotName) await page.screenshot().then((bytes) => writeFile(path.join(outputDir, screenshotName), bytes));
  if (!completed.resultText) throw new AcceptanceError(`${label} 没有手机可见结果文本。`);
  const afterTaskId = await readTaskId(cdp);
  return {
    taskId: afterTaskId,
    beforeTaskId,
    resultText: completed.resultText,
    sources: extractSources(`${completed.resultText}\n${completed.resultSourceUrl || ""}`),
    phaseEvidence: { label, firstVisibleFeedback: redactUi(progress), completed: redactUi(completed), beforeTaskId, afterTaskId, submittedThrough: "phone DOM #taskInput + #sendTaskButton" },
  };
}

async function runExplicitNextTask({ page, cdp, text, timeoutMs: limit }) {
  const before = await readUi(cdp);
  const beforeTaskId = await readTaskId(cdp);
  const beforeResultText = before.resultText;
  let click;
  try {
    await cdp.evaluate(`document.querySelector("#nextTaskButton")?.scrollIntoView({ block: "center", inline: "nearest" })`).catch(() => undefined);
    click = await page.click({ locator: { kind: "css", selector: "#nextTaskButton" } });
    if (click.status !== "performed") throw new AcceptanceError("显式“开始下一项任务”按钮没有完成。");
  } catch (error) {
    const afterClick = await readUi(cdp).catch(() => undefined);
    throw new AcceptanceError(`显式“开始下一项任务”点击失败：${redactText(error instanceof Error ? error.message : String(error))}；after=${JSON.stringify(redactUi(afterClick))}`);
  }
  let blank;
  try {
    blank = await waitFor(async () => {
      const ui = await readUi(cdp);
      const id = await readTaskId(cdp);
      return id && id !== beforeTaskId && !ui.resultVisible ? { ui, id } : undefined;
    }, 15_000, "显式下一项空白任务");
  } catch (error) {
    const afterClick = await readUi(cdp).catch(() => undefined);
    throw new AcceptanceError(`显式下一项没有进入空白任务：${redactText(error instanceof Error ? error.message : String(error))}；click=${JSON.stringify(redactValue(click))}；beforeTaskId=${beforeTaskId}；after=${JSON.stringify(redactUi(afterClick))}`);
  }
  if (blank.ui.scopeMode !== "read") throw new AcceptanceError("显式下一项没有回到只查看权限上限。");
  const completed = await submitAndWait({ page, cdp, text, timeoutMs: limit, label: "explicit-next-task", screenshotName: "phone-explicit-next-result.png" });
  return {
    beforeTaskId,
    afterTaskId: completed.taskId,
    beforeResultText,
    newTaskResultText: completed.resultText,
    phaseEvidence: { label: "explicit-next-task", before: redactUi(before), blank: redactUi(blank.ui), completed: completed.phaseEvidence },
  };
}

async function enterTextAndSubmit(page, cdp, text) {
  const textEntryOpen = await cdp.evaluate("document.querySelector('#textEntry')?.open === true").catch(() => false);
  if (!textEntryOpen) {
    const expand = await page.click({ locator: { kind: "css", selector: "#textEntry > summary" } });
    if (expand.status !== "performed") throw new AcceptanceError("手机页面文字输入区处于收起状态，点击“文字输入”没有完成。");
  }
  const inputReveal = await page.scrollIntoView({ locator: { kind: "css", selector: "#taskInput" } });
  if (inputReveal.status !== "performed") throw new AcceptanceError("手机页面任务输入框未能滚入视口。");
  await page.observe();
  const input = await page.inputText({ locator: { kind: "css", selector: "#taskInput" } }, text);
  if (input.status !== "performed") throw new AcceptanceError("手机页面输入任务没有完成。");
  const sendReveal = await page.scrollIntoView({ locator: { kind: "css", selector: "#sendTaskButton" } });
  if (sendReveal.status !== "performed") throw new AcceptanceError("手机页面发送按钮未能滚入视口。");
  await page.observe();
  const click = await page.click({ locator: { kind: "css", selector: "#sendTaskButton" } });
  if (click.status !== "performed") throw new AcceptanceError("手机页面发送委托没有完成。");
}

async function readUi(cdp) {
  const value = await cdp.evaluate(`(() => {
    const configuration = window.LIGHTSPEAKER_CONFIG || {};
    const apiBase = String(configuration.apiBase || "").replace(/\\/$/u, "");
    const storageNamespace = String(configuration.storageNamespace || apiBase || "loopback")
      .replace(/[^A-Za-z0-9._/-]/gu, "_")
      .replace(/^\\/+|\\/+$/gu, "") || "loopback";
    const taskKey = "lightspeaker.phone.task.v1:" + storageNamespace;
    const text = (selector) => document.querySelector(selector)?.textContent?.replace(/\\s+/gu, " ").trim() || "";
    const visible = (selector) => { const item = document.querySelector(selector); if (!item) return false; const style = getComputedStyle(item); const rect = item.getBoundingClientRect(); return !item.classList.contains("hidden") && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0; };
    const disabled = (selector) => Boolean(document.querySelector(selector)?.disabled);
    const challenge = document.querySelector("#challengeUrl");
    const url = location.href;
    return {
      capturedAt: new Date().toISOString(),
      url,
      urlOrigin: location.origin,
      title: document.title,
      taskId: sessionStorage.getItem(taskKey) || "",
      managePage: Boolean(document.querySelector("#newChallengeButton")),
      pairingVisible: visible("#pairingCard"),
      taskCardVisible: visible("#taskCard"),
      challengeUrl: challenge instanceof HTMLInputElement ? challenge.value : "",
      pendingPairButton: Boolean(document.querySelector("button[aria-label^='允许']")),
      manageButtons: Array.from(document.querySelectorAll("button")).map((button) => { const style = getComputedStyle(button); const rect = button.getBoundingClientRect(); return { aria: button.getAttribute("aria-label") || "", text: button.textContent?.replace(/\\s+/gu, " ").trim() || "", visible: !button.classList.contains("hidden") && style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0 }; }).filter((button) => button.aria || /允许|拒绝|生成|刷新/iu.test(button.text)).slice(-20),
      taskStatus: text("#taskStatus"),
      resultText: text("#resultText"),
      resultSourceUrl: (() => { const link = document.querySelector("#resultSourceLink"); return link instanceof HTMLAnchorElement ? link.href : ""; })(),
      resultVisible: visible("#resultCard"),
      timeline: Array.from(document.querySelectorAll("#timeline li")).map((item) => item.textContent?.replace(/\\s+/gu, " ").trim() || ""),
      nextDisabled: disabled("#nextTaskButton"),
      approvalVisible: visible("#approvalCard"),
      noticeText: text("#globalNotice"),
      scopeMode: document.querySelector("#taskScope")?.value || "",
      scopeDisabled: Boolean(document.querySelector("#taskScope")?.disabled),
      bodyText: (document.body?.innerText || "").replace(/\\s+/gu, " ").trim().slice(0, 8_000),
    };
  })()`);
  return value;
}

function redactUi(value) {
  if (!value || typeof value !== "object") return value;
  const copy = { ...value };
  if (typeof copy.url === "string") copy.url = redactUrl(copy.url);
  if (typeof copy.challengeUrl === "string" && copy.challengeUrl) copy.challengeUrl = "[redacted-pairing-url]";
  if (typeof copy.bodyText === "string") copy.bodyText = redactText(copy.bodyText);
  if (typeof copy.resultText === "string") copy.resultText = redactText(copy.resultText);
  if (typeof copy.resultSourceUrl === "string" && copy.resultSourceUrl) copy.resultSourceUrl = redactUrl(copy.resultSourceUrl);
  if (Array.isArray(copy.timeline)) copy.timeline = copy.timeline.map((item) => redactText(String(item)));
  return copy;
}

function isTerminalUi(ui) {
  return Boolean(ui?.resultText) && (/已有结果|任务结果|已核验结果|错误/iu.test(ui.taskStatus) || ui.nextDisabled === false);
}

async function attachPageCdp(session) {
  const { CdpClient, listDevToolsPages, readDevToolsActivePort } = await import(pathToFileURL(path.join(buildDir, "src", "browser", "cdp.js")).href);
  const endpoint = await waitFor(() => readDevToolsActivePort(session.profileRoot), 10_000, "独立 Edge DevTools");
  const pages = await listDevToolsPages(endpoint.port);
  const item = pages.find((candidate) => candidate.id === session.pageId);
  if (!item || typeof item.webSocketDebuggerUrl !== "string") throw new AcceptanceError("独立 Edge 没有暴露手机/管理页面调试端点。");
  return CdpClient.connect(item.webSocketDebuggerUrl);
}

async function readTaskId(cdp) {
  return cdp.evaluate(`(() => {
    const configuration = window.LIGHTSPEAKER_CONFIG || {};
    const apiBase = String(configuration.apiBase || "").replace(/\\/$/u, "");
    const storageNamespace = String(configuration.storageNamespace || apiBase || "loopback")
      .replace(/[^A-Za-z0-9._/-]/gu, "_")
      .replace(/^\\/+|\\/+$/gu, "") || "loopback";
    return sessionStorage.getItem("lightspeaker.phone.task.v1:" + storageNamespace) || "";
  })()`);
}

async function readDeviceIdHash(cdp) {
  const deviceId = await cdp.evaluate(`(() => {
    try {
      const configuration = window.LIGHTSPEAKER_CONFIG || {};
      const apiBase = String(configuration.apiBase || "").replace(/\\/$/u, "");
      const storageNamespace = String(configuration.storageNamespace || apiBase || "loopback")
        .replace(/[^A-Za-z0-9._/-]/gu, "_")
        .replace(/^\\/+|\\/+$/gu, "") || "loopback";
      return JSON.parse(sessionStorage.getItem("lightspeaker.phone.session.v1:" + storageNamespace) || "{}").deviceId || "";
    } catch {
      return "";
    }
  })()`);
  return typeof deviceId === "string" && deviceId ? createHash("sha256").update(deviceId, "utf8").digest("hex") : "";
}

async function readPageResources(cdp) {
  return cdp.evaluate(`performance.getEntriesByType("resource").map((item) => ({ name: String(item.name).replace(/[?&]pair=[^&]+/giu, "?pair=[redacted]"), initiatorType: item.initiatorType, duration: Math.round(item.duration), transferSize: item.transferSize })).filter((item) => /(?:app|mobile-feedback|styles|manage)\\.(?:js|css)/iu.test(item.name)).slice(-12)`)
    .catch(() => []);
}

async function readOfficialSource(url) {
  try {
    const response = await fetch(url, { headers: { "user-agent": "Lightspeaker phone-path acceptance" } });
    const body = await response.arrayBuffer();
    return { status: response.status, finalUrl: redactUrl(response.url), bytes: body.byteLength };
  } catch (error) {
    return { status: "error", message: redactText(error instanceof Error ? error.message : String(error)) };
  }
}

function extractSources(value) {
  const urls = String(value ?? "").match(/https?:\/\/[^\s<>()\[\]{}"']+/giu) ?? [];
  return [...new Set(urls.map((url) => url.replace(/[.,;:!?]+$/u, "")).map(redactUrl))];
}

function intersect(left, right) {
  const set = new Set(right);
  return [...new Set(left.filter((value) => set.has(value)))];
}

function safeHostname(value) {
  try { return new URL(value).hostname; } catch { return ""; }
}

async function request(baseUrl, route) {
  const response = await fetch(`${baseUrl}${route}`, { headers: { origin: baseUrl, accept: "application/json" } });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${response.status} ${redactText(JSON.stringify(value))}`);
  return value;
}

async function checkFormalEntryAssets(baseUrl) {
  const expected = new Map([
    ["/", "text/html"],
    ["/manage", "text/html"],
    ["/app.js", "text/javascript"],
    ["/mobile-feedback.js", "text/javascript"],
    ["/mobile-feedback-presenter.js", "text/javascript"],
    ["/voice-confirmation.js", "text/javascript"],
    ["/manage.js", "text/javascript"],
    ["/styles.css", "text/css"],
  ]);
  const checks = [];
  for (const [route, type] of expected) {
    const response = await fetch(`${baseUrl}${route}`, { headers: { origin: baseUrl } });
    const contentType = response.headers.get("content-type") ?? "";
    const bytes = (await response.arrayBuffer()).byteLength;
    const ok = response.ok && contentType.toLocaleLowerCase().includes(type);
    checks.push({ route, status: response.status, contentType, bytes, ok });
    if (!ok) throw new AcceptanceError(`正式入口资源 ${route} 的状态或 MIME 不正确：${response.status} ${contentType}`);
  }
  return { checked: true, checks, basis: "Host-served /manage and /phone assets" };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : undefined;
  await new Promise((resolve) => server.close(() => resolve()));
  if (!port) throw new AcceptanceError("无法取得独立验收端口。");
  return port;
}

async function waitFor(read, timeout, label) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined && value !== null && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new AcceptanceError(`等待${label}超时。${lastError ? redactText(lastError.message ?? String(lastError)) : ""}`);
}

function recordPhase(label, details) {
  evidence.phases.push({ label, at: new Date().toISOString(), ...details });
}

async function saveEvidence() {
  await writeFile(evidencePath, `${JSON.stringify(redactValue(evidence), null, 2)}\n`, { encoding: "utf8" });
}

async function assertNoSecrets() {
  const text = await readFile(evidencePath, "utf8");
  if (/\bsk-[A-Za-z0-9_-]{12,}\b/iu.test(text) || /[?&]pair=[A-Za-z0-9_-]{24,}/u.test(text) || /Bearer\s+[A-Za-z0-9._~-]{24,}/iu.test(text)) {
    throw new AcceptanceError("验收证据中检测到疑似 API 或会话秘密，已停止交接。");
  }
}

async function stopHost(child) {
  if (!child || child.exitCode !== null) return;
  await requestOwnedHostShutdown(child, { timeoutMs: 10_000 });
}

async function closeQuietly(value) {
  try { await value?.close?.(); } catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
}

async function emergencyCleanup() {
  await closeQuietly(phoneCdpB);
  await closeQuietly(phoneCdpA);
  await closeQuietly(managementCdp);
  await closeQuietly(phoneSessionB);
  await closeQuietly(phoneSessionA);
  await closeQuietly(managementSession);
  try { await stopHost(hostProcess); } catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
}

async function requiredText(file, direct) {
  if (direct !== undefined) return String(direct).trim();
  if (file === undefined) fail("缺少任务文字；请使用 --initial-task-file/--revision-task-file/--next-task-file/--switch-task-file。");
  const value = await readFile(path.resolve(String(file)), "utf8");
  return value.trim();
}

function redactValue(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item)]));
  return value;
}

function redactText(value) {
  return String(value)
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/giu, "[redacted-api-key]")
    .replace(/([?&]pair=)[A-Za-z0-9_-]+/giu, "$1[redacted]")
    .replace(/(Pairing code:\s*)\S+/giu, "$1[redacted]")
    .replace(/(配对(?:核对)?码[:：]?\s*)\S+/giu, "$1[redacted]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/giu, "$1[redacted]")
    .replace(/(sessionToken|csrfToken|authorization|password|secret|api[_-]?key)\s*[:=]\s*[^,;\s]+/giu, "$1=[redacted]");
}

function redactUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.searchParams.has("pair")) url.searchParams.set("pair", "[redacted]");
    return url.href;
  } catch { return redactText(value); }
}

function redactPath(value) { return String(value).replace(/[A-Za-z]:\\Users\\[^\\]+/iu, "[user-path]"); }
function stamp() { return new Date().toISOString().replace(/[-:.TZ]/gu, "").slice(0, 14); }
function boundedTimeout(value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 30_000 || parsed > 900_000) fail("超时必须在 30000 到 900000 毫秒之间。");
  return parsed;
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`未知参数 ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) values[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) values[item.slice(2)] = argv[++index];
    else values[item.slice(2)] = true;
  }
  return values;
}

function delay(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
function fail(message) { throw new AcceptanceError(message); }
