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

test("a pause aborts live review evidence before Host waits", async () => {
  let current: TaskView = { taskId: "task-review-abort", status: "active", revision: 0, controlGeneration: 0, userRequest: "read" };
  let reviewStarted!: () => void;
  const started = new Promise<void>((resolve) => { reviewStarted = resolve; });
  let aborted = false;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async command(command: { type: string }) {
        if (command.type === "pause") current = { ...current, status: "paused", controlGeneration: current.controlGeneration + 1 };
        return { accepted: true, view: current };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "review-abort-response", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "read-1", action: "click", effect: "read", arguments: {}, target: { reference: "css:#read" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: {
      async evaluate(input: { signal?: AbortSignal }) {
        reviewStarted();
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted) { aborted = true; resolve(); return; }
          input.signal?.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
        });
        return { kind: "stop" as const, reason: "review aborted" };
      },
    },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "executed" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "read", pairingId: "device-review-abort" });
  await Promise.race([started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("review did not start")), 1_000))]);
  const paused = await runtime.command({ type: "pause", taskId: current.taskId, commandId: "pause-review-abort", pairingId: "device-review-abort" });
  assert.equal(paused.accepted, true);
  assert.equal(aborted, true);
  await runtime.close();
});

test("a stopped review becomes a durable clarification without retrying the proposal", async () => {
  let current: TaskView = { taskId: "task-review-stop", status: "active", revision: 0, controlGeneration: 0, facts: [] };
  let modelCalls = 0;
  let executeCalls = 0;
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordFact(_taskId: string, fact: { kind: string; source: string; payload: unknown }) {
        current = { ...current, facts: [...(current.facts ?? []), { key: fact.kind, value: fact.payload, source: fact.source }] };
      },
      async requestClarification(_taskId: string, question: string) {
        current = { ...current, status: "waiting_user", pendingQuestion: { questionId: "question-stop", question, revision: current.revision, controlGeneration: current.controlGeneration } };
        return current;
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        return { requestId: "review-stop-response", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "blocked-read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#unknown" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "The current control is not safely classified." }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { executeCalls += 1; return { status: "executed" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  await runtime.createTask({ text: "read", pairingId: "device-review-stop" });
  await waitFor(() => current.status === "waiting_user");
  assert.equal(modelCalls, 1);
  assert.equal(executeCalls, 0);
  assert.equal(current.facts?.some((fact) => fact.key === "review.blocked"), true);
  assert.match(current.pendingQuestion?.question ?? "", /不会自动重试/u);
  assert.equal(published.at(-1)?.status, "waiting_user");
  await runtime.close();
});

test("a clarification answer delegates to Task and resumes the same revision path", async () => {
  let current: TaskView = {
    taskId: "task-review-answer",
    status: "waiting_user",
    revision: 0,
    controlGeneration: 0,
    userRequest: "prepare the notice",
    pendingQuestion: { questionId: "question-1", question: "Which local notice should be used?", revision: 0, controlGeneration: 0 },
  };
  let answerText = "";
  let stopCalls = 0;
  let resumeGeneration: number | undefined;
  const published: TaskView[] = [];
  const services = {
    task: {
      async view() { return current; },
      async answerClarification(input: { text: string }) {
        answerText = input.text;
        current = { ...current, status: "active", revision: 1, controlGeneration: 1, pendingQuestion: undefined };
        return { accepted: true, view: current };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "answer-resume-response", proposal: { kind: "clarify" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, question: "awaiting controlled test completion" } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      async stop() { stopCalls += 1; return { confirmed: true }; },
      resume(generation: number) { resumeGeneration = generation; },
      async execute() { return { status: "executed" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  const result = await runtime.answerClarification({ taskId: current.taskId, questionId: "question-1", text: "Use the notice from the current inbox.", pairingId: "device-review-answer" });
  assert.equal(result.accepted, true);
  assert.equal(answerText, "Use the notice from the current inbox.");
  assert.equal(stopCalls, 1);
  assert.equal(resumeGeneration, 1);
  assert.equal(current.revision, 1);
  assert.equal(current.pendingQuestion, undefined);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(published.some((view) => view.revision === 1), true);
  await runtime.close();
});

test("Host facts keep semantic visible evidence but never persist raw browser receipts", async () => {
  let current: TaskView = { taskId: "task-read-fact", status: "active", revision: 0, controlGeneration: 0, userRequest: "read the synthetic page" };
  let fact: { kind: string; source: string; payload: unknown } | undefined;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordFact(_taskId: string, input: { kind: string; source: string; payload: unknown }) { fact = input; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "read-fact-response", proposal: { kind: "observe" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, request: { scope: "page" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      async observe() {
        return {
          status: "executed" as const,
          observation: {
            observationId: "page:0:read-1",
            pageId: "page",
            url: "https://user:password@mail.example.test/compose?token=hidden&next=/private",
            title: "Synthetic compose",
            complete: true,
            text: "Visible recipient: lin@example.test apiKey=secret-value Bearer hidden-token",
            elements: [
              { index: 1, type: "text", role: "textbox", name: "recipient", value: "lin@example.test", visible: true },
              { index: 2, type: "hidden", name: "csrf", value: "csrf-secret", visible: false },
              { index: 3, type: "password", name: "password", value: "password-secret", visible: true },
              { index: 4, type: "textarea", role: "textbox", name: "body", value: "Synthetic body", visible: true },
            ],
          },
          receipt: { before: { dom: "private DOM", token: "raw-token" }, after: { body: "private body" }, receipts: [{ operationId: "op-1", browser: { before: { value: "secret" } } }] },
        };
      },
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: current.userRequest!, pairingId: "device-read-fact" });
  await waitFor(() => fact !== undefined);
  const payload = fact!.payload as Record<string, any>;
  assert.equal(fact!.kind, "read.observation");
  assert.equal(payload.source, "browser-visible-page");
  assert.equal(payload.url, "https://mail.example.test/compose");
  assert.doesNotMatch(payload.text, /apiKey=secret-value|Bearer hidden-token/iu);
  assert.equal(payload.fields["control:1"].value, "lin@example.test");
  assert.equal(payload.fields["control:2"], undefined);
  assert.equal(payload.fields["control:3"], undefined);
  assert.equal(payload.fields["control:4"].value, "Synthetic body");
  assert.equal("receipt" in payload, false);
  assert.equal("before" in payload, false);
  assert.equal("after" in payload, false);
  await runtime.close();
});

test("a write receipt binds verification to its operation and publishes waiting_verification", async () => {
  let current: TaskView = { taskId: "task-verification-binding", status: "active", revision: 0, controlGeneration: 0 };
  let verificationInput: any;
  let pendingFact: any;
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordVerification(_taskId: string, input: any) {
        verificationInput = input;
        current = { ...current, status: "waiting_verification", lastResult: { outcome: "unknown", text: "核验中", checkedAt: Date.now(), source: "verifier", operationId: "operation-verification" } };
      },
      async recordFact(_taskId: string, fact: any) { pendingFact = fact; },
      async recordExecution() {},
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "verification-binding-response", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "send", operationId: "operation-verification", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#send" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: { approvalId: "approval-verification" } }; } },
    execution: {
      async execute() { return { status: "executed" as const, receipt: { receipts: [{ operationId: "operation-verification", status: "performed" }] } }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const, missing: ["mailbox-delivery-integrity"] }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "send the synthetic message", pairingId: "device-verification-binding" });
  await waitFor(() => verificationInput !== undefined);
  assert.equal(verificationInput.proposal.operationId, "operation-verification");
  assert.equal(verificationInput.verification.operationId, "operation-verification");
  assert.equal(pendingFact.kind, "verification.pending");
  assert.equal(pendingFact.payload.next, "waiting_verification");
  assert.equal(published.at(-1)?.status, "waiting_verification");
  await runtime.close();
});

test("an unconfirmed execution stop does not commit the Host pause or revision", async () => {
  let current: TaskView = { taskId: "task-stop-unknown", status: "active", revision: 0, controlGeneration: 0 };
  let taskCommands = 0;
  const services = {
    task: {
      async view() { return current; },
      async command() { taskCommands += 1; return { accepted: true, view: current }; },
      async close() {},
    },
    agent: { async next() { throw new Error("not reached"); }, cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "not reached" }; } },
    execution: {
      async stop() { return { confirmed: false, reason: "driver did not acknowledge" }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  const paused = await runtime.command({ type: "pause", taskId: current.taskId, commandId: "stop-unknown", pairingId: "device-stop-unknown" });
  assert.equal(paused.accepted, false);
  assert.equal(paused.reason, "EXECUTION_STOP_UNCONFIRMED");
  assert.equal(taskCommands, 0);
  assert.equal(current.status, "active");
  await runtime.close();
});

test("Host projects bounded stage feedback without exposing model or browser payloads", async () => {
  let current: TaskView = { taskId: "task-progress-projection", status: "active", revision: 0, controlGeneration: 0 };
  const progress: Array<{ phase: string; text: string }> = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async finish() { current = { ...current, status: "completed" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return {
          requestId: "progress-finish",
          proposal: {
            kind: "finish" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            result: { status: "success", summary: "已整理公开页面结果。", privateToken: "must-not-project" },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "not reached" }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: {
      async publish() {},
      publishProgress(_taskId: string, value: { phase: string; text: string }) { progress.push({ phase: value.phase, text: value.text }); },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "read", pairingId: "device-progress-projection" });
  await waitFor(() => progress.some((entry) => entry.phase === "thinking"));
  assert.equal(progress.some((entry) => entry.text.includes("privateToken")), false);
  assert.equal(progress.some((entry) => entry.text.includes("正在理解当前要求")), true);
  await runtime.close();
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!predicate()) throw new Error("timed out waiting for HostRuntime revision restart");
}
