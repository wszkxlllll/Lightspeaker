import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

test("a revise arriving while the old model turn unwinds starts the new revision after cleanup", async () => {
  let current: TaskView = { taskId: "task-revise", status: "active", revision: 0, controlGeneration: 0, userRequest: "first" };
  let modelCalls = 0;
  let finished = false;
  let releaseFirst!: () => void;
  const firstTurn = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async command(command: { type: string; text?: string }) {
        if (command.type === "revise") current = { ...current, status: "active", revision: 1, controlGeneration: 1, userRequest: command.text ?? "" };
        return { accepted: true, view: current };
      },
      async finish() { finished = true; current = { ...current, status: "completed" }; },
      async close() {},
    },
    agent: {
      async next(input: { signal: AbortSignal }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          input.signal.addEventListener("abort", () => { releaseFirst(); }, { once: true });
          await firstTurn;
          throw new Error("old turn aborted");
        }
        return { requestId: "new-response", proposal: { kind: "finish" as const, taskId: current.taskId, revision: current.revision, generation: current.controlGeneration, result: { status: "success", summary: "verified read" } } };
      },
      cancel() {},
      async close() {},
    },
    execution: {
      async stop() { return { confirmed: true }; },
      resume() {},
      async execute() { return { status: "blocked" as const }; },
      async health() { return { ready: true }; },
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; } },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "first", pairingId: "device-1" });
  await waitFor(() => modelCalls === 1);
  const revised = await runtime.command({ type: "revise", taskId: current.taskId, commandId: "revise-1", pairingId: "device-1", text: "second" });
  assert.equal(revised.accepted, true);
  await waitFor(() => finished);
  assert.equal(modelCalls, 2);
  assert.equal(current.revision, 1);
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!predicate()) throw new Error("timed out waiting for HostRuntime revision restart");
}
