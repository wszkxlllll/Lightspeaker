import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserBackend, BrowserInspection, BrowserObservation, BrowserOperationResult, BrowserTarget } from "../../browser/types.js";
import { adaptFormEvidence } from "../../review/adapters.js";
import type { SurfaceEvidence } from "../../review/contracts.js";
import { resetExecutionLanesForTests, SerialExecutor, type ExecutionAction, type ExecutionContext } from "../../execution/serial-executor.js";
import { BrowserReviewPort } from "../review-port.js";
import type { HostConfig } from "../config.js";
import { createSecureEntry } from "../secure-entry.js";
import type { HostBrowserFacade } from "../browser-port.js";
import type { ReviewContext, TaskView } from "../contracts.js";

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
