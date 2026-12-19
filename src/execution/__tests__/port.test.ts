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

function observeProposal(taskView: typeof task) {
  return { kind: "observe" as const, taskId: taskView.taskId, revision: taskView.revision, generation: taskView.controlGeneration, request: { scope: "page" as const } };
}

function fakeSession(environmentId: string, onClose: () => void = () => undefined): ManagedBrowserSession {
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
    observe: async () => observation,
    observeWithOptions: async () => observation,
    inspect: async () => ({ observationId: observation.observationId, pageId: observation.pageId, pageGeneration: 0, domMutationVersion: 0, url: observation.url, fingerprint: "control", element: observation.elements[0]!, focused: false, targetIsTopmost: true, pageComplete: true }),
    click: async () => ({ status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }),
    inputText: async () => ({ status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation, actualValue: "" }),
    press: async () => ({ status: "performed" as const, pageId: observation.pageId, observationId: observation.observationId, pageGeneration: 0, before: observation, after: observation }),
    screenshot: async () => new Uint8Array([1, 2, 3]),
  } as unknown as ManagedBrowserSession["page"];
  return { page, visible: false, environmentId, pageId: observation.pageId, observe: async () => observation, navigate: async () => observation, close: async () => { onClose(); } } as unknown as ManagedBrowserSession;
}

