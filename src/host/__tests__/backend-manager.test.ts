import assert from "node:assert/strict";
import { test } from "node:test";
import { HostBackendManager } from "../backend-manager.js";
import type { HostBackendFactory, HostBackendSession } from "../backend-contracts.js";

function session(id: string, calls: string[]): HostBackendSession {
  const descriptor = { id, version: "test", kind: "browser" as const, environmentId: id + "-environment" };
  const capabilities = { backendId: id, version: "test", observe: { scopes: ["page"] as const, supportsText: true, supportsStructured: true, supportsScreenshot: false }, actions: [] };
  const agentBrowser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: id + "-observation", summary: id, complete: true }; },
  };
  const execution = {
    marker: id,
    async execute(this: { marker: string }) { calls.push("execute:" + this.marker); return { status: "executed" as const, receipt: { operationId: "op-" + id } }; },
    async stop() { return { confirmed: true }; },
    resume(this: { marker: string }) { calls.push("resume:" + this.marker); },
    async health() { return { marker: id }; },
    async close() { calls.push("close:" + id); },
  };
  const review = {
    marker: id,
    async evaluate(this: { marker: string }) { calls.push("review:" + this.marker); return { kind: "allow" as const, permit: {} }; },
    async decide(this: { marker: string }) { calls.push("decide:" + this.marker); return { accepted: true, permit: {} }; },
    async authorize(this: { marker: string }) { calls.push("authorize:" + this.marker); return { authorized: true }; },
  };
  const verifier = { marker: id, async verify(this: { marker: string }) { calls.push("verify:" + this.marker); return { status: "confirmed" as const }; } };
  return { descriptor, capabilities, agentBrowser, execution, review, verifier, close: async () => execution.close() } as unknown as HostBackendSession;
}

test("backend manager preserves method receivers and switches with a fresh observation", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const cua = session("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: {} as any, task: {} as any }, "edge", edge);
  const task = { taskId: "task", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
  await manager.review({ task, proposal: { kind: "act", taskId: "task", revision: 0, generation: 0, action: { steps: [{ id: "x", action: "click", effect: "read", arguments: {}, target: {} }] } }, signal: new AbortController().signal });
  assert.ok(calls.includes("review:edge"));
  const switched = await manager.execute({ task, proposal: { kind: "act", taskId: "task", revision: 0, generation: 0, action: { steps: [{ id: "s", action: "switch_app", effect: "read", arguments: { backend: "cua" }, target: {} }] } }, signal: new AbortController().signal });
  assert.equal(switched.status, "executed");
  assert.equal(switched.observation, undefined);
  const taskB = { ...task, taskId: "task-b" };
  assert.equal(manager.capabilities("task").backendId, "cua");
  assert.equal(manager.capabilities(taskB.taskId).backendId, "edge");
  manager.resume(3, "task");
  assert.ok(calls.includes("resume:cua"));
  await manager.close();
});

test("unbound recovery stays unconfirmed when more than one backend is configured", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const cua = session("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: {} as any, task: {} as any }, "edge", edge);
  const task = { taskId: "recovered", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
  const result = await manager.verify({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "old", action: "click", operationId: "missing-operation", effect: "read", arguments: {}, target: {} }] } },
    signal: new AbortController().signal,
  } as any);
  assert.equal(result.status, "unconfirmed");
  assert.deepEqual(calls, []);
  await manager.close();
});

test("registered remote CDP is not an Edge switch target or recovery candidate", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const remote = session("remote-cdp", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "remote-cdp", descriptor: { id: "remote-cdp", version: "test", kind: "browser" }, async create() { return remote; } },
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const action = manager.capabilities().actions.find((candidate) => candidate.name === "switch_app");
  assert.equal((action?.inputSchema as any)?.properties?.backend?.enum, undefined);
  const task = { taskId: "edge-recovered", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
  const result = await manager.verify({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "old", action: "click", operationId: "missing-operation", effect: "read", arguments: {}, target: {} }] } },
    signal: new AbortController().signal,
  } as any);
  assert.equal(result.status, "confirmed");
  assert.deepEqual(calls, ["verify:edge"]);
  await manager.close();
});

test("manager does not expose switch_app when no alternate environment is enabled", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const factories: HostBackendFactory[] = [{ id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } }];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  assert.equal(manager.capabilities().actions.some((candidate) => candidate.name === "switch_app"), false);
  await manager.close();
});

test("same backend switch is blocked instead of being reported as a changed environment", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const factories: HostBackendFactory[] = [{ id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } }];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const task = { taskId: "same", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
  const result = await manager.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "same", action: "switch_app", effect: "read", arguments: { backend: "edge" }, target: {} }] } }, signal: new AbortController().signal });
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /HOST_BACKEND_ALREADY_ACTIVE/u);
  await manager.close();
});

test("application intent only routes to CUA and leaves foreground activation to visual observe/act", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const cua = session("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const task = { taskId: "app-intent", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
  const result = await manager.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "app", action: "switch_app", effect: "read", arguments: { app: "notepad" }, target: {} }] } }, signal: new AbortController().signal });
  assert.equal(result.status, "executed");
  assert.equal((result.receipt as any).routeChanged, true);
  assert.equal((result.receipt as any).foregroundChanged, "unknown");
  assert.equal((result.receipt as any).applicationActivation, "visual-required");
  assert.equal(result.observation, undefined);
  const routedVerification = await manager.verify({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "app-route-verify", action: "switch_app", effect: "read", arguments: { app: "notepad" }, target: {} }] } }, execution: result, signal: new AbortController().signal } as any);
  assert.equal(routedVerification.status, "confirmed");
  assert.equal((routedVerification.result as any).routeChanged, true);
  assert.equal((routedVerification.result as any).foregroundChanged, "unknown");
  assert.equal((routedVerification.result as any).applicationIntent, "notepad");

  const repeated = await manager.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "app-again", action: "switch_app", effect: "read", arguments: { app: "notepad" }, target: {} }] } }, signal: new AbortController().signal });
  assert.equal(repeated.status, "executed");
  assert.equal((repeated.receipt as any).routeChanged, false);
  assert.equal((repeated.receipt as any).foregroundChanged, false);
  assert.equal((repeated.receipt as any).applicationActivation, "visual-required");
  assert.equal(repeated.observation, undefined);
  const verification = await manager.verify({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "app-verify", action: "switch_app", effect: "read", arguments: { app: "notepad" }, target: {} }] } }, execution: repeated, signal: new AbortController().signal } as any);
  assert.equal(verification.status, "confirmed");
  assert.equal((verification.result as any).noOp, true);
  await manager.close();
});

test("late observation from the previous backend cannot repopulate the current image cache", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  const cua = session("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const task = { taskId: "late-image", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
  await manager.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "route", action: "switch_app", effect: "read", arguments: { backend: "cua" }, target: {} }] } }, signal: new AbortController().signal });
  const old = { id: "old-edge-image", summary: "old edge", complete: true, fields: { "backend.id": { value: "edge" }, "backend.environmentId": { value: "edge-environment" }, "backend.epoch": { value: 0 } } };
  manager.rememberObservationForTaskId(task.taskId, old);
  assert.equal(manager.projectObservation(old, task.taskId), undefined);
  await manager.close();
});

test("manager binds a cached native observation before exposing it to Agent", () => {
  const calls: string[] = [];
  const edge = session("edge", calls);
  edge.agentBrowser.projectObservation = () => ({ id: "cached-edge", summary: "cached", complete: true, fields: {} });
  const factories: HostBackendFactory[] = [{ id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } }];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown"); })(),
    create: async (id: string | undefined, context: any) => (await registry.resolve(id).create(context)),
  } as any;
  const manager = new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const projected = manager.projectObservation({ observationId: "raw-native" }, "cached-task");
  assert.equal((projected?.fields?.["backend.id"] as any)?.value, "edge");
  assert.equal((projected?.fields?.["backend.environmentId"] as any)?.value, "edge-environment");
  assert.equal((projected?.fields?.["backend.epoch"] as any)?.value, 0);
});
