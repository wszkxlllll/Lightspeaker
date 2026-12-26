import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createTaskPort } from "../../task/index.js";
import { HostBackendManager } from "../backend-manager.js";
import { HostRuntime } from "../runtime.js";
import type { HostBackendFactory, HostBackendSession } from "../backend-contracts.js";
import type { HostServices, TaskView } from "../contracts.js";

test("HostRuntime passes cloudDocument and referenceMaterial into the TaskPort before the first run", async () => {
  let createdInput: Record<string, unknown> | undefined;
  let prepared: unknown[] = [];
  const view: TaskView = { taskId: "runtime-cloud-task", status: "active", revision: 0, controlGeneration: 0, facts: [] };
  const services = {
    task: {
      async create(input: Record<string, unknown>) { createdInput = input; return view; },
      async view() { return view; },
      async close() {},
    },
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    execution: {
      async prepareTask(...input: unknown[]) { prepared = input; return { accepted: true }; },
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  const referenceMaterial = { filename: "notes.txt", mimeType: "text/plain", text: "reference body" };
  await runtime.createTask({ text: "write the document", startBackend: "e2b", cloudDocument: true, referenceMaterial });
  assert.equal(createdInput?.cloudDocument, true);
  assert.deepEqual(createdInput?.referenceMaterial, referenceMaterial);
  assert.deepEqual(prepared, ["runtime-cloud-task", "e2b", true]);
  await runtime.close();
});

test("cloud export failure terminates the task as failed without exposing SDK diagnostics", async () => {
  let state: TaskView = { taskId: "runtime-cloud-failure", status: "active", revision: 0, controlGeneration: 0, facts: [] };
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { state = { ...state, cloudDocument: true }; return state; },
      async view() { return state; },
      async fail(_taskId: string, reason: string) { state = { ...state, status: "failed", lastResult: { outcome: "failed", text: reason, checkedAt: Date.now(), source: "task" } }; },
      async close() {},
    },
    agent: {
      async next() { return { requestId: "finish-cloud-failure", proposal: { kind: "finish" as const, taskId: state.taskId, revision: state.revision, generation: state.controlGeneration, result: { status: "success", delivery: "draft_ready", summary: "model claimed complete" } } }; },
      forget() {},
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    execution: {
      async prepareTask() { return { accepted: true }; },
      async finalizeTask() { return { released: true, reason: "E2B_WRITER_BODY_EMPTY" }; },
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  await runtime.createTask({ text: "write", startBackend: "e2b", cloudDocument: true });
  for (let attempt = 0; attempt < 100 && state.status !== "failed"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(state.status, "failed");
  assert.equal((state.lastResult as { text?: unknown }).text, "云端文档未完成核验，暂不可下载。");
  assert.equal(String(state.lastResult && (state.lastResult as { text?: unknown }).text).includes("E2B_WRITER_BODY_EMPTY"), false);
  assert.equal(published.some((view) => view.status === "completed" || view.status === "succeeded"), false);
  await runtime.close();
});

test("cloud export success replaces the model claim with one public delivery-ready marker", async () => {
  let state: TaskView = { taskId: "runtime-cloud-success", status: "active", revision: 0, controlGeneration: 0, facts: [] };
  let finishInput: Record<string, unknown> | undefined;
  let finalizerCalls = 0;
  const facts: unknown[] = [];
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { state = { ...state, cloudDocument: true }; return state; },
      async view() { return state; },
      async recordFact(_taskId: string, fact: unknown) { facts.push(fact); },
      async finish(_taskId: string, value: unknown) {
        finishInput = value as Record<string, unknown>;
        state = { ...state, status: "succeeded", lastResult: { outcome: "succeeded", text: String(finishInput.summary), checkedAt: Date.now(), source: "task" } };
        return { accepted: true, view: state };
      },
      async close() {},
    },
    agent: {
      async next() { return { requestId: "finish-cloud-success", proposal: { kind: "finish" as const, taskId: state.taskId, revision: state.revision, generation: state.controlGeneration, result: { status: "success", delivery: "draft_ready", summary: "model claimed complete" } } }; },
      forget() {},
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    execution: {
      async prepareTask() { return { accepted: true }; },
      async finalizeTask() { finalizerCalls += 1; return { released: true, document: { filename: "报告.docx", bytes: new Uint8Array([80, 75, 3, 4]) } }; },
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  await runtime.createTask({ text: "write", startBackend: "e2b", cloudDocument: true });
  for (let attempt = 0; attempt < 100 && !published.some((view) => (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  const ready = published.find((view) => (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready");
  assert.ok(ready);
  assert.equal((ready!.lastResult as { text?: unknown }).text, "云端文档已导出，文件已验证可读取，可在手机端下载。");
  assert.equal((ready!.lastResult as { verified?: unknown }).verified, undefined);
  assert.equal(finishInput?.summary, "云端文档已导出，文件已验证可读取，可在手机端下载。");
  assert.equal(finalizerCalls, 1);
  assert.equal((facts[0] as { payload?: { delivery?: unknown } }).payload?.delivery, "cloud-document-ready");
  await runtime.close();
});

test("a model partial finish cannot be upgraded by a valid non-empty DOCX", async () => {
  let state: TaskView = { taskId: "runtime-cloud-partial", status: "active", revision: 0, controlGeneration: 0, cloudDocument: true, facts: [] };
  let finishInput: Record<string, unknown> | undefined;
  const finalizerStatuses: string[] = [];
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return state; },
      async view() { return state; },
      async recordFact() {},
      async finish(_taskId: string, value: unknown) {
        finishInput = value as Record<string, unknown>;
        state = { ...state, status: "succeeded", lastResult: { outcome: "partial", text: String(finishInput.summary), checkedAt: Date.now(), source: "task" } };
        return { accepted: true, view: state };
      },
      async close() {},
    },
    agent: {
      async next() { return { requestId: "finish-cloud-partial", proposal: { kind: "finish" as const, taskId: state.taskId, revision: state.revision, generation: state.controlGeneration, result: { status: "partial", summary: "模型只完成了一部分" } } }; },
      forget() {},
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    execution: {
      async prepareTask() { return { accepted: true }; },
      async finalizeTask(_taskId: string, status: "completed" | "failed" | "cancelled") {
        finalizerStatuses.push(status);
        return { released: true, document: { filename: "partial.docx", bytes: new Uint8Array([80, 75, 3, 4]) } };
      },
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  await runtime.createTask({ text: "write partially", startBackend: "e2b", cloudDocument: true });
  for (let attempt = 0; attempt < 100 && !published.some((view) => view.status === "failed"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(finalizerStatuses, ["failed"]);
  assert.equal(finishInput?.status, "partial");
  const terminal = published.at(-1)!;
  assert.equal(terminal.status, "failed");
  assert.equal((terminal.lastResult as { delivery?: unknown }).delivery, "cloud-document-unavailable");
  assert.equal((terminal.lastResult as { outcome?: unknown }).outcome, "partial");
  await runtime.close();
});

test("cancelling a cloud task finalizes release without projecting a downloadable result", async () => {
  let state: TaskView = { taskId: "runtime-cloud-cancel", status: "active", revision: 0, controlGeneration: 0, cloudDocument: true, facts: [] };
  const finalizerStatuses: string[] = [];
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return state; },
      async view() { return state; },
      async command() { state = { ...state, status: "cancelled", lastResult: { outcome: "cancelled", text: "user cancelled", checkedAt: Date.now(), source: "task" } }; return { accepted: true, view: state }; },
      async close() {},
    },
    agent: {
      async next() { await new Promise((resolve) => setTimeout(resolve, 20)); return { requestId: "late-cloud-finish", proposal: { kind: "finish" as const, taskId: state.taskId, revision: state.revision, generation: state.controlGeneration, result: { status: "success", summary: "late model claim" } } }; },
      pause() {},
      cancel() {},
      forget() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    execution: {
      async prepareTask() { return { accepted: true }; },
      async finalizeTask(_taskId: string, status: "completed" | "failed" | "cancelled") { finalizerStatuses.push(status); return { released: true }; },
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  await runtime.createTask({ text: "write", startBackend: "e2b", cloudDocument: true });
  await runtime.command({ type: "cancel", taskId: state.taskId, commandId: "cancel-cloud", pairingId: "phone-1" });
  assert.deepEqual(finalizerStatuses, ["cancelled"]);
  const cancelled = published.at(-1)!;
  assert.equal((cancelled.lastResult as { delivery?: unknown }).delivery, "cloud-document-unavailable");
  assert.match(String((cancelled.lastResult as { text?: unknown }).text), /已取消/u);
  await runtime.close();
});

test("an in-flight cloud export cannot finish after a cancel or revision", async () => {
  const runScenario = async (commandType: "cancel" | "revise"): Promise<{ state: TaskView; published: readonly TaskView[]; statuses: readonly string[] }> => {
    let state: TaskView = { taskId: `runtime-cloud-race-${commandType}`, status: "active", revision: 0, controlGeneration: 0, cloudDocument: true, facts: [] };
    let modelCalls = 0;
    let releaseExport!: () => void;
    let exportStarted!: () => void;
    const exportGate = new Promise<void>((resolve) => { releaseExport = resolve; });
    const started = new Promise<void>((resolve) => { exportStarted = resolve; });
    const statuses: string[] = [];
    const published: TaskView[] = [];
    const services = {
      task: {
        async create() { return state; },
        async view() { return state; },
        async command(command: { type: string }) {
          state = command.type === "cancel"
            ? { ...state, status: "cancelled", lastResult: { outcome: "cancelled", text: "cancelled", checkedAt: Date.now(), source: "task" } }
            : { ...state, revision: state.revision + 1, controlGeneration: state.controlGeneration + 1, status: "active" };
          return { accepted: true, view: state };
        },
        async close() {},
      },
      agent: {
        async next(input: { task: TaskView }) {
          modelCalls += 1;
          if (modelCalls > 1) return { requestId: "race-follow-up", proposal: { kind: "clarify" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, question: "unused" } };
          return { requestId: "race-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "late finish" } } };
        },
        pause() {},
        cancel() {},
        forget() {},
        async close() {},
      },
      review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
      execution: {
        async prepareTask() { return { accepted: true }; },
        async finalizeTask(_taskId: string, status: "completed" | "failed" | "cancelled") {
          statuses.push(status);
          if (status === "completed") {
            exportStarted();
            await exportGate;
            return { released: true, document: { filename: "late.docx", bytes: new Uint8Array([80, 75, 3, 4]) } };
          }
          return { released: true };
        },
        async releaseTask() {},
        async stop() { return { confirmed: true }; },
        async execute() { return { status: "blocked" as const }; },
        async health() { return {}; },
        async close() {},
      },
      verifier: { async verify() { return { status: "unconfirmed" as const }; } },
      interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
    } as unknown as HostServices;
    const runtime = new HostRuntime(services);
    await runtime.createTask({ text: "race", startBackend: "e2b", cloudDocument: true });
    await started;
    await runtime.command(commandType === "cancel"
      ? { type: "cancel", taskId: state.taskId, commandId: "race-cancel", pairingId: "race-phone" }
      : { type: "revise", taskId: state.taskId, commandId: "race-revise", pairingId: "race-phone", text: "改口后的任务" });
    releaseExport();
    for (let attempt = 0; attempt < 100 && state.status === "active" && commandType === "cancel"; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    await runtime.close();
    return { state, published, statuses };
  };

  const cancelled = await runScenario("cancel");
  assert.equal(cancelled.state.status, "cancelled");
  assert.equal(cancelled.published.some((view) => (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready"), false);
  const revised = await runScenario("revise");
  assert.equal(revised.state.revision, 1);
  assert.equal(revised.state.status, "active");
  assert.equal(revised.published.some((view) => (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready"), false);
});

test("real TaskPort and SQLite retain finish evidence and reject a cloud result without it", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "lightspeaker-cloud-sqlite-"));
  const calls: string[] = [];
  let exportCount = 0;
  const makeSession = (id: string, cloudDocument?: HostBackendSession["cloudDocument"]): HostBackendSession => {
    const descriptor = { id, version: "test", kind: id === "e2b" ? "cloud" as const : "browser" as const, environmentId: `${id}-sqlite-environment` };
    const capabilities = { backendId: id, version: "test", observe: { scopes: ["workspace"] as const, supportsText: false, supportsStructured: false, supportsScreenshot: true }, actions: [] };
    const execution = {
      async execute() { return { status: "blocked" as const }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() { calls.push(`close:${id}`); },
    };
    return {
      descriptor,
      capabilities,
      agentBrowser: { capabilities: () => capabilities, async observeForAgent() { return { id: `${id}-observation`, summary: id, complete: true, fields: {} }; } },
      execution,
      review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
      verifier: { async verify() { return { status: "unconfirmed" as const }; } },
      ...(cloudDocument === undefined ? {} : { cloudDocument }),
      close: async () => execution.close(),
    } as unknown as HostBackendSession;
  };
  const edge = makeSession("edge");
  const cloud = makeSession("e2b", {
    async prepare(taskId, ownerId) { calls.push(`prepare:${taskId}:${ownerId}`); },
    async exportDocument(taskId, ownerId) {
      calls.push(`export:${taskId}:${ownerId}`);
      exportCount += 1;
      return exportCount === 3 ? undefined : { filename: `${taskId}.docx`, bytes: new Uint8Array([80, 75, 3, 4]) };
    },
  });
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "e2b", descriptor: { id: "e2b", version: "test", kind: "cloud" }, async create() { return cloud; } },
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error(`unknown:${id}`); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const task = createTaskPort({ config: { dataDir } });
  const hostTask = task as unknown as HostServices["task"];
  const manager = new HostBackendManager(registry, { config: { backend: "edge", autoStartBackend: true } as any, task: hostTask }, "edge", undefined, { lazy: true });
  const published: TaskView[] = [];
  const services = {
    task: hostTask,
    agent: {
      async next(input: { task: TaskView }) {
        const evidence = input.task.userRequest === "真实证据任务"
          ? { source: "browser-observation", taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, observationId: `${input.task.taskId}-observation`, sourceUrl: "https://writer.example/document", complete: true, sourceKinds: ["authorized-screen"], sourceLocated: true, relevant: true }
          : undefined;
        return { requestId: `${input.task.taskId}-finish`, proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "模型完成", ...(evidence === undefined ? {} : { evidence }) } } };
      },
      forget() {},
      cancel() {},
      async close() {},
    },
    review: manager,
    execution: manager,
    verifier: manager,
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  const waitForTerminal = async (taskId: string): Promise<TaskView> => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const view = await task.view(taskId) as unknown as TaskView | undefined;
      if (view !== undefined && ["succeeded", "completed", "failed", "cancelled"].includes(view.status)) return view;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error(`SQLite task did not terminate: ${taskId}`);
  };
  try {
    const success = await runtime.createTask({ text: "真实证据任务", pairingId: "sqlite-cloud", startBackend: "e2b", cloudDocument: true });
    const completed = await waitForTerminal(success.taskId);
    assert.equal(completed.status, "succeeded");
    assert.ok(completed.facts?.some((fact) => fact.key === "task.completion.evidence"));
    assert.deepEqual(manager.getCloudDocument(success.taskId), { filename: `${success.taskId}.docx`, bytes: new Uint8Array([80, 75, 3, 4]) });
    assert.ok(published.some((view) => view.taskId === success.taskId && (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready"));

    const exportOnly = await runtime.createTask({ text: "无观察但有导出", pairingId: "sqlite-cloud", startBackend: "e2b", cloudDocument: true });
    const exportOnlyCompleted = await waitForTerminal(exportOnly.taskId);
    assert.equal(exportOnlyCompleted.status, "succeeded");
    const exportOnlyEvidence = exportOnlyCompleted.facts?.find((fact) => fact.key === "task.completion.evidence")?.value as { source?: unknown } | undefined;
    assert.equal(exportOnlyEvidence?.source, "cloud-document-export");
    assert.ok(published.some((view) => view.taskId === exportOnly.taskId && (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready"));

    const rejected = await runtime.createTask({ text: "导出失败负例", pairingId: "sqlite-cloud", startBackend: "e2b", cloudDocument: true });
    const failed = await waitForTerminal(rejected.taskId);
    assert.equal(failed.status, "failed");
    assert.equal(published.some((view) => view.taskId === rejected.taskId && (view.lastResult as { delivery?: unknown } | undefined)?.delivery === "cloud-document-ready"), false);
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("ordinary E2B tasks release their sandbox on success, cancel, and failure without document delivery", async () => {
  const runScenario = async (scenario: "success" | "cancel" | "fail"): Promise<readonly string[]> => {
    let state: TaskView = { taskId: `runtime-ordinary-${scenario}`, status: "active", revision: 0, controlGeneration: 0, facts: [] };
    const finalizerStatuses: string[] = [];
    const services = {
      task: {
        async create() { return state; },
        async view() { return state; },
        async command() { state = { ...state, status: "cancelled", lastResult: { outcome: "cancelled", text: "cancelled", checkedAt: Date.now(), source: "task" } }; return { accepted: true, view: state }; },
        async finish() { state = { ...state, status: "succeeded", lastResult: { outcome: "succeeded", text: "ordinary complete", checkedAt: Date.now(), source: "task" } }; return { accepted: true, view: state }; },
        async fail(_taskId: string, reason: string) { state = { ...state, status: "failed", lastResult: { outcome: "failed", text: reason, checkedAt: Date.now(), source: "task" } }; },
        async close() {},
      },
      agent: {
        async next() {
          if (scenario === "fail") throw new Error("ordinary model failure");
          if (scenario === "cancel") await new Promise((resolve) => setTimeout(resolve, 20));
          return { requestId: `ordinary-${scenario}`, proposal: { kind: "finish" as const, taskId: state.taskId, revision: state.revision, generation: state.controlGeneration, result: { status: "success", summary: "ordinary model result" } } };
        },
        pause() {},
        cancel() {},
        forget() {},
        async close() {},
      },
      review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
      execution: {
        async prepareTask() { return { accepted: true }; },
        async finalizeTask(_taskId: string, status: "completed" | "failed" | "cancelled") { finalizerStatuses.push(status); return { released: true }; },
        async stop() { return { confirmed: true }; },
        async execute() { return { status: "blocked" as const }; },
        async health() { return {}; },
        async close() {},
      },
      verifier: { async verify() { return { status: "unconfirmed" as const }; } },
      interaction: { async publish() {}, async close() {} },
    } as unknown as HostServices;
    const runtime = new HostRuntime(services);
    await runtime.createTask({ text: "ordinary cloud desktop", startBackend: "e2b" });
    if (scenario === "cancel") await runtime.command({ type: "cancel", taskId: state.taskId, commandId: `cancel-${scenario}`, pairingId: "phone-ordinary" });
    for (let attempt = 0; attempt < 100 && finalizerStatuses.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    await runtime.close();
    return finalizerStatuses;
  };

  assert.deepEqual(await runScenario("success"), ["completed"]);
  assert.deepEqual(await runScenario("cancel"), ["cancelled"]);
  assert.deepEqual(await runScenario("fail"), ["failed"]);
});
