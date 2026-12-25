import assert from "node:assert/strict";
import { test } from "node:test";
import { HostBackendManager } from "../backend-manager.js";
import type { HostBackendFactory, HostBackendSession } from "../backend-contracts.js";
import type { ConfirmationImage } from "../../desktop/screenshot-crop.js";

const image: ConfirmationImage = { mediaType: "image/jpeg", dataBase64: "Y29uZmlybWF0aW9uLWltYWdl", width: 800, height: 450 };

test("manager forwards confirmation image lookup to the task-bound backend review", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls, { taskId: "task-image", approvalId: "approval-image", revision: 2, controlGeneration: 4, image });
  const manager = managerFor(edge);
  const found = await manager.confirmationImage({ taskId: "task-image", approvalId: "approval-image", revision: 2, controlGeneration: 4 });
  assert.deepEqual(found, image);
  assert.deepEqual(calls, ["edge:task-image:approval-image:2:4"]);
  assert.equal(await manager.confirmationImage({ taskId: "task-image", approvalId: "approval-image", revision: 3, controlGeneration: 4 }), undefined);
  await manager.close();
});

test("confirmation image lookup follows task backend binding and rejects an old approval after switching", async () => {
  const calls: string[] = [];
  const edge = session("edge", calls, { taskId: "task-switch-image", approvalId: "approval-edge", revision: 0, controlGeneration: 0, image });
  const cua = session("cua", calls, { taskId: "never-current", approvalId: "never-current", revision: 0, controlGeneration: 0, image });
  const manager = managerFor(edge, cua);
  const task = { taskId: "task-switch-image", revision: 0, controlGeneration: 0, status: "running", scope: { maxEffect: "commit", allowCommit: true, explicit: true }, facts: [] } as any;
  assert.deepEqual(await manager.confirmationImage({ taskId: task.taskId, approvalId: "approval-edge", revision: 0, controlGeneration: 0 }), image);
  const switched = await manager.execute({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: 0, generation: 0, action: { steps: [{ id: "route", action: "switch_app", effect: "read", arguments: { backend: "cua" }, target: {} }] } },
    signal: new AbortController().signal,
  });
  assert.equal(switched.status, "executed");
  assert.equal(await manager.confirmationImage({ taskId: task.taskId, approvalId: "approval-edge", revision: 0, controlGeneration: 0 }), undefined);
  assert.deepEqual(calls, ["edge:task-switch-image:approval-edge:0:0"]);
  await manager.close();
});

function managerFor(edge: HostBackendSession, cua?: HostBackendSession): HostBackendManager {
  const factories: HostBackendFactory[] = [
    { id: "edge", descriptor: { id: "edge", version: "test", kind: "browser" }, async create() { return edge; } },
    ...(cua === undefined ? [] : [{ id: "cua", descriptor: { id: "cua", version: "test", kind: "native" } as const, async create() { return cua; } }]),
  ];
  const registry = {
    list: () => factories,
    resolve: (id?: string) => factories.find((factory) => factory.id === id) ?? (() => { throw new Error("unknown backend"); })(),
    create: async (id: string | undefined, context: unknown) => (await registry.resolve(id).create(context)),
  } as any;
  return new HostBackendManager(registry, { config: { backend: "edge" } as any, task: {} as any }, "edge", edge);
}

function session(
  id: string,
  calls: string[],
  expected: { readonly taskId: string; readonly approvalId: string; readonly revision: number; readonly controlGeneration: number; readonly image?: ConfirmationImage },
): HostBackendSession {
  const descriptor = { id, version: "test", kind: id === "cua" ? "native" as const : "browser" as const, environmentId: `${id}-environment` };
  const capabilities = { backendId: id, version: "test", observe: { scopes: ["page"] as const, supportsText: true, supportsStructured: true, supportsScreenshot: false }, actions: [] };
  const execution = {
    async execute() { return { status: "executed" as const, receipt: { status: "performed" } }; },
    async stop() { return { confirmed: true }; },
    async health() { return {}; },
    async close() {},
  };
  const review = {
    async evaluate() { return { kind: "allow" as const, permit: undefined }; },
    async confirmationImage(input: { readonly taskId: string; readonly approvalId: string; readonly revision: number; readonly controlGeneration: number }) {
      if (input.taskId !== expected.taskId || input.approvalId !== expected.approvalId || input.revision !== expected.revision || input.controlGeneration !== expected.controlGeneration) return undefined;
      calls.push(`${id}:${input.taskId}:${input.approvalId}:${input.revision}:${input.controlGeneration}`);
      return expected.image;
    },
  };
  const agentBrowser = { capabilities: () => capabilities, async observeForAgent() { return { id: `${id}-observation`, summary: id, complete: true }; } };
  const verifier = { async verify() { return { status: "confirmed" as const }; } };
  return { descriptor, capabilities, agentBrowser, execution, review, verifier, close: async () => undefined } as unknown as HostBackendSession;
}
