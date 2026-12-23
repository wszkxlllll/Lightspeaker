import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

function timeoutError(phase: "first_response" | "stream_idle" = "first_response"): Error {
  const error = new Error("OpenAI request timed out.") as Error & Record<string, unknown>;
  error.code = "OPENAI_REQUEST_TIMEOUT";
  error.retryable = true;
  error.category = "model_timeout";
  error.telemetry = { phase, elapsedMs: 12, requestBytes: 480, responseBytes: phase === "stream_idle" ? 64 : 0 };
  return error;
}

function networkError(): Error {
  const error = new Error("OpenAI network request failed.") as Error & Record<string, unknown>;
  error.code = "OPENAI_NETWORK_ERROR";
  error.retryable = true;
  error.category = "model_network";
  error.telemetry = { elapsedMs: 12, requestBytes: 480, responseBytes: 0 };
  return error;
}

function finishProposal(task: TaskView) {
  return {
    kind: "finish" as const,
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    result: { status: "success" as const, summary: "已读到当前页面。", delivery: "answer" as const },
  };
}

function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error("timed out waiting for model recovery"));
      setTimeout(poll, 2);
    };
    poll();
  });
}

function makeServices(
  next: (input: { task: TaskView; call: number; signal: AbortSignal }) => Promise<unknown>,
  initial: TaskView = { taskId: "model-recovery-task", status: "active", revision: 0, controlGeneration: 0, userRequest: "read" },
  runtimeOptions: { modelSoftDeadlineMs?: number; modelWaitReminderMs?: number } = {},
) {
  let current = initial;
  let calls = 0;
  const events: Array<{ type: string; data?: unknown }> = [];
  const progress: unknown[] = [];
  const facts: unknown[] = [];
  const execution = { count: 0 };
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async command(command: { type: string; text?: string }) {
        if (command.type === "revise") {
          current = { ...current, revision: current.revision + 1, controlGeneration: current.controlGeneration + 1, status: "active", userRequest: command.text };
        }
        return { accepted: true, view: current };
      },
      async recordFact(_taskId: string, fact: unknown) { facts.push(fact); },
      async finish(_taskId: string, result: { status: string; summary: string }) {
        current = { ...current, status: result.status === "success" ? "succeeded" : "failed", lastResult: { outcome: result.status, text: result.summary } };
      },
      async fail(_taskId: string, reason: string) {
        current = { ...current, status: "failed", lastResult: { outcome: "failed", text: reason } };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView; signal: AbortSignal }) {
        calls += 1;
        return await next({ task: input.task, call: calls, signal: input.signal });
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { execution.count += 1; return { status: "executed" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: {
      async publish() {},
      publishProgress(_taskId: string, value: unknown) { progress.push(value); },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 5, modelWaitFeedbackMs: 1, ...runtimeOptions });
  runtime.onEvent((event) => events.push({ type: event.type, data: event.data }));
  return { runtime, services, get current() { return current; }, get calls() { return calls; }, events, progress, facts, execution };
}

test("recovers one timed-out pure model request on the same task without replaying actions", async () => {
  const startedAt = Date.now();
  const fixture = makeServices(async ({ task, call }) => {
    if (call === 1) {
      await new Promise((resolve) => setTimeout(resolve, 8));
      throw timeoutError();
    }
    return { requestId: `recovery-${call}`, proposal: finishProposal(task) };
  });

  await fixture.runtime.createTask({ text: "read", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "succeeded");
  assert.equal(fixture.calls, 2);
  assert.equal(fixture.execution.count, 0);
  const recoveryEvents = fixture.events.filter((event) => event.type === "agent.model.recovery");
  assert.equal(recoveryEvents.length, 1);
  assert.equal((recoveryEvents[0]?.data as { phase?: unknown } | undefined)?.phase, "first_response");
  assert.equal((recoveryEvents[0]?.data as { durationMs?: unknown } | undefined)?.durationMs, 12);
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.waiting").length, 1);
  assert.match(JSON.stringify(fixture.progress), /已完成的步骤会保留/u);
  assert.match(JSON.stringify(fixture.facts), /agent\.model\.recovery/u);
  console.log(`[timeout-evidence] ${JSON.stringify({ case: "host_recovery", wallMs: Date.now() - startedAt, firstPhase: "first_response", recoveryCount: recoveryEvents.length, waitingFeedbackCount: fixture.events.filter((event) => event.type === "agent.model.waiting").length, recoveryFeedbackCount: recoveryEvents.length, modelCalls: fixture.calls, executionCalls: fixture.execution.count, sameTask: true, replayedAction: false })}`);
  await fixture.runtime.close();
});

test("network failure uses a short Chinese recovery prompt and keeps raw transport text private", async () => {
  const fixture = makeServices(async ({ task, call }) => {
    if (call === 1) throw networkError();
    return { requestId: `network-recovery-${call}`, proposal: finishProposal(task) };
  });

  await fixture.runtime.createTask({ text: "read", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "succeeded");
  const recovery = fixture.events.find((event) => event.type === "agent.model.recovery");
  assert.equal((recovery?.data as { category?: unknown } | undefined)?.category, "model_network");
  assert.match(JSON.stringify(fixture.progress), /连接有点慢，我会接着做/u);
  assert.doesNotMatch(JSON.stringify(fixture.progress), /OpenAI network request failed|https?:|API_KEY/u);
  await fixture.runtime.close();
});

test("does not recover across an existing approval boundary", async () => {
  const fixture = makeServices(
    async () => { throw timeoutError("stream_idle"); },
    {
      taskId: "approval-boundary-task",
      status: "active",
      revision: 0,
      controlGeneration: 0,
      pendingApproval: { approvalId: "approval-1", revision: 0, summary: "send" },
    },
  );

  await fixture.runtime.createTask({ text: "send", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "failed");
  assert.equal(fixture.calls, 1);
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.recovery").length, 0);
  assert.match(JSON.stringify(fixture.facts), /agent\.model\.failure/u);
  assert.match(String((fixture.current.lastResult as { text?: unknown } | undefined)?.text), /处理有点久/u);
  await fixture.runtime.close();
});

test("does not recover while a previously dispatched write is awaiting verification", async () => {
  const fixture = makeServices(
    async () => { throw timeoutError(); },
    { taskId: "verification-boundary-task", status: "waiting_verification", revision: 0, controlGeneration: 0 },
  );

  await fixture.runtime.createTask({ text: "verify", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "failed");
  assert.equal(fixture.calls, 1);
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.recovery").length, 0);
  await fixture.runtime.close();
});

test("does not add a Host retry after the provider already attempted stream fallback", async () => {
  const fixture = makeServices(async () => {
    const error = timeoutError() as Error & Record<string, unknown>;
    error.telemetry = { phase: "first_response", elapsedMs: 12, fallbackCount: 1 };
    throw error;
  });

  await fixture.runtime.createTask({ text: "read", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "failed");
  assert.equal(fixture.calls, 1);
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.recovery").length, 0);
  await fixture.runtime.close();
});

test("limits repeated model timeout recovery to one attempt", async () => {
  const fixture = makeServices(async () => { throw timeoutError(); });
  await fixture.runtime.createTask({ text: "read", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "failed");
  assert.equal(fixture.calls, 2);
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.recovery").length, 1);
  assert.match(JSON.stringify(fixture.facts), /agent\.model\.failure/u);
  assert.match(String((fixture.current.lastResult as { text?: unknown } | undefined)?.text), /处理有点久/u);
  await fixture.runtime.close();
});

test("a concurrent revision aborts the old model wait and does not recover its stale request", async () => {
  let startedResolve: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  const fixture = makeServices(async ({ task, call, signal }) => {
    if (call === 1) {
      startedResolve?.();
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(timeoutError()), { once: true });
      });
    }
    return { requestId: `revision-${call}`, proposal: finishProposal(task) };
  });

  await fixture.runtime.createTask({ text: "old request", pairingId: "phone" });
  await started;
  const revised = await fixture.runtime.command({ type: "revise", taskId: fixture.current.taskId, commandId: "revise-1", text: "new request" });
  assert.equal(revised.accepted, true);
  await waitFor(() => fixture.current.status === "succeeded");
  assert.equal(fixture.calls, 2);
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.recovery").length, 0);
  assert.equal(fixture.execution.count, 0);
  await fixture.runtime.close();
});

test("an opt-in soft deadline interrupts only the pure model wait and recovers once", async () => {
  const fixture = makeServices(async ({ task, call, signal }) => {
    if (call === 1) {
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("provider child aborted")), { once: true });
      });
    }
    return { requestId: `soft-deadline-${call}`, proposal: finishProposal(task) };
  }, undefined, { modelSoftDeadlineMs: 10, modelWaitReminderMs: 5 });

  await fixture.runtime.createTask({ text: "read", pairingId: "phone" });
  await waitFor(() => fixture.current.status === "succeeded");
  assert.equal(fixture.calls, 2);
  const recovery = fixture.events.find((event) => event.type === "agent.model.recovery");
  assert.equal((recovery?.data as { phase?: unknown } | undefined)?.phase, "soft_deadline");
  assert.equal(fixture.events.filter((event) => event.type === "agent.model.waiting").length, 2);
  assert.equal(fixture.execution.count, 0);
  await fixture.runtime.close();
});
