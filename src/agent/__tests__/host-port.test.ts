import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostAgentPort } from "../host-port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderRequest, ProviderResponse } from "../../provider/contracts.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "click", description: "click", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
};

test("Host agent returns a recoverable clarification after repeated identical no-progress feedback", async () => {
  const act = { kind: "act" as const, steps: [{ id: "same", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:1" } }] };
  const provider = new QueueProvider([response("one", act), response("two", act)]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs", summary: "same page", complete: true, fields: { "page:text": { value: "same" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-guard", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  const first = await port.next({ task, signal: new AbortController().signal });
  assert.equal(first.proposal.kind, "act");
  port.record(task.taskId, { status: "blocked", reason: "target unchanged", observation: { observationId: "obs-1", text: "same" } });
  const second = await port.next({ task, signal: new AbortController().signal });
  assert.equal(second.proposal.kind, "act");
  port.record(task.taskId, { status: "blocked", reason: "target unchanged", observation: { observationId: "obs-2", text: "same" } });
  const guarded = await port.next({ task, signal: new AbortController().signal });
  assert.equal(guarded.proposal.kind, "clarify");
  assert.equal(provider.requests.length, 2);
});

test("Host agent ignores rewritten target descriptions when suppressing a repeated first step", async () => {
  const first = { kind: "act" as const, steps: [{ id: "first", action: "click", arguments: {}, effect: "read" as const, target: { reference: "role:link|See more", description: "directions" } }] };
  const second = { kind: "act" as const, steps: [{ id: "different-id", action: "click", arguments: {}, effect: "read" as const, target: { reference: "role:link|See more", description: "the Louvre address" } }, { id: "later", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:99" } }] };
  const provider = new QueueProvider([response("one", first), response("two", second)]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs", summary: "same page", complete: true, fields: { "page:text": { value: "same" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-description-guard", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { status: "blocked", reason: "target unchanged" });
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { status: "blocked", reason: "target unchanged" });
  const guarded = await port.next({ task, signal: new AbortController().signal });
  assert.equal(guarded.proposal.kind, "clarify");
  assert.equal(provider.requests.length, 2);
});

test("Host agent keeps a blocked action guard across an unchanged observe turn", async () => {
  const act = { kind: "act" as const, steps: [{ id: "same", action: "click", arguments: {}, effect: "read" as const, target: { reference: "role:link|See more" } }] };
  const observe = { kind: "observe" as const, request: { scope: "page" as const } };
  const provider = new QueueProvider([response("one", act), response("two", observe), response("three", act)]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs", summary: "same page", complete: true, fields: { "page:text": { value: "same" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-observe-guard", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "review", status: "needs_evidence", reason: "blocked" });
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "observe", status: "executed", observation: { observationId: "same-observation", text: "same" } });
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "review", status: "needs_evidence", reason: "blocked" });
  const guarded = await port.next({ task, signal: new AbortController().signal });
  assert.equal(guarded.proposal.kind, "clarify");
  assert.equal(provider.requests.length, 3);
});

test("Host agent carries a compact live observation reference with a finish proposal", async () => {
  const provider = new QueueProvider([response("finish", { kind: "finish", status: "success", summary: "hours" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-live", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: "hours" }, "control:1": { reference: "control:1" } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-finish-evidence", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  const preparation = await port.next({ task, signal: new AbortController().signal });
  assert.equal(preparation.proposal.kind, "observe");
  port.record(task.taskId, { kind: "observe", status: "executed", observation: { id: "obs-live", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: "hours" }, "control:1": { reference: "control:1" } } } });
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.deepEqual(result.proposal.result, {
    status: "success",
    summary: "hours",
    evidence: { source: "browser-observation", taskId: "task-finish-evidence", revision: 1, generation: 1, observationId: "obs-live", sourceUrl: "https://example.test", summary: "official page · https://example.test", complete: true, fieldCount: 2, sourceExcerpts: ["hours"], relatedFields: [], objectiveClaims: [], relevant: true },
  });
});

test("Host agent replays the exact pending proposal after approval without a second model operation", async () => {
  const act = { kind: "act" as const, steps: [{ id: "send", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:1" } }] };
  const provider = new QueueProvider([response("first", act), response("next", act)]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs-approved", summary: "same page", complete: true, fields: { "control:1": { reference: "control:1" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-approved-replay", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  const first = await port.next({ task, signal: new AbortController().signal });
  port.resumeApproved("task-approved-replay");
  const replay = await port.next({ task, signal: new AbortController().signal });
  assert.deepEqual(replay.proposal, first.proposal);
  assert.equal(provider.requests.length, 1);
  port.record(task.taskId, { kind: "act", execution: { status: "executed" } });
  await port.next({ task, signal: new AbortController().signal });
  assert.equal(provider.requests.length, 2);
});

test("Host agent accepts clock facts only when every asserted time is present in the observed source", async () => {
  const source = "Monday regular hours are 9:00 A.M. to 6:00 P.M. The museum is open.";
  const provider = new QueueProvider([response("finish-supported", { kind: "finish", status: "success", summary: "周一常规开放时间为 09:00–18:00（hours）。" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-hours", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: source } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-objective-hours", revision: 1, controlGeneration: 1, userRequest: "read hours", facts: [] };
  const preparation = await port.next({ task, signal: new AbortController().signal });
  assert.equal(preparation.proposal.kind, "observe");
  port.record(task.taskId, { kind: "observe", status: "executed", observation: { id: "obs-hours", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: source } } } });
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: { objectiveClaims?: readonly { kind?: string; sourceMatched?: boolean }[] } }).evidence;
  assert.deepEqual(evidence?.objectiveClaims, [
    { kind: "time", value: 540, sourceMatched: true },
    { kind: "time", value: 1080, sourceMatched: true },
  ]);
});

test("Host agent does not close on a fabricated clock fact that shares only the page URL", async () => {
  const source = "Monday regular hours are 9:00 A.M. to 6:00 P.M. The museum is open.";
  const provider = new QueueProvider([response("finish-fabricated", { kind: "finish", status: "success", summary: "Monday regular hours: 03:17–04:19. Source: https://example.test" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-hours-fake", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: source } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-objective-hours-fake", revision: 1, controlGeneration: 1, userRequest: "read hours", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "clarify");
  assert.match(result.proposal.kind === "clarify" ? result.proposal.question : "", /可信结果|原文/u);
});

test("Host agent does not forward an approval request as an ordinary clarification", async () => {
  const provider = new QueueProvider([response("approval-question", { kind: "clarify", question: "Please approve or reject via Host phone approval before sending this email." })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-approval-question", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "recipient subject body send" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-approval-question", revision: 1, controlGeneration: 1, scope: { maxEffect: "commit", allowCommit: true }, userRequest: "send the prepared message", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "clarify");
  if (result.proposal.kind !== "clarify") return;
  assert.match(result.proposal.question, /未生成审批单|effect=commit/u);
  assert.doesNotMatch(result.proposal.question, /approve|reject|批准|拒绝|发送/u);
});

test("Host agent preserves a factual partial write rejection instead of asking for website evidence", async () => {
  const provider = new QueueProvider([response("partial-rejected", { kind: "finish", status: "partial", summary: "用户拒绝了提交，邮件未发送。" })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-partial-rejected", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "draft remains open" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-partial-rejected", revision: 1, controlGeneration: 1, scope: { maxEffect: "commit", allowCommit: true }, userRequest: "send the prepared message", facts: [] };
  const preparation = await port.next({ task, signal: new AbortController().signal });
  assert.equal(preparation.proposal.kind, "observe");
  port.record(task.taskId, { kind: "observe", status: "executed", observation: { id: "obs-partial-rejected", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "draft remains open" } } } });
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "partial");
  assert.equal(JSON.stringify(result.proposal.result).includes("官网原文"), false);
});

test("Host agent blocks a write success claim without an independently verified operation", async () => {
  const provider = new QueueProvider([response("write-success-without-verification", { kind: "finish", status: "success", summary: "邮件已发送。" })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-write-success", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "邮件已发送。" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = {
    taskId: "task-write-success",
    revision: 1,
    controlGeneration: 1,
    scope: { maxEffect: "commit", allowCommit: true },
    userRequest: "send the prepared message",
    facts: [{ key: "execution", source: "host", value: { proposal: { operationId: "op-draft" }, verification: { status: "confirmed", result: { status: "performed", businessVerified: false } } } }],
  };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "clarify");
  assert.match(result.proposal.kind === "clarify" ? result.proposal.question : "", /独立验证|effect=commit/u);
  assert.doesNotMatch(result.proposal.kind === "clarify" ? result.proposal.question : "", /官网原文|继续查找/u);
});

test("Host evidence checks numeric, location, status, URL, and text claims independently", async () => {
  const source = "Monday regular hours are 9:00 A.M. to 6:00 P.M. The museum is open. Address: 75001 Paris. Admission: €22,50.";
  const provider = new QueueProvider([response("finish-objective", { kind: "finish", status: "success", summary: "Monday 09:00–18:00; open. Address: 75001 Paris. Admission: €22.50. Source: https://example.test" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-objective", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: source } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-objective-all", revision: 1, controlGeneration: 1, userRequest: "read the page", facts: [] };
  const preparation = await port.next({ task, signal: new AbortController().signal });
  assert.equal(preparation.proposal.kind, "observe");
  port.record(task.taskId, { kind: "observe", status: "executed", observation: { id: "obs-objective", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: source } } } });
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: { objectiveClaims?: readonly { kind?: string; sourceMatched?: boolean }[] } }).evidence;
  assert.equal(evidence?.objectiveClaims?.every((claim) => claim.sourceMatched === true), true);
  assert.deepEqual(new Set(evidence?.objectiveClaims?.map((claim) => claim.kind)), new Set(["time", "number", "status", "location", "url"]));
});

test("Host agent projects page text once and keeps raw browser observations out of continuation history", async () => {
  const provider = new QueueProvider([
    response("act", { kind: "act", steps: [{ id: "read", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } }] }),
    response("finish", { kind: "finish", status: "success", summary: "body" }),
  ]);
  let observes = 0;
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      observes += 1;
      return { id: `obs-${observes}`, summary: "Page · https://example.test · 1 controls · body", complete: true, fields: { "page:text": { value: "body" }, "control:1": { reference: "control:1", role: "button", name: "Read" } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-compact-history", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { receipts: [{ browser: { after: { observationId: "raw-after", url: "https://example.test", title: "Page", text: "body", elements: [{ index: 1, role: "button", name: "Read" }] } } }] } } });
  const preparation = await port.next({ task, signal: new AbortController().signal });
  assert.equal(preparation.proposal.kind, "observe");
  port.record(task.taskId, { kind: "observe", status: "executed", observation: { id: "obs-2", summary: "Page · https://example.test · 1 controls", complete: true, fields: { "page:text": { value: "body" }, "control:1": { reference: "control:1", role: "button", name: "Read" } } } });
  const finish = await port.next({ task, signal: new AbortController().signal });
  assert.equal(finish.proposal.kind, "finish");
  assert.equal(observes, 2);
  const firstEnvelope = JSON.parse(String(provider.requests[0]?.input[0]?.content?.[0]?.type === "text" ? provider.requests[0]?.input[0]?.content?.[0]?.text : "")) as { observations: Array<{ text?: string; fields?: Record<string, unknown>; summary: string }> };
  assert.equal(firstEnvelope.observations[0]?.text, "body");
  assert.equal("page:text" in (firstEnvelope.observations[0]?.fields ?? {}), false);
  assert.equal(firstEnvelope.observations[0]?.summary, "Page · https://example.test · 1 controls");
  const secondRequest = JSON.stringify(provider.requests[1]);
  assert.equal(secondRequest.includes('"elements"'), false);
  assert.equal(secondRequest.includes('"page:text"'), false);
});

test("Host agent keeps large browser receipts out of model history while retaining compact failure facts", async () => {
  const provider = new QueueProvider([
    response("receipt-act", { kind: "act", steps: [{ id: "read", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } }] }),
    ...Array.from({ length: 7 }, (_, index) => response(`receipt-next-${index}`, { kind: "clarify", question: `需要确认当前页面 ${index}。` })),
  ]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-pressure", summary: "Page · https://example.test", complete: true, fields: { "page:text": { value: "current body" }, "control:1": { reference: "control:1", role: "button", name: "Read" } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = {
    taskId: "task-history-pressure",
    revision: 1,
    controlGeneration: 1,
    userRequest: "read",
    facts: [{ key: "read.post_action", source: "browser", value: { observationId: "fact-pressure", text: "RAW_TASK_FACT_SENTINEL_".repeat(800), csrfToken: "PRIVATE_TASK_TOKEN_SENTINEL", fields: { "control:1": { name: "Private", value: "private@example.test" } }, sourceExcerpts: ["Small retained source quote"] } }],
  };
  await port.next({ task, signal: new AbortController().signal });
  const firstRequest = JSON.stringify(provider.requests[0]);
  assert.equal(firstRequest.includes("RAW_TASK_FACT_SENTINEL"), false);
  assert.equal(firstRequest.includes("PRIVATE_TASK_TOKEN_SENTINEL"), false);
  assert.equal(firstRequest.includes("private@example.test"), false);
  assert.equal(firstRequest.includes("Small retained source quote"), true);
  const rawObservation = {
    observationId: "raw-pressure",
    pageId: "page-pressure",
    url: "https://example.test",
    title: "Page",
    text: "RAW_PRIVATE_BODY_".repeat(800),
    complete: true,
    elements: Array.from({ length: 128 }, (_, index) => ({ index, role: "button", name: `control-${index}`, value: "private control value" })),
  };
  const receipt = { status: "executed", receipt: { status: "performed", receipts: [{ taskId: task.taskId, operationId: "operation-pressure", actionKind: "click", status: "performed", dispatched: true, browser: { status: "performed", before: rawObservation, after: rawObservation }, inspection: { pageId: "page-pressure", domMutationVersion: 1, url: "https://example.test", fingerprint: "fingerprint", element: { index: 1, tag: "button", role: "button", name: "Read", value: "private inspection value" }, focused: false, targetIsTopmost: true, pageComplete: true } }] } };
  for (let index = 0; index < 7; index += 1) {
    port.record(task.taskId, { kind: "act", stepIndex: index, execution: receipt, verification: { status: "unconfirmed", result: { status: "unconfirmed", receipt: receipt.receipt } } });
    await port.next({ task, signal: new AbortController().signal });
  }
  const lastRequest = JSON.stringify(provider.requests.at(-1));
  assert.equal(lastRequest.includes("RAW_PRIVATE_BODY_"), false);
  assert.equal(lastRequest.includes('"elements"'), false);
  assert.equal(lastRequest.includes('"textLength"'), true);
  assert.ok(lastRequest.length < 30_000, `history request unexpectedly large: ${lastRequest.length}`);
});

test("Host agent attaches one screenshot for a repeated observation", async () => {
  const provider = new QueueProvider([
    response("image-act", { kind: "act", steps: [{ id: "read", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } }] }),
    response("image-next", { kind: "clarify", question: "继续吗？" }),
  ]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-image", summary: "Page · https://example.test", complete: true, fields: { "page:text": { value: "body" }, "control:1": { reference: "control:1" } }, image: { mediaType: "image/png", dataBase64: "cGl4ZWw=" } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-image-dedup", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "review", status: "needs_evidence", reason: "same page" });
  await port.next({ task, signal: new AbortController().signal });
  const firstContent = provider.requests[0]?.input.at(-1)?.content ?? [];
  const secondContent = provider.requests[1]?.input.at(-1)?.content ?? [];
  assert.equal(firstContent.some((block) => block.type === "image"), true);
  assert.equal(secondContent.some((block) => block.type === "image"), false);
});

test("Host agent forwards the newest paired-user clarification into the next model request", async () => {
  const provider = new QueueProvider([response("clarification-visible", { kind: "clarify", question: "继续查哪个官网？" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-clarification", summary: "Page · https://example.test", complete: true, fields: { "page:text": { value: "当前页面" } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = {
    taskId: "task-clarification-visible",
    revision: 3,
    controlGeneration: 2,
    userRequest: "查官网并报告",
    facts: [
      { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "OLD_USER_SENTINEL" } },
      { key: "clarification.answer", source: "browser", value: { questionId: "question-current", text: "BROWSER_SENTINEL" } },
      { key: "clarification.answer", source: "paired-user", value: { questionId: "question-current", text: "查 2026-12-19，并发给 recipient@example.test；token=PRIVATE_TOKEN_SENTINEL" } },
      { key: "clarification.answer", source: "paired-user", value: { questionId: "question-invalid", text: 99 } },
      ...Array.from({ length: 40 }, (_, index) => ({ key: `read.fact.${index}`, source: "browser", value: { status: "observed", index } })),
    ],
  };
  await port.next({ task, signal: new AbortController().signal });
  const serialized = JSON.stringify(provider.requests[0]);
  assert.equal(serialized.includes("2026-12-19"), true);
  assert.equal(serialized.includes("recipient@example.test"), true);
  assert.equal(serialized.includes("OLD_USER_SENTINEL"), false);
  assert.equal(serialized.includes("BROWSER_SENTINEL"), false);
  assert.equal(serialized.includes("PRIVATE_TOKEN_SENTINEL"), false);
  assert.equal((serialized.match(/clarification\.answer/gu) ?? []).length, 1);
});

class QueueProvider implements ModelProvider {
  public readonly id = "fixture";
  public readonly requests: ProviderRequest[] = [];
  public constructor(private readonly responses: ProviderResponse[]) {}
  public async decide(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (!response) throw new Error("fixture queue exhausted");
    return response;
  }
}

function response(id: string, decision: ProviderResponse["decision"]): ProviderResponse {
  return {
    responseId: id,
    decision,
    toolCall: { id: `call-${id}`, name: "act", arguments: { steps: [] } },
    rawResponse: { id },
  };
}
