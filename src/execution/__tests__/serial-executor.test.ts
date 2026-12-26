import { strict as assert } from "node:assert";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserBackend, BrowserClickOptions, BrowserInspection, BrowserNavigationRequest, BrowserObservation, BrowserOperationResult, BrowserPressOptions, BrowserSelectOption, BrowserTarget, BrowserTextOptions } from "../../browser/types.js";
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
    domMutationVersion: 0,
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
  throwAfterAbort = false;

  async observe(): Promise<BrowserObservation> { return observation(); }
  async inspect(_target: BrowserTarget): Promise<BrowserInspection> {
    return {
      observationId: "environment:0:1",
      pageId: "page",
      pageGeneration: 0,
      domMutationVersion: 0,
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
  async click(_target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult> {
    this.calls.push("click");
    if (this.delayMs) await delay(this.delayMs);
    if (this.throwAfterAbort && signal?.aborted) throw new Error("driver cancelled after handoff");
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
  const pause = executor.pauseTask("task", 0, "operator interruption");
  const result = await batch;
  assert.equal(pause.accepted, true);
  assert.equal(result.status, "paused");
  assert.deepEqual(backend.calls, ["click"]);
  executor.clearLaneForTests();
});

test("retrying an already-paused lane does not advance its live generation twice", () => {
  resetExecutionLanesForTests();
  const executor = new SerialExecutor(new FakeBackend());
  const first = executor.pauseTask("task", 0, "first stop is outcome-unknown");
  const retry = executor.pauseTask("task", first.controlGeneration, "settle the same stop");
  assert.equal(first.controlGeneration, 1);
  assert.equal(retry.accepted, true);
  assert.equal(retry.controlGeneration, 1);
  assert.equal(retry.inFlightStatus, "none");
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

test("a permit is bound to its business operation and cannot cross an action id", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  const executor = new SerialExecutor(backend);
  const approval = { approvalId: "approval-bound", operationId: "operation-bound", revision: 1, controlGeneration: 0, targetFingerprint: "button", observationId: "environment:0:1" };
  const crossed = await executor.dispatch(click("operation-other", "commit", approval), context());
  assert.equal(crossed.status, "blocked");
  assert.match(crossed.reason ?? "", /business operation/u);
  assert.deepEqual(backend.calls, []);
  executor.clearLaneForTests();
});

test("a previously completed operation is not replayed under a newer task revision", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  const executor = new SerialExecutor(backend);
  const first = await executor.dispatch(click("stable-operation"), context());
  assert.equal(first.status, "performed");
  const stale = await executor.dispatch(click("stable-operation"), { ...context(), revision: 2 });
  assert.equal(stale.status, "blocked");
  assert.match(stale.reason ?? "", /older task revision/u);
  assert.deepEqual(backend.calls, ["click"]);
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

test("driver exceptions after the action boundary are uncertain and block a business-key replay", async () => {
  resetExecutionLanesForTests();
  class FailingBackend extends FakeBackend {
    async click(_target: BrowserTarget): Promise<BrowserOperationResult> {
      this.calls.push("click");
      throw new Error("post-dispatch observation failed");
    }
  }
  const backend = new FailingBackend();
  const executor = new SerialExecutor(backend);
  const first = await executor.dispatch(click("throwing"), context());
  assert.equal(first.status, "possibly-dispatched");
  assert.match(first.reason ?? "", /action boundary/u);
  const replay = await executor.dispatch(click("throwing-replanned"), context());
  assert.equal(replay.status, "possibly-dispatched");
  assert.match(replay.reason ?? "", /unverified/u);
  assert.deepEqual(backend.calls, ["click"]);
  executor.clearLaneForTests();
});

test("pausing task A does not poison task B on the same environment lease", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  const executor = new SerialExecutor(backend);
  const pause = executor.pauseTask("task-a", 0, "A interrupted");
  assert.equal(pause.accepted, true);
  const lateA = await executor.dispatch(click("late-a"), { ...context(0), taskId: "task-a" });
  assert.equal(lateA.status, "blocked");
  const b = await executor.dispatch(click("b"), { ...context(0), taskId: "task-b" });
  assert.equal(b.status, "performed");
  assert.deepEqual(backend.calls, ["click"]);
  executor.clearLaneForTests();
});

test("pause after driver handoff records possibly-dispatched instead of not-dispatched", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  backend.delayMs = 20;
  backend.throwAfterAbort = true;
  const executor = new SerialExecutor(backend);
  const pending = executor.dispatch(click("handoff"), { ...context(0), taskId: "task" });
  await delay(5);
  const pause = executor.pauseTask("task", 0, "operator interruption");
  assert.equal(pause.accepted, true);
  assert.equal(pause.inFlightStatus, "dispatching");
  const receipt = await pending;
  assert.equal(receipt.status, "possibly-dispatched");
  assert.equal(receipt.dispatched, true);
  executor.clearLaneForTests();
});

test("final gate runs after inspection and a failed receipt hook remains uncertain", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  const executor = new SerialExecutor(backend, {
    onFinalGate: async () => ({ allowed: false, reason: "live evidence changed" }),
  });
  const blocked = await executor.dispatch(click("gate"), { ...context(0), taskId: "gate-task" });
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(backend.calls, []);
  executor.clearLaneForTests();

  const recordingBackend = new FakeBackend();
  const recordingExecutor = new SerialExecutor(recordingBackend, { onReceipt: async () => { throw new Error("disk unavailable"); } });
  const uncertain = await recordingExecutor.dispatch(click("receipt"), { ...context(0), taskId: "receipt-task" });
  assert.equal(uncertain.status, "possibly-dispatched");
  assert.equal(uncertain.dispatched, true);
  recordingExecutor.clearLaneForTests();
});

test("rich action variants are consumed by one serial lane without click/type fallback", async () => {
  resetExecutionLanesForTests();
  class RichBackend extends FakeBackend {
    readonly richCalls: string[] = [];
    async clickWithOptions(_target: BrowserTarget, options?: BrowserClickOptions): Promise<BrowserOperationResult> { this.richCalls.push(`click:${options?.button ?? "left"}:${options?.clickCount ?? 1}`); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async inputTextWithOptions(_target: BrowserTarget, text: string, options?: BrowserTextOptions): Promise<BrowserOperationResult> { this.richCalls.push(`type:${options?.mode ?? "replace"}:${text}`); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation(), actualValue: text }; }
    async pressWithOptions(_target: BrowserTarget, key: string, options?: BrowserPressOptions): Promise<BrowserOperationResult> { this.richCalls.push(`press:${options?.modifiers?.join("+") ?? ""}:${key}`); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async scroll(_target: BrowserTarget, deltaX: number, deltaY: number, viewport: boolean): Promise<BrowserOperationResult> { this.richCalls.push(`scroll:${viewport ? "viewport" : "target"}:${deltaX}:${deltaY}:false`); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async scrollIntoView(): Promise<BrowserOperationResult> { this.richCalls.push("scroll-into-view"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async hover(): Promise<BrowserOperationResult> { this.richCalls.push("hover"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async focus(): Promise<BrowserOperationResult> { this.richCalls.push("focus"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async selectOption(_target: BrowserTarget, option: BrowserSelectOption): Promise<BrowserOperationResult> { this.richCalls.push(`select:${option.label ?? option.value}`); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async drag(_source: BrowserTarget, _destination: BrowserTarget): Promise<BrowserOperationResult> { this.richCalls.push("drag"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async navigate(request: BrowserNavigationRequest): Promise<BrowserObservation> { this.richCalls.push(`navigate:${request.mode}:${request.url ?? ""}`); return observation(); }
  }
  const backend = new RichBackend();
  const executor = new SerialExecutor(backend);
  const target = { locator: { kind: "css" as const, selector: "#control" } };
  const result = await executor.dispatchBatch([
    { kind: "click", target, effect: "read", operationId: "click-variant", button: "right", clickCount: 2 },
    { kind: "inputText", target, effect: "draft", operationId: "type-append", text: "more", mode: "append" },
    { kind: "inputText", target, effect: "draft", operationId: "type-replace", text: "exact", mode: "replace" },
    { kind: "press", target, effect: "read", operationId: "press-combo", key: "A", modifiers: ["CTRL"] },
    { kind: "scroll", target: { locator: { kind: "page" } }, effect: "read", operationId: "scroll-page", deltaX: 0, deltaY: 400, viewport: true },
    { kind: "scroll", target, effect: "read", operationId: "scroll-control", deltaX: 0, deltaY: 0, intoView: true },
    { kind: "hover", target, effect: "read", operationId: "hover-control" },
    { kind: "focus", target, effect: "read", operationId: "focus-control" },
    { kind: "select", target, effect: "draft", operationId: "select-option", option: { label: "Tomorrow" } },
    { kind: "drag", from: target, to: { locator: { kind: "css", selector: "#destination" } }, effect: "draft", operationId: "drag-control" },
    { kind: "navigate", target: { locator: { kind: "page" } }, effect: "read", operationId: "navigate-back", request: { mode: "back" } },
  ], context());
  assert.equal(result.status, "completed");
  assert.deepEqual(backend.richCalls, [
    "click:right:2", "type:append:more", "type:replace:exact", "press:CTRL:A", "scroll:viewport:0:400:false", "scroll-into-view",
    "hover", "focus", "select:Tomorrow", "drag", "navigate:back:",
  ]);
  executor.clearLaneForTests();
});

test("an off-screen observation-bound scroll is authorized before scrollIntoView, while click still needs normal inspection", async () => {
  resetExecutionLanesForTests();
  const order: string[] = [];
  const element = { index: 0, tag: "button", disabled: false, editable: false, rect: { x: 0, y: 900, width: 100, height: 30 }, visible: true, inViewport: false, obstructed: false, fingerprint: "button" };
  class OffscreenBackend extends FakeBackend {
    public constructor(private readonly trace: string[]) { super(); }
    async observe(): Promise<BrowserObservation> { this.trace.push("observe"); return { ...observation(), elements: [element] }; }
    async inspect(): Promise<BrowserInspection> { this.trace.push("inspect"); throw new Error("TARGET_NOT_IN_VIEWPORT"); }
    async scrollIntoView(): Promise<BrowserOperationResult> { this.trace.push("scrollIntoView"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async scroll(): Promise<BrowserOperationResult> { this.trace.push("scroll"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
    async click(): Promise<BrowserOperationResult> { this.trace.push("click"); return { status: "performed", pageId: "page", observationId: "environment:0:1", pageGeneration: 0, before: observation(), after: observation() }; }
  }
  const backend = new OffscreenBackend(order);
  const executor = new SerialExecutor(backend, { onFinalGate: async () => { order.push("finalGate"); return { allowed: true }; } });
  const target = { locator: { kind: "control" as const, observationId: "environment:0:1", index: 0, fingerprint: "button" } };
  const scrolled = await executor.dispatch({ kind: "scroll", target, effect: "read", operationId: "offscreen-scroll", deltaX: 0, deltaY: 0, intoView: true }, context());
  assert.equal(scrolled.status, "performed");
  assert.deepEqual(order, ["inspect", "observe", "finalGate", "scrollIntoView"]);
  const clicked = await executor.dispatch({ kind: "click", target, effect: "read", operationId: "offscreen-click" }, context());
  assert.equal(clicked.status, "not-dispatched");
  assert.deepEqual(order, ["inspect", "observe", "finalGate", "scrollIntoView", "inspect"]);
  executor.clearLaneForTests();

  const deniedOrder: string[] = [];
  const deniedExecutor = new SerialExecutor(new OffscreenBackend(deniedOrder), { onFinalGate: async () => { deniedOrder.push("finalGate"); return { allowed: false, reason: "review denied" }; } });
  const denied = await deniedExecutor.dispatch({ kind: "scroll", target, effect: "read", operationId: "offscreen-scroll-denied", deltaX: 0, deltaY: 0, intoView: true }, context());
  assert.equal(denied.status, "blocked");
  assert.deepEqual(deniedOrder, ["inspect", "observe", "finalGate"]);
  deniedExecutor.clearLaneForTests();
});

test("unsupported rich variants are blocked instead of silently becoming old actions", async () => {
  resetExecutionLanesForTests();
  const backend = new FakeBackend();
  const executor = new SerialExecutor(backend);
  const result = await executor.dispatch({ kind: "inputText", target: { locator: { kind: "css", selector: "#control" } }, effect: "draft", operationId: "append-without-backend", text: "more", mode: "append" }, context());
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /inputTextWithOptions/u);
  assert.deepEqual(backend.calls, []);
  executor.clearLaneForTests();
});

