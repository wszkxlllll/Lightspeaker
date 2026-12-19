import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

test("Host projects a terminal model report to the phone interaction result", async () => {
  let current: TaskView = { taskId: "finish-report-task", status: "active", revision: 0, controlGeneration: 0 };
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async finish(_taskId: string, result: { status: string; summary: string }) {
        current = { ...current, status: result.status === "success" ? "succeeded" : "failed" };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "finish-report-response", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "partial" as const, summary: "已读到开放时间；官方页面未列出完整地址。", evidence: { sourceUrl: "https://museum.example/opening?token=private" } } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: { async stop() { return { confirmed: true }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "read", pairingId: "phone" });
  for (let attempt = 0; attempt < 20 && published.at(-1)?.lastResult === undefined; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(published.at(-1)?.lastResult, {
    outcome: "partial",
    text: "已读到开放时间；官方页面未列出完整地址。",
    sourceUrl: "https://museum.example",
    checkedAt: (published.at(-1)?.lastResult as { checkedAt?: unknown })?.checkedAt,
  });
  await runtime.close();
});
