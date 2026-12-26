#!/usr/bin/env node

/**
 * Isolated mobile UI regression for the explicit E2B route and DOCX handoff.
 * The server below is a local protocol fixture only: it never starts an E2B
 * sandbox, calls a model, or opens a real application.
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
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/styles.css", "styles.css"],
  ["/app.js", "app.js"],
  ["/cloud-delivery.js", "cloud-delivery.js"],
  ["/mobile-feedback.js", "mobile-feedback.js"],
  ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"],
  ["/voice-confirmation.js", "voice-confirmation.js"],
  ["/mobile-recap.js", "mobile-recap.js"],
  ["/result-handoff.js", "result-handoff.js"],
  ["/saved-methods.js", "saved-methods.js"],
]);

const commands = [];
let paired = false;
let cloudTask = false;
let deliveryOnlyProjection = false;
let documentInfoRequests = 0;
const documentInfoPaths = [];
let documentDownloadRequests = 0;
const cloudBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x63, 0x6c, 0x6f, 0x75, 0x64, 0x2d, 0x64, 0x6f, 0x63]);

function cloudSnapshot() {
  return {
    taskId: "task-cloud",
    status: "completed",
    connection: "connected",
    revision: 0,
    controlGeneration: 0,
    eventSequence: 1,
    scope: { mode: "draft", maxEffect: "draft", allowCommit: false, explicit: true },
    ...(deliveryOnlyProjection ? {} : { cloudDocument: true }),
    result: {
      outcome: "succeeded",
      text: "云端文档已导出并核验，可在手机端下载。",
      verified: true,
      ...(deliveryOnlyProjection ? {} : { cloudDocument: true }),
      delivery: "cloud-document-ready",
    },
  };
}

function localSnapshot() {
  return {
    taskId: "task-local",
    status: "completed",
    connection: "connected",
    revision: 0,
    controlGeneration: 0,
    eventSequence: 1,
    scope: { mode: "read", maxEffect: "draft", allowCommit: false, explicit: true },
    result: { outcome: "succeeded", text: "本机查询已完成。", verified: true },
  };
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") {
    return json(response, 200, {
      pairingRequired: !paired,
      connected: paired,
      session: paired ? { sessionToken: "synthetic-session", csrfToken: "synthetic-csrf", sessionId: "synthetic-session-id", deviceId: "synthetic-device" } : undefined,
      voice: { available: false },
      scope: { maxEffect: "draft", allowCommit: false },
      startBackends: ["auto", "edge", "cua", "e2b"],
      cloudDocument: { available: true, materials: true },
    });
  }
  if (url.pathname === "/api/pairing/request" && request.method === "POST") {
    paired = true;
    return json(response, 202, { requestId: "pair-request", expiresAt: Date.now() + 60_000 });
  }
  if (url.pathname === "/api/pairing/requests/pair-request") {
    return json(response, 200, { status: "approved", session: { sessionToken: "synthetic-session", csrfToken: "synthetic-csrf", sessionId: "synthetic-session-id", deviceId: "synthetic-device" } });
  }
  if (url.pathname === "/api/phone/state") {
    if (!cloudTask && !commands.some((command) => command.kind === "text")) return json(response, 404, { error: { code: "TASK_NOT_FOUND", message: "没有任务" } });
    return json(response, 200, { snapshot: cloudTask ? cloudSnapshot() : localSnapshot(), events: [] });
  }
  if (url.pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    if (command.kind === "text" || command.kind === "speech_final") {
      cloudTask = command.cloudDocument === true;
      return json(response, 200, {
        receipt: { commandId: command.commandId, status: "accepted", message: "synthetic" },
        snapshot: cloudTask ? cloudSnapshot() : localSnapshot(),
        events: [],
      });
    }
    return json(response, 200, { receipt: { commandId: command.commandId, status: "accepted", message: "synthetic" }, snapshot: cloudTask ? cloudSnapshot() : localSnapshot(), events: [] });
  }
  if (url.pathname.endsWith("/document/info")) {
    documentInfoRequests += 1;
    documentInfoPaths.push(url.pathname);
  }
  if (url.pathname === "/api/phone/tasks/task-cloud/document/info") {
    return json(response, 200, { documentId: "doc-1", filename: "云端草稿.docx", size: cloudBytes.byteLength, mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", expiresAt: Date.now() + 30 * 60_000 });
  }
  if (url.pathname === "/api/phone/tasks/task-cloud/document") {
    documentDownloadRequests += 1;
    response.writeHead(200, {
      "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "content-length": String(cloudBytes.byteLength),
      "content-disposition": "attachment; filename=cloud.docx",
      "cache-control": "no-store, private",
    });
    response.end(cloudBytes);
    return;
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
  browser = await ManagedBrowserHost.start({ url: `${origin}/?pair=pair-token`, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    sessionStorage.setItem("lightspeaker.phone.feedback-mode.v1", "silent");
    window.confirm = () => true;
  })()` });
  await browser.page.options.cdp.command("Page.reload", { ignoreCache: true });
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(browser.page.options.cdp, "document.querySelector('#taskCard') && !document.querySelector('#taskCard').classList.contains('hidden')", "paired task page");

  await evaluate(browser.page.options.cdp, "document.querySelector('.task-settings').open = true; document.querySelector('#startBackend').value = 'e2b'; document.querySelector('#startBackend').dispatchEvent(new Event('change', { bubbles: true }));");
  await waitFor(browser.page.options.cdp, "!document.querySelector('#cloudTaskOptions').classList.contains('hidden')", "cloud choices");
  const cloudChoice = await evaluate(browser.page.options.cdp, "({ cloudLabel: document.querySelector('#startBackend option[value=e2b]')?.textContent || '', cloudText: document.querySelector('#cloudTaskOptions')?.innerText || '', docDisabled: document.querySelector('#cloudDocument')?.disabled })");
  assert.match(cloudChoice.cloudLabel, /云电脑/u);
  assert.match(cloudChoice.cloudText, /隔离云桌面|云端|用量/u);
  assert.equal(cloudChoice.docDisabled, false);

  await evaluate(browser.page.options.cdp, "document.querySelector('#taskScope').value = 'draft'; document.querySelector('#taskScope').dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#cloudDocument').checked = true; document.querySelector('#cloudDocument').dispatchEvent(new Event('change', { bubbles: true }));");
  await waitFor(browser.page.options.cdp, "!document.querySelector('#cloudMaterialField').classList.contains('hidden')", "cloud material choice");
  await evaluate(browser.page.options.cdp, `(() => { const input = document.querySelector('#cloudMaterial'); const file = new File(['会议日期：周六'], 'reference.txt', { type: 'text/plain' }); const transfer = new DataTransfer(); transfer.items.add(file); input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(browser.page.options.cdp, "(document.querySelector('#cloudMaterialStatus')?.textContent || '').includes('reference.txt')", "reference material status");
  await evaluate(browser.page.options.cdp, "document.querySelector('#taskInput').value = '整理一份简短的会议草稿'; document.querySelector('#taskForm').requestSubmit();");
  await waitFor(() => commands.find((command) => command.kind === "text"), Boolean, 8_000, "cloud command");
  const cloudCommand = commands.find((command) => command.kind === "text");
  assert.equal(cloudCommand.startBackend, "e2b");
  assert.equal(cloudCommand.cloudDocument, true);
  assert.equal(cloudCommand.text, "整理一份简短的会议草稿");
  assert.equal(cloudCommand.referenceMaterial?.filename, "reference.txt");
  assert.equal(cloudCommand.referenceMaterial?.mimeType, "text/plain; charset=utf-8");
  assert.equal(cloudCommand.referenceMaterial?.text, "会议日期：周六");
  await waitFor(browser.page.options.cdp, "!document.querySelector('#cloudDelivery').classList.contains('hidden') && document.querySelector('#cloudDelivery').innerText.includes('云端草稿.docx')", "cloud document metadata");
  await waitFor(browser.page.options.cdp, "Boolean(document.querySelector('a.cloud-download-button[download]'))", "direct document link");
  const documentBefore = await evaluate(browser.page.options.cdp, "({ text: document.querySelector('#cloudDelivery')?.innerText || '', hasDownload: Boolean(document.querySelector('.cloud-download-button')) })");
  assert.match(documentBefore.text, /\d+ B|KB/u);
  assert.match(documentBefore.text, /可下载至/u);
  assert.equal(documentBefore.hasDownload, true);
  const download = await evaluate(browser.page.options.cdp, "(() => { const a = document.querySelector('.cloud-download-button'); return { filename: a.download, target: a.target, scheme: a.protocol }; })()");
  assert.deepEqual(download, { filename: "云端草稿.docx", target: "", scheme: "blob:" });
  await evaluate(browser.page.options.cdp, "document.querySelector('.cloud-download-button').click()");
  await waitFor(browser.page.options.cdp, "document.querySelector('.cloud-download-link') && /已准备下载文档|已读取|可以保存到手机/u.test(document.querySelector('#cloudDelivery')?.innerText || '')", "download handoff");
  assert.equal(documentDownloadRequests, 1);

  const switched = await evaluate(browser.page.options.cdp, `(async () => {
    const { createCloudDelivery } = await import("/cloud-delivery.js");
    const root = document.createElement("div");
    let release;
    const oldInfo = new Promise(resolve => { release = resolve; });
    const fetched = [];
    const meta = name => ({ filename: name + ".docx", size: 1, available: true });
    const panel = createCloudDelivery({
      root, requestInfo: id => id === "first" ? oldInfo : meta(id),
      download: async id => { fetched.push(id); return { blob: new Blob(["x"]) }; },
    });
    const render = taskId => panel.render({ taskId, status: "completed" }, { isCloudDocumentTask: true });
    const first = render("first");
    await render("second");
    release(meta("first"));
    await first;
    const file = root.querySelector("a[download]")?.download;
    panel.clear();
    return { fetched, file };
  })()`);
  assert.deepEqual(switched, { fetched: ["second"], file: "second.docx" });

  deliveryOnlyProjection = true;
  await browser.page.options.cdp.command("Page.reload", { ignoreCache: true });
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(browser.page.options.cdp, "document.querySelector('#cloudDelivery') && !document.querySelector('#cloudDelivery').classList.contains('hidden') && document.querySelector('#cloudDelivery').innerText.includes('云端草稿.docx')", "cloud document recovery after refresh");
  assert.equal(documentInfoRequests, 2);
  assert.deepEqual(documentInfoPaths, ["/api/phone/tasks/task-cloud/document/info", "/api/phone/tasks/task-cloud/document/info"], "refresh uses the canonical cloud task id from delivery marker");

  await evaluate(browser.page.options.cdp, "document.querySelector('#nextTaskButton').click()");
  await sleep(300);
  await waitFor(browser.page.options.cdp, "sessionStorage.getItem('lightspeaker.phone.task.v1:loopback') === 'default'", "fresh task reset");
  const reset = await evaluate(browser.page.options.cdp, "({ backend: document.querySelector('#startBackend')?.value, cloudVisible: !document.querySelector('#cloudTaskOptions')?.classList.contains('hidden'), checked: document.querySelector('#cloudDocument')?.checked })");
  assert.equal(reset.backend, "auto");
  assert.equal(reset.cloudVisible, false);
  assert.equal(reset.checked, false);
  await evaluate(browser.page.options.cdp, "document.querySelector('#taskInput').value = '只查看本机内容'; document.querySelector('#taskForm').requestSubmit();");
  await waitFor(() => commands.some((command) => command.kind === "text" && command.text === "只查看本机内容"), Boolean, 8_000, "local command");
  const localCommand = commands.filter((command) => command.kind === "text").at(-1);
  assert.equal(localCommand.startBackend, "auto");
  assert.equal(localCommand.cloudDocument, undefined);
  assert.equal(documentInfoRequests, 2);
  assert.deepEqual(documentInfoPaths, ["/api/phone/tasks/task-cloud/document/info", "/api/phone/tasks/task-cloud/document/info"], "ordinary local task does not probe cloud document info");
  console.log(JSON.stringify({ ok: true, viewport: { width: 390, height: 844 }, checks: ["pairing", "e2b-explicit-choice", "draft-scope-required", "reference-material-transport", "canonical-cloud-document-id", "docx-metadata", "authenticated-byte-download", "new-task-reset", "local-route-preserved", "local-route-no-cloud-probe"], cloudCommand: { startBackend: cloudCommand.startBackend, cloudDocument: cloudCommand.cloudDocument, material: cloudCommand.referenceMaterial?.filename }, localCommand: { startBackend: localCommand.startBackend } }));
} finally {
  await browser?.close();
  server.close();
}

async function evaluate(client, expression) {
  const result = await client.command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return result?.result?.value;
}

async function waitFor(clientOrRead, expressionOrPredicate, labelOrTimeout, maybeLabel) {
  if (typeof clientOrRead === "function") {
    const read = clientOrRead;
    const predicate = expressionOrPredicate;
    const timeout = labelOrTimeout;
    const label = maybeLabel;
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await read();
      if (predicate(value)) return value;
      await sleep(100);
    }
    throw new Error(`timed out waiting for ${label}`);
  }
  const client = clientOrRead;
  const expression = expressionOrPredicate;
  const label = labelOrTimeout;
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
