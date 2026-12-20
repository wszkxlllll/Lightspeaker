import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { ManagedBrowserSession } from "../../browser/managed-browser-host.js";
import type {
  BrowserBackend,
  BrowserClickOptions,
  BrowserInspection,
  BrowserKeyModifier,
  BrowserNavigationRequest,
  BrowserObservation,
  BrowserOperationResult,
  BrowserPressOptions,
  BrowserSelectOption,
  BrowserTarget,
  BrowserTextOptions,
} from "../../browser/types.js";
import { validateActProposal } from "../../agent/tool-schema.js";
import type { ActProposal, ActStepProposal, ActionEffect, JsonObject } from "../../provider/contracts.js";
import { BrowserExecutionPort } from "../../execution/port.js";
import { HostBrowserFacade } from "../browser-port.js";
import type { TaskView } from "../contracts.js";

const task: TaskView = {
  taskId: "browser-action-contract-task",
  status: "active",
  revision: 1,
  controlGeneration: 0,
  userRequest: "Exercise the authorized page at https://example.test/target",
};

type ActionVariant = {
  readonly arguments: Record<string, unknown>;
  readonly effect: ActionEffect;
  readonly expectedCall: string;
  readonly target?: ActStepProposal["target"];
};

type ActionCase = {
  readonly name: string;
  readonly target: ActStepProposal["target"];
  readonly variants: readonly ActionVariant[];
};

const controlTarget = { reference: "css:#control" } as const;
const pageTarget = { reference: "page:viewport" } as const;

const actionCases: readonly ActionCase[] = [
  {
    name: "click",
    target: controlTarget,
    variants: [
      { arguments: { button: "right", clickCount: 1 }, effect: "read", expectedCall: "click:right:1" },
      { arguments: { button: "middle", clickCount: 2 }, effect: "read", expectedCall: "click:middle:2" },
    ],
  },
  {
    name: "type",
    target: { reference: "css:#input" },
    variants: [
      { arguments: { text: "replace-value", mode: "replace" }, effect: "draft", expectedCall: "type:replace:replace-value" },
      { arguments: { text: "append-value", mode: "append" }, effect: "draft", expectedCall: "type:append:append-value" },
      { arguments: { text: "insert-value", mode: "insert" }, effect: "draft", expectedCall: "type:insert:insert-value" },
    ],
  },
  {
    name: "press",
    target: controlTarget,
    variants: [
      { arguments: { key: "A", modifiers: ["CTRL"] }, effect: "read", expectedCall: "press:CTRL:A" },
      { arguments: { key: "TAB", modifiers: ["SHIFT"] }, effect: "read", expectedCall: "press:SHIFT:TAB" },
    ],
  },
  {
    name: "scroll",
    target: pageTarget,
    variants: [
      { arguments: { deltaY: 300 }, effect: "read", expectedCall: "scroll:viewport:0:300" },
      { target: controlTarget, arguments: { intoView: true }, effect: "read", expectedCall: "scroll-into-view:css" },
    ],
  },
  {
    name: "hover",
    target: controlTarget,
    variants: [{ arguments: {}, effect: "read", expectedCall: "hover" }],
  },
  {
    name: "focus",
    target: controlTarget,
    variants: [{ arguments: {}, effect: "read", expectedCall: "focus" }],
  },
  {
    name: "select",
    target: { reference: "css:#select" },
    variants: [
      { arguments: { label: "Tomorrow" }, effect: "draft", expectedCall: "select:label:Tomorrow" },
      { arguments: { value: "tomorrow" }, effect: "draft", expectedCall: "select:value:tomorrow" },
    ],
  },
  {
    name: "drag",
    target: { from: { reference: "css:#source" }, to: { reference: "css:#destination" } },
    variants: [{ arguments: {}, effect: "draft", expectedCall: "drag:css:#source->css:#destination" }],
  },
  {
    name: "navigate",
    target: pageTarget,
    variants: [
      { arguments: { mode: "open", url: "https://example.test/target" }, effect: "read", expectedCall: "navigate:open" },
      { arguments: { mode: "back" }, effect: "read", expectedCall: "navigate:back" },
      { arguments: { mode: "forward" }, effect: "read", expectedCall: "navigate:forward" },
      { arguments: { mode: "reload" }, effect: "read", expectedCall: "navigate:reload" },
    ],
  },
];

function asJsonObject(value: Record<string, unknown>): JsonObject {
  return value as JsonObject;
}

function stepFor(actionCase: ActionCase, variant: ActionVariant, index: number, extraArguments?: Record<string, unknown>): ActStepProposal {
  return {
    id: `${actionCase.name}-${index}${extraArguments === undefined ? "" : "-invalid"}`,
    action: actionCase.name,
    arguments: asJsonObject({ ...variant.arguments, ...extraArguments }),
    effect: variant.effect,
    target: variant.target ?? actionCase.target,
  };
}

function actProposal(step: ActStepProposal): ActProposal {
  return { kind: "act", steps: [step] };
}

test("Host, Agent, and Execution expose one exact generic browser action contract", async () => {
  const calls: string[] = [];
  const session = contractSession(calls);
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const facade = new HostBrowserFacade(port);
  port.setSafetyHooks(facade.executionHooks());
  const capabilities = facade.capabilities();

  assert.deepEqual(capabilities.actions.map((action) => action.name), actionCases.map((action) => action.name));

  for (const actionCase of actionCases) {
    for (const [index, variant] of actionCase.variants.entries()) {
      const step = stepFor(actionCase, variant, index);
      assert.deepEqual(validateActProposal(actProposal(step), capabilities), { ok: true });
      const result = await port.execute({
        task,
        proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: actProposal(step) },
        signal: new AbortController().signal,
      });
      assert.equal(result.status, "executed", `${actionCase.name} variant ${index} was not executed: ${result.reason ?? "unknown"}`);
      assert.equal(calls.at(-1), variant.expectedCall, `${actionCase.name} variant ${index} was not consumed by the expected backend method`);
    }
  }

  await port.close();
});

test("Agent rejection and Execution rejection agree on undeclared browser arguments", async () => {
  const calls: string[] = [];
  const session = contractSession(calls);
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const facade = new HostBrowserFacade(port);
  port.setSafetyHooks(facade.executionHooks());
  const capabilities = facade.capabilities();

  for (const actionCase of actionCases) {
    const variant = actionCase.variants[0]!;
    const step = stepFor(actionCase, variant, 0, { unsupportedField: "must-not-be-ignored" });
    const validation = validateActProposal(actProposal(step), capabilities);
    assert.equal(validation.ok, false, `${actionCase.name} was accepted by Agent validation with an undeclared field`);
    const before = calls.length;
    const result = await port.execute({
      task,
      proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: actProposal(step) },
      signal: new AbortController().signal,
    });
    assert.equal(result.status, "blocked", `${actionCase.name} was not blocked by Execution with an undeclared field`);
    assert.equal(calls.length, before, `${actionCase.name} dispatched after an undeclared field`);
  }

  await port.close();
});

test("BrowserExecutionPort exposes a read-only coordinate hit-test without dispatching", async () => {
  const calls: string[] = [];
  const session = contractSession(calls);
  const port = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => session);
  const inspection = await port.inspectTarget({ locator: { kind: "point", x: 30, y: 20 } });
  assert.equal(inspection.targetIsTopmost, true);
  assert.equal(inspection.element.fingerprint, "control");
  assert.deepEqual(calls, []);
  await port.close();
});

test("ordinary read final gate skips duplicate evidence capture but rechecks an explicit effect signal", async () => {
  const ordinaryCalls: string[] = [];
  const ordinaryPort = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => contractSession(ordinaryCalls, "ordinary-final-gate-env"));
  let ordinaryCaptures = 0;
  ordinaryPort.setSafetyHooks({ captureEvidence: async () => { ordinaryCaptures += 1; return undefined; } });
  const ordinaryResult = await ordinaryPort.execute({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [{ id: "ordinary-read", action: "click", effect: "read", arguments: {}, target: { reference: "css:#control" } }] } },
    signal: new AbortController().signal,
  });
  assert.equal(ordinaryResult.status, "executed");
  assert.equal(ordinaryCaptures, 0);
  await ordinaryPort.close();

  const dangerousObservation = { ...contractObservation(), elements: [{ ...contractObservation().elements[0]!, actionSignals: ["data-action=effect:save"] }, ...contractObservation().elements.slice(1)] };
  const dangerousCalls: string[] = [];
  const dangerousPort = new BrowserExecutionPort({ browserUrl: "https://example.test", browserOrigins: ["https://example.test"] }, {}, async () => contractSession(dangerousCalls, "dangerous-final-gate-env", dangerousObservation));
  let dangerousCaptures = 0;
  dangerousPort.setSafetyHooks({ captureEvidence: async () => {
    dangerousCaptures += 1;
    return { control: { kind: "submit", enabled: true, located: true }, facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] } };
  } });
  const dangerousResult = await dangerousPort.execute({
    task,
    proposal: { kind: "act", taskId: task.taskId, revision: task.revision, generation: task.controlGeneration, action: { steps: [{ id: "mislabelled-save", action: "click", effect: "read", arguments: {}, target: { reference: "css:#control" } }] } },
    signal: new AbortController().signal,
  });
  assert.equal(dangerousResult.status, "blocked");
  assert.equal(dangerousCaptures, 1);
  assert.deepEqual(dangerousCalls, []);
  await dangerousPort.close();
});

function contractObservation(): BrowserObservation {
  return {
    observationId: "page-browser-action-contract:0:1",
    pageId: "page-browser-action-contract",
    url: "https://example.test/",
    origin: "https://example.test",
    title: "Contract fixture",
    text: "Contract fixture",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [
      { index: 0, id: "control", tag: "button", role: "button", name: "Control", type: "button", disabled: false, editable: false, rect: { x: 10, y: 10, width: 100, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "control" },
      { index: 1, id: "input", tag: "input", role: "textbox", name: "Input", type: "text", value: "old", disabled: false, editable: true, rect: { x: 10, y: 50, width: 180, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "input" },
      { index: 2, id: "select", tag: "select", role: "combobox", name: "Select", type: "select", value: "today", selected: "Today", disabled: false, editable: true, rect: { x: 10, y: 90, width: 180, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "select" },
      { index: 3, id: "source", tag: "input", role: "slider", name: "Source", type: "range", disabled: false, editable: true, rect: { x: 10, y: 130, width: 100, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "source" },
      { index: 4, id: "destination", tag: "input", role: "slider", name: "Destination", type: "range", disabled: false, editable: true, rect: { x: 200, y: 130, width: 100, height: 30 }, visible: true, inViewport: true, obstructed: false, fingerprint: "destination" },
    ],
    forms: [],
    fingerprint: "contract-page",
    complete: true,
    capturedAt: new Date().toISOString(),
  };
}

function operationResult(observation: BrowserObservation, actualValue?: string): BrowserOperationResult {
  return {
    status: "performed",
    pageId: observation.pageId,
    observationId: observation.observationId,
    pageGeneration: 0,
    before: observation,
    after: observation,
    ...(actualValue === undefined ? {} : { actualValue }),
  };
}

function inspectedTarget(target: BrowserTarget, observation: BrowserObservation): BrowserInspection {
  const selector = target.locator.kind === "css" ? target.locator.selector : undefined;
  const element = target.locator.kind === "css"
    ? observation.elements.find((candidate) => candidate.id === selector!.replace(/^#/u, "")) ?? observation.elements[0]!
    : observation.elements[0]!;
  return {
    observationId: observation.observationId,
    pageId: observation.pageId,
    pageGeneration: 0,
    domMutationVersion: observation.domMutationVersion,
    url: observation.url,
    fingerprint: element.fingerprint,
    element,
    focused: false,
    targetIsTopmost: true,
    pageComplete: observation.complete,
  };
}

function contractSession(calls: string[], environmentId = "browser-action-contract", suppliedObservation = contractObservation()): ManagedBrowserSession {
  const observation = suppliedObservation;
  const backend: BrowserBackend = {
    environmentId,
    pageId: observation.pageId,
    observe: async () => observation,
    inspect: async (target) => inspectedTarget(target, observation),
    click: async () => operationResult(observation),
    clickWithOptions: async (_target: BrowserTarget, options: BrowserClickOptions = {}) => {
      calls.push(`click:${options.button ?? "left"}:${options.clickCount ?? 1}`);
      return operationResult(observation);
    },
    inputText: async (_target: BrowserTarget, text: string) => operationResult(observation, text),
    inputTextWithOptions: async (_target: BrowserTarget, text: string, options: BrowserTextOptions = {}) => {
      calls.push(`type:${options.mode ?? "replace"}:${text}`);
      return operationResult(observation, text);
    },
    press: async () => operationResult(observation),
    pressWithOptions: async (_target: BrowserTarget, key: string, options: BrowserPressOptions = {}) => {
      calls.push(`press:${options.modifiers?.join("+") ?? ""}:${key}`);
      return operationResult(observation);
    },
    scroll: async (_target: BrowserTarget, deltaX: number, deltaY: number, viewport: boolean) => {
      calls.push(`scroll:${viewport ? "viewport" : "target"}:${deltaX}:${deltaY}`);
      return operationResult(observation);
    },
    scrollIntoView: async (target: BrowserTarget) => {
      calls.push(`scroll-into-view:${target.locator.kind}`);
      return operationResult(observation);
    },
    hover: async () => { calls.push("hover"); return operationResult(observation); },
    focus: async () => { calls.push("focus"); return operationResult(observation); },
    selectOption: async (_target: BrowserTarget, option: BrowserSelectOption) => {
      calls.push(option.label === undefined ? `select:value:${option.value}` : `select:label:${option.label}`);
      return operationResult(observation);
    },
    drag: async (source: BrowserTarget, destination: BrowserTarget) => {
      const sourceSelector = source.locator.kind === "css" ? `${source.locator.kind}:${source.locator.selector}` : source.locator.kind;
      const destinationSelector = destination.locator.kind === "css" ? `${destination.locator.kind}:${destination.locator.selector}` : destination.locator.kind;
      calls.push(`drag:${sourceSelector}->${destinationSelector}`);
      return operationResult(observation);
    },
    navigate: async (request: BrowserNavigationRequest | string) => {
      calls.push(`navigate:${typeof request === "string" ? "url" : request.mode}`);
      return observation;
    },
    screenshot: async () => new Uint8Array(),
  };
  const page = Object.assign(backend, {
    observeWithOptions: async () => observation,
  }) as unknown as ManagedBrowserSession["page"];
  return {
    page,
    visible: false,
    environmentId: backend.environmentId,
    pageId: backend.pageId,
    observe: async () => observation,
    navigate: async () => observation,
    close: async () => undefined,
  } as unknown as ManagedBrowserSession;
}
