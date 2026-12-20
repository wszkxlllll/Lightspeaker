import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHostAgentPort } from "../../agent/host-port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderResponse } from "../../provider/contracts.js";
import { createTaskPort } from "../../task/index.js";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "click", description: "click", inputSchema: { type: "object" }, effects: ["commit"], target: "reference" }],
};

function waitFor(read: () => boolean, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (read()) return resolve();
      if (Date.now() >= deadline) return reject(new Error("timed out waiting for approval continuation"));
      setTimeout(poll, 5);
    };
    poll();
  });
}

test("approved current proposal resumes through the real Host/Task continuation path", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-approval-continuation-"));
  const taskPort = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  let providerCalls = 0;
  let executionCalls = 0;
  let reviewApprovals = 0;
  let approved = false;
  let current: TaskView | undefined;
  let approvalPersisted = false;
  let releaseApproval!: () => void;
  const approvalGate = new Promise<void>((resolve) => { releaseApproval = resolve; });
  const provider: ModelProvider = {
    id: "approval-continuation-test",
    async decide(input): Promise<ProviderResponse> {
      providerCalls += 1;
      if (providerCalls === 1) {
        return {
          responseId: "approval-act",
          rawResponse: { id: "approval-act" },
          decision: {
            kind: "act",
            steps: [{ id: "save", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#save" } }],
          },
        };
      }
      return { responseId: "approval-finish", rawResponse: { id: "approval-finish" }, decision: { kind: "finish", status: "success", summary: "saved" } };
    },
    async close() {},
  };
  const agent = createHostAgentPort({
    provider,
    browser: {
      capabilities: () => capabilities,
      async observeForAgent() {
        return { id: "approval-observation", summary: "save page", complete: true, fields: { "page:text": { value: "save" } } };
      },
    },
  });
  const originalRequestApproval = taskPort.requestApproval!.bind(taskPort);
  taskPort.requestApproval = async (...args: Parameters<NonNullable<typeof taskPort.requestApproval>>) => {
    await originalRequestApproval(...args);
    approvalPersisted = true;
    await approvalGate;
  };
  const services = {
    task: taskPort,
    agent,
    review: {
      async evaluate(input: { task: TaskView; proposal: { action: { steps: readonly { operationId?: string }[] } } }) {
        if (!approved) {
          reviewApprovals += 1;
          return { kind: "approval" as const, approval: { approvalId: "approval-current", operationId: input.proposal.action.steps[0]?.operationId, summary: "save" } };
        }
        return { kind: "allow" as const, permit: { approvalId: "approval-current", operationId: input.proposal.action.steps[0]?.operationId } };
      },
      async decide() {
        approved = true;
        return { accepted: true };
      },
    },
    execution: {
      async execute(input: { task: TaskView; proposal: { action: { steps: readonly { operationId?: string; effect?: string }[] } }; permit?: { approvalId?: string } }) {
        executionCalls += 1;
        const step = input.proposal.action.steps[0];
        assert.equal(typeof step?.operationId, "string");
        const intent = await taskPort.recordIntent?.(input.task.taskId, {
          taskId: input.task.taskId,
          operationId: step?.operationId,
          approvalId: input.permit?.approvalId,
          effect: step?.effect,
          attempt: 1,
        });
        assert.equal(intent?.accepted, true);
        await taskPort.recordReceipt?.({
          taskId: input.task.taskId,
          operationId: step!.operationId!,
          attempt: 1,
          outcome: "accepted",
          details: { status: "performed" },
        });
        return { status: "executed" as const, receipt: { receipts: [{ operationId: step!.operationId, status: "performed" }] } };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish(view: TaskView) { current = view; }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  try {
    const created = await runtime.createTask({ text: "save locally", pairingId: "approval-owner", scope: { maxEffect: "commit" } });
    await waitFor(() => approvalPersisted);
    assert.equal(reviewApprovals, 1);
    const decision = await runtime.command({ type: "approve", taskId: created.taskId, commandId: "approve-current", approvalId: "approval-current", pairingId: "approval-owner", decisionChannel: "button", readback: { completed: true } });
    assert.equal(decision.accepted, true);
    releaseApproval();
    await waitFor(() => executionCalls === 1);
    assert.equal(providerCalls, 1);
    assert.equal(current?.status, "succeeded");
    const duplicate = await runtime.command({ type: "approve", taskId: created.taskId, commandId: "approve-duplicate", approvalId: "approval-current", pairingId: "approval-owner", decisionChannel: "button", readback: { completed: true } });
    assert.equal(duplicate.accepted, false);
    assert.equal(executionCalls, 1);
  } finally {
    releaseApproval();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a Review rejection cannot leave a durable approval that the Host reports as accepted", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-approval-review-rejection-"));
  const taskPort = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  let reviewCalls = 0;
  let executionCalls = 0;
  let current: TaskView | undefined;
  const services = {
    task: taskPort,
    agent: {
      async next(input: { task: TaskView }) {
        return {
          requestId: "review-rejection-act",
          proposal: {
            kind: "act" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            action: { steps: [{ id: "save", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#save" } }] },
          },
        };
      },
      cancel() {},
      resumeApproved() {},
      async close() {},
    },
    review: {
      async evaluate(input: { proposal: { action: { steps: readonly { operationId?: string }[] } } }) {
        return { kind: "approval" as const, approval: { approvalId: "approval-review-stale", operationId: input.proposal.action.steps[0]?.operationId, summary: "save" } };
      },
      async decide() {
        reviewCalls += 1;
        return { accepted: false, reason: "APPROVAL_NOT_CURRENT" };
      },
    },
    execution: {
      async execute() { executionCalls += 1; return { status: "executed" as const }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish(view: TaskView) { current = view; }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  try {
    const created = await runtime.createTask({ text: "save locally", pairingId: "review-rejection-owner", scope: { maxEffect: "commit" } });
    await waitFor(() => current?.status === "waiting_approval");
    const decision = await runtime.command({ type: "approve", taskId: created.taskId, commandId: "approve-review-stale", approvalId: "approval-review-stale", pairingId: "review-rejection-owner", decisionChannel: "button", readback: { completed: true } });
    assert.equal(reviewCalls, 1);
    assert.equal(decision.accepted, false);
    assert.equal(executionCalls, 0);
    const durable = await taskPort.view(created.taskId, "review-rejection-owner");
    assert.equal(durable?.status, "paused");
    assert.equal(durable?.pendingApproval, undefined);
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pre-dispatch block is not sent to Verifier and revokes the unconsumed approval", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-approval-blocked-"));
  const taskPort = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  let current: TaskView | undefined;
  let approved = false;
  let executionCalls = 0;
  let verifierCalls = 0;
  const services = {
    task: taskPort,
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "blocked-act", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "save", operationId: "op-save", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#save" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: {
      async evaluate() {
        return approved
          ? { kind: "allow" as const, permit: { approvalId: "approval-save", operationId: "op-save", taskId: current?.taskId, revision: 0 } }
          : { kind: "approval" as const, approval: { approvalId: "approval-save", operationId: "op-save", summary: "save" } };
      },
      async decide() { approved = true; return { accepted: true }; },
    },
    execution: {
      async execute() {
        executionCalls += 1;
        return {
          status: "blocked" as const,
          reason: "synthetic final gate rejection",
          receipt: { status: "blocked", dispatched: false, receipts: [{ operationId: "op-save", status: "blocked", dispatched: false }] },
        };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { verifierCalls += 1; throw new Error("pre-dispatch block must not be verified"); } },
    interaction: { async publish(view: TaskView) { current = view; }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  try {
    const created = await runtime.createTask({ text: "save locally", pairingId: "blocked-owner", scope: { maxEffect: "commit" } });
    await waitFor(() => current?.status === "waiting_approval");
    const decision = await runtime.command({ type: "approve", taskId: created.taskId, commandId: "approve-blocked", approvalId: "approval-save", pairingId: "blocked-owner", decisionChannel: "button", readback: { completed: true } });
    assert.equal(decision.accepted, true);
    await waitFor(() => executionCalls === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(verifierCalls, 0);
    const after = await taskPort.view(created.taskId, "blocked-owner");
    assert.equal(after?.status, "paused");
    assert.equal(after?.pendingApproval, undefined);
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an opaque blocked outcome invalidates the permit and preserves an unknown operation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-approval-opaque-"));
  const taskPort = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  let current: TaskView | undefined;
  let approved = false;
  let executionCalls = 0;
  let verifierCalls = 0;
  const services = {
    task: taskPort,
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "opaque-act", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "save", operationId: "op-opaque", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#save" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: {
      async evaluate() {
        return approved
          ? { kind: "allow" as const, permit: { approvalId: "approval-opaque", operationId: "op-opaque", taskId: current?.taskId, revision: 0 } }
          : { kind: "approval" as const, approval: { approvalId: "approval-opaque", operationId: "op-opaque", summary: "save" } };
      },
      async decide() { approved = true; return { accepted: true }; },
    },
    execution: {
      async execute() { executionCalls += 1; return { status: "blocked" as const, reason: "driver outcome is opaque" }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { verifierCalls += 1; throw new Error("opaque outcome must await reconciliation"); } },
    interaction: { async publish(view: TaskView) { current = view; }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  let database: DatabaseSync | undefined;
  try {
    const created = await runtime.createTask({ text: "save locally", pairingId: "opaque-owner", scope: { maxEffect: "commit" } });
    await waitFor(() => current?.status === "waiting_approval");
    const decision = await runtime.command({ type: "approve", taskId: created.taskId, commandId: "approve-opaque", approvalId: "approval-opaque", pairingId: "opaque-owner", decisionChannel: "button", readback: { completed: true } });
    assert.equal(decision.accepted, true);
    await waitFor(() => executionCalls === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(verifierCalls, 0);
    const after = await taskPort.view(created.taskId, "opaque-owner");
    assert.equal(after?.status, "waiting_verification");
    assert.equal(after?.pendingApproval, undefined);
    assert.equal(after?.facts?.some((fact) => fact.key === "execution.blocked"), true);
    database = new DatabaseSync(join(directory, "state.sqlite"));
    assert.equal((database.prepare("SELECT status FROM approvals WHERE approval_id = ?").get("approval-opaque") as { status: string }).status, "revoked");
    assert.equal((database.prepare("SELECT status FROM operations WHERE operation_id = ?").get("op-opaque") as { status: string }).status, "unknown");
    assert.equal((database.prepare("SELECT status FROM work_items WHERE work_item_id = ?").get("work:approval-opaque") as { status: string }).status, "waiting");
  } finally {
    database?.close();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing optional verification does not stall an authorized read or draft step", async () => {
  let current: TaskView = { taskId: "task-optional-verification", status: "active", revision: 0, controlGeneration: 0, scope: { maxEffect: "draft", allowCommit: false, explicit: true } };
  let modelCalls = 0;
  let executionCalls = 0;
  let verifierCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordExecution() {},
      async finish() { current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) return { requestId: "draft-step", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "draft", action: "type", effect: "draft", arguments: { text: "draft" }, target: { reference: "css:#draft" } }] } } };
        return { requestId: "draft-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "draft is available" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async execute() { executionCalls += 1; return { status: "executed" as const, receipt: { status: "performed" } }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { verifierCalls += 1; return { status: "unconfirmed" as const, missing: ["optional checker unavailable"] }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  try {
    await runtime.createTask({ text: "prepare a draft", pairingId: "optional-verification-owner", scope: { maxEffect: "draft" } });
    await waitFor(() => current.status === "succeeded");
    assert.equal(executionCalls, 1);
    assert.equal(modelCalls, 2);
    assert.equal(verifierCalls, 0);
  } finally {
    await runtime.close();
  }
});
