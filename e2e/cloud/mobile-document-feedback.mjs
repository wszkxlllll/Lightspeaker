#!/usr/bin/env node

/**
 * Headless phone-page feedback regression for the cloud-document handoff.
 * This is a local HTTP fixture: it does not call a model, E2B, or a real API.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const staticFiles = new Map([
  ["/", "index.html"], ["/index.html", "index.html"], ["/styles.css", "styles.css"],
  ["/app.js", "app.js"], ["/cloud-delivery.js", "cloud-delivery.js"],
  ["/mobile-feedback.js", "mobile-feedback.js"], ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"],
  ["/voice-confirmation.js", "voice-confirmation.js"], ["/mobile-recap.js", "mobile-recap.js"],
  ["/result-handoff.js", "result-handoff.js"], ["/saved-methods.js", "saved-methods.js"],
]);
const commands = [];
let started = false;
let scenario = "success";
let infoCalls = 0;

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

function snapshot() {
  if (scenario === "cancelled") {
    return {
      taskId: "task-cloud-feedback",
      status: "cancelled",
      connection: "connected",
      revision: 0,
      controlGeneration: 0,
      eventSequence: 1,
      scope: { mode: "draft", maxEffect: "draft", allowCommit: false, explicit: true },
    };
  }
  if (scenario === "download-failure") {
    return {
      taskId: "task-cloud-feedback",
      status: "error",
      connection: "connected",
      revision: 0,
      controlGeneration: 0,
      eventSequence: 1,
      scope: { mode: "draft", maxEffect: "draft", allowCommit: false, explicit: true },
      result: { outcome: "failed", text: "云端文档未完成核验，暂不可下载。", verified: false, cloudDocument: true, delivery: "cloud-document-unavailable" },
    };
  }
  return {
    taskId: "task-cloud-feedback",
    status: "completed",
    connection: "connected",
    revision: 0,
    controlGeneration: 0,
    eventSequence: 1,
    scope: { mode: "draft", maxEffect: "draft", allowCommit: false, explicit: true },
    result: { outcome: "succeeded", text: "云端文档已导出并核验，可在手机端下载。", verified: true, cloudDocument: true, delivery: "cloud-document-ready" },
  };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") {
    return json(response, 200, {
      pairingRequired: false,
      connected: true,
      voice: { available: false },
      scope: { maxEffect: "draft", allowCommit: false },
      startBackends: ["auto", "e2b"],
      cloudDocument: { available: true, materials: true },
      session: { sessionToken: "feedback-session", csrfToken: "feedback-csrf", sessionId: "feedback-session-id", deviceId: "feedback-device" },
    });
  }
  if (url.pathname === "/api/phone/state") {
    if (!started) return json(response, 404, { error: { code: "TASK_NOT_FOUND", message: "没有任务" } });
    return json(response, 200, { snapshot: snapshot(), events: [] });
  }
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    started = true;
    return json(response, 200, { receipt: { commandId: command.commandId, status: "accepted", message: "synthetic" }, snapshot: snapshot(), events: [] });
  }
  if (url.pathname === "/api/phone/tasks/task-cloud-feedback/document/info") {
    infoCalls += 1;
    if (scenario === "late-ready" && infoCalls <= 2) return json(response, 404, { error: { code: "CLOUD_DOCUMENT_NOT_READY", message: "文档仍在收取" } });
    if (scenario === "download-failure") return json(response, 404, { error: { code: "CLOUD_DOCUMENT_NOT_READY", message: "暂时没有可取回的文档" } });
    return json(response, 200, { documentId: "feedback-doc-1", filename: "云端草稿.docx", size: 13, mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", expiresAt: Date.now() + 30 * 60_000 });
  }
  const file = staticFiles.get(url.pathname);
  if (!file) return response.writeHead(404).end();
  const body = await readFile(join(projectRoot, "web", file));
  const extension = extname(file);
  const contentType = extension === ".css" ? "text/css; charset=utf-8" : extension === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
});

await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  const results = {};
  for (const mode of ["app", "screen-reader", "silent"]) {
    started = false;
    commands.length = 0;
    browser = await ManagedBrowserHost.start({ url: origin, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
    await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      sessionStorage.setItem("lightspeaker.phone.session.v1:loopback", JSON.stringify({ sessionToken: "feedback-session", csrfToken: "feedback-csrf", sessionId: "feedback-session-id", deviceId: "feedback-device" }));
      sessionStorage.setItem("lightspeaker.phone.feedback-mode.v1:loopback", ${JSON.stringify(mode)});
      window.confirm = () => true;
      class FakeUtterance { constructor(text) { this.text = text; this.lang = ''; this.rate = 1; } }
      const spoken = [];
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true });
      Object.defineProperty(window, 'speechSynthesis', { value: { speak(utterance) { spoken.push(String(utterance.text || '')); queueMicrotask(() => { utterance.onstart?.(); queueMicrotask(() => utterance.onend?.()); }); }, cancel() {}, getVoices() { return []; } }, configurable: true });
      window.__cloudFeedbackUtterances = spoken;
    })()` });
    await browser.page.options.cdp.command("Page.reload", { ignoreCache: true });
    await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
    await waitFor(browser.page.options.cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", `${mode} task page`);
    await evaluate(browser.page.options.cdp, "document.querySelector('.task-settings').open = true; document.querySelector('#startBackend').value = 'e2b'; document.querySelector('#startBackend').dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#taskScope').value = 'draft'; document.querySelector('#taskScope').dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#cloudDocument').checked = true; document.querySelector('#cloudDocument').dispatchEvent(new Event('change', { bubbles: true }));");
    await evaluate(browser.page.options.cdp, "document.querySelector('#taskInput').value = '整理一份简短的会议草稿'; document.querySelector('#taskForm').requestSubmit();");
    await waitFor(browser.page.options.cdp, "document.querySelector('#cloudDelivery') && !document.querySelector('#cloudDelivery').classList.contains('hidden') && (document.querySelector('#cloudDelivery')?.innerText || '').includes('文档已收取')", `${mode} cloud document ready`);
    await sleep(300);
    const observed = await evaluate(browser.page.options.cdp, "({ mode: document.querySelector('#feedbackMode')?.value || '', cloud: document.querySelector('#cloudDelivery')?.innerText || '', live: document.querySelector('#feedbackLiveRegion')?.textContent || '', urgent: document.querySelector('#feedbackUrgentRegion')?.textContent || '', ariaLive: document.querySelector('#feedbackLiveRegion')?.getAttribute('aria-live') || '', spoken: window.__cloudFeedbackUtterances || [] })");
    const spoken = observed.spoken.filter((text) => text);
    const documentPhrase = "Word 文档已准备好，可以在结果页下载。";
    const phraseCount = spoken.filter((text) => text === documentPhrase).length;
    console.log(`FEEDBACK_${mode} ${JSON.stringify({ spoken, live: observed.live, cloud: observed.cloud, ariaLive: observed.ariaLive })}`);
    if (mode === "app") {
      assert.equal(phraseCount, 1, "app speech announces the ready document exactly once");
      assert.deepEqual(spoken, [documentPhrase], "app speech uses one authoritative ready-document sentence");
      assert.ok(spoken.every((text) => !/保存成功|documentId|feedback-doc|api\/phone|\.docx/u.test(text)), "app speech excludes internal receipts and file paths");
    } else if (mode === "screen-reader") {
      assert.equal(observed.ariaLive, "polite");
      assert.equal(observed.urgent, documentPhrase, "screen reader receives only the ready-document short sentence last");
      assert.equal(phraseCount, 0, "screen-reader mode does not use app speech");
    } else {
      assert.equal(observed.ariaLive, "off");
      assert.equal(phraseCount, 0, "silent mode does not use app speech");
      assert.match(observed.cloud, /文档已收取/u, "silent mode still shows the ready state");
    }
    if (mode === "app") {
      await sleep(1_200);
      const repeated = await evaluate(browser.page.options.cdp, "(window.__cloudFeedbackUtterances || []).filter((text) => text === 'Word 文档已准备好，可以在结果页下载。').length");
      assert.equal(repeated, 1, "repeated terminal snapshots and metadata probes do not repeat ready speech");
    }
    results[mode] = { spoken, live: observed.live, urgent: observed.urgent, cloud: observed.cloud };
    await browser.close();
    browser = undefined;
  }
  for (const failureScenario of ["cancelled", "download-failure", "late-ready"]) {
    scenario = failureScenario;
    started = false;
    infoCalls = 0;
    commands.length = 0;
    browser = await ManagedBrowserHost.start({ url: origin, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
    await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      sessionStorage.setItem("lightspeaker.phone.session.v1:loopback", JSON.stringify({ sessionToken: "feedback-session", csrfToken: "feedback-csrf", sessionId: "feedback-session-id", deviceId: "feedback-device" }));
      sessionStorage.setItem("lightspeaker.phone.feedback-mode.v1:loopback", "app");
      window.confirm = () => true;
      class FakeUtterance { constructor(text) { this.text = text; this.lang = ''; this.rate = 1; } }
      const spoken = [];
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: FakeUtterance, configurable: true });
      Object.defineProperty(window, 'speechSynthesis', { value: { speak(utterance) { spoken.push(String(utterance.text || '')); queueMicrotask(() => { utterance.onstart?.(); queueMicrotask(() => utterance.onend?.()); }); }, cancel() {}, getVoices() { return []; } }, configurable: true });
      window.__cloudFeedbackUtterances = spoken;
    })()` });
    await browser.page.options.cdp.command("Page.reload", { ignoreCache: true });
    await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
    await waitFor(browser.page.options.cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", `${failureScenario} task page`);
    await evaluate(browser.page.options.cdp, "document.querySelector('.task-settings').open = true; document.querySelector('#startBackend').value = 'e2b'; document.querySelector('#startBackend').dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#taskScope').value = 'draft'; document.querySelector('#taskScope').dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#cloudDocument').checked = true; document.querySelector('#cloudDocument').dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#taskInput').value = '整理一份简短的会议草稿'; document.querySelector('#taskForm').requestSubmit();");
    if (failureScenario === "cancelled") {
      await waitFor(browser.page.options.cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('任务已取消')", "cancelled status");
    } else if (failureScenario === "late-ready") {
      await waitFor(browser.page.options.cdp, "document.querySelector('#cloudDelivery') && (document.querySelector('#cloudDelivery')?.innerText || '').includes('文档已收取')", "late document ready");
      await sleep(300);
      const lateSpeech = await evaluate(browser.page.options.cdp, "(window.__cloudFeedbackUtterances || []).filter((text) => text === 'Word 文档已准备好，可以在结果页下载。').length");
      assert.equal(lateSpeech, 1, "late artifact readiness still announces exactly once");
    } else {
      await waitFor(browser.page.options.cdp, "(document.querySelector('#taskStatus')?.textContent || '').includes('云端文档未完成核验')", "download failure status");
      assert.equal(await evaluate(browser.page.options.cdp, "Boolean(document.querySelector('.cloud-download-button'))"), false, "failed download does not expose a download button");
    }
    await sleep(300);
    const failureObserved = await evaluate(browser.page.options.cdp, "({ spoken: (window.__cloudFeedbackUtterances || []).filter((text) => text), status: document.querySelector('#taskStatus')?.textContent || '', cloud: document.querySelector('#cloudDelivery')?.innerText || '' })");
    if (failureScenario === "late-ready") {
      assert.equal(failureObserved.spoken.filter((text) => text === "Word 文档已准备好，可以在结果页下载。").length, 1, "late-ready announces document ready once");
    } else {
      assert.equal(failureObserved.spoken.filter((text) => text === "Word 文档已准备好，可以在结果页下载。").length, 0, `${failureScenario} does not announce document ready`);
    }
    results[failureScenario] = failureObserved;
    await browser.close();
    browser = undefined;
  }
  scenario = "success";
  console.log(JSON.stringify({ ok: true, viewport: { width: 390, height: 844 }, checks: ["app-ready-once", "screen-reader-ready-region", "silent-no-speech", "result-and-document-copy", "repeated-terminal-snapshot-no-duplicate", "cancelled-no-ready-announcement", "download-failure-no-ready-announcement", "late-ready-reprobe", "failure/internal-receipt-exclusion"], results }));
} finally {
  await browser?.close();
  server.close();
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(client, expression, label) {
  const deadline = Date.now() + 10_000;
  let last;
  while (Date.now() < deadline) {
    last = await evaluate(client, expression);
    if (last) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

function sleep(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)); }
