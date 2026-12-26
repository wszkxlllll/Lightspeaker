import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ManagedBrowserSession } from "../../browser/managed-browser-host.js";
import { encodeBrowserControlReference, type BrowserObservation } from "../../browser/types.js";
import { BrowserExecutionPort, type BrowserSessionStarter } from "../port.js";

const task = { taskId: "task", status: "running", revision: 0, controlGeneration: 0 };
const proposal = { kind: "act" as const, taskId: "task", revision: 0, generation: 0, action: { steps: [{ id: "read", action: "click", arguments: {}, effect: "read" as const, target: { reference: "css:#read" } }] } };

test("formal execution port requires an authorized non-blank entry URL", async () => {
  const missing = await new BrowserExecutionPort({}).execute({ task, proposal, signal: new AbortController().signal });
  assert.equal(missing.status, "blocked");
  const blank = await new BrowserExecutionPort({ browserUrl: "about:blank", browserOrigins: [] }).execute({ task, proposal, signal: new AbortController().signal });
  assert.equal(blank.status, "blocked");
  assert.match(blank.reason ?? "", /authorization|blank/u);
});

test("public-web execution can cold-start on about:blank and pass a model-selected read-only URL", async () => {
  const session = fakeSession("public-cold-start-env");
  let started: Record<string, unknown> | undefined;
  let navigation: { readonly mode?: string; readonly url?: string; readonly source?: string } | undefined;
  const publicPage = session.page as unknown as { navigate: (request: { readonly mode?: string; readonly url?: string; readonly source?: string }) => Promise<BrowserObservation>; observe: () => Promise<BrowserObservation> };
  publicPage.navigate = async (request: { readonly mode?: string; readonly url?: string; readonly source?: string }) => {
    navigation = request;
    return await publicPage.observe();
  };
  const port = new BrowserExecutionPort({ browserOrigins: [], publicWeb: true }, {}, async (options) => {
    started = options as unknown as Record<string, unknown>;
    return session;
  });
  const observed = await port.prepareRead({ taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration, signal: new AbortController().signal });
  assert.equal(observed.status, "executed");
  const result = await port.execute({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [{ id: "start-search", action: "navigate", effect: "read", arguments: { mode: "open", url: "https://www.example.com/" }, target: { reference: "page:viewport" } }] } },
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "executed");
  assert.equal(started?.publicWeb, true);
  assert.deepEqual(navigation, { mode: "open", url: "https://www.example.com/", source: "public", target: { locator: { kind: "page" } } });
  await port.close();
});

test("remote backend never falls back to the managed Edge launcher without an endpoint", async () => {
  await assert.rejects(
    new BrowserExecutionPort({
      browserUrl: "https://example.test",
      browserOrigins: ["https://example.test"],
      browserBackend: "remote-cdp",
    }).prepareRead({ taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration, signal: new AbortController().signal }),
    /cdpEndpoint/u,
  );
});

test("visible Edge handoff cold-starts the session before restore and activation", async () => {
  let starts = 0;
  let restored = 0;
  let startedOptions: Record<string, unknown> | undefined;
  const session = fakeSession("visible-handoff-env", () => undefined, [], true, async () => {
    restored += 1;
    return { action: "restored" as const, changed: true, activated: true };
  });
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"], browserMode: "visible" }, {}, async (options) => {
    starts += 1;
    startedOptions = options as unknown as Record<string, unknown>;
    return session;
  });
  const result = await port.restoreAfterDesktopSwitch();
  assert.deepEqual(result, { action: "restored", changed: true, activated: true });
  assert.equal(starts, 1);
  assert.equal(startedOptions?.visible, true);
  assert.equal(restored, 1);
  await port.close();
});

test("leaving an unstarted visible Edge route does not cold-start a flash window", async () => {
  let starts = 0;
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"], browserMode: "visible" }, {}, async () => {
    starts += 1;
    return fakeSession("unexpected-prepare-start", () => undefined, [], true);
  });
  const result = await port.prepareForDesktopSwitch();
  assert.equal(result.changed, false);
  assert.equal(starts, 0);
  await port.close();
});

test("read-only preparation requires an authorized source and does not invent a candidate action", async () => {
  const result = await new BrowserExecutionPort({}).prepareRead({
    taskId: task.taskId,
    revision: task.revision,
    controlGeneration: task.controlGeneration,
    request: { scope: "focused", query: "subject", maxElements: 4 },
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /authorization|origin/u);
  assert.equal(result.receipt, undefined);
});

test("observe forwards a bounded query offset to the browser backend", async () => {
  const calls: string[] = [];
  const session = fakeSession("observe-offset-env", () => undefined, calls);
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const result = await port.observe({ task, proposal: observeProposal(task, { scope: "page", query: "item", offset: 4, maxElements: 8 }), signal: new AbortController().signal });
  assert.equal(result.status, "executed");
  assert.deepEqual(calls, ["observe-offset:4"]);
  const invalid = await port.observe({ task, proposal: observeProposal(task, { scope: "page", offset: 1.5 }), signal: new AbortController().signal });
  assert.equal(invalid.status, "blocked");
  assert.match(invalid.reason ?? "", /non-negative integer/u);
  await port.close();
});

test("screenshot policy refusal preserves the same structured observation with a recoverable status", async () => {
  const session = fakeSession("screenshot-policy-env");
  const page = session.page as unknown as { screenshot: () => Promise<Uint8Array> };
  page.screenshot = async () => { throw Object.assign(new Error("screenshot is blocked"), { code: "SENSITIVE_SCREENSHOT_BLOCKED" }); };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const result = await port.observe({ task, proposal: observeProposal(task, { scope: "page", includeScreenshot: true }), signal: new AbortController().signal });
  assert.equal(result.status, "executed");
  const observation = result.observation as { readonly observationId: string; readonly text?: string; readonly screenshotUnavailable?: unknown };
  assert.equal(observation.observationId, "page-screenshot-policy-env:0:1");
  assert.equal(observation.text, "Synthetic page");
  assert.deepEqual(observation.screenshotUnavailable, { status: "unavailable", reason: "sensitive-content", recoverable: true });
  assert.equal((result.receipt as { readonly screenshotUnavailable?: string }).screenshotUnavailable, "sensitive-content");
  await port.close();
});

test("screenshot fallback does not return an observation after cancellation or an unrelated capture error", async () => {
  const cancelledSession = fakeSession("screenshot-cancelled-env");
  const cancelledPage = cancelledSession.page as unknown as { screenshot: () => Promise<Uint8Array> };
  const controller = new AbortController();
  cancelledPage.screenshot = async () => {
    controller.abort(new Error("pause"));
    throw Object.assign(new Error("screenshot is blocked"), { code: "SENSITIVE_SCREENSHOT_BLOCKED" });
  };
  const cancelledPort = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => cancelledSession);
  const cancelled = await cancelledPort.observe({ task, proposal: observeProposal(task, { includeScreenshot: true }), signal: controller.signal });
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.observation, undefined);
  await cancelledPort.close();

  const failedSession = fakeSession("screenshot-capture-failed-env");
  const failedPage = failedSession.page as unknown as { screenshot: () => Promise<Uint8Array> };
  failedPage.screenshot = async () => { throw new Error("CDP capture failed"); };
  const failedPort = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => failedSession);
  const failed = await failedPort.observe({ task, proposal: observeProposal(task, { includeScreenshot: true }), signal: new AbortController().signal });
  assert.equal(failed.status, "failed");
  assert.equal(failed.observation, undefined);
  await failedPort.close();
});

test("an in-flight browser action can be stopped again with the same durable generation", async () => {
  const session = fakeSession("stop-retry-env");
  const page = session.page as unknown as { click: (...args: any[]) => Promise<unknown> };
  const originalClick = page.click.bind(page);
  let clickCalls = 0;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  page.click = async (...args: any[]) => {
    clickCalls += 1;
    entered();
    await blocked;
    return originalClick(...args);
  };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  await port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal });
  const draftProposal = { ...proposal, action: { steps: [{ ...proposal.action.steps[0]!, effect: "draft" as const }] } };
  const running = port.execute({ task, proposal: draftProposal, signal: new AbortController().signal });
  await enteredPromise;

  const firstStop = await port.stop(task.taskId, task.controlGeneration);
  assert.equal(firstStop.confirmed, false);
  assert.match(firstStop.reason ?? "", /in-flight browser action/u);

  release();
  const execution = await running;
  assert.equal(execution.status, "blocked");

  // The action result remains bounded by the original operation and is never
  // replayed. The second stop is allowed to settle the same durable generation
  // instead of being rejected as stale after SerialExecutor's local bump.
  const secondStop = await port.stop(task.taskId, task.controlGeneration);
  assert.equal(secondStop.confirmed, true);
  assert.equal(clickCalls, 1);
  await port.close();
});

test("a confirmed retry resumes the incremented Task generation for an evidence-gated action", async () => {
  const session = fakeSession("stop-resume-evidence-env");
  const page = session.page as unknown as { click: (...args: any[]) => Promise<unknown> };
  const originalClick = page.click.bind(page);
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  page.click = async (...args: any[]) => {
    entered();
    await blocked;
    return originalClick(...args);
  };
  const evidenceCalls: string[] = [];
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {
    captureEvidence: async ({ step }) => {
      evidenceCalls.push(step.action);
      return {
        facts: { observed: "draft", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
        control: { kind: "draft", enabled: true, located: true },
      };
    },
  }, async () => session);
  await port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal });
  const draftProposal = { ...proposal, action: { steps: [{ ...proposal.action.steps[0]!, effect: "draft" as const }] } };
  const running = port.execute({ task, proposal: draftProposal, signal: new AbortController().signal });
  await enteredPromise;

  assert.equal((await port.stop(task.taskId, 0)).confirmed, false);
  release();
  assert.equal((await running).status, "blocked");
  assert.equal((await port.stop(task.taskId, 0)).confirmed, true);

  // The first unknown stop did not advance durable Task state. The confirmed
  // retry persists generation 1; the real Task resume then advances it to 2.
  const resumedTask = { ...task, status: "running", controlGeneration: 2 };
  const dragProposal = {
    kind: "act" as const,
    taskId: resumedTask.taskId,
    revision: resumedTask.revision,
    generation: resumedTask.controlGeneration,
    action: { steps: [{ id: "evidence-drag", action: "drag", effect: "draft" as const, arguments: {}, target: { from: { reference: "css:#read" }, to: { reference: "css:#read" } } }] },
  };
  const resumed = await port.execute({ task: resumedTask, proposal: dragProposal, signal: new AbortController().signal });
  assert.equal(resumed.status, "executed");
  assert.deepEqual(evidenceCalls, ["drag"]);
  await port.close();
});

test("a single stop confirms an in-flight read-only navigation and drains without replay", async () => {
  const session = fakeSession("cancel-navigation-env");
  const page = session.page as unknown as { navigate: (...args: any[]) => Promise<unknown> };
  const originalNavigate = page.navigate.bind(page);
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let navigateCalls = 0;
  page.navigate = async (...args: any[]) => {
    navigateCalls += 1;
    entered();
    await blocked;
    return originalNavigate(...args);
  };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"], publicWeb: true }, {}, async () => session);
  const navigationProposal = {
    kind: "act" as const,
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: { steps: [{ id: "cancel-navigation", action: "navigate", effect: "read" as const, arguments: { mode: "back" }, target: { reference: "page:viewport" } }] },
  };
  const running = port.execute({ task, proposal: navigationProposal, signal: new AbortController().signal });
  await enteredPromise;
  const stopped = await port.stop(task.taskId, task.controlGeneration);
  assert.equal(stopped.confirmed, true);
  assert.match(stopped.reason ?? "", /read-only browser operation/u);
  release();
  assert.equal((await running).status, "blocked");
  assert.equal(navigateCalls, 1);
  await port.close();
});

test("concurrent callers share one browser startup and both use the same session", async () => {
  let starts = 0;
  let release!: () => void;
  const startup = new Promise<void>((resolve) => { release = resolve; });
  let closes = 0;
  const session = fakeSession("shared-env", () => { closes += 1; });
  const startBrowser: BrowserSessionStarter = async () => {
    starts += 1;
    await startup;
    return session;
  };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, startBrowser);
  const first = port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal });
  await Promise.resolve();
  const secondTask = { ...task, taskId: "task-two" };
  const second = port.observe({ task: secondTask, proposal: observeProposal(secondTask), signal: new AbortController().signal });
  assert.equal(starts, 1);
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((result) => result.status), ["executed", "executed"]);
  await port.close();
  assert.equal(closes, 1);
});

test("execution injects the selected browser backend without changing the execution contract", async () => {
  const session = fakeSession("remote-config-env");
  let started: Record<string, unknown> | undefined;
  const port = new BrowserExecutionPort({
    browserUrl: "https://example.test",
    browserOrigins: ["https://example.test"],
    browserBackend: "remote-cdp",
    browserCdpEndpoint: "ws://127.0.0.1:9222/devtools/browser/tunnel-token",
  }, {}, async (options) => {
    started = options as unknown as Record<string, unknown>;
    return session;
  });
  const result = await port.prepareRead({ taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration, signal: new AbortController().signal });
  assert.equal(result.status, "executed");
  assert.equal(started?.backend, "remote-cdp");
  assert.equal(started?.cdpEndpoint, "ws://127.0.0.1:9222/devtools/browser/tunnel-token");
  await port.close();
});

test("aborting one waiter does not cancel a shared startup needed by another task", async () => {
  let starts = 0;
  let release!: () => void;
  const startup = new Promise<void>((resolve) => { release = resolve; });
  const session = fakeSession("abort-shared-env");
  const startBrowser: BrowserSessionStarter = async () => {
    starts += 1;
    await startup;
    return session;
  };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, startBrowser);
  const aborted = new AbortController();
  const first = port.observe({ task, proposal: observeProposal(task), signal: aborted.signal });
  await Promise.resolve();
  aborted.abort(new Error("old revision interrupted"));
  await assert.rejects(first, /old revision interrupted/u);
  const secondTask = { ...task, taskId: "task-two" };
  const second = port.observe({ task: secondTask, proposal: observeProposal(secondTask), signal: new AbortController().signal });
  assert.equal(starts, 1);
  release();
  assert.equal((await second).status, "executed");
  await port.close();
});

test("a failed shared startup is cleared so the next request can retry", async () => {
  let starts = 0;
  const session = fakeSession("retry-env");
  const startBrowser: BrowserSessionStarter = async () => {
    starts += 1;
    if (starts === 1) throw new Error("synthetic startup failure");
    return session;
  };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, startBrowser);
  await assert.rejects(() => port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal }), /synthetic startup failure/u);
  assert.equal((await port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal })).status, "executed");
  assert.equal(starts, 2);
  await port.close();
});

test("close waits for startup and closes a session handed back after close wins", async () => {
  let release!: () => void;
  const startup = new Promise<void>((resolve) => { release = resolve; });
  let closes = 0;
  const session = fakeSession("close-race-env", () => { closes += 1; });
  const startBrowser: BrowserSessionStarter = async () => {
    await startup;
    return session;
  };
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, startBrowser);
  const pending = port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal });
  await Promise.resolve();
  const closing = port.close();
  release();
  assert.equal((await pending).status, "blocked");
  await closing;
  assert.equal(closes, 1);
});

test("temporary control references cannot cross tasks or revisions", async () => {
  const session = fakeSession("ownership-env");
  const startBrowser: BrowserSessionStarter = async () => session;
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, startBrowser);
  const observed = await port.observe({ task, proposal: observeProposal(task), signal: new AbortController().signal });
  assert.equal(observed.status, "executed");
  const reference = encodeBrowserControlReference({ observationId: "page-ownership-env:0:1", index: 0, fingerprint: "control", visible: true, obstructed: false, focused: false, domMutationVersion: 0 });
  const action = (taskView: typeof task) => ({
    task: taskView,
    proposal: { kind: "act" as const, taskId: taskView.taskId, revision: taskView.revision, generation: taskView.controlGeneration, action: { steps: [{ id: "read", action: "click", arguments: {}, effect: "read" as const, target: { reference } }] } },
    signal: new AbortController().signal,
  });
  const otherTask = await port.execute(action({ ...task, taskId: "other-task" }));
  assert.equal(otherTask.status, "blocked");
  assert.match(otherTask.reason ?? "", /another task/u);
  const oldRevision = await port.execute(action({ ...task, revision: 1 }));
  assert.equal(oldRevision.status, "blocked");
  assert.match(oldRevision.reason ?? "", /older task revision/u);
  const oldGeneration = await port.execute(action({ ...task, controlGeneration: 1 }));
  assert.equal(oldGeneration.status, "blocked");
  assert.match(oldGeneration.reason ?? "", /older control generation/u);
  const current = await port.execute(action(task));
  assert.equal(current.status, "executed");
  await port.close();
});

test("BrowserExecutionPort forwards rich action arguments without downgrading", async () => {
  const calls: string[] = [];
  const session = fakeSession("rich-actions-env", () => undefined, calls);
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const target = { reference: "css:#control" };
  const run = async (step: Record<string, unknown>) => {
    const result = await port.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [step] } }, signal: new AbortController().signal });
    assert.equal(result.status, "executed");
  };
  await run({ id: "scroll", action: "scroll", effect: "read", arguments: { deltaY: 300 }, target: { reference: "page:viewport" } });
  await run({ id: "scroll-into-view", action: "scroll", effect: "read", arguments: { intoView: true }, target });
  await run({ id: "hover", action: "hover", effect: "read", arguments: {}, target });
  await run({ id: "focus", action: "focus", effect: "read", arguments: {}, target });
  await run({ id: "click", action: "click", effect: "read", arguments: { button: "right", clickCount: 2 }, target });
  await run({ id: "type", action: "type", effect: "draft", arguments: { text: "more", mode: "append" }, target });
  await run({ id: "press", action: "press", effect: "read", arguments: { key: "A", modifiers: ["CTRL"] }, target });
  await run({ id: "select", action: "select", effect: "draft", arguments: { label: "Tomorrow" }, target });
  await run({ id: "drag", action: "drag", effect: "draft", arguments: {}, target: { from: target, to: { reference: "css:#destination" } } });
  await run({ id: "navigate", action: "navigate", effect: "read", arguments: { mode: "back" }, target: { reference: "page:viewport" } });
  assert.deepEqual(calls, [
    "scroll:viewport:0:300", "scroll-into-view", "hover", "focus", "click:right:2", "type:append:more",
    "press:CTRL:A", "select:Tomorrow", "drag:css:#control->css:#destination", "navigate:back",
  ]);
  await port.close();
});

test("intoView is accepted only by scroll and never silently attached to another action", async () => {
  const session = fakeSession("into-view-contract-env");
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const result = await port.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [{ id: "click", action: "click", effect: "read", arguments: { intoView: true }, target: { reference: "css:#control" } }] } }, signal: new AbortController().signal });
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /unsupported or incomplete browser action/u);
  await port.close();
});

test("execution rejects unsupported modifiers and ambiguous select or drag endpoints", async () => {
  const session = fakeSession("strict-rich-contract-env");
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const run = async (step: Record<string, unknown>) => port.execute({ task, proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [step] } }, signal: new AbortController().signal });
  const invalidModifier = await run({ id: "press", action: "press", effect: "read", arguments: { key: "A", modifiers: ["SUPER"] }, target: { reference: "css:#control" } });
  const ambiguousSelect = await run({ id: "select", action: "select", effect: "draft", arguments: { option: { label: "Tomorrow" }, value: "other" }, target: { reference: "css:#control" } });
  const duplicateDrag = await run({ id: "drag", action: "drag", effect: "draft", arguments: { from: { reference: "css:#source" } }, target: { from: { reference: "css:#source" }, to: { reference: "css:#destination" } } });
  assert.equal(invalidModifier.status, "blocked");
  assert.equal(ambiguousSelect.status, "blocked");
  assert.equal(duplicateDrag.status, "blocked");
  await port.close();
});

function observeProposal(taskView: typeof task, request: Record<string, unknown> = { scope: "page" }) {
  return { kind: "observe" as const, taskId: taskView.taskId, revision: taskView.revision, generation: taskView.controlGeneration, request };
}

function fakeSession(environmentId: string, onClose: () => void = () => undefined, calls: string[] = [], visible = false, restoreAfterDesktopSwitch?: ManagedBrowserSession["restoreAfterDesktopSwitch"]): ManagedBrowserSession {
  const observation: BrowserObservation = {
    observationId: `page-${environmentId}:0:1`,
    pageId: `page-${environmentId}`,
    url: "https://example.test/",
    origin: "https://example.test",
    title: "Synthetic",
    text: "Synthetic page",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [{ index: 0, tag: "button", role: "button", name: "Read", type: "button", disabled: false, editable: false, rect: { x: 10, y: 10, width: 80, height: 30 }, visible: true, obstructed: false, fingerprint: "control" }],
    forms: [],
    fingerprint: "page",
    complete: true,
    capturedAt: new Date().toISOString(),
  };
  const page = {
    environmentId,
    pageId: observation.pageId,
    generation: 0,
    observe: async () => observation,
    observeWithOptions: async (options?: { offset?: number }) => { if (options?.offset !== undefined) calls.push(`observe-offset:${options.offset}`); return observation; },
    inspect: async () => ({ observationId: observation.observationId, pageId: observation.pageId, pageGeneration: 0, domMutationVersion: 0, url: observation.url, fingerprint: "control", element: observation.elements[0]!, focused: false, targetIsTopmost: true, pageComplete: true }),
    click: async () => ({ status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }),
    clickWithOptions: async (_target: unknown, options: { button?: string; clickCount?: number }) => { calls.push(`click:${options.button ?? "left"}:${options.clickCount ?? 1}`); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    inputText: async () => ({ status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation, actualValue: "" }),
    inputTextWithOptions: async (_target: unknown, text: string, options: { mode?: string }) => { calls.push(`type:${options.mode ?? "replace"}:${text}`); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation, actualValue: text }; },
    press: async () => ({ status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }),
    pressWithOptions: async (_target: unknown, key: string, options: { modifiers?: readonly string[] }) => { calls.push(`press:${options.modifiers?.join("+") ?? ""}:${key}`); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    scroll: async (_target: unknown, _deltaX: number, deltaY: number, viewport: boolean) => { calls.push(`scroll:${viewport ? "viewport" : "target"}:0:${deltaY}`); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    scrollIntoView: async () => { calls.push("scroll-into-view"); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    hover: async () => { calls.push("hover"); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    focus: async () => { calls.push("focus"); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    selectOption: async (_target: unknown, option: { label?: string; value?: string }) => { calls.push(`select:${option.label ?? option.value}`); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    drag: async (source: { locator: { kind: string; selector?: string } }, destination: { locator: { kind: string; selector?: string } }) => { calls.push(`drag:${source.locator.kind}:${source.locator.selector ?? ""}->${destination.locator.kind}:${destination.locator.selector ?? ""}`); return { status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }; },
    navigate: async (request: { mode?: string }) => { calls.push(`navigate:${request.mode}`); return observation; },
    screenshot: async () => new Uint8Array([1, 2, 3]),
  } as unknown as ManagedBrowserSession["page"];
  return { page, visible, environmentId, pageId: observation.pageId, observe: async () => observation, navigate: async () => observation, ...(restoreAfterDesktopSwitch === undefined ? {} : { restoreAfterDesktopSwitch }), close: async () => { onClose(); } } as unknown as ManagedBrowserSession;
}

