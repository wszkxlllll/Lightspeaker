import test from "node:test";
import assert from "node:assert/strict";
import type { ActProposal, JsonValue } from "../../provider/contracts.js";
import { NativeHostFacade } from "../native-port.js";
import { NativeUiaBackendImpl } from "../../native/uia-backend.js";
import type { NativeUiaWorker, NativeUiaWorkerRequest, NativeUiaWorkerResponse, NativeWindowTarget } from "../../native/contracts.js";

const target: NativeWindowTarget = { applicationId: "fixture-app", pid: 8, hwnd: "800", displayName: "Synthetic app" };

class Worker implements NativeUiaWorker {
  public async request(request: NativeUiaWorkerRequest): Promise<NativeUiaWorkerResponse> {
    const raw = {
      operation: "observe" as const,
      target: { pid: target.pid, hwnd: target.hwnd },
      title: "Synthetic app",
      text: "A native document",
      textLength: 16,
      elements: [{ runtimeId: "doc", role: "Document", name: "Document", value: "A native document", enabled: true, offscreen: false, focused: true, actions: ["read" as const, "scroll" as const, "selectText" as const] }],
      complete: true,
      scope: request.operation === "observe" ? request.scope : "window" as const,
      offset: request.operation === "observe" ? request.offset : 0,
      limit: request.operation === "observe" ? request.limit : 96,
      totalCandidateCount: 1,
      matchingCandidateCount: 1,
      hasMore: false,
    };
    if (request.operation === "observe") return { ok: true, result: raw };
    return { ok: true, result: { operation: request.operation, target: raw.target, runtimeId: request.runtimeId, before: raw, after: raw, delivered: true, selectedText: "A native document" } };
  }
}

test("native host projection keeps UIA distinct from DOM and hides HWND/PID", async () => {
  const facade = new NativeHostFacade(new NativeUiaBackendImpl({ target, worker: new Worker(), authorize: () => ({ allowed: true }) }));
  const task = { taskId: "task-native", revision: 2, controlGeneration: 3 };
  const projected = await facade.observeForAgent(task, new AbortController().signal);
  assert.match(projected.summary, /Windows UIA/u);
  assert.ok(projected.fields?.["native:text"]);
  assert.ok(projected.fields?.["native:control:0"]);
  const serialized = JSON.stringify(projected);
  assert.doesNotMatch(serialized, /"pid"|"hwnd"/u);
  assert.doesNotMatch(serialized, /css|DOM|<input/iu);
});

test("native host executes only read-only scroll/selectText steps and records bounded receipts", async () => {
  const facade = new NativeHostFacade(new NativeUiaBackendImpl({ target, worker: new Worker(), authorize: () => ({ allowed: true }) }));
  const task = { taskId: "task-native", revision: 2, controlGeneration: 3 };
  const projected = await facade.observeForAgent(task, new AbortController().signal);
  const reference = String((projected.fields?.["native:control:0"] as Record<string, JsonValue>).reference);
  const result = await facade.execute(task, { kind: "act", steps: [{ id: "scroll", action: "scroll", effect: "read", arguments: { deltaY: 200 }, target: { reference } }] } satisfies ActProposal, new AbortController().signal);
  assert.equal(result.status, "executed");
  assert.equal((result.receipt as Record<string, unknown>).kind, "native-uia-batch");
  const write = await facade.execute(task, { kind: "act", steps: [{ id: "type", action: "type", effect: "draft", arguments: { text: "no" }, target: { reference } }] } satisfies ActProposal, new AbortController().signal);
  assert.equal(write.status, "blocked");
  assert.match(write.reason ?? "", /read-only/u);
});

test("native host rejects stale task bindings before any operation", async () => {
  const facade = new NativeHostFacade(new NativeUiaBackendImpl({ target, worker: new Worker(), authorize: () => ({ allowed: true }) }));
  const original = { taskId: "task-native", revision: 2, controlGeneration: 3 };
  const projected = await facade.observeForAgent(original, new AbortController().signal);
  const reference = String((projected.fields?.["native:control:0"] as Record<string, JsonValue>).reference);
  const result = await facade.execute({ taskId: original.taskId, revision: 3, controlGeneration: 3 }, { kind: "act", steps: [{ id: "scroll", action: "scroll", effect: "read", arguments: { deltaY: 1 }, target: { reference } }] } satisfies ActProposal, new AbortController().signal);
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /older task revision/u);
});

test("a batch cannot reuse an older native reference after a read-only UIA action changes the observation", async () => {
  const facade = new NativeHostFacade(new NativeUiaBackendImpl({ target, worker: new Worker(), authorize: () => ({ allowed: true }) }));
  const task = { taskId: "task-native", revision: 2, controlGeneration: 3 };
  const projected = await facade.observeForAgent(task, new AbortController().signal);
  const reference = String((projected.fields?.["native:control:0"] as Record<string, JsonValue>).reference);
  const result = await facade.execute(task, {
    kind: "act",
    steps: [
      { id: "first", action: "scroll", effect: "read", arguments: { deltaY: 100 }, target: { reference } },
      { id: "second", action: "scroll", effect: "read", arguments: { deltaY: 100 }, target: { reference } },
    ],
  } satisfies ActProposal, new AbortController().signal);
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /older observation/u);
});
