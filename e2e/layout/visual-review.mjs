#!/usr/bin/env node

/**
 * Visual-only review for the local web surfaces.
 *
 * This starts a throw-away HTTP server and a throw-away Edge profile. The
 * injected task, approval, result, and pairing rows are synthetic display
 * data; this script does not call a real phone, mailbox, model, or browser
 * execution path.
 */
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ManagedBrowserHost } from "../../dist/src/browser/index.js";

const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const outputDir = "E:/Lightspeaker-Acceptance-20261219/ux";
const edgePath = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const staticFiles = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/manage", "manage.html"],
  ["/manage.html", "manage.html"],
  ["/styles.css", "styles.css"],
  ["/app.js", "app.js"],
  ["/voice-confirmation.js", "voice-confirmation.js"],
  ["/manage.js", "manage.js"],
]);

const apiJson = (response, status, value) => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
};

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (pathname === "/api/health") return apiJson(response, 200, { ok: true, ready: true });
  if (pathname === "/api/phone/bootstrap") return apiJson(response, 401, { error: { message: "需要配对" } });
  if (pathname === "/api/pairing/sessions") {
    return apiJson(response, 200, {
      pending: [{ requestId: "synthetic-request", deviceName: "小林的手机", createdAt: "2026-12-19T08:42:00.000Z", expiresAt: "2026-12-19T08:47:00.000Z" }],
      devices: [{ sessionId: "synthetic-device", deviceName: "展台测试手机", lastSeenAt: "2026-12-19T08:43:30.000Z", expiresAt: "2026-12-19T12:43:30.000Z" }],
    });
  }
  if (pathname === "/api/pairing/challenge") {
    return apiJson(response, 200, { code: "482 913", pairingUrl: "https://127.0.0.1:48100/?pair=synthetic", expiresAt: "2026-12-19T08:55:00.000Z" });
  }
  if (pathname.startsWith("/api/")) return apiJson(response, 404, { error: { message: "synthetic endpoint not implemented" } });

  const file = staticFiles.get(pathname);
  if (file === undefined) return response.writeHead(404).end();
  try {
    const body = await readFile(join(projectRoot, "web", file));
    const contentType = extname(file) === ".css" ? "text/css; charset=utf-8" : extname(file) === ".js" ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8";
    response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
    response.end(body);
  } catch {
    response.writeHead(500).end();
  }
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;
await mkdir(outputDir, { recursive: true });

const wait = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

async function setViewport(session, width, height) {
  await session.page.options.cdp.command("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 600,
    screenWidth: width,
    screenHeight: height,
  });
  await wait(120);
}

async function evaluate(session, expression) {
  return session.page.options.cdp.evaluate(expression);
}

async function screenshot(session, name) {
  await writeFile(join(outputDir, name), await session.page.screenshot());
  return `E:/Lightspeaker-Acceptance-20261219/ux/${name}`;
}

async function collectMetrics(session, label) {
  const result = await evaluate(session, `(() => {
    const parse = (value) => { const match = String(value).match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?/); return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])] : null; };
    const luminance = (rgb) => { if (!rgb) return null; const linear = rgb.map((channel) => { const value = channel / 255; return value <= .03928 ? value / 12.92 : Math.pow((value + .055) / 1.055, 2.4); }); return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2]; };
    const contrast = (foreground, background) => { const one = luminance(parse(foreground)); const two = luminance(parse(background)); return one === null || two === null ? null : (Math.max(one, two) + .05) / (Math.min(one, two) + .05); };
    const visible = (selector) => { const node = document.querySelector(selector); if (!node) return null; const rect = node.getBoundingClientRect(); const style = getComputedStyle(node); return { width: Math.round(rect.width * 10) / 10, height: Math.round(rect.height * 10) / 10, display: style.display, color: style.color, background: style.backgroundColor }; };
    const backgroundOf = (node) => { let current = node; while (current) { const value = getComputedStyle(current).backgroundColor; const color = parse(value); if (color && color[3] > 0) return value; current = current.parentElement; } return "rgb(255,255,255)"; };
    const textContrast = (selector) => { const node = document.querySelector(selector); if (!node) return null; const style = getComputedStyle(node); const background = backgroundOf(node); return { selector, ratio: contrast(style.color, background), color: style.color, background }; };
    const focused = document.querySelector("button:not(.hidden), input:not(.hidden), textarea:not(.hidden)");
    focused?.focus();
    const focusStyle = focused ? getComputedStyle(focused) : null;
    return {
      label: ${JSON.stringify(label)},
      viewport: { width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio },
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
      bodyFontSize: getComputedStyle(document.body).fontSize,
      buttons: visible("button:not(.hidden)"),
      approval: visible("#approvalCard:not(.hidden)"),
      requestRow: visible(".request-row"),
      focus: focusStyle ? { outlineStyle: focusStyle.outlineStyle, outlineWidth: focusStyle.outlineWidth, outlineOffset: focusStyle.outlineOffset, boxShadow: focusStyle.boxShadow } : null,
      contrast: [textContrast("h1"), textContrast(".body-copy"), textContrast(".button-primary"), textContrast(".button-danger")],
    };
  })()`);
  return result;
}

async function injectMobileApproval(session) {
  const data = JSON.stringify({
    task: "查一下东馆今天的参观安排；如果上午场已满，改查下午场。",
    status: "已暂停，正在等待你的决定。",
    title: "准备发送一封通知",
    consequence: "确认后，光语者会把下面这封邮件提交到隔离邮箱；你拒绝后不会发送。",
    fields: [
      ["收件人", "陈老师（chen@exhibit.test）"],
      ["主题", "下午场讲解安排"],
      ["正文", "您好，下午三点二十分在西侧报告厅见。"],
      ["变化", "已从上午场改为下午场"],
    ],
    timeline: ["已暂停：没有继续点击发送", "已听取新的确认内容", "已查到下午场三点二十分在西侧报告厅"],
  });
  await evaluate(session, `(() => {
    const data = ${data};
    const show = (id, on) => document.querySelector(id)?.classList.toggle("hidden", !on);
    const text = (id, value) => { const node = document.querySelector(id); if (node) node.textContent = value; };
    show("#pairingCard", false); show("#taskCard", true); show("#approvalCard", true); show("#resultCard", false);
    document.querySelector("#connectionPill")?.setAttribute("data-state", "connected");
    text("#connectionText", "已连接"); text("#taskStatus", data.status); text("#taskInput", data.task);
    text("#approvalTitle", data.title); text("#approvalConsequence", data.consequence); text("#playbackText", "确认内容已读完，可以重听");
    const fields = document.querySelector("#approvalFields"); fields?.replaceChildren(...data.fields.map(([label, value], index) => { const row = document.createElement("div"); row.className = "approval-field"; if (index === 3) row.dataset.changed = "true"; const term = document.createElement("dt"); term.textContent = label; const detail = document.createElement("dd"); detail.textContent = value; row.append(term, detail); return row; }));
    const timeline = document.querySelector("#timeline"); timeline?.replaceChildren(...data.timeline.map((value, index) => { const item = document.createElement("li"); const time = document.createElement("span"); time.className = "timeline-time"; time.textContent = "08:" + (44 - index); item.append(time, document.createTextNode(value)); return item; }));
    document.querySelector("#approvalCard")?.scrollIntoView({ block: "start" });
  })()`);
  await wait(100);
}

async function injectMobileResult(session) {
  const data = JSON.stringify({
    status: "已完成并核对结果",
    result: "已在隔离邮箱核对：陈老师收到了下午场讲解安排。小林的旧收件箱没有新增邮件。",
    timeline: ["已发送后读回提交回执", "独立收件箱核对到 1 封新邮件", "你批准了下午场通知"],
  });
  await evaluate(session, `(() => {
    const data = ${data};
    const show = (id, on) => document.querySelector(id)?.classList.toggle("hidden", !on);
    const text = (id, value) => { const node = document.querySelector(id); if (node) node.textContent = value; };
    show("#pairingCard", false); show("#taskCard", true); show("#approvalCard", false); show("#resultCard", true);
    document.querySelector("#connectionPill")?.setAttribute("data-state", "connected");
    text("#connectionText", "已连接"); text("#taskStatus", data.status); text("#resultText", data.result);
    const timeline = document.querySelector("#timeline"); timeline?.replaceChildren(...data.timeline.map((value, index) => { const item = document.createElement("li"); const time = document.createElement("span"); time.className = "timeline-time"; time.textContent = "08:" + (47 - index); item.append(time, document.createTextNode(value)); return item; }));
    document.querySelector("#resultCard")?.scrollIntoView({ block: "start" });
  })()`);
  await wait(100);
}

async function injectManageState(session) {
  await evaluate(session, `(() => {
    const show = (id, on) => document.querySelector(id)?.classList.toggle("hidden", !on);
    show("#challengeResult", true);
    const code = document.querySelector("#challengeCode"); if (code) code.textContent = "482 913";
    const url = document.querySelector("#challengeUrl"); if (url) url.value = "https://127.0.0.1:48100/?pair=synthetic";
    const expiry = document.querySelector("#challengeExpiry"); if (expiry) expiry.textContent = "有效期至 2026/12/19 16:55";
    const connection = document.querySelector("#manageConnection"); connection?.setAttribute("data-state", "connected");
    const connectionText = document.querySelector("#manageConnectionText"); if (connectionText) connectionText.textContent = "Host 已连接";
  })()`);
  await wait(160);
}

const screenshots = [];
const metrics = [];
const launch = async (url) => ManagedBrowserHost.start({
  executablePath: edgePath,
  url,
  approvedOrigins: [origin],
  visible: false,
  startupTimeoutMs: 20_000,
});

let mobile;
let desktop;
try {
  mobile = await launch(`${origin}/`);
  await setViewport(mobile, 390, 844);
  await wait(250);
  screenshots.push(await screenshot(mobile, "mobile-pairing.png"));
  metrics.push(await collectMetrics(mobile, "mobile-pairing"));
  await injectMobileApproval(mobile);
  screenshots.push(await screenshot(mobile, "mobile-approval.png"));
  metrics.push(await collectMetrics(mobile, "mobile-approval"));
  await injectMobileResult(mobile);
  screenshots.push(await screenshot(mobile, "mobile-result.png"));
  metrics.push(await collectMetrics(mobile, "mobile-result"));
  await setViewport(mobile, 195, 844);
  await injectMobileApproval(mobile);
  screenshots.push(await screenshot(mobile, "mobile-zoom-200.png"));
  metrics.push(await collectMetrics(mobile, "mobile-zoom-200"));

  desktop = await launch(`${origin}/manage`);
  await setViewport(desktop, 1440, 1000);
  await wait(300);
  await injectManageState(desktop);
  screenshots.push(await screenshot(desktop, "desktop-manage.png"));
  metrics.push(await collectMetrics(desktop, "desktop-manage"));
} finally {
  await mobile?.close();
  await desktop?.close();
  server.close();
}

console.log(JSON.stringify({ origin, screenshots, metrics }, null, 2));
