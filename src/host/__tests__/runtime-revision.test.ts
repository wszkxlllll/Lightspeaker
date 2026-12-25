import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";
import { createHostAgentPort } from "../../agent/host-port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderRequest, ProviderResponse } from "../../provider/contracts.js";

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

test("a revised commit proposal receives a fresh operation id and approval card", async () => {
  let current: TaskView = {
    taskId: "task-revised-commit-id",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: "commit", allowCommit: true, explicit: true },
  };
  let approvalCount = 0;
  const operationIds: string[] = [];
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async command(command: { type: string; text?: string }) {
        if (command.type === "revise") current = { ...current, status: "active", revision: 1, controlGeneration: 1, userRequest: command.text };
        return { accepted: true, view: current };
      },
      async requestApproval(_taskId: string, approval: { approvalId: string; operationId?: string; summary: string }) {
        approvalCount += 1;
        current = {
          ...current,
          status: "waiting_approval",
          pendingApproval: {
            approvalId: approval.approvalId,
            operationId: approval.operationId,
            revision: current.revision,
            summary: approval.summary,
          },
        };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return {
          requestId: `commit-${input.task.revision}`,
          proposal: {
            kind: "act" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            action: {
              steps: [{ id: "send", operationId: `${input.task.taskId}:send:0123456789abcdef01234567`, action: "click", effect: "commit", arguments: {}, target: { reference: "css:#send" } }],
            },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: {
      async evaluate(input: { proposal: { action: { steps: readonly { operationId?: string }[] } }; task: TaskView }) {
        operationIds.push(input.proposal.action.steps[0]?.operationId ?? "");
        return { kind: "approval" as const, approval: { approvalId: `approval-${input.task.revision}`, operationId: input.proposal.action.steps[0]?.operationId, summary: "send" } };
      },
    },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "send the first version", pairingId: "device-revised-commit-id" });
  await waitFor(() => approvalCount === 1);
  const firstCard = published.at(-1)?.pendingApproval;
  assert.equal(firstCard?.operationId, operationIds[0]);

  const revised = await runtime.command({
    type: "revise",
    taskId: current.taskId,
    commandId: "revise-commit-id",
    pairingId: "device-revised-commit-id",
    text: "send the revised version",
  });
  assert.equal(revised.accepted, true);
  await waitFor(() => approvalCount === 2);
  const secondCard = published.at(-1)?.pendingApproval;
  assert.notEqual(operationIds[0], operationIds[1]);
  assert.equal(secondCard?.operationId, operationIds[1]);
  assert.equal(secondCard?.revision, 1);
  const approvalEvents = runtime.events(current.taskId).filter((event) => event.type === "approval.requested");
  assert.deepEqual(approvalEvents.map((event) => (event.data as { operationId?: string }).operationId), operationIds);
  await runtime.close();
});

test("Host consumes two safe batch steps with one model turn and two independent reviews", async () => {
  let current: TaskView = { taskId: "task-safe-batch", status: "active", revision: 0, controlGeneration: 0, userRequest: "prepare the two fields" };
  let modelCalls = 0;
  let reviewCalls = 0;
  let driverCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution() { if (driverCalls === 2) current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        assert.equal(modelCalls, 1);
        return {
          requestId: "safe-batch-response",
          proposal: {
            kind: "act" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            action: { steps: [
              { id: "read-one", action: "click", effect: "read", arguments: {}, target: { reference: "css:#one" } },
              { id: "draft-two", action: "type", effect: "draft", arguments: { text: "two" }, target: { reference: "css:#two" } },
            ] },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: {
      async evaluate(input: { proposal: { action: { steps: readonly unknown[] } } }) {
        reviewCalls += 1;
        assert.equal(input.proposal.action.steps.length, 1);
        return { kind: "allow" as const, permit: undefined };
      },
    },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { driverCalls += 1; return { status: "executed" as const, receipt: { status: "performed" } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "prepare the two fields", pairingId: "device-safe-batch" });
  await waitFor(() => current.status === "succeeded");
  assert.equal(modelCalls, 1);
  assert.equal(reviewCalls, 2);
  assert.equal(driverCalls, 2);
  await runtime.close();
});

test("a definite not-dispatched ordinary step asks Agent for a fresh proposal", async () => {
  let current: TaskView = { taskId: "task-not-dispatched-recover", status: "active", revision: 0, controlGeneration: 0, userRequest: "read the page" };
  let modelCalls = 0;
  let reviewCalls = 0;
  let driverCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution() { if (driverCalls === 2) current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        return { requestId: `recover-${modelCalls}`, proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: modelCalls === 1 ? "old" : "fresh", action: "click", effect: "read", arguments: {}, target: { reference: `css:#${modelCalls === 1 ? "old" : "fresh"}` } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { reviewCalls += 1; return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() {
        driverCalls += 1;
        return driverCalls === 1
          ? { status: "blocked" as const, receipt: { status: "not-dispatched", dispatched: false }, reason: "target no longer exists" }
          : { status: "executed" as const, receipt: { status: "performed", dispatched: true } };
      },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "read the page", pairingId: "device-not-dispatched" });
  await waitFor(() => current.status === "succeeded");
  assert.equal(modelCalls, 2);
  assert.equal(reviewCalls, 2);
  assert.equal(driverCalls, 2);
  await runtime.close();
});

test("uncertain result and cancellation never replay an old batch step", async () => {
  let current: TaskView = { taskId: "task-uncertain-no-replay", status: "active", revision: 0, controlGeneration: 0, userRequest: "read once" };
  let modelCalls = 0;
  let driverCalls = 0;
  let recordedVerification: string | undefined;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution(_taskId: string, value: { verification?: { status?: string } }) { recordedVerification = value.verification?.status; },
      async finish() { current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) return { requestId: "uncertain", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "once", action: "click", effect: "read", arguments: {}, target: { reference: "css:#once" } }, { id: "tail", action: "click", effect: "read", arguments: {}, target: { reference: "css:#tail" } }] } } };
        return { requestId: "uncertain-recovery", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "已根据当前画面恢复。" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { driverCalls += 1; return { status: "uncertain" as const, receipt: { status: "possibly-dispatched", dispatched: true } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "read once", pairingId: "device-uncertain-no-replay" });
  await waitFor(() => current.status === "succeeded");
  assert.equal(modelCalls, 2);
  assert.equal(driverCalls, 1);
  assert.equal(recordedVerification, "unconfirmed");
  await runtime.close();
});

for (const executionStatus of ["uncertain", "executed"] as const) {
test(`${executionStatus} protected dispatch with no business confirmation allows a fresh read-only turn`, async () => {
  let current: TaskView = { taskId: "task-protected-uncertain-read", status: "active", revision: 0, controlGeneration: 0, userRequest: "send once", scope: { maxEffect: "commit", allowCommit: true, explicit: true } };
  let modelCalls = 0;
  let executionCalls = 0;
  let observeCalls = 0;
  let verifierCalls = 0;
  let finishCalls = 0;
  let failCalls = 0;
  const progress: Array<{ phase: string; text: string }> = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordVerification() { current = { ...current, status: "waiting_verification" }; },
      async recordExecution() {},
      async recordFact() {},
      async finish() {
        finishCalls += 1;
        return { accepted: false, reason: "operation_requires_verification:operation-uncertain", view: current };
      },
      async fail() { failCalls += 1; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) return { requestId: "protected-uncertain", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "send", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#send" } }] } } };
        if (modelCalls === 2) return { requestId: "protected-readback", proposal: { kind: "observe" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, request: { scope: "focused" } } };
        return { requestId: "protected-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "partial", summary: "提交结果仍待核对。" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: { approvalId: "permit-uncertain" } }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { executionCalls += 1; return { status: executionStatus, receipt: { status: executionStatus === "executed" ? "performed" : "possibly-dispatched", dispatched: true } }; },
      async observe() { observeCalls += 1; return { status: "executed" as const, observation: { observationId: "fresh-readback", text: "当前页面" }, receipt: { status: "performed" } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { verifierCalls += 1; return { status: "unconfirmed" as const }; } },
    interaction: {
      async publish() {},
      publishProgress(_taskId: string, value: { phase: string; text: string }) { progress.push({ phase: value.phase, text: value.text }); },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  await runtime.createTask({ text: "send once", pairingId: "protected-uncertain-read" });
  await waitFor(() => finishCalls === 1);
  assert.equal(executionCalls, 1);
  assert.equal(observeCalls, 1);
  assert.equal(verifierCalls, executionStatus === "executed" ? 1 : 0);
  assert.equal(modelCalls >= 2, true);
  assert.equal(current.status, "waiting_verification");
  assert.equal(failCalls, 0);
  assert.equal(progress.some((entry) => entry.phase === "waiting_verification" && entry.text.includes("结果还没有核实")), true);
  assert.equal(progress.some((entry) => entry.text.includes("提交结果仍待核对")), false);
  await runtime.close();
});
}

test("an execution-chain exception becomes a durable failure instead of leaving the task working", async () => {
  let current: TaskView = { taskId: "task-runtime-exception", status: "active", revision: 0, controlGeneration: 0, userRequest: "read once" };
  let failCalls = 0;
  const published: TaskView[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async fail(_taskId: string, reason: string) { failCalls += 1; current = { ...current, status: "failed", lastResult: { outcome: "failed", text: reason, checkedAt: Date.now(), source: "task" } }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return { requestId: "runtime-exception", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "read", action: "click", effect: "read", arguments: {}, target: { reference: "control:read" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { throw new Error("execution transport broke"); },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "read once", pairingId: "runtime-exception" });
  await waitFor(() => current.status === "failed");
  assert.equal(failCalls, 1);
  assert.equal(published.at(-1)?.status, "failed");
  await runtime.close();
});

test("an explicit cancel aborts the batch without starting a new model turn", async () => {
  let current: TaskView = { taskId: "task-cancel-no-replay", status: "active", revision: 0, controlGeneration: 0, userRequest: "read once" };
  let modelCalls = 0;
  let driverCalls = 0;
  let runtime!: HostRuntime;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async command(command: { type: string }) {
        if (command.type === "cancel") current = { ...current, status: "cancelled" };
        return { accepted: true, view: current };
      },
      async recordReceipt() {},
      async recordExecution() {},
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        return { requestId: "cancel", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "once", action: "click", effect: "read", arguments: {}, target: { reference: "css:#once" } }, { id: "tail", action: "click", effect: "read", arguments: {}, target: { reference: "css:#tail" } }] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() {
        driverCalls += 1;
        await runtime.command({ type: "cancel", taskId: current.taskId, commandId: "cancel-current", pairingId: "device-cancel-no-replay" });
        return { status: "executed" as const, receipt: { status: "performed" } };
      },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "read once", pairingId: "device-cancel-no-replay" });
  await waitFor(() => current.status === "cancelled");
  assert.equal(modelCalls, 1);
  assert.equal(driverCalls, 1);
  await runtime.close();
});

test("real HostAgentPort receives two execution facts in one next-model memory", async () => {
  const capabilities: GuiBackendCapabilities = {
    observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
    actions: [
      { name: "click", description: "click", inputSchema: { type: "object" }, effects: ["read"], target: "reference" },
      { name: "type", description: "type", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, effects: ["draft"], target: "reference" },
    ],
  };
  const batchDecision: ProviderResponse["decision"] = {
    kind: "act",
    steps: [
      { id: "read-one", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } },
      { id: "draft-two", action: "type", arguments: { text: "two" }, effect: "draft", target: { reference: "control:2" } },
    ],
  };
  const provider = new class implements ModelProvider {
    readonly id = "runtime-batch-fixture";
    readonly requests: ProviderRequest[] = [];
    private responses: ProviderResponse[] = [
      { responseId: "batch-act", decision: batchDecision, toolCall: { id: "call-batch-act", name: "act", arguments: { steps: [] } }, rawResponse: { id: "batch-act" } },
      { responseId: "batch-finish", decision: { kind: "finish", status: "success", summary: "两个步骤都完成。" }, toolCall: undefined, rawResponse: { id: "batch-finish" } },
    ];
    async decide(request: ProviderRequest): Promise<ProviderResponse> {
      this.requests.push(request);
      const response = this.responses.shift();
      if (!response) throw new Error("runtime batch fixture exhausted");
      return response;
    }
  }();
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-runtime-batch", summary: "fixture page", complete: true, fields: {
        "page:text": { value: "fixture" },
        "control:1": { reference: "control:1", role: "button", name: "one" },
        "control:2": { reference: "control:2", role: "textbox", name: "two", editable: true },
      } };
    },
  };
  const agent = createHostAgentPort({ provider, browser });
  let current: TaskView = { taskId: "task-real-agent-batch", status: "active", revision: 0, controlGeneration: 0, userRequest: "do both steps", facts: [] };
  let driverCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution(_taskId: string, value: unknown) {
        const fact = { key: "execution", value, source: "host" };
        current = { ...current, facts: [...(current.facts ?? []), fact] };
      },
      async finish() { current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent,
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { driverCalls += 1; return { status: "executed" as const, receipt: { status: "performed" } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  await runtime.createTask({ text: "do both steps", pairingId: "device-real-agent-batch" });
  await waitFor(() => current.status === "succeeded");
  assert.equal(driverCalls, 2, "real-agent driver call count");
  assert.equal(provider.requests.length, 2, "real-agent provider call count");
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "{}") as { memory?: { progress?: { executed?: readonly unknown[]; notDone?: readonly unknown[] } } };
  assert.equal(envelope.memory?.progress?.executed?.length, 2);
  assert.equal(envelope.memory?.progress?.notDone, undefined);
  await runtime.close();
});

test("real HostAgentPort commit replay records the resumed step in model memory", async () => {
  const capabilities: GuiBackendCapabilities = {
    observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
    actions: [
      { name: "click", description: "click", inputSchema: { type: "object" }, effects: ["read", "commit"], target: "reference" },
      { name: "type", description: "type", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, effects: ["draft"], target: "reference" },
    ],
  };
  const provider = new class implements ModelProvider {
    readonly id = "runtime-approval-fixture";
    readonly requests: ProviderRequest[] = [];
    private responses: ProviderResponse[] = [
      {
        responseId: "approval-act",
        decision: { kind: "act", steps: [
          { id: "draft", action: "type", arguments: { text: "draft" }, effect: "draft", target: { reference: "control:1" } },
          { id: "send", action: "click", arguments: {}, effect: "commit", target: { reference: "control:2" } },
        ] },
        toolCall: { id: "call-approval-act", name: "act", arguments: { steps: [] } },
        rawResponse: { id: "approval-act" },
      },
      { responseId: "approval-finish", decision: { kind: "finish", status: "success", summary: "草稿和提交步骤均已处理。" }, toolCall: undefined, rawResponse: { id: "approval-finish" } },
    ];
    async decide(request: ProviderRequest): Promise<ProviderResponse> {
      this.requests.push(request);
      const response = this.responses.shift();
      if (!response) throw new Error("runtime approval fixture exhausted");
      return response;
    }
  }();
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-runtime-approval", summary: "fixture page", complete: true, fields: {
        "page:text": { value: "fixture" },
        "control:1": { reference: "control:1", role: "textbox", name: "draft", editable: true },
        "control:2": { reference: "control:2", role: "button", name: "send" },
      } };
    },
  };
  const agent = createHostAgentPort({ provider, browser });
  let current: TaskView = { taskId: "task-real-agent-approval", status: "active", revision: 0, controlGeneration: 0, userRequest: "draft then send", scope: { maxEffect: "commit", allowCommit: true, explicit: true }, facts: [] };
  let driverCalls = 0;
  let approvalCount = 0;
  let approved = false;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async requestApproval(_taskId: string, approval: { approvalId: string; operationId?: string; summary: string }) {
        approvalCount += 1;
        current = { ...current, status: "waiting_approval", pendingApproval: { approvalId: approval.approvalId, operationId: approval.operationId, revision: current.revision, summary: approval.summary } };
      },
      async command(command: { type: string; approvalId?: string }) {
        if (command.type === "reject" && command.approvalId !== "approval-current") return { accepted: false, reason: "stale approval", view: current };
        if (command.type === "approve") current = { ...current, status: "active", pendingApproval: undefined };
        return { accepted: true, view: current };
      },
      async recordReceipt() {},
      async recordExecution(_taskId: string, value: unknown) {
        current = { ...current, facts: [...(current.facts ?? []), { key: "execution", value, source: "host" }] };
      },
      async finish() { current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent,
    review: {
      async evaluate(input: { proposal: { action: { steps: readonly { effect?: string; operationId?: string }[] } } }) {
        const step = input.proposal.action.steps[0];
        if (step?.effect === "draft") return { kind: "allow" as const, permit: undefined };
        assert.equal(step?.effect, "commit");
        return approved
          ? { kind: "allow" as const, permit: { approvalId: "permit-real" } }
          : { kind: "approval" as const, approval: { approvalId: "approval-real", operationId: step.operationId, summary: "send" } };
      },
      async decide() { approved = true; return { accepted: true, permit: { approvalId: "permit-real" } }; },
    },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { driverCalls += 1; return { status: "executed" as const, receipt: { status: "performed" } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const, result: { status: "verified", businessVerified: true } }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 3 });
  await runtime.createTask({ text: "draft then send", pairingId: "device-real-agent-approval" });
  await waitFor(() => approvalCount === 1);
  const approvedCommand = await runtime.command({ type: "approve", taskId: current.taskId, commandId: "approve-real", approvalId: "approval-real", pairingId: "device-real-agent-approval", decisionChannel: "button", readback: { completed: true } });
  assert.equal(approvedCommand.accepted, true);
  await waitFor(() => current.status === "succeeded");
  assert.equal(driverCalls, 2);
  assert.equal(provider.requests.length, 2);
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "{}") as { memory?: { progress?: { executed?: readonly unknown[]; notDone?: readonly unknown[] } } };
  assert.equal(envelope.memory?.progress?.executed?.length, 2);
  assert.equal(envelope.memory?.progress?.notDone, undefined);
  await runtime.close();
});

test("Host stops before a batch tail when the task revision changes", async () => {
  let current: TaskView = { taskId: "task-batch-revise", status: "active", revision: 0, controlGeneration: 0, userRequest: "prepare the two fields" };
  let driverCalls = 0;
  let reviewCalls = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordReceipt() {},
      async recordExecution() {},
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        return {
          requestId: "revise-before-tail",
          proposal: {
            kind: "act" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            action: { steps: [
              { id: "first", action: "click", effect: "draft", arguments: {}, target: { reference: "css:#first" } },
              { id: "tail", action: "click", effect: "draft", arguments: {}, target: { reference: "css:#tail" } },
            ] },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { reviewCalls += 1; return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() {
        driverCalls += 1;
        current = { ...current, revision: 1, controlGeneration: 1, userRequest: "changed before tail" };
        return { status: "executed" as const, receipt: { status: "performed" } };
      },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  await runtime.createTask({ text: "prepare the two fields", pairingId: "device-batch-revise" });
  await waitFor(() => driverCalls === 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reviewCalls, 1);
  assert.equal(driverCalls, 1);
  await runtime.close();
});

test("approval replay resumes the protected step once and never runs the old tail", async () => {
  let current: TaskView = { taskId: "task-batch-approval", status: "active", revision: 0, controlGeneration: 0, scope: { maxEffect: "commit", allowCommit: true, explicit: true } };
  let modelCalls = 0;
  let driverCalls = 0;
  let approvalCount = 0;
  let approved = false;
  const effects: string[] = [];
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async requestApproval(_taskId: string, approval: { approvalId: string; operationId?: string; summary: string }) {
        approvalCount += 1;
        current = { ...current, status: "waiting_approval", pendingApproval: { approvalId: approval.approvalId, operationId: approval.operationId, revision: current.revision, summary: approval.summary } };
      },
      async command(command: { type: string; approvalId?: string }) {
        if (command.type === "reject" && command.approvalId !== "approval-current") return { accepted: false, reason: "stale approval", view: current };
        if (command.type === "approve") current = { ...current, status: "active", pendingApproval: undefined };
        return { accepted: true, view: current };
      },
      async recordReceipt() {},
      async recordExecution(_taskId: string, value: unknown) {
        const proposal = (value as { proposal?: { action?: { steps?: readonly { effect?: string }[] } } }).proposal;
        const effect = proposal?.action?.steps?.[0]?.effect;
        if (effect) effects.push(effect);
        if (effect === "commit") current = { ...current, status: "succeeded" };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        return {
          requestId: `approval-batch-${modelCalls}`,
          proposal: {
            kind: "act" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            action: { steps: [
              { id: "draft", action: "type", effect: "draft", arguments: { text: "draft" }, target: { reference: "css:#draft" } },
              { id: "send", action: "click", effect: "commit", arguments: {}, target: { reference: "css:#send" } },
              { id: "old-tail", action: "click", effect: "draft", arguments: {}, target: { reference: "css:#old-tail" } },
            ] },
          },
        };
      },
      cancel() {},
      resumeApproved() { approved = true; },
      async close() {},
    },
    review: {
      async evaluate(input: { proposal: { action: { steps: readonly { effect?: string }[] } } }) {
        const effect = input.proposal.action.steps[0]?.effect;
        assert.notEqual(effect, "unknown");
        if (effect === "draft") return { kind: "allow" as const, permit: undefined };
        assert.equal(effect, "commit");
        return approved
          ? { kind: "allow" as const, permit: { approvalId: "permit-current" } }
          : { kind: "approval" as const, approval: { approvalId: "approval-current", operationId: "operation-current", summary: "send" } };
      },
      async decide() { return { accepted: true, permit: { approvalId: "permit-current" } }; },
    },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute(input: { proposal: { action: { steps: readonly { effect?: string }[] } } }) {
        driverCalls += 1;
        effects.push(`driver:${input.proposal.action.steps[0]?.effect ?? "unknown"}`);
        return { status: "executed" as const, receipt: { status: "performed" } };
      },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "prepare and send", pairingId: "device-batch-approval" });
  await waitFor(() => approvalCount === 1);
  const staleReject = await runtime.command({ type: "reject", taskId: current.taskId, commandId: "reject-old", approvalId: "approval-old", pairingId: "device-batch-approval", decisionChannel: "button", readback: { completed: true } });
  assert.equal(staleReject.accepted, false);
  const decision = await runtime.command({ type: "approve", taskId: current.taskId, commandId: "approve-current", approvalId: "approval-current", pairingId: "device-batch-approval", decisionChannel: "button", readback: { completed: true } });
  assert.equal(decision.accepted, true);
  await waitFor(() => current.status === "succeeded");
  assert.equal(modelCalls, 2);
  assert.equal(driverCalls, 2);
  assert.deepEqual(effects, ["driver:draft", "draft", "driver:commit", "commit"]);
  await runtime.close();
});

test("Review needs_evidence yields a fresh model turn instead of permanently stopping", async () => {
  let current: TaskView = { taskId: "task-needs-evidence", status: "active", revision: 0, controlGeneration: 0, userRequest: "read" };
  let modelCalls = 0;
  let reviewCalls = 0;
  let finished = false;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async finish() { finished = true; current = { ...current, status: "succeeded" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) return { requestId: "needs-evidence-1", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#read" } }] } } };
        return { requestId: "needs-evidence-2", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "新的证据已可用" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { reviewCalls += 1; return { kind: "observe" as const, reason: "refresh evidence" }; } },
    execution: { async stop() { return { confirmed: true }; }, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "read", pairingId: "device-needs-evidence" });
  await waitFor(() => finished);
  assert.equal(modelCalls, 2);
  assert.equal(reviewCalls, 1);
  await runtime.close();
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

test("a stopped ordinary review yields a fresh model turn without a user clarification", async () => {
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
      async finish() { current = { ...current, status: "completed" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) return { requestId: "review-stop-response", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { steps: [{ id: "blocked-read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#unknown" } }] } } };
        return { requestId: "review-stop-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "已完成查看", delivery: "answer" } } };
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
  await waitFor(() => current.status === "completed");
  assert.equal(modelCalls, 2);
  assert.equal(executeCalls, 0);
  assert.equal(current.facts?.some((fact) => fact.key === "review.retryable"), true);
  assert.equal(current.pendingQuestion, undefined);
  assert.equal(published.at(-1)?.status, "completed");
  await runtime.close();
});

test("explicit remaining goals trigger one automatic correction and then clear naturally", async () => {
  let current: TaskView = { taskId: "task-goal-correction", status: "active", revision: 0, controlGeneration: 0, facts: [] };
  let modelCalls = 0;
  let executeCalls = 0;
  let autocorrections = 0;
  let clarificationRequests = 0;
  let declaredGoals: readonly string[] | undefined;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordFact(_taskId: string, fact: { kind: string; source: string; payload: unknown }) {
        if (fact.kind === "agent.autocorrect") autocorrections += 1;
        if (fact.kind === "agent.goals" && fact.payload && typeof fact.payload === "object" && !Array.isArray(fact.payload)) {
          const goals = (fact.payload as { goals?: unknown }).goals;
          if (Array.isArray(goals)) declaredGoals = goals.filter((item): item is string => typeof item === "string");
        }
        current = { ...current, facts: [...(current.facts ?? []), { key: fact.kind, value: fact.payload, source: fact.source }] };
      },
      async requestClarification(_taskId: string) { clarificationRequests += 1; return current; },
      async recordExecution() {},
      async finish() { current = { ...current, status: "completed" }; },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return { requestId: "goal-act-1", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { goals: ["查询资料", "写入结果"], remaining: ["写入结果"], steps: [{ id: "read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#read" } }] } } };
        }
        if (modelCalls === 2) {
          return { requestId: "goal-early-finish", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "已完成查询。" } } };
        }
        if (modelCalls === 3) {
          return { requestId: "goal-act-2", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { remaining: [], steps: [{ id: "write", action: "type", effect: "draft", arguments: { text: "result" }, target: { reference: "css:#result" } }] } } };
        }
        return { requestId: "goal-final", proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "查询和写入均已完成。", remaining: [] } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { executeCalls += 1; return { status: "executed" as const, receipt: { status: "performed" } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 6 });
  await runtime.createTask({ text: "查询并写入结果", pairingId: "device-goal-correction" });
  await waitFor(() => current.status === "completed");
  assert.equal(modelCalls, 4);
  assert.equal(executeCalls, 2);
  assert.equal(autocorrections, 1);
  assert.equal(clarificationRequests, 0);
  assert.deepEqual(declaredGoals, ["查询资料", "写入结果"]);
  await runtime.close();
});

test("a repeated early finish becomes partial after the single automatic correction", async () => {
  let current: TaskView = { taskId: "task-goal-correction-exhausted", status: "active", revision: 0, controlGeneration: 0, facts: [] };
  let modelCalls = 0;
  let autocorrections = 0;
  let finishedResult: { status?: string; summary?: string; remaining?: readonly string[] } | undefined;
  let clarificationRequests = 0;
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async recordFact(_taskId: string, fact: { kind: string; source: string; payload: unknown }) {
        if (fact.kind === "agent.autocorrect") autocorrections += 1;
        current = { ...current, facts: [...(current.facts ?? []), { key: fact.kind, value: fact.payload, source: fact.source }] };
      },
      async requestClarification(_taskId: string) { clarificationRequests += 1; return current; },
      async finish(_taskId: string, result: { status: string; summary: string; remaining?: readonly string[] }) {
        finishedResult = result;
        current = { ...current, status: "completed" };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return { requestId: "exhausted-act", proposal: { kind: "act" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, action: { goals: ["查询资料", "写入结果"], remaining: ["写入结果"], steps: [{ id: "read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#read" } }] } } };
        }
        return { requestId: `exhausted-finish-${modelCalls}`, proposal: { kind: "finish" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "已完成查询。" } } };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: undefined }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "executed" as const, receipt: { status: "performed" } }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 4 });
  await runtime.createTask({ text: "查询并写入结果", pairingId: "device-goal-correction-exhausted" });
  await waitFor(() => current.status === "completed");
  assert.equal(modelCalls, 3);
  assert.equal(autocorrections, 1);
  assert.equal(clarificationRequests, 0);
  assert.equal(finishedResult?.status, "partial");
  assert.deepEqual(finishedResult?.remaining, ["写入结果"]);
  assert.match(finishedResult?.summary ?? "", /未将其视为已完成/u);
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

test("an unconfirmed clarification stop keeps the answer unapplied and does not resume the task", async () => {
  let current: TaskView = {
    taskId: "task-review-answer-stop-unknown",
    status: "waiting_user",
    revision: 0,
    controlGeneration: 0,
    userRequest: "prepare the notice",
    pendingQuestion: { questionId: "question-stop-unknown", question: "Which notice?", revision: 0, controlGeneration: 0 },
  };
  let answerCalls = 0;
  let cancelCalls = 0;
  let resumeCalls = 0;
  const published: TaskView[] = [];
  const services = {
    task: {
      async view() { return current; },
      async answerClarification() {
        answerCalls += 1;
        throw new Error("answerClarification must not be called after an unconfirmed stop");
      },
      async close() {},
    },
    agent: {
      async next() { return { requestId: "unused", proposal: { kind: "clarify" as const, taskId: current.taskId, revision: current.revision, generation: current.controlGeneration, question: "unused" } }; },
      cancel() { cancelCalls += 1; },
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "unused" }; } },
    execution: {
      async stop() { return { confirmed: false, reason: "in-flight desktop input may still complete" }; },
      resume() { resumeCalls += 1; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish(view: TaskView) { published.push(view); }, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 1 });
  const result = await runtime.answerClarification({ taskId: current.taskId, questionId: "question-stop-unknown", text: "Use the current notice.", pairingId: "device-review-answer-stop-unknown" });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "EXECUTION_STOP_UNCONFIRMED");
  assert.equal(answerCalls, 0);
  assert.equal(cancelCalls, 1);
  assert.equal(resumeCalls, 0);
  assert.equal(current.revision, 0);
  assert.equal(current.pendingQuestion?.questionId, "question-stop-unknown");
  assert.equal(published.at(-1)?.pendingQuestion?.questionId, "question-stop-unknown");
  const events = runtime.events(current.taskId);
  assert.equal(events.some((event) => event.type === "execution.stop.unconfirmed"), true);
  assert.equal(events.some((event) => event.type === "task.clarification.answered" && (event.data as { accepted?: boolean }).accepted === false), true);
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
  const controls: string[] = [];
  const services = {
    task: {
      async view() { return current; },
      async command() { taskCommands += 1; return { accepted: true, view: current }; },
      async close() {},
    },
    agent: {
      async next() { throw new Error("not reached"); },
      pause() { controls.push("pause"); },
      revise() { controls.push("revise"); },
      cancel() { controls.push("cancel"); },
      async close() {},
    },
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
  assert.deepEqual(controls, ["pause"]);
  await runtime.close();
});

test("a rejected revise keeps completed history by stopping only the live proposal", async () => {
  let current: TaskView = { taskId: "task-revise-rejected", status: "active", revision: 0, controlGeneration: 0, userRequest: "first" };
  const controls: string[] = [];
  const services = {
    task: {
      async view() { return current; },
      async command() { return { accepted: false, reason: "STALE_COMMAND", view: current }; },
      async close() {},
    },
    agent: {
      async next() { throw new Error("not reached"); },
      pause() { controls.push("pause"); },
      revise() { controls.push("revise"); },
      cancel() { controls.push("cancel"); },
      async close() {},
    },
    review: { async evaluate() { return { kind: "stop" as const, reason: "not reached" }; } },
    execution: {
      async stop() { return { confirmed: true }; },
      async execute() { return { status: "blocked" as const }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
  } as unknown as HostServices;
  const runtime = new HostRuntime(services);
  const result = await runtime.command({ type: "revise", taskId: current.taskId, commandId: "revise-stale", pairingId: "device-revise-stale", text: "second" });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "STALE_COMMAND");
  assert.deepEqual(controls, ["pause"]);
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
  assert.equal(progress.some((entry) => entry.text.includes("正在处理当前任务")), true);
  await runtime.close();
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!predicate()) throw new Error("timed out waiting for HostRuntime revision restart");
}
