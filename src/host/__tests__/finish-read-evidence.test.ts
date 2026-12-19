import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";
import { createTaskPort } from "../../task/index.js";
import { createHostAgentPort } from "../../agent/host-port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderRequest, ProviderResponse } from "../../provider/contracts.js";
import { InteractionController } from "../../interaction/protocol.js";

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

test("real HostAgentPort to HostRuntime and SQLite accepts an English-to-Chinese read from the current page and rejects an old citation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-agent-read-contract-"));
  const task = createTaskPort({ config: { dataDir: directory } });
  const capabilities: GuiBackendCapabilities = {
    observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
    actions: [],
  };
  let modelCalls = 0;
  const provider: ModelProvider = {
    id: "controlled-read-provider",
    async decide(_request: ProviderRequest, _options: { readonly signal: AbortSignal }): Promise<ProviderResponse> {
      modelCalls += 1;
      return {
        responseId: "translation-finish",
        decision: { kind: "finish", status: "success", summary: "周一上午九点至下午六点开放。" },
        rawResponse: { controlled: true },
      };
    },
  };
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return {
        id: "obs-english-source",
        summary: "official page · https://example.test/visit?session=redacted",
        complete: true,
        fields: { "page:text": { value: "Monday regular hours are nine in the morning to six in the evening." } },
      };
    },
  };
  const agent = createHostAgentPort({ provider, browser });
  const controllers = new Map<string, InteractionController>();
  const services = {
    task,
    agent,
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: {
      async publish(view: TaskView) {
        const controller = controllers.get(view.taskId) ?? new InteractionController(view.taskId);
        controllers.set(view.taskId, controller);
        controller.syncTaskView(view);
      },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  try {
    const created = await runtime.createTask({ text: "把当前官网开放时间翻译成中文", pairingId: "contract-read" });
    await waitFor(async () => (await task.view(created.taskId, "contract-read"))?.status === "succeeded");
    const final = await task.view(created.taskId, "contract-read");
    assert.equal(modelCalls, 1);
    assert.equal(final?.status, "succeeded");
    assert.equal(final?.lastResult?.sourceUrl, "https://example.test");
    assert.equal(controllers.get(created.taskId)?.snapshot().result?.text, "周一上午九点至下午六点开放。");

    const stale = await task.create({ text: "旧引用不能结案", pairingId: "contract-read" });
    const revised = await task.command({ type: "revise", taskId: stale.taskId, commandId: "stale-citation-revise", pairingId: "contract-read", text: "新要求" });
    assert.equal(revised.accepted, true);
    const rejected = await task.finish(stale.taskId, {
      status: "success",
      summary: "沿用旧页面回答",
      evidence: {
        source: "browser-observation",
        taskId: stale.taskId,
        revision: 0,
        generation: 0,
        observationId: "obs-old-citation",
        sourceUrl: "https://example.test/visit",
        complete: true,
        sourceKinds: ["body"],
        sourceLocated: true,
        relevant: true,
      },
    });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, "verifiable_read_evidence_required");
    assert.equal((await task.view(stale.taskId, "contract-read"))?.status, "active");
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a model-only finish rejection becomes a visible failed task instead of active waiting", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-finish-rejected-"));
  const task = createTaskPort({ config: { dataDir: directory } });
  let controller: InteractionController | undefined;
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
    interaction: {
      async publish(view: TaskView) {
        controller ??= new InteractionController(view.taskId);
        controller.syncTaskView(view);
      },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  try {
    const created = await runtime.createTask({ text: "没有来源的查询", pairingId: "no-proof" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if ((await task.view(created.taskId, "no-proof"))?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const failed = await task.view(created.taskId, "no-proof");
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.lastResult?.outcome, "failed");
    assert.match(failed?.lastResult?.text ?? "", /completion_evidence_required/u);
    assert.equal(controller?.snapshot().status, "error");
    assert.match(controller?.snapshot().result?.text ?? "", /没有足够证据结案/u);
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
