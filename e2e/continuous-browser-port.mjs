#!/usr/bin/env node

/** P1 generic continuous-execution and page-reading regression. */
import { createServer } from "node:http";
import { once } from "node:events";
import { BrowserExecutionPort } from "../dist/src/execution/port.js";
import { HostBrowserFacade } from "../dist/src/host/browser-port.js";

let submitCount = 0;
const page = (mode) => {
  const redraw = mode === "redraw" ? '<script>first.addEventListener("input",()=>{const next=document.createElement("input");next.id="second";next.name="second";next.value="replacement";second.replaceWith(next);});</script>' : "";
  const read = mode === "read" ? '<p id="body">Roundcube-like notice body: the north hall is open at nine thirty.</p><a id="next" href="/read-next">Next page</a>' : "";
  const rich = mode === "rich" ? '<div id="rich" contenteditable="true">old rich text</div>' : "";
  const controls = mode === "anonymous" ? '<input role="combobox" value="">' : '<label>First<input id="first" name="first" value="alpha"></label><label>Second<input id="second" name="second" value="beta"></label><button id="send" type="submit">Send</button>';
  return `<!doctype html><meta charset="utf-8"><title>${mode}</title><form id="form" method="post">${controls}</form>${rich}${read}${redraw}<script>form.addEventListener("submit",e=>{e.preventDefault();fetch("/submit",{method:"POST"}).catch(()=>{});});</script>`;
};

const server = createServer((request, response) => {
  if (request.url === "/submit" && request.method === "POST") { submitCount += 1; response.writeHead(204).end(); return; }
  const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  const mode = path === "/redraw" ? "redraw" : path === "/anonymous" ? "anonymous" : path === "/rich" ? "rich" : path.startsWith("/read") ? "read" : "normal";
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page(mode));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const activeExecutions = new Set();

function task(taskId, revision = 0, controlGeneration = 0) {
  return { taskId, status: "running", revision, controlGeneration, userRequest: "work with the isolated page" };
}

function proposal(taskView, steps) {
  return { kind: "act", taskId: taskView.taskId, revision: taskView.revision, generation: taskView.controlGeneration, action: { steps } };
}

function step(id, action, effect, target, args = {}) {
  return { id, action, effect, arguments: args, target: { reference: `css:#${target}` } };
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

async function timedExecute(execution, context) {
  const requestBytes = jsonBytes(context.proposal);
  const startedAt = performance.now();
  const result = await execution.execute(context);
  const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
  const receipts = result.receipt?.receipts;
  return {
    result,
    requestBytes,
    receiptBytes: jsonBytes(result.receipt),
    receiptCount: Array.isArray(receipts) ? receipts.length : 0,
    elapsedMs,
  };
}

async function open(path, hooks = {}) {
  const execution = new BrowserExecutionPort({ browserMode: "headless", browserUrl: `${origin}${path}`, browserOrigins: [origin] });
  const facade = new HostBrowserFacade(execution);
  execution.setSafetyHooks(facade.executionHooks(hooks));
  activeExecutions.add(execution);
  return { execution, facade };
}

try {
  const normal = await open("/");
  const normalTask = task("normal");
  const normalMeasurement = await timedExecute(normal.execution, {
    task: normalTask,
    proposal: proposal(normalTask, [step("first", "input_text", "draft", "first", { text: "one" }), step("second", "input_text", "draft", "second", { text: "two" })]),
    signal: new AbortController().signal,
  });
  const normalResult = normalMeasurement.result;
  if (normalResult.status !== "executed") throw new Error(`normal multi-step act failed: ${JSON.stringify(normalResult)}`);
  const normalObservation = await normal.execution.observe({ task: normalTask, proposal: { kind: "observe", taskId: normalTask.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal: new AbortController().signal });
  if (!String(normalObservation.observation?.text ?? "").includes("First")) throw new Error("normal page text was not observed");
  await normal.execution.close();

  const single = await open("/");
  const singleTask = task("single");
  const singleMeasurement = await timedExecute(single.execution, {
    task: singleTask,
    proposal: proposal(singleTask, [step("first", "input_text", "draft", "first", { text: "one" })]),
    signal: new AbortController().signal,
  });
  if (singleMeasurement.result.status !== "executed") throw new Error(`single-step act failed: ${JSON.stringify(singleMeasurement.result)}`);
  await single.execution.close();

  const anonymous = await open("/anonymous");
  const anonymousTask = task("anonymous");
  const anonymousObservation = await anonymous.execution.observe({ task: anonymousTask, proposal: { kind: "observe", taskId: anonymousTask.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal: new AbortController().signal });
  const anonymousField = anonymous.facade.projectObservation(anonymousObservation.observation).fields;
  const anonymousControl = Object.values(anonymousField).find((field) => field && typeof field === "object" && field.role === "combobox");
  if (!anonymousControl || typeof anonymousControl.reference !== "string" || !anonymousControl.reference.startsWith("control-ref:")) throw new Error(`anonymous control was projected as a bare or unsupported reference: ${JSON.stringify(anonymousControl)}`);
  const anonymousResult = await anonymous.execution.execute({
    task: anonymousTask,
    proposal: proposal(anonymousTask, [{ id: "anonymous-recipient", action: "input_text", effect: "draft", arguments: { text: "lin@exhibit.test" }, target: { reference: anonymousControl.reference } }]),
    signal: new AbortController().signal,
  });
  if (anonymousResult.status !== "executed") throw new Error(`anonymous control did not execute through its temporary reference: ${JSON.stringify(anonymousResult)}`);
  await anonymous.execution.navigate(`${origin}/anonymous?rebuilt=1`);
  const staleAnonymousResult = await anonymous.execution.execute({
    task: anonymousTask,
    proposal: proposal(anonymousTask, [{ id: "anonymous-stale", action: "input_text", effect: "draft", arguments: { text: "stale" }, target: { reference: anonymousControl.reference } }]),
    signal: new AbortController().signal,
  });
  if (staleAnonymousResult.status === "executed") throw new Error("a temporary control reference survived a page rebuild");
  const refreshedAnonymousObservation = await anonymous.execution.observe({ task: anonymousTask, proposal: { kind: "observe", taskId: anonymousTask.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal: new AbortController().signal });
  const refreshedAnonymousField = anonymous.facade.projectObservation(refreshedAnonymousObservation.observation).fields;
  const refreshedAnonymousControl = Object.values(refreshedAnonymousField).find((field) => field && typeof field === "object" && field.role === "combobox");
  if (!refreshedAnonymousControl || typeof refreshedAnonymousControl.reference !== "string" || !refreshedAnonymousControl.reference.startsWith("control-ref:")) throw new Error("re-observation did not issue a new temporary control reference");
  const refreshedAnonymousResult = await anonymous.execution.execute({
    task: anonymousTask,
    proposal: proposal(anonymousTask, [{ id: "anonymous-refreshed", action: "input_text", effect: "draft", arguments: { text: "refreshed" }, target: { reference: refreshedAnonymousControl.reference } }]),
    signal: new AbortController().signal,
  });
  if (refreshedAnonymousResult.status !== "executed") throw new Error(`refreshed temporary reference did not execute: ${JSON.stringify(refreshedAnonymousResult)}`);
  await anonymous.execution.close();

  const rich = await open("/rich");
  const richTask = task("rich");
  const richBefore = await rich.execution.observe({ task: richTask, proposal: { kind: "observe", taskId: richTask.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal: new AbortController().signal });
  const richResult = await rich.execution.execute({
    task: richTask,
    proposal: proposal(richTask, [{ id: "rich-body", action: "input_text", effect: "draft", arguments: { text: "updated rich text" }, target: { reference: "css:#rich" } }]),
    signal: new AbortController().signal,
  });
  const richAfter = await rich.execution.observe({ task: richTask, proposal: { kind: "observe", taskId: richTask.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal: new AbortController().signal });
  if (richResult.status !== "executed" || richAfter.observation?.elements?.find((element) => element.id === "rich")?.value !== "updated rich text") throw new Error(`rich text input/readback failed: ${JSON.stringify({ richResult, before: richBefore.observation, after: richAfter.observation })}`);
  await rich.execution.close();

  const redraw = await open("/redraw");
  const redrawTask = task("redraw");
  const redrawResult = await redraw.execution.execute({
    task: redrawTask,
    proposal: proposal(redrawTask, [step("first", "input_text", "draft", "first", { text: "one" }), step("second", "input_text", "draft", "second", { text: "two" })]),
    signal: new AbortController().signal,
  });
  const redrawReceipts = redrawResult.receipt?.receipts ?? [];
  if (redrawResult.status !== "blocked" || redrawReceipts.length !== 1) throw new Error(`redraw did not stop the tail: ${JSON.stringify(redrawResult)}`);
  await redraw.execution.close();

  let interrupted = false;
  const interruptedPort = await open("/", {
    recordReceipt: async (receipt) => {
      if (!interrupted && receipt.operationId.endsWith(":first")) { interrupted = true; await interruptedPort.execution.stop("interrupt", 0); }
    },
  });
  const interruptedTask = task("interrupt");
  const interruptedResult = await interruptedPort.execution.execute({
    task: interruptedTask,
    proposal: proposal(interruptedTask, [step("first", "input_text", "draft", "first", { text: "one" }), step("second", "input_text", "draft", "second", { text: "two" })]),
    signal: new AbortController().signal,
  });
  if (!interrupted || interruptedResult.status !== "blocked" || (interruptedResult.receipt?.receipts?.length ?? 0) !== 1) throw new Error(`interrupt did not stop the remaining step: ${JSON.stringify(interruptedResult)}`);
  const revisedTask = task("interrupt", 1, 1);
  const revised = await interruptedPort.execution.execute({
    task: revisedTask,
    proposal: proposal(revisedTask, [step("second-revised", "input_text", "draft", "second", { text: "revised" })]),
    signal: new AbortController().signal,
  });
  if (revised.status !== "executed") throw new Error(`revised step did not execute: ${JSON.stringify(revised)}`);
  await interruptedPort.execution.close();

  const confirmation = await open("/");
  const confirmationTask = task("confirmation");
  const confirmationResult = await confirmation.execution.execute({
    task: confirmationTask,
    proposal: proposal(confirmationTask, [step("first", "input_text", "draft", "first", { text: "drafted" }), step("send", "click", "commit", "send")]),
    signal: new AbortController().signal,
  });
  if (confirmationResult.status !== "blocked" || (confirmationResult.receipt?.receipts?.length ?? 0) !== 2 || submitCount !== 0) throw new Error(`confirmation boundary auto-continued: ${JSON.stringify(confirmationResult)}`);
  await confirmation.execution.close();

  const reader = await open("/read");
  const readTask = task("reader");
  const fullReadRequest = { scope: "page" };
  const readSignal = new AbortController().signal;
  const fullRead = await reader.execution.prepareRead({ taskId: readTask.taskId, revision: readTask.revision, controlGeneration: readTask.controlGeneration, request: fullReadRequest, signal: readSignal });
  if (fullRead.status !== "executed") throw new Error(`read-only preparation failed: ${JSON.stringify(fullRead)}`);
  const compactReadRequest = { scope: "page", query: "notice body", includeScreenshot: true };
  const firstRead = await reader.execution.observe({ task: readTask, proposal: { kind: "observe", taskId: readTask.taskId, revision: 0, generation: 0, request: compactReadRequest }, signal: new AbortController().signal });
  if (!String(firstRead.observation?.text ?? "").includes("north hall") || !(firstRead.observation?.screenshot?.dataBase64?.length > 100)) throw new Error("page body or requested screenshot was unavailable");
  const focusedReadRequest = { scope: "focused", query: "notice body", maxElements: 1 };
  const focusedRead = await reader.execution.prepareRead({ taskId: readTask.taskId, revision: readTask.revision, controlGeneration: readTask.controlGeneration, request: focusedReadRequest, signal: new AbortController().signal });
  if (focusedRead.status !== "executed") throw new Error(`focused read-only preparation failed: ${JSON.stringify(focusedRead)}`);
  const fallbackReadRequest = { scope: "page", query: "body missing" };
  const fallbackRead = await reader.execution.prepareRead({ taskId: readTask.taskId, revision: readTask.revision, controlGeneration: readTask.controlGeneration, request: fallbackReadRequest, signal: new AbortController().signal });
  if (fallbackRead.status !== "executed" || !String(fallbackRead.observation?.text ?? "").includes("north hall")) throw new Error("unmatched query returned an empty page instead of bounded fallback text");
  await reader.execution.navigate(`${origin}/read-next`);
  const secondRead = await reader.execution.observe({ task: readTask, proposal: { kind: "observe", taskId: readTask.taskId, revision: 0, generation: 0, request: { scope: "page", query: "notice body" } }, signal: new AbortController().signal });
  if (secondRead.observation?.url.endsWith("/read-next") !== true || !String(secondRead.observation?.text ?? "").includes("north hall")) throw new Error("cross-page reading did not return the current body");
  await reader.execution.close();

  const navigation = await open("/read");
  const navigationTask = task("navigation");
  const navigationEvidence = await navigation.facade.evidenceFor({ action: "click", effect: "read", arguments: {}, target: { reference: "css:#next" } }, navigationTask);
  if (navigationEvidence.facts.observed !== "read" || navigationEvidence.facts.submitBoundary !== "absent") throw new Error(`same-origin navigation was not read evidence: ${JSON.stringify(navigationEvidence.facts)}`);
  const navigationResult = await navigation.execution.execute({ task: navigationTask, proposal: proposal(navigationTask, [{ id: "next-page", action: "click", effect: "read", arguments: {}, target: { reference: "css:#next" } }]), signal: new AbortController().signal });
  const navigationAfter = await navigation.execution.observe({ task: navigationTask, proposal: { kind: "observe", taskId: navigationTask.taskId, revision: 0, generation: 0, request: { scope: "page" } }, signal: new AbortController().signal });
  if (navigationResult.status !== "executed" || navigationAfter.observation?.url.endsWith("/read-next") !== true) throw new Error(`same-origin navigation did not return a receipt/current page: ${JSON.stringify({ navigationResult, url: navigationAfter.observation?.url })}`);
  await navigation.execution.close();

  console.log(JSON.stringify({
    normal: normalResult.status,
    singleStep: { status: singleMeasurement.result.status, receiptCount: singleMeasurement.receiptCount, requestBytes: singleMeasurement.requestBytes, receiptBytes: singleMeasurement.receiptBytes, elapsedMs: singleMeasurement.elapsedMs },
    multiStep: { status: normalResult.status, receiptCount: normalMeasurement.receiptCount, requestBytes: normalMeasurement.requestBytes, receiptBytes: normalMeasurement.receiptBytes, elapsedMs: normalMeasurement.elapsedMs },
    anonymousReference: { status: anonymousResult.status, temporary: true, staleAfterRebuild: staleAnonymousResult.status, refreshed: refreshedAnonymousResult.status },
    richText: { status: richResult.status, readback: "updated rich text" },
    readOnly: { fullRequestBytes: jsonBytes(fullReadRequest), fullObservationBytes: fullRead.observation?.capturedBytes ?? 0, compactRequestBytes: jsonBytes(compactReadRequest), compactObservationBytes: firstRead.observation?.capturedBytes ?? 0, focusedRequestBytes: jsonBytes(focusedReadRequest), focusedObservationBytes: focusedRead.observation?.capturedBytes ?? 0, fallbackRequestBytes: jsonBytes(fallbackReadRequest), fallbackObservationBytes: fallbackRead.observation?.capturedBytes ?? 0, requestedScreenshotBytes: firstRead.observation?.screenshot?.dataBase64?.length ?? 0 },
    redraw: redrawResult.status,
    redrawReceipts: redrawReceipts.length,
    interrupted: interruptedResult.status,
    revised: revised.status,
    confirmation: confirmationResult.status,
    submitCount,
    bodyRead: true,
    screenshot: true,
    crossPage: true,
    sameOriginNavigation: { evidence: navigationEvidence.facts.observed, execution: navigationResult.status, url: navigationAfter.observation?.url },
  }));
} finally {
  let cleanupError;
  for (const execution of activeExecutions) {
    try {
      await execution.close();
    } catch (error) {
      cleanupError ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  await new Promise((resolvePromise) => server.close((error) => {
    if (error) cleanupError ??= error instanceof Error ? error : new Error(String(error));
    resolvePromise();
  }));
  if (cleanupError) {
    console.error(`continuous-browser-port: cleanup failed: ${cleanupError.message}`);
    process.exitCode = 1;
  }
}
