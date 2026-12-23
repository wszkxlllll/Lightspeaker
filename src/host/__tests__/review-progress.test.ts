import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

test("ordinary Review stop projects re-observation progress instead of waiting for user", async () => {
  let current: TaskView = { taskId: "review-progress-ordinary", status: "active", revision: 0, controlGeneration: 0 };
  let modelCalls = 0;
  const progress: Array<{ phase: string; text: string }> = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordFact() {},
      async finish() { current = { ...current, status: "completed" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        return modelCalls === 1
          ? { requestId: "ordinary-stop", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "ordinary", action: "click", effect: "read" as const, arguments: {}, target: { reference: "css:#ordinary" } }] } } }
          : { requestId: "ordinary-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "fresh observation" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, effect: "read" as const, reason: "target needs a fresh view" }; } },
    execution: {
      async execute() { throw new Error("ordinary stop must not dispatch"); },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, publishProgress(_taskId: string, value: { phase: string; text: string }) { progress.push({ phase: value.phase, text: value.text }); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "read ordinary target", pairingId: "review-progress-device" });
  const deadline = Date.now() + 2_000;
  while (current.status !== "completed" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(current.status, "completed");
  assert.equal(modelCalls, 2);
  assert.equal(progress.some((item) => item.text.includes("正在重新查看当前页面")), true);
  assert.equal(progress.some((item) => item.phase === "waiting_user"), false);
  await runtime.close();
});
