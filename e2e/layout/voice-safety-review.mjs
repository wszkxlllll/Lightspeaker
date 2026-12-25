#!/usr/bin/env node

/**
 * Browser-only voice safety review with a synthetic recognition adapter.
 * It verifies that an approval cannot be submitted without a preceding
 * accepted speech onset, and that incomplete speech evidence is visible.
 */
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const outputDir = "E:/Lightspeaker-Acceptance-20261219/ux";
const staticFiles = new Map([["/", "index.html"], ["/index.html", "index.html"], ["/styles.css", "styles.css"], ["/app.js", "app.js"], ["/mobile-feedback.js", "mobile-feedback.js"], ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"], ["/voice-confirmation.js", "voice-confirmation.js"]]);
const commands = [];

const snapshot = {
  taskId: "default",
  status: "waiting_user",
  connection: "connected",
  revision: 0,
  controlGeneration: 0,
  approval: {
    approvalId: "synthetic-approval",
    title: "准备发送通知",
    consequence: "确认后会提交隔离邮箱通知。",
    fields: [{ label: "收件人", value: "公开测试联系人" }],
    speechComplete: false,
    buttonAvailable: true,
    voiceAvailable: false,
  },
  playback: { playbackId: "synthetic-playback", state: "stopped", text: "确认内容" },
};

const json = (response, status, value) => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (pathname === "/api/phone/bootstrap") return json(response, 200, { pairingRequired: false, voice: { available: false } });
  if (pathname === "/api/phone/state") return json(response, 200, { snapshot, events: [] });
  if (pathname === "/api/phone/commands" && request.method === "POST") {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const command = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    commands.push(command);
    return json(response, 200, { receipt: { commandId: command.commandId, status: "accepted", message: "synthetic" }, snapshot });
  }
  if (pathname === "/api/phone/playback" && request.method === "POST") return json(response, 200, { applied: true, snapshot });
  if (pathname.startsWith("/api/")) return json(response, 404, { error: { code: "NOT_FOUND", message: "synthetic endpoint" } });
  const file = staticFiles.get(pathname);
  if (file === undefined) return response.writeHead(404).end();
  const body = await readFile(join(projectRoot, "web", file));
  const contentType = extname(file) === ".css" ? "text/css; charset=utf-8" : extname(file) === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
await mkdir(outputDir, { recursive: true });

const wait = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
const evaluate = (cdp, expression) => cdp.evaluate(expression);
const waitFor = async (cdp, expression, label) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await evaluate(cdp, expression).catch(() => false)) return;
    await wait(100);
  }
  throw new Error(`timed out waiting for ${label}`);
};

let browser;
try {
  browser = await ManagedBrowserHost.start({ url: "about:blank", approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    sessionStorage.setItem("lightspeaker.phone.session.v1", JSON.stringify({ sessionToken: "synthetic-session", csrfToken: "synthetic-csrf" }));
    window.confirm = () => true;
    class MockRecognition {
      constructor() { window.__mockRecognition = this; }
      start() { this.onstart?.(); }
      stop() { this.onend?.(); }
      abort() { this.onend?.(); }
    }
    window.SpeechRecognition = MockRecognition;
    window.webkitSpeechRecognition = MockRecognition;
  })()` });
  await browser.page.navigate(`${origin}/`);
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(browser.page.options.cdp, "document.querySelector('#approvalCard')?.classList.contains('hidden') === false", "incomplete approval card");
  const incompleteVisible = await evaluate(browser.page.options.cdp, "document.querySelector('#approvalCard')?.dataset.speechComplete === 'false' && document.querySelector('#playbackText')?.textContent.includes('确认内容还没完整读出来')");
  await evaluate(browser.page.options.cdp, "document.querySelector('#approvalCard')?.scrollIntoView({ block: 'start' })");
  const beforePath = join(outputDir, "voice-incomplete-approval.png");
  const beforeImage = await browser.page.screenshot();
  await writeFile(beforePath, beforeImage);

  await evaluate(browser.page.options.cdp, "document.querySelector('#micButton')?.scrollIntoView({ block: 'center' })");
  await browser.page.click({ locator: { kind: "css", selector: "#micButton" } });
  await waitFor(browser.page.options.cdp, "window.__mockRecognition !== undefined", "mock recognition start");
  await evaluate(browser.page.options.cdp, "window.__mockRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: '\u540c\u610f' }, isFinal: true }] })");
  await wait(250);
  const noApprovalCommand = !commands.some((command) => command.kind === "speech_final" || command.kind === "approve");
  const noOnsetMessage = await evaluate(browser.page.options.cdp, "document.querySelector('#voiceStatus')?.textContent.includes('\u672a提交批准') || document.querySelector('#globalNotice')?.textContent.includes('\u672a提交批准')");
  const afterPath = join(outputDir, "voice-no-onset-no-approval.png");
  const afterImage = await browser.page.screenshot();
  await writeFile(afterPath, afterImage);
  const result = {
    screenshots: ["E:/Lightspeaker-Acceptance-20261219/ux/voice-incomplete-approval.png", "E:/Lightspeaker-Acceptance-20261219/ux/voice-no-onset-no-approval.png"],
    checks: [
      { name: "incomplete-speech-evidence-is-visible", passed: incompleteVisible },
      { name: "no-onset-does-not-submit-approval", passed: noApprovalCommand },
      { name: "no-onset-explains-approval-was-not-submitted", passed: noOnsetMessage },
    ],
  };
  result.allPassed = result.checks.every((check) => check.passed);
  await writeFile(join(outputDir, "voice-safety-summary.json"), JSON.stringify(result, null, 2), "utf8");
  console.log(JSON.stringify({ ...result, summary: "E:/Lightspeaker-Acceptance-20261219/ux/voice-safety-summary.json" }, null, 2));
} finally {
  await browser?.close();
  server.close();
}
