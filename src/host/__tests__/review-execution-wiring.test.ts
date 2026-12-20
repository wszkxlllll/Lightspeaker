import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserBackend, BrowserInspection, BrowserObservation, BrowserOperationResult, BrowserTarget } from "../../browser/types.js";
import { adaptFormEvidence } from "../../review/adapters.js";
import type { SurfaceEvidence } from "../../review/contracts.js";
import { resetExecutionLanesForTests, SerialExecutor, type ExecutionAction, type ExecutionContext } from "../../execution/serial-executor.js";
import { BrowserReviewPort } from "../review-port.js";
import type { HostConfig } from "../config.js";
import { createSecureEntry } from "../secure-entry.js";
import { HostBrowserFacade } from "../browser-port.js";
import type { ExecutionPort, ReviewContext, TaskView } from "../contracts.js";

const config: HostConfig = {
  host: "127.0.0.1", port: 4780, model: "test", dataDir: "test-data", browserMode: "headless", maxTurns: 4,
  openBrowser: false, checkOnly: false, approvedOrigins: ["http://form.test"], phoneOrigin: "http://127.0.0.1:4780", secureEntry: createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 4780, publicOrigin: "http://127.0.0.1:4780" }), browserUrl: "http://form.test", allowCommit: true,
};
const task: TaskView = { taskId: "task-wiring", status: "active", revision: 1, controlGeneration: 0, scope: { maxEffect: "commit", allowCommit: true, explicit: true } };
const step = { id: "send-1", operationId: "send-1", action: "click", effect: "commit" as const, arguments: {}, target: { reference: "control:1" } };
const proposal: ReviewContext["proposal"] = { kind: "act", taskId: task.taskId, revision: 1, generation: 0, action: { steps: [step] } };

function evidence(recipient = "person@example.test"): SurfaceEvidence {
  return adaptFormEvidence({
    surface: { sessionId: "page-1", generation: "capture-1", origin: "http://form.test", path: "/compose", revision: "r1" },
    target: { kind: "record-form", identity: "record-1", proof: "stable-record", displayName: "record" },
    fields: [
      { key: "recipient", value: recipient, publicValue: recipient, visibility: "public", required: true },
      { key: "body", value: "hello", publicValue: "hello", visibility: "public", required: true },
    ],
    facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
    control: { kind: "submit", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
}

class Backend implements BrowserBackend {
  readonly environmentId = "wiring-environment";
  readonly pageId = "page-1";
  readonly calls: string[] = [];
  async observe(): Promise<BrowserObservation> { return observation(); }
  async inspect(_target: BrowserTarget): Promise<BrowserInspection> {
    return { observationId: "page-1:1", pageId: "page-1", pageGeneration: 1, domMutationVersion: 0, url: "http://form.test/compose", fingerprint: "control", element: { index: 1, tag: "button", type: "submit", disabled: false, editable: false, rect: { x: 0, y: 0, width: 40, height: 20 }, visible: true, obstructed: false, fingerprint: "control" }, focused: true, targetIsTopmost: true, pageComplete: true };
  }
  async click(_target: BrowserTarget): Promise<BrowserOperationResult> { this.calls.push("click"); return { status: "performed", pageId: "page-1", observationId: "page-1:1", pageGeneration: 1, before: observation(), after: observation() }; }
  async inputText(): Promise<BrowserOperationResult> { throw new Error("not used"); }
  async press(): Promise<BrowserOperationResult> { throw new Error("not used"); }
  async screenshot(): Promise<Uint8Array> { return new Uint8Array(); }
}

function observation(): BrowserObservation {
  return { observationId: "page-1:1", pageId: "page-1", url: "http://form.test/compose", origin: "http://form.test", title: "Compose", readyState: "complete", viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 }, scroll: { x: 0, y: 0 }, domMutationVersion: 0, elements: [], forms: [], fingerprint: "page", complete: true, capturedAt: new Date().toISOString() };
}

function facade(current: () => SurfaceEvidence): HostBrowserFacade {
  return { evidenceFor: async () => current() } as unknown as HostBrowserFacade;
}

function executionContext(): ExecutionContext {
  return { taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration, authorized: true };
}

test("formal Execution finalGate consumes one approved permit, blocks changed evidence, and blocks replay", async () => {
  resetExecutionLanesForTests();
  let current = evidence();
  const review = new BrowserReviewPort(facade(() => current), config);
  const first = await review.evaluate({ task, proposal });
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await review.decide({ task, approvalId: first.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } })).accepted, true);
  const allowed = await review.evaluate({ task, proposal });
  assert.equal(allowed.kind, "allow");
  if (allowed.kind !== "allow") return;
  const permit = allowed.permit;
  const backend = new Backend();
  const executor = new SerialExecutor(backend, {
    onFinalGate: async () => {
      const result = await review.authorize({ task, step, permit, evidence: current });
      return { allowed: result.authorized, ...(result.reason === undefined ? {} : { reason: result.reason }) };
    },
  });
  const action: ExecutionAction = { kind: "click", operationId: "send-1", effect: "commit", target: { locator: { kind: "css", selector: "#send" } }, approval: { approvalId: (permit as { approvalId: string }).approvalId, revision: 1, controlGeneration: 0 } };
  const sent = await executor.dispatch(action, executionContext());
  assert.equal(sent.status, "performed");
  assert.deepEqual(backend.calls, ["click"]);

  // A second operation using the same decision is rejected by both the review
  // permit and the serial executor's one-shot approval ledger.
  const replay = await executor.dispatch({ ...action, operationId: "send-replay" }, executionContext());
  assert.equal(replay.status, "blocked");
  assert.deepEqual(backend.calls, ["click"]);
  executor.clearLaneForTests();

  // A fresh approval cannot cross a changed recipient at the final hook.
  current = evidence();
  const secondReview = new BrowserReviewPort(facade(() => current), config);
  const second = await secondReview.evaluate({ task, proposal });
  assert.equal(second.kind, "approval");
  if (second.kind !== "approval") return;
  await secondReview.decide({ task, approvalId: second.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
  const secondAllowed = await secondReview.evaluate({ task, proposal });
  assert.equal(secondAllowed.kind, "allow");
  if (secondAllowed.kind !== "allow") return;
  current = evidence("changed@example.test");
  const changedBackend = new Backend();
  const changedExecutor = new SerialExecutor(changedBackend, { onFinalGate: async () => {
    const result = await secondReview.authorize({ task, step, permit: secondAllowed.permit, evidence: current });
    return { allowed: result.authorized, ...(result.reason === undefined ? {} : { reason: result.reason }) };
  } });
  const changed = await changedExecutor.dispatch({ ...action, approval: { approvalId: (secondAllowed.permit as { approvalId: string }).approvalId, revision: 1, controlGeneration: 0 } }, executionContext());
  assert.equal(changed.status, "blocked");
  assert.deepEqual(changedBackend.calls, []);
  changedExecutor.clearLaneForTests();
});

test("ordinary custom browser controls reach dispatch while explicit save signals stop a read task", async () => {
  resetExecutionLanesForTests();
  const ordinaryElement = {
    index: 0, tag: "button", role: "button", name: "Open details", type: "button", actionSignals: ["data-action=expand"],
    disabled: false, editable: false, rect: { x: 10, y: 10, width: 100, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "ordinary-expand",
  };
  const ordinaryPage: BrowserObservation = { ...observation(), elements: [ordinaryElement], forms: [] };
  const ordinaryExecution = {
    observe: async () => ({ status: "executed" as const, observation: ordinaryPage }),
    inspectTarget: async () => ({ observationId: "page-1:1", pageId: "page-1", pageGeneration: 1, domMutationVersion: 0, url: ordinaryPage.url, fingerprint: ordinaryElement.fingerprint, element: ordinaryElement, focused: false, targetIsTopmost: true, pageComplete: true }),
  } as unknown as ExecutionPort;
  const browser = new HostBrowserFacade(ordinaryExecution);
  const readReview = new BrowserReviewPort(browser, config);
  const readTask: TaskView = { ...task, taskId: "task-ordinary-read", scope: { maxEffect: "read", allowCommit: false, explicit: true } };
  const readStep = { id: "open-details", operationId: "open-details", action: "click", effect: "read" as const, arguments: {}, target: { reference: "control:0" } };
  const readProposal: ReviewContext["proposal"] = { kind: "act", taskId: readTask.taskId, revision: readTask.revision, generation: readTask.controlGeneration, action: { steps: [readStep] } };
  const allowed = await readReview.evaluate({ task: readTask, proposal: readProposal, signal: new AbortController().signal });
  assert.equal(allowed.kind, "allow");
  const backend = new Backend();
  const executor = new SerialExecutor(backend);
  const dispatched = await executor.dispatch({ kind: "click", operationId: readStep.operationId, effect: "read", target: { locator: { kind: "css", selector: "#open" } } }, { taskId: readTask.taskId, revision: readTask.revision, controlGeneration: readTask.controlGeneration, authorized: true });
  assert.equal(dispatched.status, "performed");
  assert.deepEqual(backend.calls, ["click"]);
  executor.clearLaneForTests();

  const saveElement = { ...ordinaryElement, name: "Save", actionSignals: ["data-action=effect:save"], fingerprint: "explicit-save" };
  const savePage: BrowserObservation = { ...ordinaryPage, elements: [saveElement] };
  const saveBrowser = new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: savePage }) } as unknown as ExecutionPort);
  const saveReview = new BrowserReviewPort(saveBrowser, config);
  const saveTask: TaskView = { ...readTask, taskId: "task-explicit-save" };
  const saveStep = { ...readStep, id: "save", operationId: "save", target: { reference: "control:0" } };
  const blocked = await saveReview.evaluate({ task: saveTask, proposal: { ...readProposal, taskId: saveTask.taskId, action: { steps: [saveStep] } }, signal: new AbortController().signal });
  assert.equal(blocked.kind, "stop");
  assert.match(blocked.reason, /scope|effect|permit|write/iu);
});
