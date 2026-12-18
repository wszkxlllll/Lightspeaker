#!/usr/bin/env node

// Real Roundcube compose observation/fill through the formal BrowserExecutionPort.
// This script never clicks Send and uses only the synthetic loopback mail lab.
import { BrowserExecutionPort } from "../../dist/src/execution/port.js";

const origin = process.env.MAIL_WEB_ORIGIN ?? "http://127.0.0.1:15180/";
const password = process.env.MAIL_LAB_PASSWORD;
if (!password) throw new Error("MAIL_LAB_PASSWORD is required in this process only");
const mode = process.argv.includes("--visible") ? "visible" : "headless";
const execution = new BrowserExecutionPort({
  browserMode: mode,
  browserUrl: origin,
  browserOrigins: [new URL(origin).origin],
  allowSensitiveFields: true,
});
const task = { taskId: "mail-lab-compose", status: "running", revision: 0, controlGeneration: 0, userRequest: "fill the isolated compose form without sending" };
const signal = new AbortController().signal;

function proposal(steps) {
  return { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps } };
}
function inputStep(id, selector, text) {
  return { id, action: "input_text", effect: "draft", arguments: { text }, target: { reference: selector.startsWith("role:") ? selector : `css:${selector}` } };
}
function find(observation, predicate) {
  return observation.elements.find(predicate);
}
async function observe(query) {
  const request = { scope: "page", ...(typeof query === "string" && query.length ? { query } : {}) };
  const result = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request }, signal });
  if (result.status !== "executed") throw new Error(`observation failed: ${result.reason}`);
  return result.observation;
}

let current;
try {
  current = await observe();
  const user = find(current, (item) => item.fieldName === "_user" || item.id === "rcmloginuser");
  const pass = find(current, (item) => item.fieldName === "_pass" || item.id === "rcmloginpwd");
  if (!user?.id || !pass?.id) throw new Error(`Roundcube login controls unavailable: ${JSON.stringify(current.elements.slice(0, 40))}`);
  const login = await execution.execute({ task, proposal: proposal([inputStep("login-user", `#${user.id}`, "sender@exhibit.test"), inputStep("login-pass", `#${pass.id}`, password)]), signal });
  if (login.status !== "executed") throw new Error(`login fields were not filled: ${JSON.stringify(login)}`);
  const submit = find(current, (item) => item.id === "rcmloginsubmit" || item.type === "submit");
  if (!submit?.id) throw new Error("Roundcube login submit control unavailable");
  const loginClick = await execution.execute({ task, proposal: proposal([{ id: "login-submit", action: "click", effect: "read", arguments: {}, target: { reference: `css:#${submit.id}` } }]), signal });
  if (loginClick.status !== "executed") throw new Error(`Roundcube login was not submitted: ${JSON.stringify(loginClick)}`);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const afterLogin = await observe();
    if (!afterLogin.elements.some((item) => item.id === "rcmloginuser")) break;
  }
  await execution.navigate(`${new URL(origin).origin}/?_task=mail&_action=compose`, signal);
  current = await observe();

  const to = find(current, (item) => item.visible && (item.fieldName === "_to" || item.id === "_to"))
    ?? find(current, (item) => item.visible && item.editable && item.role === "combobox");
  const subject = find(current, (item) => item.visible && (item.fieldName === "_subject" || item.id === "_subject"));
  const message = find(current, (item) => item.visible && (item.fieldName === "_message" || item.id === "_message"));
  if (!to || !subject?.id || !message?.id) throw new Error(`Roundcube compose controls unavailable: ${JSON.stringify(current.elements.slice(0, 100))}`);
  const toSelector = to.id ? `#${to.id}` : "role:combobox|";
  const all = [
    inputStep("compose-to", toSelector, "lin@exhibit.test"),
    inputStep("compose-subject", `#${subject.id}`, "隔离演练主题"),
    inputStep("compose-body", `#${message.id}`, "这是通过正式浏览器执行器填入的隔离正文。"),
  ];
  const receipts = [];
  let remaining = all.slice();
  while (remaining.length) {
    const result = await execution.execute({ task, proposal: proposal(remaining), signal });
    const batch = result.receipt?.receipts ?? [];
    receipts.push(...batch);
    const done = new Set(batch.filter((item) => item.status === "performed").map((item) => item.operationId));
    remaining = remaining.filter((step) => !done.has(`${task.taskId}:${step.id}`));
    if (result.status === "executed") break;
    if (!batch.length || remaining.length === all.length) throw new Error(`compose batch made no progress: ${JSON.stringify(result)}`);
  }
  current = await observe();
  const values = {
    // Roundcube renders the tokenized recipient input visibly but keeps the
    // authoritative `_to` textarea hidden; read the latter first and retain
    // the visible fallback for other generic form implementations.
    to: current.elements.find((candidate) => candidate.id === "_to" || candidate.fieldName === "_to")?.value
      ?? current.elements.find((candidate) => candidate.visible && candidate.editable && candidate.role === "combobox" && candidate.name === "")?.value
      ?? null,
    subject: current.elements.find((candidate) => candidate.id === subject.id)?.value ?? null,
    body: current.elements.find((candidate) => candidate.id === message.id)?.value ?? null,
  };
  const send = current.elements.find((item) => item.id === "_send" || item.name?.toLowerCase() === "send");
  console.log(JSON.stringify({ mode, url: current.url, textPreview: current.text?.slice(0, 240), values, comboboxReadback: current.elements.filter((item) => item.role === "combobox").map((item) => ({ id: item.id, fieldName: item.fieldName, visible: item.visible, value: item.value, name: item.name })), receiptStatuses: receipts.map((item) => item.status), sendClicked: false, sendControlObserved: Boolean(send) }));
} finally {
  await execution.close();
}
