#!/usr/bin/env node

/**
 * Real Task -> Host -> BrowserExecutionPort clarification continuation.
 * Uses a loopback synthetic page and an isolated Edge profile only.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createExecutionPort } from "../dist/src/execution/port.js";
import { createTaskPort } from "../dist/src/task/index.js";
import { HostRuntime } from "../dist/src/host/runtime.js";

const root = "E:\\Lightspeaker-Acceptance-20261219";
mkdirSync(root, { recursive: true });
const dataDir = mkdtempSync(join(root, "clarification-generation-"));
const page = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end("<!doctype html><title>controlled clarification page</title><main id=title>section-one</main>");
});
page.listen(0, "127.0.0.1");
await once(page, "listening");
const address = page.address();
const port = typeof address === "object" && address !== null ? address.port : 0;
const url = `http://127.0.0.1:${port}/`;
const execution = await createExecutionPort({ config: { browserUrl: url, browserOrigins: [new URL(url).origin], browserMode: "headless", openBrowser: false } });
const task = createTaskPort({ config: { dataDir } });
const services = {
  task,
  execution,
  agent: { cancel() {}, async close() {}, async next() { throw new Error("agent is not used in this regression"); } },
  review: { async evaluate() { return { kind: "stop", reason: "not used" }; } },
  verifier: { async verify() { return { status: "unconfirmed" }; } },
  interaction: { async publish() {}, async close() {} },
};
const runtime = new HostRuntime(services, { maxTurns: 0 });
try {
  const created = await task.create({ text: "read the synthetic page", pairingId: "pair-real-generation" });
  const observed = await execution.observe({
    task: { taskId: created.taskId, status: "active", revision: 0, controlGeneration: 0 },
    proposal: { kind: "observe", taskId: created.taskId, revision: 0, generation: 0, request: { scope: "page" } },
    signal: new AbortController().signal,
  });
  assert.equal(observed.status, "executed", `real BrowserExecutionPort did not initialize: ${JSON.stringify(observed)}`);

  const waiting = await task.requestClarification(created.taskId, "Which section should I read?");
  const questionId = waiting.pendingQuestion?.questionId;
  assert.ok(questionId);
  const answered = await runtime.answerClarification({
    taskId: created.taskId,
    questionId,
    text: "section-one",
    pairingId: "pair-real-generation",
  });
  assert.equal(answered.accepted, true);
  assert.equal(answered.view.revision, 1);
  assert.equal(answered.view.controlGeneration, 1);
  assert.equal(answered.view.userRequest, "read the synthetic page");
  assert.equal(answered.view.pendingQuestion, undefined);
  assert.equal(answered.view.facts?.some((fact) => fact.key === "clarification.answer"), true);

  const continued = await execution.execute({
    task: { ...answered.view, status: answered.view.status },
    proposal: {
      kind: "act",
      taskId: created.taskId,
      revision: answered.view.revision,
      generation: answered.view.controlGeneration,
      action: { steps: [{ id: "read-section", action: "click", effect: "read", arguments: {}, target: { reference: "css:#title" } }] },
    },
    signal: new AbortController().signal,
  });
  assert.equal(continued.status, "executed", `continued real execution was not dispatched: ${JSON.stringify(continued)}`);
  console.log(JSON.stringify({
    taskId: created.taskId,
    before: { revision: 0, controlGeneration: 0 },
    afterAnswer: { revision: answered.view.revision, controlGeneration: answered.view.controlGeneration },
    observed: observed.status,
    continued: continued.status,
    originalRequestPreserved: answered.view.userRequest === "read the synthetic page",
    answerFactPreserved: answered.view.facts?.some((fact) => fact.key === "clarification.answer") === true,
  }));
} finally {
  const cleanup = await Promise.allSettled([runtime.close(), execution.close()]);
  task.close();
  page.close();
  rmSync(dataDir, { recursive: true, force: true });
  const failures = cleanup.filter((result) => result.status === "rejected").map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason));
  if (failures.length) throw new Error(`clarification-generation cleanup failed: ${failures.join("; ")}`);
}
