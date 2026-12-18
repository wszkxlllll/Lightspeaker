import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserBackend, BrowserInspection, BrowserObservation, BrowserOperationResult, BrowserTarget } from "../../browser/types.js";
import { resetExecutionLanesForTests, SerialExecutor, type ExecutionAction, type ExecutionContext } from "../serial-executor.js";

function observation(): BrowserObservation {
  return {
    observationId: "environment:0:1",
    pageId: "page",
    url: "http://127.0.0.1/",
    origin: "http://127.0.0.1",
    title: "test",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    elements: [],
    forms: [],
    fingerprint: "page",
    complete: true,
    capturedAt: new Date().toISOString(),
  };
}

class FakeBackend implements BrowserBackend {
  readonly environmentId = "environment";
  readonly pageId = "page";
  readonly calls: string[] = [];
  delayMs = 0;
  uncertain = false;

  async observe(): Promise<BrowserObservation> { return observation(); }
  async inspect(_target: BrowserTarget): Promise<BrowserInspection> {
    return {
      observationId: "environment:0:1",
      pageId: "page",
      pageGeneration: 0,
      url: "http://127.0.0.1/",
      fingerprint: "button",
      element: {
        index: 0,
        tag: "button",
        role: "button",
        name: "Continue",
        disabled: false,
        editable: false,
        rect: { x: 0, y: 0, width: 100, height: 30 },
        visible: true,
        obstructed: false,
        fingerprint: "button",
      },
      focused: true,
      targetIsTopmost: true,
      pageComplete: true,
    };
  }
  async click(_target: BrowserTarget): Promise<BrowserOperationResult> {
    this.calls.push("click");
    if (this.delayMs) await delay(this.delayMs);
    return {
      status: this.uncertain ? "possibly-dispatched" : "performed",
      pageId: "page",
      observationId: "environment:0:1",
      pageGeneration: 0,
      before: observation(),
      ...(this.uncertain ? { reason: "transport closed after input" } : { after: observation() }),
    };
  }
  async inputText(): Promise<BrowserOperationResult> { throw new Error("not used"); }
  async press(): Promise<BrowserOperationResult> { throw new Error("not used"); }
  async screenshot(): Promise<Uint8Array> { return new Uint8Array(); }
}

function context(generation = 0): ExecutionContext {
  return { taskId: "task", revision: 1, controlGeneration: generation, authorized: true };
}

function click(operationId: string, effect: "read" | "commit" = "read", approval?: ExecutionAction["approval"]): ExecutionAction {
  return { kind: "click", operationId, operationKey: "record:1", effect, target: { locator: { kind: "css", selector: "#go" }, fingerprint: "button" }, ...(approval === undefined ? {} : { approval }) };
}

test("serial lane stops the remainder of a batch after a pause", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  backend.delayMs = 20;
  const executor = new SerialExecutor(backend);
  const batch = executor.dispatchBatch([click("one"), click("two")], context());
  await delay(5);
  const pause = executor.pause("operator interruption");
  const result = await batch;
  assert.equal(pause.accepted, true);
  assert.equal(result.status, "paused");
  assert.deepEqual(backend.calls, ["click"]);
  executor.clearLaneForTests();
});

test("commit requires a current one-shot approval", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  const executor = new SerialExecutor(backend);
  const noApproval = await executor.dispatch(click("without-approval", "commit"), context());
  assert.equal(noApproval.status, "blocked");
  const approval = { approvalId: "approval-1", revision: 1, controlGeneration: 0, targetFingerprint: "button", observationId: "environment:0:1" };
  const allowed = await executor.dispatch(click("with-approval", "commit", approval), context());
  assert.equal(allowed.status, "performed");
  const replay = await executor.dispatch(click("second-operation", "commit", approval), context());
  assert.equal(replay.status, "blocked");
  assert.match(replay.reason ?? "", /consumed/u);
  executor.clearLaneForTests();
});

test("possibly-dispatched business operation blocks a replay with a new action id", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  backend.uncertain = true;
  const executor = new SerialExecutor(backend);
  const first = await executor.dispatch(click("first"), context());
  assert.equal(first.status, "possibly-dispatched");
  const replay = await executor.dispatch(click("new-id"), context());
  assert.equal(replay.status, "possibly-dispatched");
  assert.match(replay.reason ?? "", /unverified/u);
  assert.deepEqual(backend.calls, ["click"]);
  assert.equal(executor.resolveUncertain("first", "record:1"), true);
  executor.clearLaneForTests();
});

