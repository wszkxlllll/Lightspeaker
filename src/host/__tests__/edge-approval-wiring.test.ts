import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ManagedBrowserSession } from "../../browser/managed-browser-host.js";
import { ManagedBrowserHost } from "../../browser/managed-browser-host.js";
import type { BrowserInspection, BrowserObservation, BrowserOperationResult } from "../../browser/types.js";
import { adaptFormResult } from "../../verify/adapters.js";
import type { HostConfig } from "../config.js";
import { createDefaultHostServices } from "../default-services.js";
import { GenericVerifierPort } from "../verify-port.js";
import { HostRuntime } from "../runtime.js";
import type { AgentProposal, HostServices, TaskView } from "../contracts.js";

interface PageState {
  readonly environmentId: string;
  value: string;
  committedValue: string;
  targetFingerprint: string;
  clicks: number;
}

const testRoot = process.env.LIGHTSPEAKER_EDGE_WIRING_ROOT ?? join(tmpdir(), "lightspeaker-edge-wiring");
let runNumber = 0;

function config(dataDir: string): HostConfig {
  return {
    backend: "edge",
    host: "127.0.0.1",
    port: 4780,
    model: "test",
    dataDir,
    browserMode: "headless",
    maxTurns: 4,
    openBrowser: false,
    checkOnly: false,
    approvedOrigins: ["http://edge-wiring.test"],
    browserUrl: "http://edge-wiring.test/record",
    phoneOrigin: "http://127.0.0.1:4780",
    allowCommit: true,
  };
}

function observation(state: PageState): BrowserObservation {
  return {
    observationId: `${state.environmentId}:0:1`,
    pageId: `${state.environmentId}-page`,
    url: "http://edge-wiring.test/record",
    origin: "http://edge-wiring.test",
    title: "Record",
    text: `record ${state.value}`,
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [
      {
        index: 0,
        tag: "input",
        id: "record-value",
        fieldName: "record-value",
        name: "value",
        type: "text",
        value: state.value,
        disabled: false,
        editable: true,
        rect: { x: 10, y: 10, width: 200, height: 30 },
        visible: true,
        inViewport: true,
        obstructed: false,
        fingerprint: "record-value",
      },
      {
        index: 1,
        tag: "button",
        role: "button",
        id: "commit",
        name: "Commit",
        type: "submit",
        disabled: false,
        editable: false,
        rect: { x: 10, y: 50, width: 100, height: 30 },
        visible: true,
        inViewport: true,
        obstructed: false,
        fingerprint: state.targetFingerprint,
      },
    ],
    forms: [{ index: 0, action: "/record", method: "post", controls: [0, 1] }],
    fingerprint: `record-page:${state.targetFingerprint}:${state.value}`,
    complete: true,
    capturedAt: "2026-12-20T00:00:00.000Z",
  };
}

function inspection(state: PageState): BrowserInspection {
  const current = observation(state);
  return {
    observationId: current.observationId,
    pageId: current.pageId,
    pageGeneration: 0,
    domMutationVersion: current.domMutationVersion,
    url: current.url,
    fingerprint: state.targetFingerprint,
    element: current.elements[1]!,
    focused: false,
    targetIsTopmost: true,
    pageComplete: true,
  };
}

function operationResult(state: PageState): BrowserOperationResult {
  const current = observation(state);
  return {
    status: "performed",
    pageId: current.pageId,
    observationId: current.observationId,
    pageGeneration: 0,
    before: current,
    after: current,
  };
}

function fakeSession(state: PageState): ManagedBrowserSession {
  const page = {
    environmentId: state.environmentId,
    pageId: `${state.environmentId}-page`,
    generation: 0,
    async observe() { return observation(state); },
    async observeWithOptions() { return observation(state); },
    async inspect() { return inspection(state); },
    async click() {
      state.clicks += 1;
      state.committedValue = "saved";
      state.value = state.committedValue;
      return operationResult(state);
    },
  } as unknown as ManagedBrowserSession["page"];
  const current = observation(state);
  return {
    page,
    visible: false,
    environmentId: state.environmentId,
    pageId: current.pageId,
    observe: async () => observation(state),
    navigate: async () => observation(state),
    close: async () => undefined,
  } as unknown as ManagedBrowserSession;
}

async function withEdgeServices(run: (services: HostServices, state: PageState) => Promise<void>): Promise<void> {
  mkdirSync(testRoot, { recursive: true });
  const dataDir = mkdtempSync(join(testRoot, "run-"));
  const state: PageState = {
    environmentId: `edge-wiring-${++runNumber}`,
    value: "before",
    committedValue: "before",
    targetFingerprint: "commit-before",
    clicks: 0,
  };
  const originalStart = ManagedBrowserHost.start;
  ManagedBrowserHost.start = async () => fakeSession(state);
  let services: HostServices | undefined;
  try {
    services = await createDefaultHostServices(config(dataDir));
    await run(services, state);
  } finally {
    await services?.execution.close().catch(() => undefined);
    await services?.task.close?.();
    ManagedBrowserHost.start = originalStart;
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function proposal(task: TaskView, operationId = "commit-record"): Extract<AgentProposal, { kind: "act" }> {
  return {
    kind: "act",
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: {
      steps: [{
        id: "commit-record",
        operationId,
        action: "click",
        effect: "commit",
        arguments: {},
        target: { reference: "css:#commit" },
      }],
    },
  };
}

async function currentPermit(services: HostServices, task: TaskView, action: Extract<AgentProposal, { kind: "act" }>): Promise<unknown> {
  const pending = await services.review.evaluate({ task, proposal: action, signal: new AbortController().signal });
  assert.equal(pending.kind, "approval");
  if (pending.kind !== "approval" || services.review.decide === undefined) throw new Error("test setup did not produce an approval");
  const decision = await services.review.decide({
    task,
    approvalId: pending.approval.approvalId,
    decision: "approve",
    channel: "button",
    readback: { completed: true },
  });
  assert.equal(decision.accepted, true);
  const allowed = await services.review.evaluate({ task, proposal: action, signal: new AbortController().signal });
  assert.equal(allowed.kind, "allow");
  if (allowed.kind !== "allow") throw new Error("approved proposal did not become executable");
  return allowed.permit;
}

async function trackTaskWrites(services: HostServices): Promise<{ readonly intents: () => number; readonly receipts: () => number }> {
  let intentCount = 0;
  let receiptCount = 0;
  const recordIntent = services.task.recordIntent?.bind(services.task);
  const recordReceipt = services.task.recordReceipt?.bind(services.task);
  services.task.recordIntent = async (taskId, intent) => {
    intentCount += 1;
    await recordIntent?.(taskId, intent);
  };
  services.task.recordReceipt = async (taskId, receipt) => {
    receiptCount += 1;
    await recordReceipt?.(taskId, receipt);
  };
  return { intents: () => intentCount, receipts: () => receiptCount };
}

async function waitFor(read: () => Promise<boolean>, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await read()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for Host task state");
}

test("the production Edge adapter consumes one approval through Review, intent, and the real driver once", async () => {
  await withEdgeServices(async (services, state) => {
    const writes = await trackTaskWrites(services);
    const task = await services.task.create({ text: "commit the current record", pairingId: "edge-wiring-owner", scope: { maxEffect: "commit" } });
    const action = proposal(task);
    const permit = await currentPermit(services, task, action);

    const sent = await services.execution.execute({ task, proposal: action, permit, signal: new AbortController().signal });
    assert.equal(sent.status, "executed", sent.reason);
    assert.equal(writes.intents(), 1);
    assert.equal(writes.receipts(), 1);
    assert.equal(state.clicks, 1);

    const replay = await services.execution.execute({ task, proposal: action, permit, signal: new AbortController().signal });
    // SerialExecutor returns the original receipt for a duplicate operation;
    // the one-shot guarantee is the absence of a second intent/driver input.
    assert.equal(replay.status, "executed");
    assert.equal(writes.intents(), 1);
    assert.equal(state.clicks, 1);
  });
});

test("the production Edge adapter stops before intent when live evidence or target changes", async () => {
  for (const change of ["evidence", "target"] as const) {
    await withEdgeServices(async (services, state) => {
      const writes = await trackTaskWrites(services);
      const task = await services.task.create({ text: "commit the current record", pairingId: `edge-wiring-${change}`, scope: { maxEffect: "commit" } });
      const action = proposal(task);
      const permit = await currentPermit(services, task, action);
      if (change === "evidence") state.value = "after";
      else state.targetFingerprint = "commit-after";

      const blocked = await services.execution.execute({ task, proposal: action, permit, signal: new AbortController().signal });
      assert.notEqual(blocked.status, "executed");
      assert.equal(writes.intents(), 0);
      assert.equal(writes.receipts(), 1);
      assert.equal(state.clicks, 0);
    });
  }
});

test("Host approval reads the independent committed state after one dispatch and uses only a fresh read after a reader failure", async () => {
  await withEdgeServices(async (services, state) => {
    const writes = await trackTaskWrites(services);
    let agentCalls = 0;
    let resumeCalls = 0;
    let readerCalls = 0;
    let observeCalls = 0;
    const proposalKinds: AgentProposal["kind"][] = [];
    services.agent = {
      async next(input: { task: TaskView }) {
        agentCalls += 1;
        if (agentCalls <= 2) {
          proposalKinds.push("act");
          return { requestId: `edge-readback-${agentCalls}`, proposal: proposal(input.task) };
        }
        if (agentCalls === 3) {
          proposalKinds.push("observe");
          return {
            requestId: "edge-readback-fresh-observe",
            proposal: {
              kind: "observe" as const,
              taskId: input.task.taskId,
              revision: input.task.revision,
              generation: input.task.controlGeneration,
              request: { scope: "focused" },
            },
          };
        }
        proposalKinds.push("finish");
        return {
          requestId: "edge-readback-finish",
          proposal: {
            kind: "finish" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            result: { status: "partial", summary: "提交结果仍待独立核对。" },
          },
        };
      },
      cancel() {},
      resumeApproved() { resumeCalls += 1; },
      async close() {},
    };
    const observe = services.execution.observe?.bind(services.execution);
    if (observe === undefined) throw new Error("test setup did not expose the read-only observe lane");
    services.execution.observe = async (input) => {
      observeCalls += 1;
      return observe(input);
    };
    services.verifier = new GenericVerifierPort({
      async read(input) {
        readerCalls += 1;
        if (readerCalls === 1) throw new Error("independent reader temporarily unavailable");
        assert.equal(state.committedValue, "saved");
        const target = { kind: "record", identity: `${state.environmentId}-record`, proof: "stable-record" as const, publicName: "record" };
        const expected = {
          operationId: "commit-record",
          action: "save",
          target,
          fields: [{ key: "state", value: "saved", publicValue: "saved", required: true }],
        };
        const evidence = adaptFormResult({
          operationId: expected.operationId,
          target,
          channel: "application",
          authoritative: true,
          independent: true,
          fields: [{ key: "state", value: state.committedValue, publicValue: state.committedValue, required: true, source: "application" }],
        });
        return {
          expected,
          evidence,
          dispatch: input.execution.status === "uncertain" ? { status: "possibly_dispatched" as const } : { status: "accepted" as const },
        };
      },
    });
    const runtime = new HostRuntime(services, { maxTurns: 4 });
    try {
      const task = await runtime.createTask({ text: "save the current record", pairingId: "edge-readback-owner", scope: { maxEffect: "commit" } });
      await waitFor(async () => (await services.task.view(task.taskId))?.status === "waiting_approval");
      const waiting = await services.task.view(task.taskId);
      const approvalId = waiting?.pendingApproval?.approvalId;
      if (typeof approvalId !== "string") throw new Error("test setup did not persist an approval card");
      const decision = await runtime.command({
        type: "approve",
        taskId: task.taskId,
        commandId: "edge-readback-approve",
        pairingId: "edge-readback-owner",
        approvalId,
        decisionChannel: "button",
        readback: { completed: true },
      });
      assert.equal(decision.accepted, true);
      await waitFor(async () => (await services.task.view(task.taskId))?.status === "succeeded");
      const completed = await services.task.view(task.taskId);
      const result = completed?.lastResult as { readonly source?: string; readonly verified?: boolean } | undefined;
      assert.equal(state.committedValue, "saved");
      assert.equal(state.clicks, 1);
      assert.equal(writes.intents(), 1);
      assert.equal(resumeCalls, 1);
      assert.deepEqual(proposalKinds.slice(0, 3), ["act", "act", "observe"]);
      assert.equal(proposalKinds.filter((kind) => kind === "act").length, 2);
      assert.equal(proposalKinds.filter((kind) => kind === "observe").length, 1);
      assert.equal(observeCalls, 1);
      assert.equal(readerCalls, 2);
      assert.equal(result?.source, "verifier");
      assert.equal(result?.verified, true);
    } finally {
      await runtime.close();
    }
  });
});
