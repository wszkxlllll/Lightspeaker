import assert from "node:assert/strict";
import { test } from "node:test";
import { HostBackendManager } from "../backend-manager.js";
import type { HostBackendFactory, HostBackendSession } from "../backend-contracts.js";

interface HandoffOptions {
  readonly prepare?: () => Promise<{ action: "minimized" | "unchanged"; changed: boolean; activated?: boolean; visible?: boolean; foreground?: boolean; reason?: string }>;
  readonly restore?: () => Promise<{ action: "restored" | "unchanged"; changed: boolean; activated?: boolean; visible?: boolean; foreground?: boolean; reason?: string }>;
}

function makeSession(id: string, calls: string[], handoff: HandoffOptions = {}): HostBackendSession {
  const descriptor = { id, version: "test", kind: id === "cua" ? "native" as const : "browser" as const, environmentId: `${id}-environment` };
  const capabilities = {
    backendId: id,
    version: "test",
    observe: { scopes: ["page"] as const, supportsText: true, supportsStructured: true, supportsScreenshot: false },
    actions: [],
  };
  const agentBrowser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      calls.push(`${id}-observe`);
      return { id: `${id}-observation-${calls.length}`, summary: id, complete: true };
    },
  };
  const execution = {
    async execute() { return { status: "executed" as const }; },
    async stop() { return { confirmed: true }; },
    async health() { return { marker: id }; },
    async close() { calls.push(`${id}-close`); },
    ...(handoff.prepare === undefined ? {} : { prepareForDesktopSwitch: async () => { calls.push(`${id}-minimize`); return handoff.prepare!(); } }),
    ...(handoff.restore === undefined ? {} : { restoreAfterDesktopSwitch: async () => { calls.push(`${id}-restore`); return handoff.restore!(); } }),
  };
  const review = { async evaluate() { return { kind: "allow" as const, effect: "read" as const, permit: {} }; } };
  const verifier = { async verify() { return { status: "confirmed" as const }; } };
  return { descriptor, capabilities, agentBrowser, execution, review, verifier, close: async () => execution.close() } as unknown as HostBackendSession;
}

function registryOf(factories: readonly HostBackendFactory[]) {
  return {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown backend"); })(),
    create: async (id: string | undefined, context: any) => (await (factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown backend"); })()).create(context)),
  } as any;
}

function task(taskId: string) {
  return { taskId, revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "read", allowCommit: false }, facts: [] } as any;
}

function switchProposal(taskId: string, backend: string) {
  return { kind: "act" as const, taskId, revision: 0, generation: 0, action: { steps: [{ id: `switch-${backend}`, action: "switch_app", effect: "read", arguments: { backend }, target: {} }] } };
}

test("Edge window handoff completes before CUA observation and restoration before Edge observation", async () => {
  const calls: string[] = [];
  const edge = makeSession("edge", calls, {
    prepare: async () => ({ action: "minimized", changed: true }),
    restore: async () => ({ action: "restored", changed: true, activated: true }),
  });
  const cua = makeSession("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { calls.push("cua-create"); return cua; } },
  ];
  const manager = new HostBackendManager(registryOf(factories), { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const current = task("window-handoff-order");

  const toCua = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "cua"), signal: new AbortController().signal });
  assert.equal(toCua.status, "executed");
  assert.equal(toCua.observation, undefined);
  assert.deepEqual(calls.slice(0, 2), ["edge-minimize", "cua-create"]);
  assert.deepEqual((toCua.receipt as any).managedWindow, { action: "minimized", changed: true });
  await manager.observeForAgent(current, new AbortController().signal);

  const toEdge = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "edge"), signal: new AbortController().signal });
  assert.equal(toEdge.status, "executed");
  assert.equal(toEdge.observation, undefined);
  assert.deepEqual(calls.slice(3), ["edge-restore"]);
  assert.deepEqual((toEdge.receipt as any).managedWindow, { action: "restored", changed: true, activated: true });
  await manager.observeForAgent(current, new AbortController().signal);
  assert.deepEqual(calls.slice(3), ["edge-restore", "edge-observe"]);
  await manager.close();
});

test("window handoff failure is reported as unchanged and never blocks the route or falsely claims activation", async () => {
  const calls: string[] = [];
  const edge = makeSession("edge", calls, {
    prepare: async () => { throw new Error("CDP permission denied"); },
    restore: async () => { throw new Error("window was closed"); },
  });
  const cua = makeSession("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const manager = new HostBackendManager(registryOf(factories), { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const current = task("window-handoff-failure");

  const toCua = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "cua"), signal: new AbortController().signal });
  assert.equal(toCua.status, "executed");
  assert.deepEqual((toCua.receipt as any).managedWindow, { action: "unchanged", changed: false, reason: "CDP permission denied" });
  assert.equal((toCua.receipt as any).foregroundChanged, "not-requested");
  assert.equal(toCua.observation, undefined);
  assert.deepEqual(calls, ["edge-minimize"]);
  await manager.observeForAgent(current, new AbortController().signal);
  assert.deepEqual(calls, ["edge-minimize", "cua-observe"]);

  const toEdge = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "edge"), signal: new AbortController().signal });
  assert.equal(toEdge.status, "uncertain");
  assert.equal(toEdge.observation, undefined);
  assert.deepEqual((toEdge.receipt as any).managedWindow, { action: "unchanged", changed: false, activated: false, reason: "window was closed" });
  assert.equal((toEdge.receipt as any).routeChanged, false);
  assert.deepEqual(calls, ["edge-minimize", "cua-observe", "edge-restore"]);
  await manager.observeForAgent(current, new AbortController().signal);
  assert.deepEqual(calls, ["edge-minimize", "cua-observe", "edge-restore", "cua-observe"]);
  assert.equal(manager.capabilities(current.taskId).backendId, "cua");
  await manager.close();
});

test("headless or external Edge execution has no window handoff capability", async () => {
  const calls: string[] = [];
  const edge = makeSession("edge", calls);
  const cua = makeSession("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const manager = new HostBackendManager(registryOf(factories), { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const result = await manager.execute({ task: task("window-handoff-unavailable"), proposal: switchProposal("window-handoff-unavailable", "cua"), signal: new AbortController().signal });
  assert.equal(result.status, "executed");
  assert.deepEqual((result.receipt as any).managedWindow, { action: "unchanged", changed: false, reason: "managed visible Edge handoff is unavailable" });
  assert.equal(result.observation, undefined);
  assert.deepEqual(calls, []);
  await manager.close();
});

test("visible but non-foreground Edge remains routable with truthful native state", async () => {
  const calls: string[] = [];
  const edge = makeSession("edge", calls, {
    restore: async () => ({ action: "restored", changed: true, activated: false, visible: true, foreground: false, reason: "managed Edge window is visible but not foreground" }),
  });
  const cua = makeSession("cua", calls);
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    { id: "cua", descriptor: { id: "cua", version: "test", kind: "native" }, async create() { return cua; } },
  ];
  const manager = new HostBackendManager(registryOf(factories), { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
  const current = task("window-visible-background");
  await manager.execute({ task: current, proposal: switchProposal(current.taskId, "cua"), signal: new AbortController().signal });
  const toEdge = await manager.execute({ task: current, proposal: switchProposal(current.taskId, "edge"), signal: new AbortController().signal });
  assert.equal(toEdge.status, "executed");
  assert.equal((toEdge.receipt as any).routeChanged, true);
  assert.deepEqual((toEdge.receipt as any).managedWindow, {
    action: "restored",
    changed: true,
    activated: false,
    visible: true,
    foreground: false,
    reason: "managed Edge window is visible but not foreground",
  });
  assert.equal(manager.capabilities(current.taskId).backendId, "edge");
  await manager.close();
});
