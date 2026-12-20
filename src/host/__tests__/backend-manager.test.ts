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
  assert.equal((switched.observation as any).summary, "cua [backend=cua; epoch=1]");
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
