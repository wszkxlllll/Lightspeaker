import assert from "node:assert/strict";
import { test } from "node:test";
import type { ManagedBrowserSession } from "../../browser/managed-browser-host.js";
import { encodeBrowserControlReference, type BrowserInspection, type BrowserObservation, type BrowserOperationResult } from "../../browser/types.js";
import { BrowserExecutionPort, type BrowserSessionStarter } from "../../execution/port.js";
import { BrowserReviewPort } from "../review-port.js";
import { HostBrowserFacade } from "../browser-port.js";
import type { HostConfig } from "../config.js";
import { createSecureEntry } from "../secure-entry.js";
import type { AgentProposal, TaskView } from "../contracts.js";

const task: TaskView = {
  taskId: "task-scroll-wiring",
  status: "active",
  revision: 1,
  controlGeneration: 0,
  scope: { maxEffect: "read", allowCommit: false, explicit: true },
};

const hostConfig: HostConfig = {
  host: "127.0.0.1",
  port: 4780,
  model: "test",
  dataDir: "test-data",
  browserMode: "headless",
  maxTurns: 4,
  openBrowser: false,
  checkOnly: false,
  approvedOrigins: ["http://scroll.test"],
  phoneOrigin: "http://127.0.0.1:4780",
  secureEntry: createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 4780, publicOrigin: "http://127.0.0.1:4780" }),
  browserUrl: "http://scroll.test",
  allowCommit: false,
};

function observation(): BrowserObservation {
  return {
    observationId: "page-scroll-wiring:0:1",
    pageId: "page-scroll-wiring",
    url: "http://scroll.test/list",
    origin: "http://scroll.test",
    title: "Synthetic list",
    text: "A current offscreen target",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [{
      index: 0,
      tag: "button",
      role: "button",
      name: "Load more",
      type: "button",
      disabled: false,
      editable: false,
      rect: { x: 20, y: 900, width: 100, height: 30 },
      visible: true,
      inViewport: false,
      obstructed: false,
      fingerprint: "load-more",
    }],
    forms: [],
    fingerprint: "offscreen-page",
    complete: true,
    capturedAt: "2026-12-19T00:00:00.000Z",
  };
}

function operationResult(current: BrowserObservation): BrowserOperationResult {
  return { status: "performed", pageId: current.pageId, observationId: current.observationId, pageGeneration: 0, before: current, after: current };
}

function fakeSession(calls: string[]): ManagedBrowserSession {
  const current = observation();
  const afterScrollInspection: BrowserInspection = {
    observationId: current.observationId,
    pageId: current.pageId,
    pageGeneration: 0,
    domMutationVersion: 0,
    url: current.url,
    fingerprint: "load-more",
    element: { ...current.elements[0]!, inViewport: true },
    focused: false,
    targetIsTopmost: true,
    pageComplete: true,
  };
  const page = {
    environmentId: "scroll-wiring-environment",
    pageId: current.pageId,
    observe: async () => current,
    observeWithOptions: async () => current,
    inspect: async () => afterScrollInspection,
    scroll: async () => operationResult(current),
    scrollIntoView: async () => { calls.push("scrollIntoView"); return operationResult(current); },
    click: async () => { calls.push("click"); return operationResult(current); },
  } as unknown as ManagedBrowserSession["page"];
  return {
    page,
    visible: false,
    environmentId: "scroll-wiring-environment",
    pageId: current.pageId,
    observe: async () => current,
    navigate: async () => current,
    close: async () => undefined,
  } as unknown as ManagedBrowserSession;
}

function proposal(reference: string, action: "scroll" | "click"): Extract<AgentProposal, { kind: "act" }> {
  return {
    kind: "act",
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: {
      steps: [{
        id: action,
        operationId: `${task.taskId}:${action}`,
        action,
        effect: "read",
        arguments: action === "scroll" ? { intoView: true } : {},
        target: { reference },
      }],
    },
  };
}

test("Host evidence, Review, and Execution allow only target scroll-into-view from an offscreen observation", async () => {
  const calls: string[] = [];
  const current = observation();
  const reference = encodeBrowserControlReference({ observationId: current.observationId, index: 0, fingerprint: "load-more", visible: false, obstructed: false, focused: false, domMutationVersion: 0 });
  const startBrowser: BrowserSessionStarter = async () => fakeSession(calls);
  const execution = new BrowserExecutionPort({ browserUrl: "http://scroll.test", browserOrigins: ["http://scroll.test"] }, {}, startBrowser);
  const browser = new HostBrowserFacade(execution);
  execution.setSafetyHooks(browser.executionHooks());
  const review = new BrowserReviewPort(browser, hostConfig);

  const observed = await execution.observe({ task, proposal: { kind: "observe", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, request: { scope: "page" } }, signal: new AbortController().signal });
  assert.equal(observed.status, "executed");

  const scrollProposal = proposal(reference, "scroll");
  const scrollReview = await review.evaluate({ task, proposal: scrollProposal, signal: new AbortController().signal });
  assert.equal(scrollReview.kind, "allow");
  const scrolled = await execution.execute({ task, proposal: scrollProposal, signal: new AbortController().signal });
  assert.equal(scrolled.status, "executed");
  assert.deepEqual(calls, ["scrollIntoView"]);

  const clickProposal = proposal(reference, "click");
  const clickReview = await review.evaluate({ task, proposal: clickProposal, signal: new AbortController().signal });
  assert.notEqual(clickReview.kind, "allow");
  assert.deepEqual(calls, ["scrollIntoView"]);
  await execution.close();
});
