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

test("GUI act validation rejects targets that exceed the capability target mode", () => {
  const noTargetCapabilities: GuiBackendCapabilities = {
    observe: capabilities.observe,
    actions: [{ name: "wait", description: "wait", inputSchema: { type: "object" }, effects: ["read"], target: "none" }],
  };
  const invalid = validateActProposal({ kind: "act", steps: [{ id: "wait-1", action: "wait", arguments: {}, effect: "read", target: { reference: "stale-control" } }] }, noTargetCapabilities);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.reason, /must not include a target/u);
});
