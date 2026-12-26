import assert from "node:assert/strict";
import { test } from "node:test";
import { HostBackendManager } from "../backend-manager.js";
import type { HostBackendFactory, HostBackendSession } from "../backend-contracts.js";

function makeSession(id: string, calls: string[]): HostBackendSession {
  const descriptor = { id, version: "test", kind: id === "cua" ? "native" as const : "browser" as const, environmentId: `${id}-env` };
  const capabilities = {
    backendId: id,
    version: "test",
    observe: { scopes: ["page"] as const, supportsText: true, supportsStructured: true, supportsScreenshot: false },
    actions: [],
  };
  const execution = {
    async execute() { calls.push(`${id}:execute`); return { status: "executed" as const }; },
    async stop() { return { confirmed: true }; },
    async health() { return { id }; },
    async close() { calls.push(`${id}:close`); },
    ...(id === "edge" ? {
      async prepareForDesktopSwitch() { calls.push("edge:minimize"); return { action: "minimized" as const, changed: true }; },
      async restoreAfterDesktopSwitch() { calls.push("edge:restore"); return { action: "restored" as const, changed: true, activated: true }; },
    } : {}),
  };
  const agentBrowser = {
    capabilities: () => capabilities,
    async observeForAgent() { calls.push(`${id}:observe`); return { id: `${id}-observation`, summary: `${id} current`, complete: true }; },
  };
  return {
    descriptor,
    capabilities,
    agentBrowser,
    execution,
    review: { async evaluate() { return { kind: "allow" as const, effect: "read" as const, permit: {} }; } },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    close: async () => execution.close(),
  } as unknown as HostBackendSession;
}

function registry(calls: string[]) {
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { calls.push("edge:create"); return makeSession("edge", calls); } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { calls.push("cua:create"); return makeSession("cua", calls); } },
  ];
  return {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error(`unknown:${id}`); })(),
    create: async (id: string | undefined, context: any) => (await (factories.find((factory) => factory.id === id) ?? (() => { throw new Error(`unknown:${id}`); })()).create(context)),
  } as any;
}

function task(taskId: string) {
  return { taskId, revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
}

function switchProposal(taskId: string, backend: string) {
  return { kind: "act" as const, taskId, revision: 0, generation: 0, action: { steps: [{ id: `select-${backend}`, action: "switch_app", effect: "read", arguments: { backend }, target: {} }] } };
}

test("lazy auto route gives the model only a route placeholder and starts a backend on first selection", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  const current = task("auto-route");

  const capabilities = manager.capabilities(current.taskId);
  const switchAction = capabilities.actions.find((action) => action.name === "switch_app");
  assert.deepEqual((switchAction?.inputSchema as any)?.properties?.backend?.enum, ["edge", "cua"]);
  assert.equal((switchAction?.inputSchema as any)?.properties?.app, undefined, "first route choice must not expose app keyword routing");
  const pending = await manager.observeForAgent(current, new AbortController().signal);
  assert.match(pending.summary, /尚未选择操作环境/u);
  assert.equal(calls.length, 0, "auto route must not start Edge or CUA before the choice");

  const routed = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "cua"), signal: new AbortController().signal });
  assert.equal(routed.status, "executed");
  assert.deepEqual(calls, ["cua:create"]);
  assert.equal((routed.receipt as any).from, "unselected");
  assert.equal((routed.receipt as any).to, "cua");
  await manager.observeForAgent(current, new AbortController().signal);
  assert.deepEqual(calls, ["cua:create", "cua:observe"]);
  await manager.close();
});

test("first Edge selection performs the managed visible-window handoff", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  const current = task("first-edge");
  const routed = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "edge"), signal: new AbortController().signal });
  assert.equal(routed.status, "executed");
  assert.deepEqual(calls, ["edge:create", "edge:restore"]);
  assert.deepEqual((routed.receipt as any).managedWindow, { action: "restored", changed: true, activated: true });
  assert.equal((routed.receipt as any).from, "unselected");
  assert.equal((routed.receipt as any).to, "edge");
  await manager.close();
});

test("direct task start chooses an environment without a model routing turn and invalid choices stay recoverable", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  const direct = await manager.prepareTask("direct-cua", "cua");
  assert.equal(direct.accepted, true);
  assert.deepEqual(calls, ["cua:create"]);
  const directObservation = await manager.observeForAgent(task("direct-cua"), new AbortController().signal);
  assert.match(directObservation.summary, /cua current/u);

  const invalid = await manager.prepareTask("invalid", "bogus" as any);
  assert.equal(invalid.accepted, false);
  assert.equal(calls.includes("edge:create"), false);
  const rejected = await manager.review({ task: task("invalid-review"), proposal: switchProposal("invalid-review", "not-a-backend"), signal: new AbortController().signal });
  assert.equal(rejected.kind, "stop");
  const auto = await manager.prepareTask("auto", "auto");
  assert.equal(auto.accepted, true);
  assert.match((await manager.observeForAgent(task("auto"), new AbortController().signal)).summary, /尚未选择操作环境/u);
  await manager.close();
});

test("switching back restores only the managed Edge session and can be cancelled before startup", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  const current = task("handoff");
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "edge"), signal: aborted.signal });
  assert.equal(cancelled.status, "blocked");
  assert.equal(calls.length, 0);
  assert.equal((await manager.execute({ task: current, proposal: switchProposal(current.taskId, "cua"), signal: new AbortController().signal })).status, "executed");
  assert.equal((await manager.execute({ task: current, proposal: switchProposal(current.taskId, "edge"), signal: new AbortController().signal })).status, "executed");
  assert.deepEqual(calls, ["cua:create", "edge:create", "edge:restore"]);
  await manager.close();
});

test("an unbound task can reuse an existing session and still performs the active Edge handoff", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  const first = task("first-session");
  await manager.execute({ task: first, proposal: switchProposal(first.taskId, "cua"), signal: new AbortController().signal });
  await manager.execute({ task: first, proposal: switchProposal(first.taskId, "edge"), signal: new AbortController().signal });
  await manager.execute({ task: first, proposal: switchProposal(first.taskId, "cua"), signal: new AbortController().signal });
  const second = task("second-session");
  assert.match((await manager.observeForAgent(second, new AbortController().signal)).summary, /尚未选择操作环境/u);
  const selected = await manager.execute({ task: second, proposal: switchProposal(second.taskId, "edge"), signal: new AbortController().signal });
  assert.equal(selected.status, "executed");
  assert.equal(calls.filter((call) => call === "edge:restore").length, 2, "existing Edge should restore when the second task selects it");
  await manager.close();
});

test("each consecutive task selecting Edge restores its window, including after a previous Edge task", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  for (const id of ["first", "next"]) {
    const current = task(id);
    await manager.prepareTask(id, "auto");
    assert.equal((await manager.execute({ task: current, proposal: switchProposal(id, "edge"), signal: new AbortController().signal })).status, "executed");
    await manager.finalizeTask(id);
  }
  assert.equal((await manager.prepareTask("manual", "edge")).accepted, true);
  assert.deepEqual(calls, ["edge:create", "edge:restore", "edge:restore", "edge:restore"]);
  await manager.close();
});

test("a failed explicit Edge handoff is not a successfully prepared task", async () => {
  const calls: string[] = [];
  const edge = makeSession("edge", calls);
  edge.execution.restoreAfterDesktopSwitch = async () => ({ action: "unchanged", changed: false, activated: false, visible: false });
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", edge, { lazy: true });
  const prepared = await manager.prepareTask("manual", "edge");
  assert.equal(prepared.accepted, false);
  assert.equal(manager.capabilities("manual").backendId, "backend-selection");
  await manager.close();
});

test("lost Edge rotates once on a read and cannot verify or repeat the old action in the new environment", async () => {
  const calls: string[] = [];
  let lost = false;
  const previous = makeSession("edge", calls);
  const disconnected = {
    ...previous,
    descriptor: { ...previous.descriptor, environmentId: "before-close" },
    get needsReconnect() { return lost; },
  };
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge" } as any, task: {} as any }, "edge", disconnected);
  const current = task("lost-browser");
  const signal = new AbortController().signal;
  const before = await manager.observeForAgent(current, signal);
  const action = { task: current, signal, proposal: { ...switchProposal(current.taskId, "edge"),
    action: { steps: [{ id: "one", action: "click", operationId: "click-1", arguments: {}, target: {}, effect: "read" }] } } } as any;
  const execution = await manager.execute(action);
  lost = true;
  assert.equal((await manager.execute(action)).status, "blocked");
  const [left, right] = await Promise.all([manager.observeForAgent(current, signal), manager.observeForAgent(current, signal)]);
  assert.equal(manager.projectObservation(before, current.taskId), undefined);
  assert.equal(manager.descriptor(current.taskId).environmentId, "edge-env");
  assert.equal(left.id, right.id);
  assert.equal((await manager.verify({ ...action, execution })).status, "unconfirmed");
  for (const step of ["edge:create", "edge:close", "edge:execute"]) assert.equal(calls.filter(c => c === step).length, 1);
  await manager.close();
});

test("an aborted observation never relaunches a disconnected Edge session", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge" } as any, task: {} as any }, "edge", {
    ...makeSession("edge", calls), needsReconnect: true,
  });
  await assert.rejects(manager.observeForAgent(task("cancelled"), AbortSignal.abort()), /abort/i);
  assert.deepEqual(calls, []);
  await manager.close();
});

test("concurrent first choices serialize shared startup and Edge handoff without duplicating sessions", async () => {
  const calls: string[] = [];
  const manager = new HostBackendManager(registry(calls), { config: { backend: "edge", autoStartBackend: true } as any, task: {} as any }, "edge", undefined, { lazy: true });
  const first = task("concurrent-edge");
  const second = task("concurrent-cua");
  const [edge, cua] = await Promise.all([
    manager.execute({ task: first, proposal: switchProposal(first.taskId, "edge"), signal: new AbortController().signal }),
    manager.execute({ task: second, proposal: switchProposal(second.taskId, "cua"), signal: new AbortController().signal }),
  ]);
  assert.equal(edge.status, "executed");
  assert.equal(cua.status, "executed");
  assert.equal(calls.filter((call) => call === "edge:create").length, 1);
  assert.equal(calls.filter((call) => call === "cua:create").length, 1);
  assert.equal(calls.filter((call) => call === "edge:minimize").length, 1);
  await manager.close();
});
