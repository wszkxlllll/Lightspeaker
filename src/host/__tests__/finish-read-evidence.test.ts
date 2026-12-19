import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";
import { createTaskPort } from "../../task/index.js";

const proof = (taskId: string, revision = 0, generation = 0) => ({
  source: "browser-observation",
  taskId,
  revision,
  generation,
  observationId: "terra-observation",
  sourceUrl: "https://www.louvre.fr/en/visit?private=removed",
  complete: true,
  sourceKinds: ["body"],
  sourceLocated: true,
  relevant: true,
});

test("Node TaskPort and HostRuntime close an ordinary read from current observation evidence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-finish-read-"));
  const task = createTaskPort({ config: { dataDir: directory } });
  const published: TaskView[] = [];
  const services = {
    task,
    agent: {
      async next(input: { task: TaskView }) {
        return {
          requestId: "terra-finish",
          proposal: {
            kind: "finish" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            result: { status: "success", summary: "卢浮宫官网给出了参观时间。", evidence: proof(input.task.taskId) },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: { async stop() { return { confirmed: true }; }, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  try {
    const created = await runtime.createTask({ text: "查询卢浮宫普通参观信息", pairingId: "terra-phone" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await task.view(created.taskId, "terra-phone"))?.status === "succeeded") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const final = await task.view(created.taskId, "terra-phone");
    assert.equal(final?.status, "succeeded");
    assert.equal(final?.lastResult?.sourceUrl, "https://www.louvre.fr");
    assert.equal((published.at(-1)?.lastResult as { text?: string })?.text, "卢浮宫官网给出了参观时间。");
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a model-only finish rejection becomes a visible failed task instead of active waiting", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-finish-rejected-"));
  const task = createTaskPort({ config: { dataDir: directory } });
  const services = {
    task,
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "finish-without-proof", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "模型自称完成" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: { async stop() { return { confirmed: true }; }, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  try {
    const created = await runtime.createTask({ text: "没有来源的查询", pairingId: "no-proof" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await task.view(created.taskId, "no-proof"))?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await task.view(created.taskId, "no-proof"))?.status, "failed");
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a real TaskPort revision aborts the old model turn, starts the next turn, and reaches a terminal result", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-revision-finish-"));
  const task = createTaskPort({ config: { dataDir: directory } });
  let modelCalls = 0;
  let firstStarted!: () => void;
  const firstTurn = new Promise<void>((resolve) => { firstStarted = resolve; });
  const services = {
    task,
    agent: {
      async next(input: { task: TaskView; signal: AbortSignal }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          firstStarted();
          await new Promise<void>((resolve, reject) => {
            if (input.signal.aborted) { resolve(); return; }
            input.signal.addEventListener("abort", () => { resolve(); }, { once: true });
            input.signal.addEventListener("abort", () => { reject(new Error("old model turn aborted")); }, { once: true });
          }).catch(() => undefined);
          throw new Error("old model turn aborted");
        }
        return {
          requestId: "revision-finish",
          proposal: {
            kind: "finish" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            result: { status: "success", summary: "改口后的公开页面结果", evidence: proof(input.task.taskId, input.task.revision, input.task.controlGeneration) },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      resume() {},
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  try {
    const created = await runtime.createTask({ text: "先查询官网开放时间", pairingId: "revision-device" });
    await Promise.race([firstTurn, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("first model turn did not start")), 1_000))]);
    const revised = await runtime.command({ type: "revise", taskId: created.taskId, commandId: "revise-finish", pairingId: "revision-device", text: "改口：只汇总当前官网公开信息" });
    assert.equal(revised.accepted, true);
    await waitFor(async () => (await task.view(created.taskId, "revision-device"))?.status === "succeeded");
    const final = await task.view(created.taskId, "revision-device");
    assert.equal(modelCalls, 2);
    assert.equal(final?.revision, 1);
    assert.equal(final?.status, "succeeded");
    assert.equal(final?.lastResult?.text, "改口后的公开页面结果");
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await predicate()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!(await predicate())) throw new Error("timed out waiting for HostRuntime revision finish");
}
