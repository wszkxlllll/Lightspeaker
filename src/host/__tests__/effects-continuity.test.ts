import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import { BrowserReviewPort } from "../review-port.js";
import type { HostBrowserFacade } from "../browser-port.js";
import type { HostConfig } from "../config.js";
import type { HostServices, ReviewContext, TaskView } from "../contracts.js";
import { createSecureEntry } from "../secure-entry.js";
import { adaptFormEvidence } from "../../review/adapters.js";
import type { SurfaceEvidence } from "../../review/contracts.js";

const config: HostConfig = {
  host: "127.0.0.1",
  port: 4780,
  model: "test",
  dataDir: "test-data",
  browserMode: "headless",
  maxTurns: 4,
  openBrowser: false,
  checkOnly: false,
  approvedOrigins: ["http://effects.test"],
  phoneOrigin: "http://127.0.0.1:4780",
  secureEntry: createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 4780, publicOrigin: "http://127.0.0.1:4780" }),
  browserUrl: "http://effects.test",
  allowCommit: true,
};

function evidence(effect: "read" | "draft" | "commit"): SurfaceEvidence {
  const isCommit = effect === "commit";
  return adaptFormEvidence({
    surface: { sessionId: "page-effects", generation: "capture-1", origin: "http://effects.test", path: "/current", revision: "r1" },
    target: { kind: isCommit ? "record-form" : "control", identity: isCommit ? "record-effects" : "control-effects", proof: isCommit ? "stable-record" : "form-instance", displayName: "current target" },
    fields: isCommit ? [
      { key: "body", value: "one controlled value", publicValue: "one controlled value", visibility: "public", required: true },
    ] : [],
    facts: {
      observed: effect,
      submitBoundary: isCommit ? "confirmed" : "absent",
      automaticPersistence: "absent",
      consequences: [],
    },
    control: { kind: isCommit ? "submit" : effect, enabled: true, located: true, activation: "click" },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function browser(current: () => SurfaceEvidence, reads: { count: number }): HostBrowserFacade {
  return {
    evidenceFor: async () => {
      reads.count += 1;
      return current();
    },
  } as unknown as HostBrowserFacade;
}

function act(task: TaskView, effect: "read" | "draft" | "commit" | "unknown", id: string, tail: readonly unknown[] = []) {
  return {
    kind: "act" as const,
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: {
      steps: [
        { id, action: effect === "draft" ? "type" : "click", effect, arguments: effect === "draft" ? { text: "draft value" } : {}, target: { reference: "css:#current" } },
        ...tail,
      ],
    },
  };
}

async function waitFor(predicate: () => boolean, timeout = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for effect continuity test");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function runOrdinary(effect: "read" | "draft"): Promise<{ readonly executedEffect: unknown; readonly evidenceReads: number; readonly current: TaskView }> {
  let current: TaskView = {
    taskId: `task-effect-${effect}`,
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: effect, allowCommit: false, explicit: true },
  };
  const reads = { count: 0 };
  let executedEffect: unknown;
  const review = new BrowserReviewPort(browser(() => evidence(effect), reads), config);
  const proposal = act(current, "unknown", `unknown-${effect}`);
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution(_taskId: string, value: unknown) {
        executedEffect = ((value as { proposal?: { action?: { steps?: readonly { effect?: unknown }[] } } }).proposal?.action?.steps?.[0])?.effect;
        current = { ...current, status: "succeeded" };
      },
      async close() {},
    },
    agent: {
      async next() { return { requestId: `effect-${effect}`, proposal }; },
      cancel() {},
      async close() {},
    },
    review,
    execution: {
      async execute(input: { proposal: { action: { steps: readonly { effect?: unknown }[] } } }) {
        assert.equal(input.proposal.action.steps[0]?.effect, effect);
        return { status: "executed" as const, receipt: { status: "performed" } };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { throw new Error("ordinary actions must not enter business verification"); } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: `perform an ordinary ${effect}`, pairingId: `pair-${effect}` });
  await waitFor(() => current.status === "succeeded");
  await runtime.close();
  return { executedEffect, evidenceReads: reads.count, current };
}

test("Review's live read/draft classification reaches Execution and avoids ordinary verification", async () => {
  const read = await runOrdinary("read");
  const draft = await runOrdinary("draft");
  assert.equal(read.executedEffect, "read");
  assert.equal(draft.executedEffect, "draft");
  assert.equal(read.evidenceReads, 1);
  assert.equal(draft.evidenceReads, 1);
  assert.equal(read.current.status, "succeeded");
  assert.equal(draft.current.status, "succeeded");
});

test("a read-scoped task stops an unknown step when live evidence proves commit, without ordinary auto-refresh", async () => {
  let current: TaskView = {
    taskId: "task-effect-read-scope-commit",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
  };
  const reads = { count: 0 };
  const review = new BrowserReviewPort(browser(() => evidence("commit"), reads), config);
  const proposal = act(current, "unknown", "unknown-live-commit");
  let modelCalls = 0;
  let clarificationCalls = 0;
  let executionCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async requestClarification() {
        clarificationCalls += 1;
        current = { ...current, status: "waiting_user" };
        return current;
      },
      async close() {},
    },
    agent: {
      async next() {
        modelCalls += 1;
        return { requestId: "unknown-live-commit", proposal };
      },
      cancel() {},
      async close() {},
    },
    review,
    execution: {
      async execute() {
        executionCalls += 1;
        return { status: "executed" as const, receipt: { status: "performed" } };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { throw new Error("read scope must not dispatch"); } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "only inspect the current page", pairingId: "pair-effect-read-scope" });
  await waitFor(() => current.status === "waiting_user");
  const reviewEvent = runtime.events(current.taskId).find((event) => event.type === "review.finished");
  assert.equal((reviewEvent?.data as { effect?: unknown } | undefined)?.effect, "commit");
  assert.equal(modelCalls, 1);
  assert.equal(clarificationCalls, 1);
  assert.equal(executionCalls, 0);
  assert.equal(reads.count, 1);
  await runtime.close();
});

test("an unknown model step is promoted to one real commit approval and only the approved replay executes", async () => {
  let current: TaskView = {
    taskId: "task-effect-commit",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: "commit", allowCommit: true, explicit: true },
  };
  const reads = { count: 0 };
  const proposal = act(current, "unknown", "unknown-commit");
  const review = new BrowserReviewPort(browser(() => evidence("commit"), reads), config);
  let approvals = 0;
  let executions = 0;
  let executedEffect: unknown;
  let approvedOperationId: string | undefined;
  let executedOperationId: unknown;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async requestApproval(_taskId: string, approval: { approvalId: string; operationId?: string; summary: string }) {
        approvals += 1;
        current = { ...current, status: "waiting_approval", pendingApproval: { approvalId: approval.approvalId, operationId: approval.operationId, revision: current.revision, summary: approval.summary } };
      },
      async command(command: { type: string }) {
        if (command.type === "approve") current = { ...current, status: "active", pendingApproval: undefined };
        return { accepted: true, view: current };
      },
      async recordReceipt() {},
      async recordVerification() {},
      async recordExecution(_taskId: string, value: unknown) {
        executedEffect = ((value as { proposal?: { action?: { steps?: readonly { effect?: unknown }[] } } }).proposal?.action?.steps?.[0])?.effect;
        executedOperationId = ((value as { proposal?: { action?: { steps?: readonly { operationId?: unknown }[] } } }).proposal?.action?.steps?.[0])?.operationId;
        current = { ...current, status: "succeeded" };
      },
      async close() {},
    },
    agent: {
      async next() { return { requestId: `commit-${approvals}`, proposal }; },
      cancel() {},
      async close() {},
    },
    review,
    execution: {
      async execute(input: { proposal: { action: { steps: readonly { effect?: unknown }[] } } }) {
        executions += 1;
        executedEffect = input.proposal.action.steps[0]?.effect;
        return { status: "executed" as const, receipt: { status: "performed" } };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const, result: { businessVerified: true } }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "commit the current value", pairingId: "pair-effect-commit" });
  await waitFor(() => approvals === 1);
  approvedOperationId = current.pendingApproval?.operationId;
  const decision = await runtime.command({ type: "approve", taskId: current.taskId, commandId: "approve-effect-commit", approvalId: current.pendingApproval!.approvalId, pairingId: "pair-effect-commit", decisionChannel: "button", readback: { completed: true } });
  assert.equal(decision.accepted, true);
  await waitFor(() => current.status === "succeeded");
  assert.equal(executions, 1);
  assert.equal(executedEffect, "commit");
  assert.equal(executedOperationId, approvedOperationId);
  // The replay itself is served from the one-shot permit; a concrete
  // BrowserExecutionPort adds its own final live evidence read (covered by
  // review-execution-wiring.test). The Host/Review path does not duplicate it.
  assert.equal(reads.count, 1);
  await runtime.close();
});

test("an ordinary uncertain result drops the stale batch tail and returns to a fresh model observation", async () => {
  let current: TaskView = { taskId: "task-effect-uncertain", status: "active", revision: 0, controlGeneration: 0, scope: { maxEffect: "read", allowCommit: false, explicit: true } };
  const reads = { count: 0 };
  const review = new BrowserReviewPort(browser(() => evidence("read"), reads), config);
  let modelCalls = 0;
  let executeCalls = 0;
  let observeCalls = 0;
  let verificationCalls = 0;
  const first = act(current, "unknown", "uncertain-first", [{ id: "stale-tail", action: "click", effect: "read" as const, arguments: {}, target: { reference: "css:#tail" } }]);
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution() {},
      async finish() { current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) return { requestId: "uncertain-act", proposal: { ...first, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration } };
        if (modelCalls === 2) return { requestId: "fresh-observe", proposal: { kind: "observe" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, request: { scope: "focused" } } };
        return { requestId: "fresh-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "fresh observation retained" } } };
      },
      cancel() {},
      async close() {},
    },
    review,
    execution: {
      async execute() {
        executeCalls += 1;
        return { status: "uncertain" as const, receipt: { status: "possibly-dispatched", dispatched: true } };
      },
      async observe() {
        observeCalls += 1;
        return { status: "executed" as const, observation: { observationId: "fresh-observation" }, receipt: { status: "performed" } };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { verificationCalls += 1; return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 4 });
  await runtime.createTask({ text: "read the current page", pairingId: "pair-effect-uncertain" });
  await waitFor(() => current.status === "succeeded");
  assert.equal(modelCalls, 3);
  assert.equal(executeCalls, 1);
  assert.equal(observeCalls, 1);
  assert.equal(verificationCalls, 0);
  assert.equal(current.status, "succeeded");
  await runtime.close();
});

test("a scope revocation consumes the approved commit binding and cannot be reused", async () => {
  const task: TaskView = { taskId: "task-effect-revoke", status: "active", revision: 0, controlGeneration: 0, scope: { maxEffect: "commit", allowCommit: true, explicit: true } };
  const step = act(task, "unknown", "revocable-commit");
  const review = new BrowserReviewPort(browser(() => evidence("commit"), { count: 0 }), config);
  const first = await review.evaluate({ task, proposal: step as ReviewContext["proposal"] });
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await review.decide({ task, approvalId: first.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } })).accepted, true);
  const revokedTask: TaskView = { ...task, scope: { maxEffect: "read", allowCommit: false, explicit: true } };
  const canonical = { ...step, action: { steps: [{ ...(step.action.steps[0] as Record<string, unknown>), effect: "commit" as const }] } };
  const blocked = await review.evaluate({ task: revokedTask, proposal: canonical as ReviewContext["proposal"] });
  assert.equal(blocked.kind, "stop");
  if (blocked.kind === "stop") assert.equal(blocked.reason, "TASK_WRITE_SCOPE_NOT_CURRENT");
});
