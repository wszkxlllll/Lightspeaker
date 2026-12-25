import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGuiToolDefinitions, validateActProposal } from "../tool-schema.js";
import type { GuiBackendCapabilities } from "../../provider/contracts.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{
    name: "type",
    description: "type text",
    inputSchema: { type: "object", additionalProperties: false, properties: { text: { type: "string" } }, required: ["text"] },
    effects: ["draft"],
    target: "reference",
  }],
};

test("GUI act schema and validator enforce each capability's argument contract", () => {
  const actTool = buildGuiToolDefinitions(capabilities).find((tool) => tool.name === "act");
  const schema = actTool?.parameters as { properties: { steps: { items: { anyOf: Array<{ properties: { arguments: unknown } }> } } } };
  assert.ok(schema.properties.steps.items.anyOf.length === 1);
  assert.deepEqual(schema.properties.steps.items.anyOf[0]?.properties.arguments, capabilities.actions[0]?.inputSchema);

  const valid = validateActProposal({ kind: "act", steps: [{ id: "one", action: "type", arguments: { text: "ok" }, effect: "draft", target: { reference: "field-1" } }] }, capabilities);
  assert.deepEqual(valid, { ok: true });
  const missing = validateActProposal({ kind: "act", steps: [{ id: "one", action: "type", arguments: {}, effect: "draft", target: { reference: "field-1" } }] }, capabilities);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /required/u);
  const extra = validateActProposal({ kind: "act", steps: [{ id: "one", action: "type", arguments: { text: "ok", hidden: true }, effect: "draft", target: { reference: "field-1" } }] }, capabilities);
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.match(extra.reason, /not declared/u);
});

test("observe schema exposes the real query offset contract", () => {
  const observeTool = buildGuiToolDefinitions(capabilities).find((tool) => tool.name === "observe");
  const schema = observeTool?.parameters as { readonly properties: { readonly offset?: { readonly type?: string; readonly minimum?: number } } };
  assert.deepEqual(schema.properties.offset, { type: "integer", minimum: 0, description: "Zero-based offset for the current narrow query; use only to continue a real result window." });
});

test("both GUI tools expose optional model plan and memory writes", () => {
  const tools = buildGuiToolDefinitions(capabilities);
  for (const name of ["observe", "act"] as const) {
    const tool = tools.find((entry) => entry.name === name);
    const properties = (tool?.parameters as { readonly properties?: Record<string, unknown> }).properties ?? {};
    assert.ok(properties.plan);
    assert.ok(properties.memory);
  }
  assert.match(tools.find((entry) => entry.name === "act")?.description ?? "", /dynamic/iu);
});

test("both GUI tools expose the optional observation note without adding a new tool", () => {
  const tools = buildGuiToolDefinitions(capabilities);
  for (const name of ["observe", "act"] as const) {
    const properties = (tools.find((entry) => entry.name === name)?.parameters as { readonly properties?: Record<string, any> }).properties ?? {};
    assert.equal(properties.observationNote?.type, "string");
    assert.equal(properties.observationNote?.maxLength, 240);
  }
  assert.deepEqual(tools.map((tool) => tool.name), ["observe", "act"]);
});

test("GUI act validation rejects targets that exceed the capability target mode", () => {
  const noTargetCapabilities: GuiBackendCapabilities = {
    observe: capabilities.observe,
    actions: [{ name: "wait", description: "wait", inputSchema: { type: "object" }, effects: ["read"], target: "none" }],
  };
  const invalid = validateActProposal({ kind: "act", steps: [{ id: "wait-1", action: "wait", arguments: {}, effect: "read", target: { reference: "stale-control" } }] }, noTargetCapabilities);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.reason, /must not include a target/u);
});

test("GUI act schema carries dual drag endpoints and validates them independently", () => {
  const dualCapabilities: GuiBackendCapabilities = {
    observe: capabilities.observe,
    actions: [{ name: "drag", description: "drag", inputSchema: { type: "object" }, effects: ["draft"], target: "dual" }],
  };
  const dragTool = buildGuiToolDefinitions(dualCapabilities).find((tool) => tool.name === "act");
  const schema = dragTool?.parameters as { properties: { steps: { items: { anyOf: Array<{ properties: { target: { required?: readonly string[] } } }> } } } };
  assert.deepEqual(schema.properties.steps.items.anyOf[0]?.properties.target.required, ["from", "to"]);
  const valid = validateActProposal({ kind: "act", steps: [{ id: "drag", action: "drag", arguments: {}, effect: "draft", target: { from: { reference: "control:1" }, to: { coordinates: [20, 30] } } }] }, dualCapabilities);
  assert.deepEqual(valid, { ok: true });
  const missing = validateActProposal({ kind: "act", steps: [{ id: "drag", action: "drag", arguments: {}, effect: "draft", target: { from: { reference: "control:1" } } }] }, dualCapabilities);
  assert.equal(missing.ok, false);
});

test("desktop focused typing exposes one coordinate rung and rejects ambiguous duplicates", () => {
  const desktopCapabilities: GuiBackendCapabilities = {
    observe: { scopes: ["focused", "workspace"], supportsText: false, supportsStructured: true, supportsScreenshot: true },
    actions: [{
      name: "type",
      description: "type on the current desktop",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["text"],
        properties: { text: { type: "string" }, x: { type: "number" }, y: { type: "number" }, focus: { type: "string", enum: ["point", "current"] } },
      },
      effects: ["draft", "unknown"],
      target: "either",
      coordinateSpace: "screen-pixels",
    }],
  };
  const actTool = buildGuiToolDefinitions(desktopCapabilities).find((tool) => tool.name === "act");
  const actParameters = actTool?.parameters as { readonly properties?: { readonly steps?: { readonly items?: { readonly anyOf?: readonly { readonly properties?: { readonly arguments?: { readonly oneOf?: readonly unknown[] } } }[] } } } };
  assert.equal(actParameters.properties?.steps?.items?.anyOf?.[0]?.properties?.arguments?.oneOf?.length, 2);
  assert.match(actTool?.description ?? "", /current-focus/u);
  const focused = validateActProposal({ kind: "act", steps: [{ id: "focused", action: "type", arguments: { text: "hello", focus: "current" }, effect: "draft", target: { reference: "current-focus" } }] }, desktopCapabilities);
  assert.deepEqual(focused, { ok: true });
  const wrongTarget = validateActProposal({ kind: "act", steps: [{ id: "wrong", action: "type", arguments: { text: "hello", focus: "current" }, effect: "draft", target: { reference: "other" } }] }, desktopCapabilities);
  assert.equal(wrongTarget.ok, false);
  if (!wrongTarget.ok) assert.match(wrongTarget.reason, /current-focus/u);
  const duplicatePoint = validateActProposal({ kind: "act", steps: [{ id: "duplicate", action: "type", arguments: { text: "hello", focus: "point", x: 10, y: 20 }, effect: "draft", target: { coordinates: [10, 20] } }] }, desktopCapabilities);
  assert.equal(duplicatePoint.ok, false);
  if (!duplicatePoint.ok) assert.match(duplicatePoint.reason, /not both/u);
  const point = validateActProposal({ kind: "act", steps: [{ id: "point", action: "type", arguments: { text: "hello", focus: "point" }, effect: "draft", target: { coordinates: [10, 20] } }] }, desktopCapabilities);
  assert.deepEqual(point, { ok: true });

  const desktopDrag: GuiBackendCapabilities = {
    observe: desktopCapabilities.observe,
    actions: [{ name: "drag", description: "physical drag", inputSchema: { type: "object", additionalProperties: false, required: ["fromX", "fromY", "toX", "toY"], properties: { fromX: { type: "number" }, fromY: { type: "number" }, toX: { type: "number" }, toY: { type: "number" } } }, effects: ["draft"], target: "dual", coordinateSpace: "screen-pixels" }],
  };
  const dragTool = buildGuiToolDefinitions(desktopDrag).find((tool) => tool.name === "act");
  const dragParameters = dragTool?.parameters as { readonly properties?: { readonly steps?: { readonly items?: { readonly anyOf?: readonly { readonly properties?: { readonly target?: { readonly properties?: { readonly from?: { readonly required?: readonly string[] }; readonly to?: { readonly required?: readonly string[] } } } } }[] } } } };
  assert.deepEqual(dragParameters.properties?.steps?.items?.anyOf?.[0]?.properties?.target?.properties?.from?.required, ["coordinates"]);
  const dragByTargets = validateActProposal({ kind: "act", steps: [{ id: "drag", action: "drag", arguments: {}, effect: "draft", target: { from: { coordinates: [1, 2] }, to: { coordinates: [3, 4] } } }] }, desktopDrag);
  assert.deepEqual(dragByTargets, { ok: true });
});
