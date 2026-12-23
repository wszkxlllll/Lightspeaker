import assert from "node:assert/strict";
import { test } from "node:test";
import { HostBrowserFacade } from "../browser-port.js";
import type { ExecutionPort, TaskView } from "../contracts.js";
import type { BrowserInspection, BrowserObservation } from "../../browser/types.js";

const task: TaskView = { taskId: "browser-light-evidence", status: "active", revision: 0, controlGeneration: 0 };

function observation(overrides: Partial<BrowserObservation> = {}): BrowserObservation {
  const button = {
    index: 0,
    tag: "button",
    role: "button",
    id: "open",
    name: "Open details",
    type: "button",
    disabled: false,
    editable: false,
    rect: { x: 10, y: 10, width: 100, height: 30 },
    visible: true,
    inViewport: true,
    obstructed: false,
    fingerprint: "open-button",
  };
  return {
    observationId: "page-light:0:1",
    pageId: "page-light",
    url: "https://effects.test/current",
    origin: "https://effects.test",
    title: "Effects",
    text: "Open details",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [button],
    forms: [],
    fingerprint: "page-light",
    complete: true,
    capturedAt: new Date().toISOString(),
    ...overrides,
  };
}

function inspection(current: BrowserObservation, element = current.elements[0]!): BrowserInspection {
  return {
    observationId: current.observationId,
    pageId: current.pageId,
    pageGeneration: 0,
    domMutationVersion: current.domMutationVersion,
    url: current.url,
    fingerprint: element.fingerprint,
    element,
    focused: false,
    targetIsTopmost: true,
    pageComplete: true,
  };
}

test("HostBrowserFacade uses one live local inspection and no full observe for a cached ordinary click", async () => {
  const current = observation();
  let observes = 0;
  let inspections = 0;
  const execution = {
    async observe() { observes += 1; return { status: "executed" as const, observation: current }; },
    async inspectTarget() { inspections += 1; return inspection(current); },
  } as unknown as ExecutionPort;
  const browser = new HostBrowserFacade(execution);
  browser.rememberObservation(task, current);
  const evidence = await browser.evidenceFor({ action: "click", effect: "read", arguments: {}, target: { reference: "css:#open" } }, task);
  assert.equal(evidence.facts.observed, "read");
  assert.equal(inspections, 1);
  assert.equal(observes, 0);
});

test("HostBrowserFacade falls back to full evidence when the local target is a submit boundary", async () => {
  const submit = { ...observation().elements[0]!, type: "submit", actionSignals: ["data-action=effect:save"] };
  const current = observation({ elements: [submit] });
  let observes = 0;
  let inspections = 0;
  const execution = {
    async observe() { observes += 1; return { status: "executed" as const, observation: current }; },
    async inspectTarget() { inspections += 1; return inspection(current, submit); },
  } as unknown as ExecutionPort;
  const browser = new HostBrowserFacade(execution);
  browser.rememberObservation(task, current);
  const evidence = await browser.evidenceFor({ action: "click", effect: "read", arguments: {}, target: { reference: "css:#open" } }, task);
  assert.equal(evidence.facts.observed, "commit");
  assert.equal(inspections, 1);
  assert.equal(observes, 1);
});

test("a coordinate edit with no live form evidence falls back instead of inferring absent auto-save", async () => {
  const input = { ...observation().elements[0]!, tag: "input", role: "textbox", id: "editor", name: "editor", type: "text", editable: true, fingerprint: "editor-input" };
  const current = observation({ elements: [input], forms: [] });
  let observes = 0;
  let inspections = 0;
  const execution = {
    async observe() { observes += 1; return { status: "executed" as const, observation: current }; },
    async inspectTarget() { inspections += 1; return inspection(current, input); },
  } as unknown as ExecutionPort;
  const browser = new HostBrowserFacade(execution);
  browser.rememberObservation(task, current);
  const evidence = await browser.evidenceFor({ action: "type", effect: "draft", arguments: { text: "replacement" }, target: { coordinates: [20, 20] } }, task);
  assert.equal(evidence.facts.observed, "draft");
  assert.equal(inspections, 1);
  assert.equal(observes, 1);
});
