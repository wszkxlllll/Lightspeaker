import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTaskPort } from "../../task/index.js";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started >= timeoutMs) throw new Error("verification-readiness test timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("waiting verification permits Review-authorized reads after fresh agent context", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-runtime-verification-readiness-"));
  const task = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  const events: { type: string; sequence: number; data?: unknown }[] = [];
  const progress: string[] = [];
  const effects: string[] = [];
  let modelCalls = 0;
  let approvalCount = 0;
  let currentTaskId = "";
  const agent = {
    async next({ task: current }: { task: TaskView }) {
      modelCalls += 1;
      const base = { taskId: current.taskId, revision: current.revision, generation: current.controlGeneration };
      if (modelCalls <= 2) return { requestId: `commit-${modelCalls}`, proposal: { kind: "act" as const, ...base, action: { steps: [{ id: "commit", operationId: "business-operation-1", action: "click", effect: "commit" as const, arguments: {}, target: { reference: "control:send" } }] }, ...(modelCalls === 2 ? { observationNote: "审批前的旧观察，不应播报。" } : {}) } };
      if (modelCalls === 3) return { requestId: "fresh-read", proposal: { kind: "act" as const, ...base, action: { steps: [{ id: "read", operationId: "read-operation-1", action: "click", effect: "read" as const, arguments: {}, target: { reference: "control:open" } }] }, observationNote: "当前页面仍可继续查看公开信息。" } };
      return { requestId: "draft-blocked", proposal: { kind: "act" as const, ...base, action: { steps: [{ id: "draft", operationId: "draft-operation-1", action: "type", effect: "draft" as const, arguments: { text: "blocked" }, target: { reference: "control:field" } }] } } };
    },
    cancel() {},
    resumeApproved() {},
    async close() {},
  };
  const review = {
    async evaluate(input: { task: TaskView; proposal: { action: { steps: readonly { effect?: string }[] } } }) {
      const effect = input.proposal.action.steps[0]?.effect;
      if (effect === "commit" && approvalCount === 0) {
        approvalCount += 1;
        return { kind: "approval" as const, effect: "commit" as const, approval: { approvalId: "approval-1", operationId: "business-operation-1", summary: "确认离线动作" } };
      }
      return { kind: "allow" as const, effect: effect === "read" ? "read" as const : effect === "draft" ? "draft" as const : "commit" as const, permit: { approvalId: "approval-1" } };
    },
    async decide() { return { accepted: true, permit: { approvalId: "approval-1" } }; },
  };
  const execution = {
    async execute(input: { proposal: { action: { steps: readonly { effect?: string }[] } } }) {
      const effect = input.proposal.action.steps[0]?.effect ?? "unknown";
      effects.push(effect);
      if (effect === "commit") await task.recordIntent(currentTaskId, { operationId: "business-operation-1", approvalId: "approval-1", effect });
      return effect === "commit"
        ? { status: "uncertain" as const, receipt: { status: "possibly-dispatched", operationId: "driver-receipt-id" }, reason: "needs verification" }
        : { status: "executed" as const, receipt: { status: "performed", operationId: "driver-receipt-id" } };
    },
    async stop() { return { confirmed: true }; },
    async health() { return {}; },
    async close() {},
  };
  const interaction = {
    async publish() {},
    publishProgress(_taskId: string, value: { text: string }) { progress.push(value.text); },
    async close() {},
  };
  const runtime = new HostRuntime({
    task,
    agent,
    review,
    execution,
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    interaction,
  } as unknown as HostServices, { maxTurns: 8 });
  const off = runtime.onEvent((event) => events.push(event));
  try {
    const created = await runtime.createTask({ text: "send once then inspect", pairingId: "verification-readiness", scope: { maxEffect: "commit" } });
    currentTaskId = created.taskId;
    await waitFor(async () => (await task.view(created.taskId))?.pendingApproval?.approvalId === "approval-1");
    assert.equal((await runtime.command({ type: "approve", taskId: created.taskId, commandId: "approve-readiness", approvalId: "approval-1", pairingId: "verification-readiness", decisionChannel: "button", readback: { completed: true } })).accepted, true);
    try {
      await waitFor(() => events.some((event) => event.type === "verification.read.blocked"));
    } catch (error) {
      console.error(JSON.stringify({ events, view: await task.view(created.taskId) }));
      throw error;
    }

    const notes = events.filter((event) => event.type === "agent.observation.note");
    const uncertain = events.find((event) => event.type === "verification.pending");
    const blocked = events.find((event) => event.type === "verification.read.blocked");
    assert.equal(notes.length, 1);
    assert.equal((notes[0]?.data as { text?: string } | undefined)?.text, "当前页面仍可继续查看公开信息。");
    assert.ok(uncertain && notes[0]!.sequence > uncertain.sequence);
    assert.ok(blocked);
    assert.deepEqual(effects, ["commit", "read"]);
    assert.equal(approvalCount, 1);
    assert.equal((await task.view(created.taskId))?.status, "waiting_verification");
    assert.equal(progress.some((text) => text.includes("只允许查看，不能修改或再次提交")), true);
  } finally {
    off();
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
