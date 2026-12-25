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

test("a commit beyond the draft ceiling explains the blocked step without dispatching it", async () => {
  let current: TaskView = {
    taskId: "review-progress-draft-scope",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: "draft", allowCommit: false, explicit: true },
  };
  let executionCalls = 0;
  let clarificationCalls = 0;
  const progress: Array<{ phase: string; text: string }> = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async requestClarification() { clarificationCalls += 1; current = { ...current, status: "waiting_user" }; return current; },
      async recordFact() {},
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "draft-scope-block", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "save", action: "click", effect: "commit" as const, arguments: {}, target: { reference: "css:#save" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, effect: "commit" as const, reason: "The current task scope does not permit this operation effect." }; } },
    execution: {
      async execute() { executionCalls += 1; return { status: "executed" as const }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, publishProgress(_taskId: string, value: { phase: string; text: string }) { progress.push({ phase: value.phase, text: value.text }); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "edit a draft", pairingId: "review-progress-draft-device" });
  await waitFor(() => current.status === "waiting_user");
  assert.equal(executionCalls, 0);
  assert.equal(clarificationCalls, 1);
  assert.equal(progress.some((item) => item.text === "当前只允许编辑草稿，下一步超出授权，未执行。"), true);
  const reviewEvent = runtime.events(current.taskId).find((event) => event.type === "review.finished");
  assert.equal((reviewEvent?.data as { reasonClass?: unknown } | undefined)?.reasonClass, "out_of_scope");
  assert.equal((reviewEvent?.data as { reason?: unknown } | undefined)?.reason, undefined);
  await runtime.close();
});

test("commit and draft effect alone do not mislabel non-scope Review blocks", async () => {
  let current: TaskView = {
    taskId: "review-progress-non-scope-block",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: "draft", allowCommit: false, explicit: true },
  };
  const progress: Array<{ phase: string; text: string }> = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async requestClarification() { current = { ...current, status: "waiting_user" }; return current; },
      async recordFact() {},
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "non-scope-block", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "blocked", action: "click", effect: "commit" as const, arguments: {}, target: { reference: "css:#blocked" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, effect: "commit" as const, reason: "DESKTOP_APPROVED_STEP_CHANGED C:\\Users\\alice\\secret\\form.html" }; } },
    execution: {
      async execute() { throw new Error("blocked Review must not dispatch"); },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, publishProgress(_taskId: string, value: { phase: string; text: string }) { progress.push({ phase: value.phase, text: value.text }); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "blocked operation", pairingId: "review-progress-non-scope-device" });
  await waitFor(() => current.status === "waiting_user");
  const blocked = progress.find((item) => item.text.startsWith("当前动作未执行："));
  assert.equal(blocked?.text, undefined);
  assert.equal(progress.some((item) => item.text === "当前动作未执行。"), true);
  assert.equal(progress.some((item) => item.text.includes("编辑草稿")), false);
  assert.equal(progress.some((item) => item.text.includes("C:\\Users\\alice")), false);
  const reviewEvent = runtime.events(current.taskId).find((event) => event.type === "review.finished");
  assert.equal((reviewEvent?.data as { reasonClass?: unknown } | undefined)?.reasonClass, undefined);
  assert.equal((reviewEvent?.data as { reason?: unknown } | undefined)?.reason, undefined);
  await runtime.close();
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(predicate(), true, "timed out waiting for Review progress");
}
