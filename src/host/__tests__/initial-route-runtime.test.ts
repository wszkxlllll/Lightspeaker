import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error("condition did not become true"));
      setTimeout(poll, 0);
    };
    poll();
  });
}

test("HostRuntime binds startBackend before the first model turn and does not persist it in Task", async () => {
  let current: TaskView = { taskId: "runtime-route", status: "active", revision: 0, controlGeneration: 0, userRequest: "open the local document" };
  let createdInput: unknown;
  let prepared: string | undefined;
  let modelCalls = 0;
  const services = {
    task: {
      async create(input: unknown) { createdInput = input; return current; },
      async view() { return current; },
      async finish() { current = { ...current, status: "completed" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        return { requestId: "route-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "done" } } };
      },
      cancel() {},
      async close() {},
    },
    execution: {
      async prepareTask(_taskId: string, startBackend?: "auto" | "edge" | "cua") { prepared = startBackend; return { accepted: true }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "open the local document", pairingId: "device", startBackend: "cua" });
  await waitFor(() => modelCalls === 1);
  assert.deepEqual(createdInput, { text: "open the local document", pairingId: "device" });
  assert.equal(prepared, "cua");
  await runtime.close();
});

test("a rejected initial route is terminal and never leaves a task silently working", async () => {
  let current: TaskView = { taskId: "runtime-route-rejected", status: "active", revision: 0, controlGeneration: 0, userRequest: "open local app" };
  let modelCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async fail(_taskId: string, reason: string) { current = { ...current, status: "failed", lastResult: { outcome: "unknown", text: reason, checkedAt: Date.now() } }; },
      async close() {},
    },
    agent: { async next() { modelCalls += 1; throw new Error("must not run"); }, cancel() {}, async close() {} },
    execution: {
      async prepareTask() { return { accepted: false, reason: "HOST_BACKEND_SWITCH_NOT_ENABLED:cua" }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  const result = await runtime.createTask({ text: "open local app", pairingId: "device", startBackend: "cua" });
  assert.equal(result.status, "failed");
  assert.equal(modelCalls, 0);
  await runtime.close();
});
