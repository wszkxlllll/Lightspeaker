import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProviderRequest } from "../context.js";
import type { AgentTaskInput } from "../contracts.js";

const capabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "readText", description: "Read visible text", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
} as const;

test("model fact projection keeps bounded source proof and drops raw/private Task payloads", () => {
  const input: AgentTaskInput = {
    taskId: "task-fact-projection",
    revision: 2,
    controlGeneration: 1,
    userRequest: "read the official hours",
    facts: [{
      key: "read.post_action",
      source: "browser",
      value: {
        taskId: "task-fact-projection",
        observationId: "page:1:2",
        pageId: "page",
        url: "https://example.test/page?session=private",
        title: "Public page",
        status: "executed",
        text: "RAW_FACT_TEXT_SENTINEL_".repeat(2_000),
        csrfToken: "PRIVATE_TOKEN_SENTINEL",
        fields: { "control:1": { reference: "control:1", role: "textbox", name: "Email", value: "private@example.test" } },
        receipt: { status: "performed", receipts: [{ browser: { before: { text: "RAW_RECEIPT_SENTINEL", elements: [{ index: 1 }] }, after: { text: "RAW_RECEIPT_SENTINEL", elements: [{ index: 1 }] } } }] },
        sourceExcerpts: ["Monday regular hours are 09:00 to 18:00."],
      },
    }],
    observations: [{ id: "obs-current", summary: "Page · https://example.test/page", complete: true, fields: { "page:text": { value: "Monday regular hours are 09:00 to 18:00." } } }],
    capabilities,
  };
  const request = buildProviderRequest(input, [], "request-fact-projection");
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("RAW_FACT_TEXT_SENTINEL"), false);
  assert.equal(serialized.includes("RAW_RECEIPT_SENTINEL"), false);
  assert.equal(serialized.includes("PRIVATE_TOKEN_SENTINEL"), false);
  assert.equal(serialized.includes("private@example.test"), false);
  assert.equal(serialized.includes("Monday regular hours are 09:00 to 18:00."), true);
  assert.equal(serialized.includes("sourceExcerpts"), true);
  assert.ok(serialized.length < 10_000, `fact projection unexpectedly large: ${serialized.length}`);
});
