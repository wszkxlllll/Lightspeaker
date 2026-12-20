import { strict as assert } from "node:assert";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

const observation = {
  observationId: "page:0:1",
  pageId: "page",
  url: "https://example.test/",
  title: "Readable page",
  complete: true,
  text: "structured content remains available",
  elements: [],
};

function observeProposal(task: TaskView) {
  return { kind: "observe" as const, taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page" as const, includeScreenshot: true, screenshotReason: "visual confirmation" } };
}

function finishProposal(task: TaskView) {
  return { kind: "finish" as const, taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, result: { status: "success", summary: "The structured page text is sufficient." } };
}

function baseExecution() {
  return {
    async stop() { return { confirmed: true }; },
    async execute() { return { status: "blocked" as const, reason: "unused" }; },
    async health() { return {}; },
    async close() {},
  };
}

test("a failed screenshot keeps structured observation and gives the model one recoverable turn", async () => {
  let current: TaskView = { taskId: "task-observe-screenshot", status: "active", revision: 0, controlGeneration: 0, userRequest: "read the page" };
  let modelCalls = 0;
  let observeCalls = 0;
  const records: unknown[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async finish() { current = { ...current, status: "succeeded" }; },
      async recordFact() {},
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) { modelCalls += 1; return modelCalls === 1 ? { requestId: "observe-failed", proposal: observeProposal(input.task) } : { requestId: "finish-after-structured", proposal: finishProposal(input.task) }; },
      record(_taskId: string, output: unknown) { records.push(output); },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      ...baseExecution(),
      async observe() { observeCalls += 1; return { status: "failed" as const, reason: "screenshot is unavailable: policy", observation }; },
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "read the page", pairingId: "observe-screenshot" });
  await waitFor(() => current.status === "succeeded");
  assert.equal(modelCalls, 2);
  assert.equal(observeCalls, 1);
  const feedback = records[0] as { readonly observation?: unknown; readonly reason?: string };
  assert.deepEqual(feedback.observation, observation);
  assert.match(feedback.reason ?? "", /screenshot is unavailable/u);
  await runtime.close();
});

test("the same ordinary observation failure gets one fresh recovery and then an honest partial result", async () => {
  let current: TaskView = { taskId: "task-observe-repeat", status: "active", revision: 0, controlGeneration: 0, userRequest: "read the page" };
  let modelCalls = 0;
  let observeCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordFact() {},
      async finish(_taskId: string, result: { status: string; summary: string }) {
        current = { ...current, status: "completed", lastResult: { outcome: result.status, text: result.summary, checkedAt: Date.now(), source: "agent" } };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) { modelCalls += 1; return { requestId: `observe-repeat-${modelCalls}`, proposal: observeProposal(input.task) }; },
      record() {},
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      ...baseExecution(),
      async observe() { observeCalls += 1; return { status: "blocked" as const, reason: "structured query is unavailable" }; },
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 5 });
  await runtime.createTask({ text: "read the page", pairingId: "observe-repeat" });
  await waitFor(() => current.status === "completed");
  assert.equal(modelCalls, 3);
  assert.equal(observeCalls, 3);
  assert.match(String(current.lastResult && typeof current.lastResult === "object" ? (current.lastResult as { text?: unknown }).text : ""), /未完成|未知/u);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(modelCalls, 3);
  await runtime.close();
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!predicate()) throw new Error("timed out waiting for observation recovery");
}
