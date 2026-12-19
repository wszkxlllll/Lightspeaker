#!/usr/bin/env node

/**
 * Real local pairing review. The Host, browser profile, and pairing data are
 * all temporary and unconfigured: no model, mailbox, account, or user data is
 * involved. The two surfaces use the real pairing API and real web assets.
 */
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { CdpClient, listDevToolsPages, readDevToolsActivePort } from "../../dist/src/browser/cdp.js";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";
import { createPrivateWorkspace, requestOwnedHostShutdown, spawnOwnedHost } from "../support/lifecycle.mjs";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const workspace = await createPrivateWorkspace("lightspeaker-pairing-review-");
const outputDir = workspace.path("artifacts");
const runtimeDir = workspace.path("pairing-runtime");
const edgePath = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const nodePath = process.execPath;
const hostWrapper = join(projectRoot, "scripts", "run-host.cjs");
const hostEntry = join(projectRoot, "dist", "src", "host", "main.js");

const wait = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

async function reservePortPair() {
  for (;;) {
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise((resolvePromise, reject) => probe.close((error) => error ? reject(error) : resolvePromise()));
    const second = createServer();
    try {
      second.listen(port + 1, "127.0.0.1");
      await once(second, "listening");
      await new Promise((resolvePromise, reject) => second.close((error) => error ? reject(error) : resolvePromise()));
      return port;
    } catch {
      try { second.close(); } catch { /* already closed */ }
    }
  }
}

async function waitForHealth(url, child) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("isolated Host exited before becoming ready");
    const response = await fetch(`${url}/api/health`, { cache: "no-store" }).catch(() => undefined);
    if (response?.ok) return await response.json();
    await wait(100);
  }
  throw new Error("isolated Host did not become ready");
}

async function evaluate(cdp, expression) {
  return cdp.evaluate(expression);
}

async function waitFor(cdp, expression, label, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression).catch(() => false)) return;
    await wait(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function setViewport(cdp, width, height) {
  await cdp.command("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600, screenWidth: width, screenHeight: height });
  await wait(120);
}

async function capture(cdp, path) {
  const result = await cdp.command("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false });
  if (typeof result.data !== "string") throw new Error("missing screenshot data");
  await writeFile(path, Buffer.from(result.data, "base64"));
}

async function findPairingTab(profileRoot, origin) {
  const endpoint = await readDevToolsActivePort(profileRoot);
  if (endpoint === undefined) throw new Error("missing isolated browser DevTools endpoint");
  const pages = await listDevToolsPages(endpoint.port);
  const target = pages.find((item) => item.type === "page" && typeof item.url === "string" && item.url.startsWith(`${origin}/?pair=`));
  if (target === undefined || typeof target.webSocketDebuggerUrl !== "string") return undefined;
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
  await cdp.command("Page.enable");
  await cdp.command("Runtime.enable");
  return cdp;
}

async function clickAndAcceptDialog(page, selector) {
  let resolveOpening;
  const opening = new Promise((resolvePromise) => { resolveOpening = resolvePromise; });
  const unsubscribe = page.options.cdp.onEvent((event) => {
    if (event.method === "Page.javascriptDialogOpening") resolveOpening();
  });
  const click = page.options.cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
  try {
    await Promise.race([opening, wait(3_000).then(() => { throw new Error("revoke confirmation dialog did not open"); })]);
    await page.options.cdp.command("Page.handleJavaScriptDialog", { accept: true });
    await click;
  } finally {
    unsubscribe();
    await click.catch(() => undefined);
  }
}

const screenshots = [];
const checks = [];
let hostProcess;
let browser;
let phoneCdp;
try {
  await mkdir(outputDir, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  const port = await reservePortPair();
  const origin = `http://127.0.0.1:${port}`;
  hostProcess = spawnOwnedHost(nodePath, [hostWrapper, hostEntry, "--host", "127.0.0.1", "--port", String(port), "--data-dir", runtimeDir, "--no-open", "--max-turns", "1"], { cwd: projectRoot });
  const health = await waitForHealth(origin, hostProcess);
  checks.push({ name: "isolated-host-health", passed: health.ok === true && health.capabilities?.phoneHttps === false });

  browser = await ManagedBrowserHost.start({ executablePath: edgePath, url: `${origin}/manage`, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await setViewport(browser.page.options.cdp, 1440, 1000);
  await waitFor(browser.page.options.cdp, "document.readyState === 'complete' && document.querySelector('#newChallengeButton') !== null", "management page");
  await browser.page.click({ locator: { kind: "css", selector: "#newChallengeButton" } });
  await waitFor(browser.page.options.cdp, "Boolean(document.querySelector('#challengeUrl')?.value)", "one-time challenge");
  const pairingUrl = await evaluate(browser.page.options.cdp, "document.querySelector('#challengeUrl')?.value || ''");
  const pairingOrigin = new URL(pairingUrl).origin;
  checks.push({ name: "challenge-is-loopback-and-short-lived", passed: pairingOrigin === origin && await evaluate(browser.page.options.cdp, "document.querySelector('#challengeExpiry')?.textContent.includes('只可使用一次')") });
  checks.push({ name: "loopback-qr-is-hidden", passed: await evaluate(browser.page.options.cdp, "document.querySelector('#challengeQr')?.classList.contains('hidden') === true") });
  const managerLinkPath = join(outputDir, "real-pairing-manager-link.png");
  await capture(browser.page.options.cdp, managerLinkPath);
  screenshots.push(managerLinkPath);

  await browser.page.click({ locator: { kind: "css", selector: "#openPhoneButton" } });
  for (let attempt = 0; attempt < 100 && phoneCdp === undefined; attempt += 1) {
    phoneCdp = await findPairingTab(browser.profileRoot, origin);
    if (phoneCdp === undefined) await wait(100);
  }
  if (phoneCdp === undefined) throw new Error("computer local-experience button did not open a phone tab");
  await setViewport(phoneCdp, 390, 844);
  await waitFor(phoneCdp, "document.readyState === 'complete' && document.querySelector('#pairingProgress') !== null", "phone pairing page");
  await waitFor(browser.page.options.cdp, "document.querySelector('#requestList .request-row') !== null", "pending phone request");
  const phoneWaitingPath = join(outputDir, "real-pairing-phone-waiting.png");
  await capture(phoneCdp, phoneWaitingPath);
  screenshots.push(phoneWaitingPath);
  checks.push({ name: "phone-request-visible-on-management", passed: await evaluate(browser.page.options.cdp, "document.querySelector('#requestList .request-row') !== null") });

  await evaluate(browser.page.options.cdp, "document.querySelector('#requestList .button-primary')?.scrollIntoView({ block: 'center' })");
  await browser.page.click({ locator: { kind: "css", selector: "#requestList .button-primary" } });
  await waitFor(phoneCdp, "document.querySelector('#taskCard')?.classList.contains('hidden') === false", "approved phone task page");
  await waitFor(browser.page.options.cdp, "document.querySelector('#challengeResult')?.classList.contains('hidden') === true && document.querySelector('#deviceList .request-row') !== null", "approved device and consumed challenge");
  const managerApprovedPath = join(outputDir, "real-pairing-manager-approved.png");
  const phoneConnectedPath = join(outputDir, "real-pairing-phone-connected.png");
  await capture(browser.page.options.cdp, managerApprovedPath);
  await capture(phoneCdp, phoneConnectedPath);
  screenshots.push(managerApprovedPath, phoneConnectedPath);
  checks.push({ name: "approved-phone-enters-task-view", passed: await evaluate(phoneCdp, "document.querySelector('#pairingCard')?.classList.contains('hidden') === true && document.querySelector('#taskCard')?.classList.contains('hidden') === false") });
  checks.push({ name: "approved-challenge-is-not-visible", passed: await evaluate(browser.page.options.cdp, "document.querySelector('#challengeResult')?.classList.contains('hidden') === true") });

  await evaluate(browser.page.options.cdp, "document.querySelector('#deviceList .button-danger')?.scrollIntoView({ block: 'center' })");
  await clickAndAcceptDialog(browser.page, "#deviceList .button-danger");
  await waitFor(browser.page.options.cdp, "document.querySelector('#deviceList .request-row') === null", "revoked device list");
  await waitFor(phoneCdp, "document.querySelector('#pairingCard')?.classList.contains('hidden') === false", "revoked phone pairing page");
  const managerRevokedPath = join(outputDir, "real-pairing-manager-revoked.png");
  const phoneRevokedPath = join(outputDir, "real-pairing-phone-revoked.png");
  await capture(browser.page.options.cdp, managerRevokedPath);
  await capture(phoneCdp, phoneRevokedPath);
  screenshots.push(managerRevokedPath, phoneRevokedPath);
  checks.push({ name: "revocation-removes-device-and-returns-phone-to-pairing", passed: await evaluate(phoneCdp, "document.querySelector('#pairingCard')?.classList.contains('hidden') === false && document.querySelector('#taskCard')?.classList.contains('hidden') === true") });

  const summaryPath = join(outputDir, "real-pairing-summary.json");
  await writeFile(summaryPath, JSON.stringify({ screenshots, checks, allPassed: checks.every((check) => check.passed) }, null, 2), "utf8");
  console.log(JSON.stringify({ screenshots, checks, allPassed: checks.every((check) => check.passed), summary: summaryPath }, null, 2));
} finally {
  let cleanupError;
  try {
    await browser?.close();
  } catch (error) {
    cleanupError = error instanceof Error ? error : new Error(String(error));
    process.exitCode = 1;
    console.error(`pairing-review: browser session cleanup failed: ${cleanupError.message}`);
  }
  phoneCdp?.close();
  let shutdownError;
  if (hostProcess !== undefined && hostProcess.exitCode === null) {
    try {
      await requestOwnedHostShutdown(hostProcess);
    } catch (error) {
      shutdownError = error instanceof Error ? error : new Error(String(error));
      console.error(`pairing-review: graceful Host IPC shutdown failed: ${shutdownError.message}`);
      process.exitCode = 1;
    }
  }
  if (cleanupError === undefined && shutdownError === undefined) await workspace.cleanup();
  else console.error(`pairing-review: retaining owned workspace for manual recovery: ${workspace.root}`);
}
