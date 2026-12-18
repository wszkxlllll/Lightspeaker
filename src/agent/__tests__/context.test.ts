import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProviderRequest } from "../context.js";
import { projectFactsForModel } from "../fact-projection.js";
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

test("model fact projection preserves only the newest trusted clarification answer", () => {
  const facts = [
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "OLD_USER_SENTINEL old@example.test" } },
    { key: "clarification.answer", source: "browser", value: { questionId: "question-current", text: "BROWSER_SENTINEL" } },
    { key: "user.answer", source: "paired-user", value: { questionId: "question-current", text: "MISLABELLED_SENTINEL" } },
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "DUPLICATE_OLD_SENTINEL" } },
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "请查 2026-12-19，并把结果发给 recipient@example.test；password=SECRET_SENTINEL；Authorization: Bearer AUTH_SENTINEL" } },
    { key: "clarification.answer", source: "paired-user", value: { questionId: "question-invalid", text: 42 } },
    ...Array.from({ length: 40 }, (_, index) => ({ key: `read.fact.${index}`, source: "browser", value: { status: "observed", index } })),
  ] as const;
  const projected = projectFactsForModel(facts);
  const answers = projected.filter((fact) => fact.key === "clarification.answer");
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0]?.value, {
    questionId: "question-current",
    text: "请查 2026-12-19，并把结果发给 recipient@example.test；password=[redacted]；Authorization: [redacted]",
  });

  const input: AgentTaskInput = {
    taskId: "task-clarification-answer",
    revision: 3,
    controlGeneration: 2,
    userRequest: "查官网并报告",
    facts,
    observations: [{ id: "obs-current", summary: "Page · https://example.test", complete: true, fields: { "page:text": { value: "当前页面" } } }],
    capabilities,
  };
  const request = buildProviderRequest(input, [], "request-clarification-answer");
  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("2026-12-19"), true);
  assert.equal(serialized.includes("recipient@example.test"), true);
  assert.equal(serialized.includes("OLD_USER_SENTINEL"), false);
  assert.equal(serialized.includes("BROWSER_SENTINEL"), false);
  assert.equal(serialized.includes("MISLABELLED_SENTINEL"), false);
  assert.equal(serialized.includes("DUPLICATE_OLD_SENTINEL"), false);
  assert.equal(serialized.includes("SECRET_SENTINEL"), false);
  assert.equal(serialized.includes("AUTH_SENTINEL"), false);
});
