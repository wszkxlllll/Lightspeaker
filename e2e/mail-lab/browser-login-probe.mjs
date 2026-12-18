#!/usr/bin/env node

// Opens the real isolated Chromium page and observes only the login surface.
// It never fills a credential, creates a task, changes a field, sends, or approves.
import { BrowserExecutionPort } from "../../dist/src/execution/port.js";

const origin = String(process.env.MAIL_WEB_ORIGIN ?? process.argv[2] ?? "http://127.0.0.1:15180/");
const mode = process.argv.includes("--visible") ? "visible" : "headless";
const execution = new BrowserExecutionPort({ browserMode: mode, browserUrl: origin, browserOrigins: [new URL(origin).origin], allowSensitiveFields: true });
const task = { taskId: "mail-login-probe", status: "running", revision: 0, controlGeneration: 0, userRequest: "observe only the current isolated Roundcube login surface" };
try {
  const result = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "page", query: "Roundcube login" } }, signal: new AbortController().signal });
  if (result.status !== "executed") throw new Error(result.reason ?? "browser observation failed");
  const observation = result.observation ?? {};
  const elements = Array.isArray(observation.elements) ? observation.elements : [];
  console.log(JSON.stringify({ ok: true, mode, url: observation.url ?? null, title: observation.title ?? null, loginControls: elements.filter((item) => ["_user", "_pass", "rcmloginuser", "rcmloginpwd", "rcmloginsubmit"].includes(item.fieldName) || ["rcmloginuser", "rcmloginpwd", "rcmloginsubmit"].includes(item.id)).map((item) => ({ id: item.id ?? null, fieldName: item.fieldName ?? null, type: item.type ?? null, visible: item.visible ?? null })), sendControls: elements.filter((item) => item.id === "_send" || String(item.name ?? "").toLowerCase() === "send").length, changed: false }, null, 2));
} finally {
  await execution.close();
}
