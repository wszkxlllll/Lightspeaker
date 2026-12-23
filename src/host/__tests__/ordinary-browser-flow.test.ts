import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserInspection, BrowserObservation, BrowserTarget } from "../../browser/types.js";
import type { HostConfig } from "../config.js";
import { HostBrowserFacade } from "../browser-port.js";
import { BrowserReviewPort } from "../review-port.js";
import type { ExecutionPort, TaskView } from "../contracts.js";

const config = { allowCommit: true } as HostConfig;
const readTask: TaskView = {
  taskId: "ordinary-browser-flow",
  status: "active",
  revision: 1,
  controlGeneration: 0,
  scope: { maxEffect: "read", allowCommit: false, explicit: true },
};

function page(overrides: Partial<BrowserObservation> = {}): BrowserObservation {
  return {
    observationId: "page-query:1:1",
    pageId: "page-query",
    url: "https://example.test/search",
    origin: "https://example.test",
    title: "Search",
    text: "Search results",
    readyState: "complete",
    viewport: { width: 900, height: 700, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [
      { index: 0, tag: "input", role: "searchbox", fieldName: "query", type: "search", value: "old", disabled: false, editable: true, rect: { x: 10, y: 10, width: 300, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "query-input" },
      { index: 1, tag: "select", role: "combobox", name: "filter", type: "select", selected: "all", disabled: false, editable: true, rect: { x: 10, y: 50, width: 160, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "query-filter" },
      { index: 2, tag: "button", role: "button", name: "Open details", type: "button", disabled: false, editable: false, rect: { x: 10, y: 100, width: 160, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "ordinary-button" },
      { index: 3, tag: "a", role: "link", name: "Unproven action", type: "a", actionSignals: ["href=/result", "onclick=doSomething()"], disabled: false, editable: false, rect: { x: 10, y: 150, width: 160, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "unproven-link" },
    ],
    forms: [{ index: 0, id: "search", action: "/search", method: "get", controls: [0, 1] }],
    fingerprint: "query-page",
    complete: true,
    capturedAt: "2026-12-23T00:00:00.000Z",
    ...overrides,
  };
}

function inspection(observation: BrowserObservation, target: BrowserTarget): BrowserInspection {
  const index = target.locator.kind === "control" ? target.locator.index : 2;
  const element = observation.elements.find((candidate) => candidate.index === index) ?? observation.elements[0]!;
  return {
    observationId: observation.observationId,
    pageId: observation.pageId,
    pageGeneration: 1,
    domMutationVersion: observation.domMutationVersion,
    url: observation.url,
    fingerprint: element.fingerprint,
    element,
    focused: false,
    targetIsTopmost: true,
    pageComplete: true,
  };
}

function browserWithCounts(observation: BrowserObservation): { readonly facade: HostBrowserFacade; readonly counts: { observe: number; inspect: number } } {
  const counts = { observe: 0, inspect: 0 };
  const execution = {
    async observe() {
      counts.observe += 1;
      return { status: "executed" as const, observation };
    },
    async inspectTarget(target: BrowserTarget) {
      counts.inspect += 1;
      return inspection(observation, target);
    },
  } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution, { approvedOrigins: [observation.origin] });
  facade.rememberObservation(readTask, observation);
  return { facade, counts };
}

function context(task: TaskView, step: { readonly id: string; readonly action: string; readonly effect: "read" | "draft" | "commit" | "unknown"; readonly arguments: Record<string, unknown>; readonly target: Record<string, unknown> }) {
  return {
    task,
    proposal: {
      kind: "act" as const,
      taskId: task.taskId,
      revision: task.revision,
      generation: task.controlGeneration,
      action: { steps: [step] },
    },
  };
}

test("temporary same-origin GET query input and select are read in read scope with one local inspection", async () => {
  const { facade, counts } = browserWithCounts(page());
  const review = new BrowserReviewPort(facade, config);

  const input = await review.evaluate(context(readTask, {
    id: "query-input",
    action: "input_text",
    effect: "unknown",
    arguments: { text: "new query" },
    target: { reference: "control:0" },
  }));
  assert.equal(input.kind, "allow");
  if (input.kind === "allow") assert.equal(input.effect, "read");

  const select = await review.evaluate(context(readTask, {
    id: "query-filter",
    action: "select",
    effect: "unknown",
    arguments: { label: "all" },
    target: { reference: "control:1" },
  }));
  assert.equal(select.kind, "allow");
  if (select.kind === "allow") assert.equal(select.effect, "read");

  const commitCapableTask: TaskView = {
    ...readTask,
    taskId: "ordinary-browser-flow-commit-capable",
    scope: { maxEffect: "commit", allowCommit: true, explicit: true },
  };
  facade.rememberObservation(commitCapableTask, page());
  const sameQueryWithCommitScope = await review.evaluate(context(commitCapableTask, {
    id: "query-input-commit-capable",
    action: "input_text",
    effect: "unknown",
    arguments: { text: "new query" },
    target: { reference: "control:0" },
  }));
  assert.equal(sameQueryWithCommitScope.kind, "allow");
  if (sameQueryWithCommitScope.kind === "allow") assert.equal(sameQueryWithCommitScope.effect, "read");
  assert.equal(counts.observe, 0);
  assert.equal(counts.inspect, 3);
});

test("model-declared unknown on an ordinary live button becomes read, while an unproven link remains evidence-gapped", async () => {
  const { facade, counts } = browserWithCounts(page());
  const review = new BrowserReviewPort(facade, config);

  const ordinary = await review.evaluate(context(readTask, {
    id: "ordinary-button",
    action: "click",
    effect: "unknown",
    arguments: {},
    target: { reference: "control:2" },
  }));
  assert.equal(ordinary.kind, "allow");
  if (ordinary.kind === "allow") assert.equal(ordinary.effect, "read");

  const uncertain = await review.evaluate(context(readTask, {
    id: "unproven-link",
    action: "click",
    effect: "unknown",
    arguments: {},
    target: { reference: "control:3" },
  }));
  assert.equal(uncertain.kind, "observe");
  assert.equal(counts.observe, 1);
  assert.equal(counts.inspect, 2);
});

test("autosave and non-query POST controls remain draft and are still blocked by read scope", async () => {
  const post = page({
    forms: [{ index: 0, id: "edit", action: "/edit", method: "post", controls: [0, 1] }],
  });
  const postFlow = browserWithCounts(post);
  const postReview = new BrowserReviewPort(postFlow.facade, config);
  const postResult = await postReview.evaluate(context(readTask, {
    id: "post-input",
    action: "input_text",
    effect: "unknown",
    arguments: { text: "edit" },
    target: { reference: "control:0" },
  }));
  assert.equal(postResult.kind, "stop");
  if (postResult.kind === "stop") assert.equal(postResult.effect, "draft");

  const autosave = page({
    elements: page().elements.map((element) => element.index === 1 ? { ...element, autoSaveSignals: ["onchange"] } : element),
  });
  const autosaveFlow = browserWithCounts(autosave);
  const autosaveReview = new BrowserReviewPort(autosaveFlow.facade, config);
  const autosaveResult = await autosaveReview.evaluate(context(readTask, {
    id: "autosave-select",
    action: "select",
    effect: "unknown",
    arguments: { label: "all" },
    target: { reference: "control:1" },
  }));
  assert.equal(autosaveResult.kind, "observe");
  if (autosaveResult.kind === "observe") assert.equal(autosaveResult.effect, "unknown");
});
