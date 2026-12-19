#!/usr/bin/env node

/**
 * Independent Browser backend acceptance. It uses a local test page only and
 * never touches a user's existing Edge profile or desktop input devices.
 * Build first, then run: node e2e/browser-isolated.mjs [--visible]
 */
import { createServer } from "node:http";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { ManagedBrowserHost } from "../dist/src/browser/index.js";

const visible = process.argv.includes("--visible");
let receipt;
const page = `<!doctype html><meta charset="utf-8"><style>#cover{position:fixed;inset:0;background:rgba(0,0,0,.01)}</style>
<form id="form"><label>Recipient<input id="recipient" name="recipient" value="alpha"></label><input id="csrfMarker" name="csrf" type="hidden" value="SYNTH_HIDDEN_TOKEN_9"><input id="apiMarker" name="apiKey" data-sensitive value="SYNTH_CUSTOM_SECRET_9"><button id="send" type="submit">Send</button></form>
<p id="sensitiveText">Bearer SYNTH_BEARER_9 token=SYNTH_TEXT_TOKEN_9</p><a id="scripted" href="/read?token=SYNTH_LINK_TOKEN_9" onclick="return app.command('list', 'SYNTH_SCRIPT_TOKEN_9')">Read</a>
<div id="cover" hidden></div><script>
  form.addEventListener("submit", event => { event.preventDefault(); fetch("/receipt", { method: "POST", body: JSON.stringify({ value: recipient.value, trusted: event.isTrusted }) }); });
</script>`;

const server = createServer((request, response) => {
  if (request.url === "/receipt" && request.method === "POST") {
    const chunks = [];
    request.on("data", chunk => chunks.push(chunk));
    request.on("end", () => { receipt = JSON.parse(Buffer.concat(chunks).toString("utf8")); response.writeHead(204).end(); });
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(request.url === "/blocked" ? page.replace('id="cover" hidden', 'id="cover"') : page);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
let session;
let profile;
try {
  session = await ManagedBrowserHost.start({
    executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    url: `${origin}/?token=SYNTH_URL_TOKEN_9`,
    approvedOrigins: [origin],
    visible,
    startupTimeoutMs: 20_000,
  });
  profile = session.profileRoot;
  const initial = await session.observe();
  const serializedObservation = JSON.stringify(initial);
  const hidden = initial.elements.find((item) => item.id === "csrfMarker");
  const customSensitive = initial.elements.find((item) => item.id === "apiMarker");
  if (serializedObservation.includes("SYNTH_") || initial.url.includes("SYNTH_") || hidden?.value !== undefined || customSensitive?.value !== undefined || customSensitive?.sensitive !== true) throw new Error("browser observation exposed a synthetic sensitive marker");
  await session.page.inputText({ locator: { kind: "css", selector: "#apiMarker" } }, "SYNTH_REPLACEMENT_9").then(() => { throw new Error("custom sensitive field accepted text input"); }, (error) => {
    if (!String(error?.code ?? error).includes("SENSITIVE_FIELD")) throw error;
  });
  const scripted = initial.elements.find((item) => item.id === "scripted");
  if (scripted?.actionSignals?.some((signal) => signal.includes("SYNTH_") || signal.includes("app.command"))) throw new Error("raw DOM script escaped action signal sanitization");
  const recipient = { locator: { kind: "css", selector: "#recipient" }, expectedObservationId: initial.observationId };
  const typed = await session.page.inputText(recipient, "beta");
  if (typed.actualValue !== "beta") throw new Error(`input readback mismatch: ${typed.actualValue}`);
  const click = await session.page.click({ locator: { kind: "css", selector: "#send" } });
  if (click.status !== "performed") throw new Error(`click was not performed: ${click.status}`);
  for (let attempt = 0; attempt < 30 && receipt === undefined; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  if (receipt?.value !== "beta" || receipt?.trusted !== true) throw new Error(`trusted click receipt missing: ${JSON.stringify(receipt)}`);

  const entered = await session.page.inputText({ locator: { kind: "css", selector: "#recipient" } }, "gamma");
  if (entered.actualValue !== "gamma") throw new Error("second input readback mismatch");
  const pressed = await session.page.press({ locator: { kind: "css", selector: "#recipient" } }, "Enter");
  if (pressed.status !== "performed") throw new Error(`enter was not performed: ${pressed.status}`);
  for (let attempt = 0; attempt < 30 && receipt?.value !== "gamma"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  if (receipt?.value !== "gamma" || receipt?.trusted !== true) throw new Error(`trusted enter receipt missing: ${JSON.stringify(receipt)}`);

  await session.navigate(`${origin}/blocked`);
  await session.page.observe();
  await session.page.click({ locator: { kind: "css", selector: "#send" } }).then(() => { throw new Error("covered target was clicked"); }, (error) => {
    if (!String(error?.code ?? error).includes("TARGET_OBSTRUCTED")) throw error;
  });
  await session.navigate(`${origin}/`);
  await session.navigate("https://example.com").then(() => { throw new Error("unauthorized navigation was allowed"); }, (error) => {
    if (!String(error?.code ?? error).includes("BROWSER_SOURCE_NOT_AUTHORIZED")) throw error;
  });
  console.log(JSON.stringify({ visible, origin, trustedClick: true, trustedEnter: true, obstructionBlocked: true, unauthorizedNavigationBlocked: true, sensitiveObservationRedacted: true, customSensitiveInputBlocked: true, actionSignalsSanitized: true }));
} finally {
  await session?.close();
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await new Promise((resolve, reject) => {
    server.close((error) => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve());
  });
}
try { await access(profile); throw new Error("ephemeral browser profile was not removed"); } catch (error) {
  if (error?.code === "ENOENT") process.exit(0);
  throw error;
}

