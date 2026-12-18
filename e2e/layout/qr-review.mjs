#!/usr/bin/env node

/**
 * Local QR regression. The challenge is synthetic LAN HTTPS data, and the
 * browser decodes the rendered symbol with its local BarcodeDetector when
 * available. No QR service, network upload, or real pairing token is used.
 */
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const outputDir = "E:/Lightspeaker-Acceptance-20261219/ux";
const challenge = { challengeId: "synthetic-challenge", code: "ABCD1234", pairingUrl: "https://192.168.1.21:4780/?pair=synthetic-short-lived-token", expiresAt: Date.now() + 10 * 60_000 };
let pending = true;

const json = (response, status, value) => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/health") return json(response, 200, { ok: true, ready: true, capabilities: { phoneHttps: true } });
  if (url.pathname === "/api/pairing/challenge") return json(response, 200, challenge);
  if (url.pathname === "/api/pairing/sessions") {
    return json(response, 200, pending
      ? { pending: [{ requestId: "synthetic-request", challengeId: challenge.challengeId, deviceName: "合成手机", createdAt: Date.now(), expiresAt: challenge.expiresAt }], devices: [] }
      : { pending: [], devices: [{ sessionId: "synthetic-device", deviceName: "合成手机", lastSeenAt: Date.now(), expiresAt: Date.now() + 86_400_000 }] });
  }
  if (url.pathname === "/api/pairing/requests/synthetic-request" && request.method === "POST") {
    pending = false;
    return json(response, 200, { status: "approved" });
  }
  if (url.pathname.startsWith("/api/")) return json(response, 404, { error: { message: "synthetic endpoint" } });
  const file = url.pathname === "/" ? "manage.html" : url.pathname.slice(1);
  if (!new Set(["manage.html", "manage.js", "styles.css"]).has(file)) return response.writeHead(404).end();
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

function bchDigit(value) {
  let result = 0;
  while (value !== 0) {
    result += 1;
    value >>>= 1;
  }
  return result;
}

function formatBits(data) {
  const generator = 0x537;
  let value = data << 10;
  while (bchDigit(value) >= bchDigit(generator)) value ^= generator << (bchDigit(value) - bchDigit(generator));
  return ((data << 10) | value) ^ 0x5412;
}

function alignmentPositions(version, size) {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.floor((version * 4 + count * 2 + 1) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let position = size - 7; result.length < count; position -= step) result.splice(1, 0, position);
  return result;
}

function makeFunctionMask(version, size) {
  const mask = Array.from({ length: size }, () => Array(size).fill(false));
  const mark = (row, col) => { if (0 <= row && row < size && 0 <= col && col < size) mask[row][col] = true; };
  const markFinder = (row, col) => {
    for (let r = -1; r <= 7; r += 1) for (let c = -1; c <= 7; c += 1) mark(row + r, col + c);
  };
  markFinder(0, 0); markFinder(size - 7, 0); markFinder(0, size - 7);
  for (const row of alignmentPositions(version, size)) for (const col of alignmentPositions(version, size)) {
    if (mask[row][col]) continue;
    for (let r = -2; r <= 2; r += 1) for (let c = -2; c <= 2; c += 1) mark(row + r, col + c);
  }
  for (let i = 8; i < size - 8; i += 1) {
    if (!mask[6][i]) mark(6, i);
    if (!mask[i][6]) mark(i, 6);
  }
  for (let i = 0; i < 15; i += 1) {
    const row = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i;
    mark(row, 8);
    const col = i < 8 ? size - i - 1 : i === 8 ? 7 : 15 - i - 1;
    mark(8, col);
  }
  mark(size - 8, 8);
  if (version >= 7) for (let i = 0; i < 18; i += 1) {
    mark(Math.floor(i / 3), i % 3 + size - 8 - 3);
    mark(i % 3 + size - 8 - 3, Math.floor(i / 3));
  }
  return mask;
}

function maskBit(mask, row, col) {
  switch (mask) {
    case 0: return (row + col) % 2 === 0;
    case 1: return row % 2 === 0;
    case 2: return col % 3 === 0;
    case 3: return (row + col) % 3 === 0;
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5: return (row * col) % 2 + (row * col) % 3 === 0;
    case 6: return ((row * col) % 2 + (row * col) % 3) % 2 === 0;
    default: return ((row + col) % 2 + (row * col) % 3) % 2 === 0;
  }
}

function decodeQrMatrix(matrix) {
  const size = matrix.length;
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > 40) throw new Error("unexpected QR version");
  let format;
  for (let i = 0; i < 15; i += 1) {
    const row = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i;
    if (matrix[row][8]) format = (format ?? 0) | (1 << i);
  }
  let errorCorrection;
  let maskPattern;
  for (const candidateErrorCorrection of [0, 1, 2, 3]) for (let candidateMask = 0; candidateMask < 8; candidateMask += 1) {
    if (formatBits((candidateErrorCorrection << 3) | candidateMask) === format) {
      errorCorrection = candidateErrorCorrection;
      maskPattern = candidateMask;
    }
  }
  if (maskPattern === undefined || errorCorrection === undefined) throw new Error("QR format information did not match");
  if (process.env.QR_MASK !== undefined) maskPattern = Number(process.env.QR_MASK);
  const functionMask = makeFunctionMask(version, size);
  console.log(JSON.stringify({ functionModules: functionMask.flat().filter(Boolean).length, totalModules: size * size }));
  const bits = [];
  const bitPositions = [];
  let row = size - 1;
  let direction = -1;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (;;) {
      for (let offset = 0; offset < 2; offset += 1) {
        const currentCol = col - offset;
        if (!functionMask[row][currentCol]) {
          bits.push(matrix[row][currentCol] !== maskBit(maskPattern, row, currentCol));
          bitPositions.push([row, currentCol]);
        }
      }
      row += direction;
      if (row < 0 || row >= size) { row -= direction; direction = -direction; break; }
    }
  }
  let cursor = 0;
  const read = (length) => {
    let value = 0;
    for (let i = 0; i < length; i += 1) value = (value << 1) | (bits[cursor++] ? 1 : 0);
    return value;
  };
  console.log(JSON.stringify({ firstBits: bits.slice(0, 20).map((bit) => bit ? 1 : 0).join(""), bitPositions: bitPositions.slice(0, 20) }));
  const mode = read(4);
  if (mode !== 4) throw new Error(`expected byte mode, received ${mode}; version=${version}; format=${format}; mask=${maskPattern}`);
  const length = read(version < 10 ? 8 : 16);
  console.log(JSON.stringify({ decoderVersion: version, format, maskPattern, byteLength: length }));
  const bytes = [];
  for (let i = 0; i < length; i += 1) bytes.push(read(8));
  return String.fromCharCode(...bytes);
}

function decodeQrSvg(svg) {
  const viewBox = /viewBox="0 0 (\d+) (\d+)"/u.exec(svg);
  const path = /<path[^>]* d="([^"]+)"/u.exec(svg);
  const cell = /l(\d+),0/u.exec(path?.[1] ?? "");
  if (!viewBox || !path || !cell) throw new Error("QR SVG geometry missing");
  const cellSize = Number(cell[1]);
  const modules = [...path[1].matchAll(/M(\d+),(\d+)/gu)].map((match) => [Number(match[1]), Number(match[2])]);
  const margin = Math.min(...modules.flatMap(([x, y]) => [x, y]));
  const size = Number(viewBox[1]);
  const moduleCount = Math.round((size - margin * 2) / cellSize);
  const matrix = Array.from({ length: moduleCount }, () => Array(moduleCount).fill(false));
  for (const [x, y] of modules) matrix[Math.round((y - margin) / cellSize)][Math.round((x - margin) / cellSize)] = true;
  return decodeQrMatrix(matrix);
}

let browser;
try {
  browser = await ManagedBrowserHost.start({ url: `${origin}/`, approvedOrigins: [origin], visible: false, startupTimeoutMs: 20_000 });
  await browser.page.options.cdp.command("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false, screenWidth: 1440, screenHeight: 1000 });
  await waitFor(browser.page.options.cdp, "document.querySelector('#newChallengeButton') !== null", "management page");
  await browser.page.click({ locator: { kind: "css", selector: "#newChallengeButton" } });
  await waitFor(browser.page.options.cdp, "document.querySelector('#challengeQr svg') !== null", "LAN QR code");
  const qrState = await evaluate(browser.page.options.cdp, `(() => ({
    visible: !document.querySelector('#challengeQr')?.classList.contains('hidden'),
    url: document.querySelector('#challengeUrl')?.value || '',
    loopbackHidden: document.querySelector('#phoneEntryMode')?.textContent.includes('局域网 HTTPS')
  }))()`);
  const svg = await evaluate(browser.page.options.cdp, "document.querySelector('#challengeQr svg')?.outerHTML || ''");
  await writeFile(join(outputDir, "qr-debug.svg"), svg, "utf8");
  const decoded = { available: true, values: [decodeQrSvg(svg)] };
  const managerImage = await browser.page.screenshot();
  await writeFile(join(outputDir, "qr-lan-visible.png"), managerImage);
  await waitFor(browser.page.options.cdp, "document.querySelector('#requestList .button-primary') !== null", "synthetic pending request");
  await evaluate(browser.page.options.cdp, "document.querySelector('#requestList .button-primary')?.scrollIntoView({ block: 'center' })");
  await browser.page.click({ locator: { kind: "css", selector: "#requestList .button-primary" } });
  await waitFor(browser.page.options.cdp, "document.querySelector('#challengeQr')?.classList.contains('hidden') === true", "consumed LAN QR code");
  const summary = {
    qrUrl: qrState.url,
    visibleBeforeConsume: qrState.visible,
    lanEntryLabel: qrState.loopbackHidden,
    decoder: decoded,
    hiddenAfterConsume: await evaluate(browser.page.options.cdp, "document.querySelector('#challengeQr')?.classList.contains('hidden') === true"),
  };
  summary.allPassed = summary.visibleBeforeConsume
    && summary.lanEntryLabel
    && summary.hiddenAfterConsume
    && decoded.available === true
    && decoded.values.includes(challenge.pairingUrl);
  await writeFile(join(outputDir, "qr-review-summary.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify({ ...summary, screenshot: "E:/Lightspeaker-Acceptance-20261219/ux/qr-lan-visible.png", summaryFile: "E:/Lightspeaker-Acceptance-20261219/ux/qr-review-summary.json" }, null, 2));
} finally {
  await browser?.close().catch(() => undefined);
  server.close();
}
