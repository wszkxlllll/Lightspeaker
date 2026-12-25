#!/usr/bin/env node

/**
 * Browser regression for the public result source projection.  The synthetic
 * Host deliberately includes a query and fragment; the phone must expose only
 * the public origin/path in visible text, link target and screen-reader output.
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
  ["/app.js", "app.js"], ["/mobile-feedback.js", "mobile-feedback.js"], ["/mobile-feedback-presenter.js", "mobile-feedback-presenter.js"], ["/voice-confirmation.js", "voice-confirmation.js"],
]);
const publicSource = "https://example.test/museum/opening";
const sourceWithPrivateQuery = `${publicSource}?privateSearch=should-not-show#opaque-fragment`;
const snapshot = {
  taskId: "task-result-source",
  status: "completed",
  connection: "connected",
  revision: 1,
  controlGeneration: 0,
  result: { outcome: "succeeded", text: "周一 10:00 开放。", checkedAt: Date.now(), verified: true, sourceUrl: sourceWithPrivateQuery },
  eventSequence: 0,
};

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/phone/bootstrap") return json(response, 200, { pairingRequired: false, voice: { available: false }, scope: { maxEffect: "commit", allowCommit: true } });
  if (url.pathname === "/api/phone/state") return json(response, 200, { snapshot, events: [] });
  const file = staticFiles.get(url.pathname);
  if (!file) return response.writeHead(404).end();
  const body = await readFile(join(projectRoot, "web", file));
  const extension = extname(file);
  const contentType = extension === ".css" ? "text/css; charset=utf-8" : extension === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
  response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  response.end(body);
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;

try {
  browser = await ManagedBrowserHost.start({ url: "about:blank", approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await browser.page.options.cdp.command("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    sessionStorage.setItem("lightspeaker.phone.session.v1", JSON.stringify({ sessionToken: "synthetic-session", csrfToken: "synthetic-csrf" }));
    sessionStorage.setItem("lightspeaker.phone.feedback-mode.v1", "screen-reader");
  })()` });
  await browser.page.navigate(`${origin}/`);
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenWidth: 390, screenHeight: 844 });
  await waitFor(browser.page.options.cdp, "document.querySelector('#resultCard') && !document.querySelector('#resultCard').classList.contains('hidden')", "result card");
  const result = await evaluate(browser.page.options.cdp, "({ text: document.querySelector('#resultText')?.textContent || '', sourceText: document.querySelector('#resultSource')?.textContent || '', href: document.querySelector('#resultSourceLink')?.getAttribute('href') || '', live: document.querySelector('#feedbackLiveRegion')?.textContent || '', urgent: document.querySelector('#feedbackUrgentRegion')?.textContent || '' })");
  assert.match(result.text, /周一 10:00/u);
  assert.equal(result.href, publicSource);
  assert.equal(result.sourceText.includes("privateSearch"), false);
  assert.equal(result.sourceText.includes("opaque-fragment"), false);
  assert.equal(`${result.live} ${result.urgent}`.includes(publicSource), true, "screen-reader result announcement must include the source");
  assert.equal(`${result.live} ${result.urgent}`.includes("privateSearch"), false);
  assert.equal(`${result.live} ${result.urgent}`.includes("opaque-fragment"), false);
  console.log(JSON.stringify({ ok: true, checks: ["public-source-visible", "query-stripped", "fragment-stripped", "screen-reader-source"], result }));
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
  while (Date.now() < deadline) {
    if (await evaluate(client, expression)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}
