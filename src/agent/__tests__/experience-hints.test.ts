import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProviderRequest, projectExperienceHints } from "../context.js";
import type { AgentTaskInput } from "../contracts.js";

const capabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "readText", description: "Read visible text", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
} as const;

test("experience hints project only a bounded advisory method, intent, and public origin", () => {
  const projected = projectExperienceHints([
    {
      intent: "find public opening hours; answer=OLD_ANSWER_SENTINEL",
    method: "observe the current public page and read the matching visible section; old input=[redacted]",
      sourceOrigin: "https://example.test/private/path?token=PRIVATE_TOKEN",
    },
  ]);
  assert.deepEqual(projected, [{
    intent: "find public opening hours; answer=[redacted]",
    method: "observe the current public page and read the matching visible section; old input=[redacted]",
    sourceOrigin: "https://example.test",
  }]);
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes("PRIVATE_TOKEN"), false);
  assert.equal(serialized.includes("approval"), false);
  assert.equal(serialized.includes("control:"), false);
  assert.equal(serialized.includes("PRIVATE_VALUE"), false);
});

test("experience hints are advisory prompt context and never become a tool or permission", () => {
  const input: AgentTaskInput = {
    taskId: "task-experience-follow-up",
    revision: 0,
    controlGeneration: 0,
    userRequest: "find the current opening hours",
    facts: [],
    observations: [{ id: "obs-current", summary: "Public page · https://example.test", complete: true, fields: { "page:text": { value: "Opening hours" } } }],
    capabilities,
    experienceHints: [{ intent: "find opening hours", method: "observe and read the current visible hours section", sourceOrigin: "https://example.test" }],
  };
  const request = buildProviderRequest(input, [], "request-experience");
  const content = request.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { experienceHints?: readonly { intent?: string; method?: string; sourceOrigin?: string }[] };
  assert.deepEqual(envelope.experienceHints, [{ intent: "find opening hours", method: "observe and read the current visible hours section", sourceOrigin: "https://example.test" }]);
  assert.match(request.instructions, /never replay it automatically/u);
  assert.equal(request.tools.some((tool) => tool.name.toLowerCase().includes("experience")), false);
});
