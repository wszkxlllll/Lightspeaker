#!/usr/bin/env node

/**
 * Local-only browser privacy boundary regression.
 * It uses a synthetic page and a fake provider; no third-party model or
 * external account is contacted. Sensitive markers are never written to the
 * evidence file, only checked for absence in the private test process.
 */
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserExecutionPort } from "../dist/src/execution/port.js";
import { HostBrowserFacade } from "../dist/src/host/browser-port.js";
import { createHostAgentPort } from "../dist/src/agent/host-port.js";
import { createTaskPort } from "../dist/src/task/index.js";

const markers = [
  "SYNTH_HIDDEN_TOKEN_10",
  "SYNTH_CUSTOM_SECRET_10",
  "SYNTH_TEXT_TOKEN_10",
  "SYNTH_URL_TOKEN_10",
  "SYNTH_SCRIPT_TOKEN_10",
];
const page = `<!doctype html><meta charset="utf-8"><title>Privacy boundary</title>
<form id="form"><label>Recipient<input id="recipient" name="recipient" value="alpha"></label>
<input id="csrfMarker" name="csrf" type="hidden" value="SYNTH_HIDDEN_TOKEN_10">
<input id="apiMarker" name="apiKey" data-sensitive value="SYNTH_CUSTOM_SECRET_10">
<button id="read" type="button" onclick="return app.command('list', 'SYNTH_SCRIPT_TOKEN_10')">Read</button></form>
<p>Bearer SYNTH_TEXT_TOKEN_10</p><a id="next" href="/read?token=SYNTH_URL_TOKEN_10">Next</a>`;

const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const dataDir = await mkdtemp(join(tmpdir(), "lightspeaker-privacy-task-"));
const traceFile = join(dataDir, "agent-trace.jsonl");
const evidenceDir = process.env.PRIVACY_EVIDENCE_DIR ?? "E:/Lightspeaker-Acceptance-20261219/privacy-browser-port";
const evidencePath = join(evidenceDir, "privacy-evidence.json");
const signal = new AbortController().signal;
const taskPort = createTaskPort({ config: { dataDir } });
const execution = new BrowserExecutionPort({ browserUrl: `${origin}/?token=SYNTH_URL_TOKEN_10`, browserOrigins: [origin], browserMode: "headless" });
const facade = new HostBrowserFacade(execution);
const requests = [];
let responseNumber = 0;
const provider = {
  id: "synthetic-local-provider",
  async decide(request) {
    requests.push(request);
    responseNumber += 1;
    if (responseNumber === 1) {
      return {
        responseId: "privacy-act",
        decision: { kind: "act", steps: [{ id: "read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#read" } }] },
        toolCall: { id: "call-privacy-act", name: "act", arguments: { steps: [] } },
        rawResponse: { id: "privacy-act" },
      };
    }
    return { responseId: "privacy-finish", decision: { kind: "finish", status: "success", summary: "synthetic page was read" }, rawResponse: { id: "privacy-finish" } };
  },
};
const agent = createHostAgentPort({ provider, browser: facade, config: { agentTraceFile: traceFile } });
let task;
try {
  task = await taskPort.create({ text: "read the synthetic page", scope: { maxEffect: "read", allowCommit: false, explicit: true } });
  const taskInput = () => ({ ...task, userRequest: "read the synthetic page", facts: task.facts ?? [] });
  const blockedScreenshot = await execution.observe({ task: taskInput(), proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page", includeScreenshot: true } }, signal });
  if (blockedScreenshot.status !== "failed" || !String(blockedScreenshot.reason ?? "").includes("screenshot is blocked")) throw new Error(`custom sensitive screenshot was not blocked: ${blockedScreenshot.status}:${blockedScreenshot.reason ?? ""}`);
  const first = await agent.next({ task: taskInput(), signal });
  if (first.proposal.kind !== "act") throw new Error(`expected first act proposal: ${first.proposal.kind}`);
  const executed = await execution.execute({ task: taskInput(), proposal: first.proposal, signal });
  if (executed.status !== "executed") throw new Error(`synthetic read click failed: ${executed.reason ?? executed.status}`);
  agent.record(task.taskId, { kind: "act", execution: executed, verification: { status: "confirmed" } });

  const observed = await execution.observe({ task: taskInput(), proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page" } }, signal });
  if (observed.status !== "executed") throw new Error(`synthetic observation failed: ${observed.reason ?? observed.status}`);
  await taskPort.recordFact(task.taskId, { kind: "read.post_action", source: "browser", payload: observed.observation });
  task = await taskPort.view(task.taskId);
  if (!task) throw new Error("task disappeared after the synthetic observation");

  const second = await agent.next({ task: taskInput(), signal });
  if (second.proposal.kind !== "observe") throw new Error(`expected finish preparation observe: ${second.proposal.kind}`);
  const prepared = await execution.observe({ task: taskInput(), proposal: second.proposal, signal });
  if (prepared.status !== "executed") throw new Error(`finish preparation failed: ${prepared.reason ?? prepared.status}`);
  agent.record(task.taskId, { kind: "observe", status: prepared.status, observation: prepared.observation, receipt: prepared.receipt });
  const finished = await agent.next({ task: taskInput(), signal });
  if (finished.proposal.kind !== "finish") throw new Error(`expected deferred finish: ${finished.proposal.kind}`);

  await new Promise((resolve) => setTimeout(resolve, 100));
  const trace = await readFile(traceFile, "utf8");
  const taskView = await taskPort.view(task.taskId);
  const observedJson = JSON.stringify(observed.observation ?? null);
  const receiptJson = JSON.stringify(executed.receipt ?? null);
  const requestJson = JSON.stringify(requests);
  const factsJson = JSON.stringify(taskView?.facts ?? []);
  const allOutputs = `${observedJson}\n${receiptJson}\n${requestJson}\n${factsJson}\n${trace}`;
  if (markers.some((marker) => allOutputs.includes(marker))) throw new Error("synthetic sensitive marker crossed a browser/Task/model boundary");
  const observation = observed.observation;
  const hidden = observation?.elements?.find((element) => element.id === "csrfMarker");
  const customSensitive = observation?.elements?.find((element) => element.id === "apiMarker");
  if (observation?.elements?.find((element) => element.id === "recipient")?.value !== "alpha") throw new Error("visible business value was incorrectly removed");
  if (hidden?.value !== undefined || customSensitive?.value !== undefined || customSensitive?.sensitive !== true) throw new Error("sensitive field boundary was not enforced");
  if (String(observation.url).includes("SYNTH_") || /token=/iu.test(String(observation.url))) throw new Error("URL redaction failed");
  await mkdir(evidenceDir, { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify({ localOnly: true, modelRequests: requests.length, taskFacts: taskView?.facts?.length ?? 0, hiddenValueOmitted: true, customSensitiveValueOmitted: true, urlQueryValueRedacted: true, rawScriptRedacted: true, visibleFieldPreserved: true }, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ localOnly: true, modelRequests: requests.length, taskFacts: taskView?.facts?.length ?? 0, hiddenValueOmitted: true, customSensitiveValueOmitted: true, urlQueryValueRedacted: true, rawScriptRedacted: true, visibleFieldPreserved: true, evidencePath }));
} finally {
  await execution.close();
  taskPort.close();
  await new Promise((resolve) => server.close(() => resolve()));
  await rm(dataDir, { recursive: true, force: true });
}
