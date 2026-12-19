#!/usr/bin/env node

/**
 * Real spoken-query acceptance.
 *
 * The only browser-side actions in this runner are the user-side pairing
 * approval, the microphone button, and read-only evidence collection.  The
 * Chinese task is never inserted into the phone page: the phone captures the
 * persistent Windows-SAPI WAV, sends it through the configured Qwen realtime
 * provider, and the resulting speech_final starts the real Host task.  The
 * Host then uses its own isolated headless Edge on the approved Louvre origin
 * and the configured gpt-6.1-terra model.  Chromium's documented `%noloop`
 * suffix is used for fake audio so a short recording cannot restart and append
 * a second copy of the request.
 */
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPrivateWorkspace, closeManagedBrowserSession, closeOwnedEdge, requestOwnedHostShutdown, spawnOwnedEdge, spawnOwnedHost } from "../support/lifecycle.mjs";

class AcceptanceError extends Error {}

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const args = parseArgs(process.argv.slice(2));
const executionRuntime = process.execPath;
if (Number(process.versions.node.split(".")[0]) < 24) fail("必须使用 Node 24 启动真实语音验收。");

const envFileArgument = args["env-file"];
if (typeof envFileArgument !== "string" || !envFileArgument.trim()) fail("必须显式提供 --env-file；脚本不会读取默认配置。");
const envFile = path.resolve(envFileArgument);
if (typeof args.audio !== "string" || !args.audio.trim()) fail("必须显式提供 --audio；测试音频应位于用户指定的验收目录。");
if (typeof args["output-dir"] !== "string" || !args["output-dir"].trim()) fail("必须显式提供 --output-dir；验收产物不会写入硬编码的个人路径。");
const audio = path.resolve(args.audio);
const taskFile = args["task-file"] === undefined ? undefined : path.resolve(String(args["task-file"]));
const browserUrl = String(args["browser-url"] ?? "https://www.louvre.fr/en/visit").trim();
const outputDir = path.resolve(args["output-dir"]);
const saveResultRequested = args["save-result"] === true || String(args["save-result"] ?? "").toLocaleLowerCase() === "true";
const assistFile = args["assist-file"] === undefined ? undefined : path.resolve(String(args["assist-file"]));
// Sanitize the runner itself before any ManagedBrowserHost or Edge child is
// created.  This prevents auxiliary browser processes from inheriting a
// caller's unrelated provider keys even when the runner was not launched by
// the external Job Object helper.
replaceProcessEnvironment(buildHostEnvironment());
const timeoutMs = boundedTimeout(args.timeout, 720_000);
const stepTimeoutMs = boundedTimeout(args["step-timeout"], 240_000);
if (!/^https:\/\//iu.test(browserUrl)) fail("--browser-url 必须是 HTTPS 官方入口。");
const browserHostname = new URL(browserUrl).hostname.toLocaleLowerCase();
if (!(browserHostname === "louvre.fr" || browserHostname.endsWith(".louvre.fr"))) fail("本轮任务必须从卢浮宫官方域名开始。");
if (!(await isFile(audio))) fail(`合成 WAV 不存在：${audio}`);

const audioInfo = await inspectWav(audio);
const synthesisMetadataPath = path.resolve(String(args["synthesis-metadata"] ?? path.join(path.dirname(audio), "synthesis.json")));
const synthesisMetadata = await readSynthesisMetadata(synthesisMetadataPath, audio, audioInfo);
const taskText = taskFile === undefined ? undefined : (await readFile(taskFile, "utf8")).trim();
const runId = randomUUID();
const evidencePath = path.join(outputDir, "spoken-live-evidence.json");
const resultScreenshotPath = path.join(outputDir, "phone-result.png");
const savedResultPath = path.join(outputDir, "saved-result.txt");
const officialOrigin = new URL(browserUrl).origin;
const evidence = {
  schemaVersion: 1,
  runId,
  startedAt: new Date().toISOString(),
  status: "running",
  scope: "real Chinese SAPI audio -> Qwen realtime ASR -> formal phone page -> real Host -> gpt-6.1-terra -> isolated Edge Louvre read-only query",
  task: {
    input: taskText === undefined ? undefined : redactText(taskText),
    inputSha256: taskText === undefined ? undefined : sha256(taskText),
    inputSource: taskFile === undefined ? "audio-only; task text not loaded" : "persistent task text beside the WAV",
    audio: redactPath(audio),
    audioSha256: audioInfo.sha256,
    audioFormat: audioInfo,
    synthesisMetadata: redactPath(synthesisMetadataPath),
    synthesisVerified: true,
    synthesis: redactText(String(synthesisMetadata.synthesis ?? "")),
  },
  browser: {
    officialStartUrl: redactUrl(browserUrl),
    officialOrigin,
    phone: { mode: "headless", fakeMedia: true, fakeAudioPlayback: "single-pass (%noloop)", profile: "owned temporary profile" },
    host: { mode: "headless", profile: "owned temporary profile" },
  },
  host: undefined,
  phases: [],
  voice: undefined,
  model: undefined,
  toolTrace: undefined,
  page: undefined,
  result: undefined,
  assist: assistFile === undefined ? { requested: false } : { requested: true, status: "pending", file: redactPath(assistFile) },
  saveResult: saveResultRequested ? { requested: true, status: "pending" } : { requested: false },
  cleanup: undefined,
  failure: undefined,
  finishedAt: undefined,
};

let workspace;
let hostProcess;
let managementSession;
let phoneChild;
let phoneCdp;
let phoneBrowserCdp;
let managementCdp;
let cleanupStarted = false;
let activeBaseUrl = "";
const cleanupErrors = [];
const cleanupWarnings = [];

await mkdir(outputDir, { recursive: true });
await saveEvidence();

try {
  workspace = await createPrivateWorkspace("lightspeaker-spoken-live-");
  const hostDataDir = workspace.path("host-data");
  const hostProfile = workspace.path("host-edge-profile");
  const managementProfile = workspace.path("management-edge-profile");
  const phoneProfile = workspace.path("phone-edge-profile");
  const usageFile = workspace.path("model-usage.jsonl");
  const traceFile = workspace.path("agent-trace.jsonl");
  evidence.browser.host.profile = "owned temporary profile";
  evidence.host = { model: "gpt-6.1-terra", envFile: "[provided --env-file]", status: "starting" };
  recordPhase("workspace-created", { temporaryRoot: "[owned temporary root]" });
  await saveEvidence();

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  activeBaseUrl = baseUrl;
  const hostArgs = [
    path.join(root, "scripts", "run-host.cjs"),
    path.join(root, "dist", "src", "host", "main.js"),
    "--env-file", envFile,
    "--model", "gpt-6.1-terra",
    "--no-open",
    "--port", String(port),
    "--browser-url", browserUrl,
    "--approved-origin", officialOrigin,
    "--data-dir", hostDataDir,
    "--browser-profile-root", hostProfile,
    "--model-usage-file", usageFile,
    "--agent-trace-file", traceFile,
  ];
  hostProcess = spawnOwnedHost(executionRuntime, hostArgs, {
    cwd: root,
    env: buildHostEnvironment(),
  });
  // Never persist raw Host output: it can contain machine paths or startup
  // material.  The redacted usage/trace files are summarized after shutdown.
  hostProcess.stdout?.resume();
  hostProcess.stderr?.resume();
  recordPhase("host-spawned", { model: "gpt-6.1-terra", browser: "headless", noOpen: true, proxy: "HTTPS_PROXY + NODE_USE_ENV_PROXY=1", childEnvironment: "minimal Windows runtime keys + HTTPS_PROXY/NO_PROXY; provider credentials only from explicit --env-file" });
  const health = await waitFor(async () => {
    if (hostProcess?.exitCode !== null && hostProcess?.exitCode !== undefined) throw new AcceptanceError(`Host 提前退出，退出码 ${hostProcess.exitCode}。`);
    return requestJson(`${baseUrl}/api/health`).catch(() => undefined).then((value) => value?.capabilities?.modelConfigured === true ? value : undefined);
  }, stepTimeoutMs, "Host health with configured model");
  evidence.host = { model: "gpt-6.1-terra", envFile: "[provided --env-file]", baseUrl, port, modelConfigured: health.capabilities.modelConfigured === true, browserMode: "headless", status: "ready" };
  recordPhase("host-ready", { modelConfigured: true, browserMode: "headless" });
  await saveEvidence();

  const { ManagedBrowserHost } = await import(pathToFileURL(path.join(root, "dist", "src", "browser", "index.js")).href);
  managementSession = await ManagedBrowserHost.start({ url: `${baseUrl}/manage`, approvedOrigins: [baseUrl], visible: false, browser: "edge", profileRoot: managementProfile, cleanupProfile: false });
  managementCdp = managementSession.page.options.cdp;
  await waitFor(() => readManageUi(managementCdp).then((ui) => ui.managePage ? ui : undefined), stepTimeoutMs, "正式管理页");
  recordPhase("management-ready", { page: "[formal /manage page]", visible: false });

  const challenge = await createChallengeThroughManage(managementSession.page, managementCdp);
  recordPhase("pairing-challenge-created", { challengeUrlSha256: sha256(challenge.url), origin: challenge.origin });

  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  phoneChild = spawnOwnedEdge(edge, [
    "--headless=new",
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=0",
    `--user-data-dir=${phoneProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-gpu",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${audio}%noloop`,
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=390,844",
    `${baseUrl}/?pair=${encodeURIComponent(challenge.token)}&voiceSource=synthetic`,
  ], { profileRoot: phoneProfile, workspaceRoot: workspace.root, env: buildHostEnvironment() });
  const phoneEndpoint = await cdpModule().then(({ waitForDevToolsActivePort }) => waitForDevToolsActivePort(phoneProfile, undefined, 15_000));
  phoneBrowserCdp = await cdpModule().then(({ CdpClient }) => CdpClient.connect(phoneEndpoint.browserWebSocketUrl));
  const phonePage = await waitForPageTarget(phoneEndpoint.port, baseUrl, stepTimeoutMs);
  phoneCdp = await cdpModule().then(({ CdpClient }) => CdpClient.connect(String(phonePage.webSocketDebuggerUrl)));
  await phoneCdp.command("Page.enable");
  await phoneCdp.command("Runtime.enable");
  await phoneCdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await installPhoneCommandRecorder(phoneCdp);
  recordPhase("phone-page-ready", { page: "[formal phone page]", fakeMedia: true, fakeAudioPlayback: "single-pass (%noloop)", viewport: "390x844", visible: false });
  await saveEvidence();

  const pairingRequestId = await waitForPairingRequest(baseUrl, stepTimeoutMs);
  await approvePairingFromManage(managementSession.page, managementCdp, pairingRequestId, stepTimeoutMs);
  const paired = await waitFor(async () => {
    const ui = await readPhoneUi(phoneCdp);
    return ui.taskCardVisible && !ui.pairingVisible && /已连接/u.test(ui.taskStatus) ? ui : undefined;
  }, stepTimeoutMs, "手机页完成配对");
  recordPhase("phone-paired", { taskId: paired.taskId || "default", taskCardVisible: paired.taskCardVisible });
  await saveEvidence();

  const disclosure = { shown: false };
  phoneCdp.onEvent((event) => {
    if (event.method === "Page.javascriptDialogOpening") {
      disclosure.shown = true;
      void phoneCdp.command("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
    }
  });
  const voiceBefore = await readPhoneUi(phoneCdp);
  const voiceStartedAt = Date.now();
  await evaluate(phoneCdp, "document.querySelector('#micButton')?.click()");
  const listening = await waitFor(async () => {
    const ui = await readPhoneUi(phoneCdp);
    return /收音|转写|说话开始/u.test(ui.voiceStatus) ? ui : undefined;
  }, stepTimeoutMs, "手机开麦并进入收音");
  recordPhase("voice-capture-started", { disclosureShown: disclosure.shown, status: redactText(listening.voiceStatus), elapsedMs: Date.now() - voiceStartedAt });
  await saveEvidence();

  // Let the complete synthesized sentence reach the Qwen stream.  We use the
  // validated WAV duration rather than injecting a transcript or navigating
  // to a preselected answer page.
  await delay(Math.max(2_000, audioInfo.durationMs + 2_000));
  await evaluate(phoneCdp, "document.querySelector('#micButton')?.click()");
  const asr = await waitFor(async () => {
    const ui = await readPhoneUi(phoneCdp);
    const commands = ui.commands;
    return ui.transcript && commands.some((item) => item.kind === "speech_final") ? ui : undefined;
  }, stepTimeoutMs, "Qwen 实际转写完成并提交 speech_final");
  const transcript = asr.transcript;
  if (!transcript || !/卢浮宫|闭馆|官网/iu.test(transcript)) throw new AcceptanceError(`真实转写未保留本轮任务的关键语义：${redactText(transcript)}`);
  evidence.voice = {
    provider: "Qwen realtime ASR configured by explicit env file",
    syntheticAudio: true,
    fakeMedia: true,
    disclosureShown: disclosure.shown,
    before: redactUi(voiceBefore),
    listening: redactUi(listening),
    final: redactUi(asr),
    actualTranscript: redactText(transcript),
    durationToFinalMs: Date.now() - voiceStartedAt,
    commands: summarizeCommands(asr.commands),
    metrics: redactValue(await evaluate(phoneCdp, "window.__LIGHTSPEAKER_VOICE_METRICS__ || {}")),
  };
  recordPhase("qwen-transcript-final", { transcript: redactText(transcript), speechFinal: true, elapsedMs: evidence.voice.durationToFinalMs });
  await saveEvidence();

  const progress = await waitFor(async () => {
    const ui = await readPhoneUi(phoneCdp);
    if (ui.taskId && ui.taskId !== "default" && (ui.timeline.length > 0 || /处理|收到|查询|正在|观察|完成/u.test(ui.taskStatus))) return ui;
    return undefined;
  }, stepTimeoutMs, "模型首个有用手机进度");
  const firstUsefulProgressMs = Date.now() - voiceStartedAt;
  const progressAfterTranscriptMs = Date.now() - (voiceStartedAt + evidence.voice.durationToFinalMs);
  recordPhase("first-useful-progress", { taskId: progress.taskId, taskStatus: redactText(progress.taskStatus), timelineItems: progress.timeline.length, elapsedFromVoiceStartMs: firstUsefulProgressMs, elapsedAfterTranscriptMs: progressAfterTranscriptMs });
  await saveEvidence();

  const terminal = await waitFor(async () => {
    const ui = await readPhoneUi(phoneCdp);
    if (!ui.taskId || ui.taskId === "default") return undefined;
    const state = await readPhoneState(phoneCdp, ui.taskId);
    return state?.status === "completed" || state?.status === "error" || state?.status === "cancelled" ? { ui, state } : undefined;
  }, timeoutMs, "真实模型和浏览器结果");
  if (terminal.state.status !== "completed" || terminal.state.outcome !== "succeeded") {
    evidence.result = { taskId: terminal.ui.taskId, actualTranscript: redactText(transcript), resultText: redactText(terminal.ui.resultText), resultSource: redactText(terminal.ui.resultSource || terminal.state.sourceUrl || ""), terminalStatus: terminal.state.status, terminalOutcome: terminal.state.outcome, evidenceBasis: "formal phone DOM plus authenticated read-only phone state" };
    recordPhase("result-terminal-failure", { taskId: terminal.ui.taskId, status: terminal.state.status, outcome: terminal.state.outcome, taskStatus: terminal.ui.taskStatus });
    throw new AcceptanceError(`正式手机任务未成功：status=${terminal.state.status}, outcome=${terminal.state.outcome ?? "missing"}`);
  }
  const rendered = await waitFor(async () => {
    const ui = await readPhoneUi(phoneCdp);
    if (ui.taskId !== terminal.ui.taskId || !ui.resultVisible || !ui.resultText || !ui.resultSourceVisible || !ui.resultSource) return undefined;
    return { ui, state: terminal.state };
  }, Math.min(timeoutMs, 30_000), "手机结果卡与当前官网来源链接渲染");
  const result = rendered.ui;
  const officialPage = await readOfficialHostPage(hostProfile, officialOrigin, stepTimeoutMs, path.join(outputDir, "computer-official.png"));
  const independentSource = await readOfficialSource(browserUrl);
  if (!result.resultVisible || !result.resultSourceVisible || !result.resultSource) throw new AcceptanceError("当前任务已完成，但手机结果卡的可见官网来源链接尚未渲染收敛。");
  const resultEvidenceText = [result.resultText, result.resultSource].filter(Boolean).join(" ");
  const sources = extractSources(resultEvidenceText);
  const answerSignals = /Tuesday|mardi|星期二|周二|闭馆/iu.test(result.resultText);
  const officialSource = isOfficialSourceUrl(result.resultSource, officialOrigin);
  if (!officialPage.reached) throw new AcceptanceError("Host 的独立 Edge 没有到达已批准的卢浮宫官网来源。");
  if (!answerSignals) throw new AcceptanceError("手机结果没有明确给出常规闭馆日的可核对答案信号。");
  if (!officialSource) throw new AcceptanceError("手机结果没有给出卢浮宫官网来源 URL。");
  await savePhoneScreenshot(phoneCdp, resultScreenshotPath);
  evidence.page = { officialEdge: officialPage, independentReadback: independentSource, resultSources: sources, visibleSourceUrl: redactUrl(result.resultSource), apiSourceUrl: terminal.state.sourceUrl ? redactUrl(terminal.state.sourceUrl) : undefined, answerSignals, officialSource, status: redactText(result.taskStatus), terminalStatus: terminal.state.status, terminalOutcome: terminal.state.outcome, timeline: result.timeline.map((item) => redactText(item)) };
  evidence.result = {
    taskId: result.taskId,
    actualTranscript: redactText(transcript),
    resultText: redactText(result.resultText),
    resultSource: redactText(result.resultSource || terminal.state.sourceUrl || ""),
    sources,
    firstUsefulProgressMs,
    progressAfterTranscriptMs,
    screenshot: redactPath(resultScreenshotPath),
    evidenceBasis: "rendered formal phone DOM plus read-only Host Edge page state and independent GET of the approved Louvre URL",
  };
  if (saveResultRequested) {
    evidence.saveResult = await saveResultFromPhone({ phoneCdp, phoneBrowserCdp, workspace, result, sources, officialOrigin, persistedPath: savedResultPath });
    if (evidence.saveResult.status !== "passed") {
      throw new AcceptanceError(`可选保存结果未完成：${redactText(evidence.saveResult.reason ?? "unknown")}`);
    }
  }
  recordPhase("result-visible", { taskId: result.taskId, resultChars: result.resultText.length, sourceCount: sources.length, firstUsefulProgressMs });
  evidence.status = "passed";
  if (assistFile !== undefined) {
    await saveEvidence();
    const assistModule = await import(pathToFileURL(assistFile).href);
    if (typeof assistModule.runPhoneMethodReplayAssist !== "function") throw new AcceptanceError("辅助文件没有导出 runPhoneMethodReplayAssist。");
    evidence.assist = await assistModule.runPhoneMethodReplayAssist({
      page: managementSession ? phoneSessionPage(phoneCdp) : undefined,
      cdp: phoneCdp,
      mainEvidencePath: evidencePath,
      outputDir,
      timeoutMs: Math.min(stepTimeoutMs, 30_000),
    });
    await saveEvidence();
  }
} catch (error) {
  evidence.status = "failed";
  evidence.failure = { stage: evidence.phases.at(-1)?.label ?? "startup", message: redactText(error instanceof Error ? error.message : String(error)), name: error?.constructor?.name ?? "Error" };
  process.exitCode = 1;
} finally {
  try {
    evidence.model = await summarizeModelFiles(workspace?.path("model-usage.jsonl"), workspace?.path("agent-trace.jsonl"));
  } catch (error) {
    cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
  }
  if (evidence.status === "passed") {
    const model = evidence.model;
    const modelValid = model?.calls > 0
      && Array.isArray(model.models)
      && model.models.length === 1
      && model.models[0] === "gpt-6.1-terra"
      && Number(model.toolTrace?.modelRequests ?? 0) > 0
      && Array.isArray(model.toolTrace?.proposals)
      && model.toolTrace.proposals.some((item) => /finish/iu.test(String(item?.proposalKind ?? "")));
    const pageValid = evidence.page?.officialEdge?.reached === true && evidence.page?.terminalStatus === "completed" && evidence.page?.terminalOutcome === "succeeded";
    if (!modelValid || !pageValid) {
      evidence.status = "failed";
      evidence.failure = { stage: "post-run-evidence", message: `通过条件不足：modelValid=${modelValid}, pageValid=${pageValid}`, name: "EvidenceAssertionError" };
      process.exitCode = 1;
    }
  }
  await cleanup();
  evidence.cleanup = { errors: cleanupErrors.map((error) => redactText(error.message)), warnings: cleanupWarnings.map((warning) => redactText(warning)), ownedTemporaryRootReleased: cleanupErrors.length === 0 };
  evidence.finishedAt = new Date().toISOString();
  if (cleanupErrors.length > 0) {
    evidence.status = "failed";
    evidence.failure ??= { stage: "cleanup", message: "owned process or temporary root cleanup was not proven", name: "CleanupError" };
    process.exitCode = 1;
  }
  await saveEvidence();
  await assertNoSecrets();
  console.log(JSON.stringify({ status: evidence.status, evidencePath: redactPath(evidencePath), audio: redactPath(audio), transcript: evidence.voice?.actualTranscript ?? undefined, resultSources: evidence.result?.sources ?? [], modelCalls: evidence.model?.calls ?? 0, firstUsefulProgressMs: evidence.result?.firstUsefulProgressMs ?? undefined, failure: evidence.failure?.message ?? undefined }));
}

async function cleanup() {
  if (cleanupStarted) return;
  cleanupStarted = true;
  if (phoneCdp) await closeQuietly(phoneCdp);
  if (phoneBrowserCdp && phoneChild) {
    try { await closeOwnedEdge({ browserCdp: phoneBrowserCdp, child: phoneChild, profileRoot: phoneProfilePath(), workspaceRoot: workspace?.root }); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/left DevToolsActivePort/iu.test(message) && phoneChild.exitCode !== null) cleanupWarnings.push("owned phone Edge exited; lifecycle helper observed a stale profile DevToolsActivePort before the marker-guarded temporary root was removed");
      else cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
    }
  } else if (phoneChild && phoneChild.exitCode === null) cleanupErrors.push(new Error("owned phone Edge had no browser CDP socket"));
  if (managementSession && workspace) {
    try { await closeManagedBrowserSession(managementSession, { workspaceRoot: workspace.root, profileRoot: managementSession.profileRoot }); }
    catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
  }
  if (hostProcess) {
    try { await requestOwnedHostShutdown(hostProcess, { timeoutMs: 20_000 }); }
    catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
  }
  if (workspace) {
    try { await workspace.cleanup(); }
    catch (error) { cleanupErrors.push(error instanceof Error ? error : new Error(String(error))); }
  }
}

function phoneProfilePath() { return workspace?.path("phone-edge-profile") ?? ""; }

async function createChallengeThroughManage(page, cdp) {
  const before = await readManageUi(cdp);
  if (!before.managePage) throw new AcceptanceError("正式管理页未加载，不能生成配对链接。");
  const click = await page.click({ locator: { kind: "css", selector: "#newChallengeButton" } });
  if (click.status !== "performed") throw new AcceptanceError("管理页生成一次性链接没有完成。");
  const after = await waitFor(() => readManageUi(cdp).then((ui) => ui.challengeUrl ? ui : undefined), 15_000, "管理页生成一次性链接");
  const url = new URL(after.challengeUrl);
  if (url.origin !== before.urlOrigin || !url.searchParams.get("pair")) throw new AcceptanceError("管理页配对链接来源或参数不符合正式路径。");
  return { url: url.href, origin: url.origin, token: url.searchParams.get("pair") };
}

async function approvePairingFromManage(page, cdp, requestId, timeout) {
  return waitFor(async () => {
    const pairingState = await requestJson(`${currentBaseUrl()}/api/pairing/sessions`);
    const pending = Array.isArray(pairingState?.pending) ? pairingState.pending.find((item) => String(item?.requestId ?? "") === requestId) : undefined;
    if (!pending?.requestId) return undefined;
    const rowSelector = `.request-row[data-request-id='${requestId}']`;
    await cdp.evaluate(`document.querySelector(${JSON.stringify(rowSelector)})?.scrollIntoView({ block: "center", inline: "nearest" })`).catch(() => undefined);
    const selector = `${rowSelector} button[aria-label^='允许']`;
    const click = await page.click({ locator: { kind: "css", selector } }).catch((error) => ({ status: "error", reason: redactText(error instanceof Error ? error.message : String(error)) }));
    const status = await requestJson(`${currentBaseUrl()}/api/pairing/requests/${encodeURIComponent(requestId)}`).catch(() => undefined);
    if (status?.status === "approved") return { click: redactValue(click), status };
    if (click?.status === "error") throw new AcceptanceError(`管理页允许配对失败：${redactText(click.reason ?? "unknown")}`);
    return undefined;
  }, timeout, "管理页允许手机配对");
}

function currentBaseUrl() { return activeBaseUrl; }

async function installPhoneCommandRecorder(cdp) {
  await evaluate(cdp, `(() => {
    window.__LIGHTSPEAKER_PHONE_COMMANDS__ = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const request = args[0];
      const init = args[1];
      const url = typeof request === 'string' ? request : request?.url || '';
      if (String(url).includes('/api/phone/commands') && init?.body) {
        try {
          const body = JSON.parse(init.body);
          window.__LIGHTSPEAKER_PHONE_COMMANDS__.push({ kind: body.kind, taskId: body.taskId, hasText: typeof body.text === 'string', textLength: typeof body.text === 'string' ? body.text.length : 0, hasUtteranceId: typeof body.utteranceId === 'string', hasApprovalId: typeof body.approvalId === 'string' });
        } catch { /* body text is intentionally never retained */ }
      }
      return originalFetch(...args);
    };
  })()`);
}

async function readPhoneUi(cdp) {
  return evaluate(cdp, `(() => {
    const text = (selector) => document.querySelector(selector)?.textContent?.replace(/\\s+/gu, ' ').trim() || '';
    const visible = (selector) => { const item = document.querySelector(selector); if (!item) return false; const style = getComputedStyle(item); const rect = item.getBoundingClientRect(); return !item.classList.contains('hidden') && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; };
    return {
      capturedAt: new Date().toISOString(),
      url: location.href,
      taskId: sessionStorage.getItem('lightspeaker.phone.task.v1') || '',
      pairingVisible: visible('#pairingCard'),
      taskCardVisible: visible('#taskCard'),
      voiceStatus: text('#voiceStatus'),
      transcript: text('#transcriptText'),
      taskStatus: text('#taskStatus'),
      resultText: text('#resultText'),
      resultSource: document.querySelector('#resultSourceLink')?.href || '',
      resultSourceVisible: visible('#resultSource') && visible('#resultSourceLink'),
      resultVisible: visible('#resultCard'),
      timeline: Array.from(document.querySelectorAll('#timeline li')).map((item) => item.textContent?.replace(/\\s+/gu, ' ').trim() || ''),
      notice: text('#globalNotice'),
      commands: Array.isArray(window.__LIGHTSPEAKER_PHONE_COMMANDS__) ? window.__LIGHTSPEAKER_PHONE_COMMANDS__.slice(-80) : [],
    };
  })()`);
}

async function readPhoneState(cdp, taskId) {
  const safeTaskId = JSON.stringify(String(taskId));
  return evaluate(cdp, `(async () => {
    try {
      const session = JSON.parse(sessionStorage.getItem('lightspeaker.phone.session.v1') || 'null');
      if (!session?.sessionToken) return undefined;
      const taskId = ${safeTaskId};
      const response = await fetch('/api/phone/state?taskId=' + encodeURIComponent(taskId), { headers: { Authorization: 'Bearer ' + session.sessionToken }, cache: 'no-store' });
      const payload = await response.json();
      return { status: payload?.snapshot?.status, outcome: payload?.snapshot?.result?.outcome, verified: payload?.snapshot?.result?.verified === true, resultText: payload?.snapshot?.result?.text ? String(payload.snapshot.result.text) : undefined, sourceUrl: payload?.snapshot?.result?.sourceUrl ? String(payload.snapshot.result.sourceUrl).replace(/[?].*$/u, '') : undefined };
    } catch { return undefined; }
  })()`);
}

async function readManageUi(cdp) {
  return evaluate(cdp, `(() => {
    const visible = (selector) => { const item = document.querySelector(selector); if (!item) return false; const style = getComputedStyle(item); const rect = item.getBoundingClientRect(); return !item.classList.contains('hidden') && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0; };
    const challenge = document.querySelector('#challengeUrl');
    return { managePage: Boolean(document.querySelector('#newChallengeButton')), urlOrigin: location.origin, challengeUrl: challenge instanceof HTMLInputElement ? challenge.value : '', pendingPairButton: Boolean(document.querySelector("button[aria-label^='允许']")), pairingVisible: visible('#pairingCard') };
  })()`);
}

async function waitForPairingRequest(base, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await requestJson(`${base}/api/pairing/sessions`);
    const pending = Array.isArray(result.pending) ? result.pending : [];
    const newest = pending.reduce((latest, item) => !latest || Number(item.createdAt ?? 0) > Number(latest.createdAt ?? 0) ? item : latest, undefined);
    if (newest?.requestId) return newest.requestId;
    await delay(200);
  }
  fail("手机配对请求没有到达正式 Host。");
}

async function waitForPageTarget(port, expectedBaseUrl, timeout) {
  const { listDevToolsPages } = await cdpModule();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const pages = await listDevToolsPages(port);
    const page = pages.find((item) => item.type === "page" && typeof item.webSocketDebuggerUrl === "string" && typeof item.url === "string" && item.url.startsWith(expectedBaseUrl));
    if (page) return page;
    await delay(100);
  }
  fail("手机 Edge 页面没有就绪。");
}

async function readOfficialHostPage(profile, origin, timeout, screenshotPath) {
  const { CdpClient, listDevToolsPages, waitForDevToolsActivePort } = await cdpModule();
  try {
    const endpoint = await waitForDevToolsActivePort(profile, undefined, timeout);
    const pages = await listDevToolsPages(endpoint.port);
    const page = pages.find((item) => item.type === "page" && typeof item.url === "string" && item.url.startsWith(origin) && item.webSocketDebuggerUrl);
    if (!page) return { reached: false, reason: "Host Edge page not found on approved origin" };
    const cdp = await CdpClient.connect(page.webSocketDebuggerUrl);
    try {
      const state = await evaluate(cdp, `(() => { const text = (document.body?.innerText || '').replace(/\\s+/gu, ' '); return { url: location.href, title: document.title, readyState: document.readyState, visibleTextLength: text.length, mentionsClosure: /closed|Tuesday|fermé|mardi/iu.test(text), mentionsHours: /opening hours|hours|horaires/iu.test(text) }; })()`);
      let screenshotError;
      if (screenshotPath) {
        try {
          const screenshot = await cdp.command("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
          if (typeof screenshot.data === "string") await writeFile(screenshotPath, Buffer.from(screenshot.data, "base64"));
          else screenshotError = "Page.captureScreenshot returned no image data";
        } catch (error) {
          screenshotError = redactText(error instanceof Error ? error.message : String(error));
        }
      }
      return redactValue({ reached: true, screenshot: screenshotPath ? redactPath(screenshotPath) : undefined, screenshotError, ...state });
    } finally { cdp.close(); }
  } catch (error) {
    return { reached: false, reason: redactText(error instanceof Error ? error.message : String(error)) };
  }
}

async function savePhoneScreenshot(cdp, file) {
  const result = await cdp.command("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
  const data = typeof result.data === "string" ? result.data : undefined;
  if (data) await writeFile(file, Buffer.from(data, "base64"));
}

async function saveResultFromPhone({ phoneCdp, phoneBrowserCdp, workspace, result, sources, officialOrigin, persistedPath }) {
  const button = await findSaveResultButton(phoneCdp);
  if (!button) {
    return {
      requested: true,
      status: "blocked",
      reason: "formal phone page has no visible 保存结果 control",
      productDependency: "The product phone page must wire web/result-handoff.js, render its public-result handoff, and expose [data-result-handoff-save] or an equivalent visible 保存结果 button. The runner does not alter product code.",
    };
  }
  const downloadRoot = workspace.path("result-downloads");
  await mkdir(downloadRoot, { recursive: true });
  let downloadControl = "Browser.setDownloadBehavior";
  try {
    await phoneBrowserCdp.command("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadRoot, eventsEnabled: true });
  } catch {
    downloadControl = "Page.setDownloadBehavior";
    await phoneCdp.command("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadRoot });
  }
  const clickResult = button.selector === "[data-result-handoff-save]"
    ? await evaluate(phoneCdp, "document.querySelector('[data-result-handoff-save]')?.click(); true")
    : await evaluate(phoneCdp, `(() => { const nodes = [...document.querySelectorAll('button,[role="button"],a')]; const item = nodes.find((node) => /保存.*结果|结果.*保存|保存为 UTF-8 备忘/iu.test((node.textContent || '') + ' ' + (node.getAttribute('aria-label') || ''))); if (!item) return false; item.click(); return true; })()`);
  if (clickResult !== true) return { requested: true, status: "failed", reason: "save result control disappeared before the user-side click", button };
  const statusText = await waitFor(async () => {
    const value = await evaluate(phoneCdp, "document.querySelector('[data-result-handoff-status]')?.textContent || ''");
    return value ? redactText(value) : undefined;
  }, 5_000, "保存结果状态").catch(() => "");
  const downloadedPath = await waitFor(async () => {
    const names = await readdir(downloadRoot).catch(() => []);
    const candidates = names.filter((name) => !name.endsWith(".crdownload") && !name.endsWith(".tmp") && !name.includes("\\") && !name.includes("/"));
    for (const name of candidates) {
      const candidate = path.join(downloadRoot, name);
      if (await isFile(candidate)) return candidate;
    }
    return undefined;
  }, 15_000, "保存结果文件").catch(() => undefined);
  if (!downloadedPath) return { requested: true, status: "failed", reason: `没有在本轮自有下载目录看到保存文件；页面状态：${statusText}`, button, downloadControl };
  const body = await readFile(downloadedPath, "utf8");
  assertPublicSavedBody(body, sources, officialOrigin);
  await writeFile(persistedPath, body, { encoding: "utf8" });
  const persisted = await readFile(persistedPath, "utf8");
  if (persisted !== body || persisted.includes("\uFFFD")) throw new AcceptanceError("保存结果文件回读不是原始 UTF-8 正文。");
  return {
    requested: true,
    status: "passed",
    button,
    downloadControl,
    file: redactPath(persistedPath),
    bodyChars: body.length,
    bodySha256: sha256(body),
    bodyPreview: redactText(body),
    bodySources: extractSources(body),
    statusText,
    downloadLocation: "owned temporary run directory; no private Downloads directory was read",
  };
}

async function findSaveResultButton(cdp) {
  return evaluate(cdp, `(() => {
    const visible = (item) => { if (!item) return false; const style = getComputedStyle(item); const rect = item.getBoundingClientRect(); return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0 && !item.disabled; };
    const marked = document.querySelector('[data-result-handoff-save]');
    if (visible(marked)) return { selector: '[data-result-handoff-save]', label: (marked.textContent || marked.getAttribute('aria-label') || '').replace(/\\s+/gu, ' ').trim() };
    const item = [...document.querySelectorAll('button,[role="button"],a')].find((node) => visible(node) && /保存.*结果|结果.*保存|保存为 UTF-8 备忘/iu.test((node.textContent || '') + ' ' + (node.getAttribute('aria-label') || '')));
    return item ? { selector: 'text-save-result', label: (item.textContent || item.getAttribute('aria-label') || '').replace(/\\s+/gu, ' ').trim() } : undefined;
  })()`);
}

function assertPublicSavedBody(body, sources, officialOrigin) {
  if (!body || !body.trim()) throw new AcceptanceError("保存结果文件正文为空。");
  if (/\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~-]{24,}|OPENAI_API_KEY|DASHSCOPE_API_KEY|sessionToken|csrfToken|authorization|password|secret)\b/iu.test(body) || /[?&]pair=[A-Za-z0-9_-]{24,}/u.test(body)) {
    throw new AcceptanceError("保存结果正文包含疑似授权信息，已拒绝保存证据。");
  }
  const bodySources = extractSources(body);
  const sourceCopied = bodySources.some((value) => sources.includes(value) || value.startsWith(officialOrigin));
  if (!sourceCopied) throw new AcceptanceError("保存结果正文没有保留公开官网来源。");
  if (!/Tuesday|mardi|星期二|周二|闭馆/iu.test(body)) throw new AcceptanceError("保存结果正文没有保留本轮公开答案。");
}

async function summarizeModelFiles(usageFile, traceFile) {
  const usage = await readJsonLines(usageFile);
  const trace = await readJsonLines(traceFile);
  const total = usage.reduce((sum, item) => sum + Number(item?.usage?.totalTokens ?? 0), 0);
  const input = usage.reduce((sum, item) => sum + Number(item?.usage?.inputTokens ?? 0), 0);
  const output = usage.reduce((sum, item) => sum + Number(item?.usage?.outputTokens ?? 0), 0);
  const cached = usage.reduce((sum, item) => sum + Number(item?.usage?.cachedInputTokens ?? 0), 0);
  const durations = usage.map((item) => Number(item?.telemetry?.durationMs)).filter(Number.isFinite);
  return {
    calls: usage.length,
    models: [...new Set(usage.map((item) => redactText(String(item?.model ?? ""))).filter(Boolean))],
    decisionKinds: [...new Set(usage.map((item) => redactText(String(item?.decisionKind ?? ""))).filter(Boolean))],
    tokens: { input, output, cachedInput: cached, total },
    durationMs: { count: durations.length, total: durations.reduce((sum, value) => sum + value, 0), max: durations.length ? Math.max(...durations) : 0 },
    toolTrace: {
      records: trace.length,
      modelRequests: trace.filter((item) => item?.type === "model.request").length,
      tools: [...new Set(trace.flatMap((item) => Array.isArray(item?.tools) ? item.tools.map((tool) => redactText(String(tool))) : []))],
      observations: trace.filter((item) => item?.observation).slice(0, 12).map((item) => ({ at: item.recordedAt, type: item.type, revision: item.revision, summary: redactText(String(item.observation?.summary ?? "")), complete: item.observation?.complete === true, imageAttached: item.observation?.imageAttached === true })),
      proposals: trace.filter((item) => item?.proposalKind).slice(0, 24).map((item) => ({ at: item.recordedAt, type: item.type, proposalKind: redactText(String(item.proposalKind)) })),
    },
  };
}

async function readJsonLines(file) {
  if (!file) return [];
  const text = await readFile(file, "utf8").catch(() => "");
  return text.split(/\r?\n/gu).map((line) => { try { return line.trim() ? JSON.parse(line) : undefined; } catch { return undefined; } }).filter(Boolean);
}

async function readOfficialSource(url) {
  try {
    const response = await fetch(url, { headers: { "user-agent": "Lightspeaker spoken-live acceptance" } });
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

function isOfficialSourceUrl(value, officialOrigin) {
  try {
    const url = new URL(String(value));
    return url.origin === officialOrigin
      && (url.hostname === "louvre.fr" || url.hostname.endsWith(".louvre.fr"));
  } catch { return false; }
}

async function cdpModule() {
  return import(pathToFileURL(path.join(root, "dist", "src", "browser", "cdp.js")).href);
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, { method: options.method ?? "GET", headers: options.body === undefined ? options.headers : { "content-type": "application/json", ...(options.headers ?? {}) }, body: options.body === undefined ? undefined : JSON.stringify(options.body), cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new AcceptanceError(`${response.status} ${redactText(JSON.stringify(body))}`);
  return body;
}

async function evaluate(cdp, expression) {
  const result = await cdp.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(read, timeout, label) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined && value !== null && value !== false) return value;
    } catch (error) { lastError = error; }
    await delay(250);
  }
  throw new AcceptanceError(`等待${label}超时。${lastError ? redactText(lastError.message ?? String(lastError)) : ""}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolvePromise); });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : undefined;
  await new Promise((resolvePromise) => server.close(() => resolvePromise()));
  if (!port) fail("无法取得独立回环端口。");
  return port;
}

async function inspectWav(file) {
  const bytes = await readFile(file);
  if (bytes.length < 44 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") fail("音频不是 RIFF/WAVE。");
  let offset = 12;
  let format;
  let dataBytes;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > bytes.length) fail("WAV 块超过文件边界。");
    if (id === "fmt " && size >= 16) format = { audioFormat: bytes.readUInt16LE(body), channels: bytes.readUInt16LE(body + 2), sampleRate: bytes.readUInt32LE(body + 4), bitsPerSample: bytes.readUInt16LE(body + 14) };
    if (id === "data") dataBytes = size;
    offset = body + size + (size % 2);
  }
  if (!format || dataBytes === undefined || format.audioFormat !== 1 || format.channels !== 1 || format.sampleRate !== 16_000 || format.bitsPerSample !== 16) fail("WAV 不是 mono PCM16/16kHz。");
  return { ...format, dataBytes, durationMs: Math.round(dataBytes / (format.sampleRate * format.channels * (format.bitsPerSample / 8)) * 1_000), fileBytes: bytes.length, sha256: sha256(bytes) };
}

async function readSynthesisMetadata(file, wavFile, wavInfo) {
  let metadata;
  try { metadata = JSON.parse(await readFile(file, "utf8")); }
  catch (error) { fail(`合成元数据不可读：${redactText(error instanceof Error ? error.message : String(error))}`); }
  const recordedOutput = typeof metadata?.output === "string" ? path.resolve(metadata.output) : "";
  const recordedHash = String(metadata?.wav?.sha256 ?? "");
  if (recordedOutput !== path.resolve(wavFile) || recordedHash !== wavInfo.sha256 || metadata?.status !== "prepared") {
    fail("合成元数据与本轮 WAV 的路径、哈希或 prepared 状态不一致。");
  }
  return metadata;
}

function summarizeCommands(commands) {
  return (Array.isArray(commands) ? commands : []).map((item) => ({ kind: redactText(String(item?.kind ?? "")), taskIdPresent: typeof item?.taskId === "string" && item.taskId.length > 0, hasText: item?.hasText === true, textLength: Number(item?.textLength ?? 0), hasUtteranceId: item?.hasUtteranceId === true, hasApprovalId: item?.hasApprovalId === true }));
}

function buildHostEnvironment() {
  // Host reads provider credentials only from the explicit --env-file.  Do
  // not spread process.env: a launcher may contain unrelated API keys,
  // session tokens, or mailbox credentials that the Host never needs.
  const systemKeys = ["SystemRoot", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "SystemDrive", "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "TEMP", "TMP"];
  const proxyKeys = ["HTTPS_PROXY", "NO_PROXY"];
  const environment = {};
  for (const key of [...systemKeys, ...proxyKeys]) {
    const value = readProcessEnvironment(key);
    if (value !== undefined) environment[key] = value;
  }
  environment.NODE_USE_ENV_PROXY = "1";
  if (Object.keys(environment).some((key) => /(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/iu.test(key))) throw new AcceptanceError("Host child environment unexpectedly contains a provider secret key.");
  return environment;
}

function readProcessEnvironment(name) {
  const entry = Object.entries(process.env).find(([key]) => key.toLocaleLowerCase() === name.toLocaleLowerCase());
  return entry?.[1];
}

function replaceProcessEnvironment(next) {
  for (const key of Object.keys(process.env)) delete process.env[key];
  for (const [key, value] of Object.entries(next)) process.env[key] = value;
}

function redactUi(value) {
  if (!value || typeof value !== "object") return value;
  const copy = { ...value };
  for (const key of ["url", "voiceStatus", "transcript", "taskStatus", "resultText", "resultSource", "notice"]) if (typeof copy[key] === "string") copy[key] = redactText(copy[key]);
  if (Array.isArray(copy.timeline)) copy.timeline = copy.timeline.map((item) => redactText(String(item)));
  if (Array.isArray(copy.commands)) copy.commands = summarizeCommands(copy.commands);
  return copy;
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
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/giu, "$1[redacted]")
    .replace(/(sessionToken|csrfToken|authorization|password|secret|api[_-]?key)\s*[:=]\s*[^,;\s]+/giu, "$1=[redacted]")
    .replace(/\r?\n/gu, " ")
    .trim()
    .slice(0, 8_000);
}

function redactUrl(value) {
  try {
    const url = new URL(String(value));
    if (url.searchParams.has("pair")) url.searchParams.set("pair", "[redacted]");
    return url.href;
  } catch { return redactText(value); }
}

function redactPath(value) { return String(value).replace(/[A-Za-z]:\\Users\\[^\\]+/iu, "[user-path]"); }
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function recordPhase(label, details) { evidence.phases.push({ label, at: new Date().toISOString(), ...redactValue(details) }); }
async function saveEvidence() { await writeFile(evidencePath, `${JSON.stringify(redactValue(evidence), null, 2)}\n`, { encoding: "utf8" }); }
async function assertNoSecrets() { const text = await readFile(evidencePath, "utf8"); if (/\bsk-[A-Za-z0-9_-]{12,}\b/iu.test(text) || /[?&]pair=[A-Za-z0-9_-]{24,}/u.test(text) || /Bearer\s+[A-Za-z0-9._~-]{24,}/iu.test(text)) throw new AcceptanceError("脱敏证据中检测到疑似密钥或配对令牌。"); }
async function isFile(file) { try { return (await stat(file)).isFile(); } catch { return false; } }
function boundedTimeout(value, fallback) { const parsed = Number(value ?? fallback); if (!Number.isSafeInteger(parsed) || parsed < 30_000 || parsed > 900_000) fail("超时必须在 30000 到 900000 毫秒之间。"); return parsed; }
function parseArgs(argv) { const result = {}; for (let index = 0; index < argv.length; index += 1) { const item = argv[index]; if (!item.startsWith("--")) fail(`未知参数 ${item}`); const key = item.slice(2); const next = argv[index + 1]; if (next && !next.startsWith("--")) { result[key] = next; index += 1; } else result[key] = true; } return result; }
function delay(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
function closeQuietly(value) { try { value?.close?.(); } catch { /* already closed */ } }
function phoneSessionPage(cdp) {
  return {
    async click({ locator } = {}) {
      if (locator?.kind !== "css" || typeof locator.selector !== "string") return { status: "error", reason: "css locator required" };
      const ok = await evaluate(cdp, `(() => { const node = document.querySelector(${JSON.stringify(locator.selector)}); if (!node || node.disabled) return false; node.click(); return true; })()`);
      return ok ? { status: "performed" } : { status: "error", reason: "element unavailable" };
    },
    async inputText({ locator } = {}, text) {
      if (locator?.kind !== "css" || typeof locator.selector !== "string") return { status: "error", reason: "css locator required" };
      const ok = await evaluate(cdp, `(() => { const node = document.querySelector(${JSON.stringify(locator.selector)}); if (!node || !('value' in node)) return false; node.focus(); node.value = ${JSON.stringify(String(text ?? ""))}; node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      return ok ? { status: "performed" } : { status: "error", reason: "editable element unavailable" };
    },
    async screenshot() {
      const result = await cdp.command("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
      return typeof result.data === "string" ? Buffer.from(result.data, "base64") : Buffer.alloc(0);
    },
  };
}
function fail(message) { throw new AcceptanceError(`live-host-browser-voice: ${message}`); }
