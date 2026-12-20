import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHostAgentPort } from "../host-port.js";
import { HostBrowserFacade } from "../../host/browser-port.js";
import type { ExecutionPort } from "../../execution/port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderRequest, ProviderResponse } from "../../provider/contracts.js";
import { stableDigest } from "../../shared/ids.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "click", description: "click", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
};

test("Host agent refreshes after repeated ordinary no-progress feedback instead of asking for clarification", async () => {
  const act = { kind: "act" as const, steps: [{ id: "same", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:1" } }] };
  const provider = new QueueProvider([response("one", act), response("two", act), response("three", act)]);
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
  const refreshed = await port.next({ task, signal: new AbortController().signal });
  assert.equal(refreshed.proposal.kind, "act");
  assert.equal(provider.requests.length, 3);
});

test("Host agent ignores rewritten target descriptions while refreshing a repeated first step", async () => {
  const first = { kind: "act" as const, steps: [{ id: "first", action: "click", arguments: {}, effect: "read" as const, target: { reference: "role:link|See more", description: "directions" } }] };
  const second = { kind: "act" as const, steps: [{ id: "different-id", action: "click", arguments: {}, effect: "read" as const, target: { reference: "role:link|See more", description: "the Louvre address" } }, { id: "later", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:99" } }] };
  const provider = new QueueProvider([response("one", first), response("two", second), response("three", second)]);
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
  const refreshed = await port.next({ task, signal: new AbortController().signal });
  assert.equal(refreshed.proposal.kind, "act");
  assert.equal(provider.requests.length, 3);
});

test("Host agent refreshes after needs_evidence instead of reusing the old observation", async () => {
  const act = { kind: "act" as const, steps: [{ id: "same", action: "click", arguments: {}, effect: "read" as const, target: { reference: "role:link|See more" } }] };
  const provider = new QueueProvider([response("one", act), response("two", act), response("three", act)]);
  let observes = 0;
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { observes += 1; return { id: `obs-${observes}`, summary: "same page", complete: true, fields: { "page:text": { value: "same" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-observe-guard", revision: 1, controlGeneration: 1, userRequest: "read", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "review", status: "needs_evidence", reason: "blocked" });
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "review", status: "needs_evidence", reason: "blocked" });
  const refreshed = await port.next({ task, signal: new AbortController().signal });
  assert.equal(refreshed.proposal.kind, "act");
  assert.equal(provider.requests.length, 3);
  assert.equal(observes, 3);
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
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: Record<string, unknown> }).evidence;
  assert.equal((result.proposal.result as { status?: string }).status, "success");
  assert.equal(evidence?.sourceUrl, "https://example.test");
  assert.deepEqual(evidence?.sourceKinds, ["body", "controls"]);
  assert.equal(evidence?.sourceBasis, "authorized-body");
  assert.equal(evidence?.sourceLocated, true);
});

test("Host agent keeps a readable source binding for a cross-language paraphrase", async () => {
  const provider = new QueueProvider([response("finish-translation", { kind: "finish", status: "success", summary: "周一上午九点至下午六点开放。" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-translation", summary: "official page · https://example.test", complete: true, fields: { "page:text": { value: "Monday regular hours are nine in the morning to six in the evening." } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-finish-translation", revision: 1, controlGeneration: 1, userRequest: "翻译并概括开放时间", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: { sourceKinds?: readonly string[]; sourceExcerpts?: readonly string[]; sourceLocated?: boolean; relevant?: boolean; independentVerification?: boolean } }).evidence;
  assert.deepEqual(evidence?.sourceKinds, ["body"]);
  assert.deepEqual(evidence?.sourceExcerpts, []);
  assert.equal(evidence?.sourceLocated, true);
  assert.equal(evidence?.relevant, true);
  assert.equal(evidence?.independentVerification, false);
});

test("Host agent allows a read-only body answer while preserving incomplete capture evidence", async () => {
  const provider = new QueueProvider([response("finish-incomplete-body", { kind: "finish", status: "success", summary: "正文中的公开要点。" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "obs-incomplete-body", summary: "official page · https://example.test/detail", complete: false, fields: { "page:text": { value: "正文中的公开要点。" } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-incomplete-body", revision: 0, controlGeneration: 0, userRequest: "只读概括", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: { complete?: boolean; relevant?: boolean; sourceKinds?: readonly string[] } }).evidence;
  assert.equal((result.proposal.result as { status?: string }).status, "success");
  assert.equal(evidence?.complete, false);
  assert.equal(evidence?.relevant, true);
  assert.deepEqual(evidence?.sourceKinds, ["body"]);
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

test("Host agent sends a fresh post-action observation to the next model turn", async () => {
  const act = { kind: "act" as const, steps: [{ id: "click", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:1" } }] };
  const provider = new QueueProvider([
    response("post-action-1", act),
    response("post-action-2", { kind: "clarify", question: "下一步？" }),
  ]);
  let observationCount = 0;
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      observationCount += 1;
      return { id: `post-action-observation-${observationCount}`, summary: "current page", complete: true, fields: { "page:text": { value: `state-${observationCount}` } } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-post-action-observation", revision: 0, controlGeneration: 0, userRequest: "read", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { status: "performed" } } });
  await port.next({ task, signal: new AbortController().signal });
  assert.equal(observationCount, 2);
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const text = content?.type === "text" ? content.text : "";
  assert.match(text, /post-action-observation-2/u);
  assert.doesNotMatch(text, /post-action-observation-1/u);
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
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: { objectiveClaims?: readonly { kind?: string; sourceMatched?: boolean }[] } }).evidence;
  assert.deepEqual(evidence?.objectiveClaims, [
    { kind: "time", value: 540, sourceMatched: true },
    { kind: "time", value: 1080, sourceMatched: true },
  ]);
});

test("Host agent reports a page-based answer without pretending semantic claims were independently verified", async () => {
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
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "success");
  const evidence = (result.proposal.result as { evidence?: { relevant?: boolean; sourceLocated?: boolean; objectiveClaims?: readonly { sourceMatched?: boolean }[] } }).evidence;
  assert.equal(evidence?.relevant, true);
  assert.equal(evidence?.sourceLocated, true);
  assert.equal(evidence?.objectiveClaims?.some((claim) => claim.sourceMatched === false), true);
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
  assert.match(result.proposal.question, /不能确认提交结果|核对当前状态/u);
  assert.doesNotMatch(result.proposal.question, /effect=commit|Review|approve|reject/u);
});

test("Host agent preserves a factual partial write rejection instead of asking for website evidence", async () => {
  const provider = new QueueProvider([response("partial-rejected", { kind: "finish", status: "partial", summary: "用户拒绝了提交，邮件未发送。" })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-partial-rejected", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "draft remains open" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-partial-rejected", revision: 1, controlGeneration: 1, scope: { maxEffect: "commit", allowCommit: true }, userRequest: "send the prepared message", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "partial");
  assert.equal(JSON.stringify(result.proposal.result).includes("官网原文"), false);
});

test("Host agent does not turn an unverified submission claim into success", async () => {
  const provider = new QueueProvider([response("unbound-commit-finish", { kind: "finish", status: "success", summary: "已发送。", delivery: "external_effect" })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-unbound-commit", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "draft send" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-unbound-commit", revision: 1, controlGeneration: 1, scope: { maxEffect: "commit", allowCommit: true }, userRequest: "send the message", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "partial");
  assert.match(String((result.proposal.result as { summary?: string }).summary), /尚未核实.*提交/u);
  assert.equal(provider.requests.length, 1);
});

test("Host agent consumes the flattened verified operation fact without trusting a model-only claim", async () => {
  const provider = new QueueProvider([response("flat-verified-finish", { kind: "finish", status: "success", summary: "已核实提交结果。", delivery: "external_effect" })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-flat-verified", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "message sent" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = {
    taskId: "task-flat-verified",
    revision: 2,
    controlGeneration: 1,
    scope: { maxEffect: "commit", allowCommit: true },
    userRequest: "send the message",
    facts: [{
      key: "execution",
      source: "host",
      value: {
        executionStatus: "executed",
        verificationStatus: "confirmed",
        businessVerified: true,
        operationId: "operation-flat-verified",
        revision: 2,
        controlGeneration: 1,
      },
    }],
  };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "success");
  assert.equal((result.proposal.result as { operationId?: string }).operationId, "operation-flat-verified");
});

test("Host agent reports a performed draft without claiming submission", async () => {
  const provider = new QueueProvider([response("draft-finish", { kind: "finish", status: "success", summary: "草稿已准备。", delivery: "draft_ready" })]);
  const browser = {
    capabilities: () => ({ ...capabilities, actions: [{ ...capabilities.actions[0], effects: ["read", "draft", "commit"] as const }] }),
    async observeForAgent() { return { id: "obs-draft-finish", summary: "Compose page · https://example.test", complete: true, fields: { "page:text": { value: "draft" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = {
    taskId: "task-draft-finish",
    revision: 1,
    controlGeneration: 1,
    scope: { maxEffect: "commit", allowCommit: true },
    userRequest: "prepare the message",
    facts: [{
      key: "execution",
      source: "host",
      value: {
        executionStatus: "executed",
        effect: "draft",
        revision: 1,
        controlGeneration: 1,
      },
    }],
  };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "success");
  assert.match(String((result.proposal.result as { summary?: string }).summary), /草稿.*提交/u);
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

test("Host agent keeps the latest answer and original request across a revised follow-up", async () => {
  const provider = new QueueProvider([
    response("list-answer", { kind: "finish", status: "success", summary: "第一项是 A，第二项是 B；来源：当前官网。" }),
    response("follow-up", { kind: "clarify", question: "需要继续查哪一项？" }),
  ]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs-memory", summary: "Calendar · https://example.test/calendar", complete: true, fields: { "page:text": { value: "A\nB" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const firstTask = { taskId: "task-memory-follow-up", revision: 1, controlGeneration: 1, userRequest: "列出最近两个会议", facts: [] };
  const first = await port.next({ task: firstTask, signal: new AbortController().signal });
  assert.equal(first.proposal.kind, "finish");

  port.cancel(firstTask.taskId);
  const revisedTask = { ...firstTask, revision: 2, controlGeneration: 2, userRequest: "刚才第二个，其他不变" };
  const second = await port.next({ task: revisedTask, signal: new AbortController().signal });
  assert.equal(second.proposal.kind, "clarify");
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as {
    userRequest?: string;
    memory?: { originalRequest?: string; previousRequests?: readonly string[]; latestAnswer?: { summary?: string; sourceKind?: string } };
  };
  assert.equal(envelope.userRequest, "刚才第二个，其他不变");
  assert.equal(envelope.memory?.originalRequest, "列出最近两个会议");
  assert.equal(envelope.memory?.latestAnswer?.summary, "第一项是 A，第二项是 B；来源：当前官网。");
  assert.equal(envelope.memory?.latestAnswer?.sourceKind, "body");
});

test("Host agent keeps the executed head and unexecuted tail of a multi-step proposal as a projection", async () => {
  const provider = new QueueProvider([
    response("multi-step", {
      kind: "act",
      steps: [
        { id: "first", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } },
        { id: "tail", action: "click", arguments: {}, effect: "read", target: { reference: "control:2" } },
        { id: "tail-again", action: "click", arguments: {}, effect: "read", target: { reference: "control:3" } },
      ],
    }),
    response("after-head", { kind: "clarify", question: "继续当前步骤吗？" }),
  ]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs-multi-step", summary: "Page · https://example.test", complete: true, fields: { "page:text": { value: "当前页面" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-multi-step-memory", revision: 1, controlGeneration: 1, userRequest: "先看第一项再看第二项", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  // HostRuntime records the real single-step receipt after Review/Execution;
  // the second model turn must still know that the tail was not dispatched.
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { receipts: [{ operationId: operationIdForStep(task.taskId, task.revision, task.controlGeneration, "first", "click", "read", { reference: "control:1" }) }] } } });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { receipts: [{ operationId: operationIdForStep(task.taskId, task.revision, task.controlGeneration, "tail", "click", "read", { reference: "control:2" }) }] } } });
  await port.next({ task, signal: new AbortController().signal });
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { progress?: { executed?: readonly { label?: string }[]; notDone?: readonly { label?: string }[]; next?: string } } };
  assert.equal(envelope.memory?.progress?.executed?.filter((item) => item.label === "click (read)").length, 2);
  assert.equal(envelope.memory?.progress?.notDone?.filter((item) => item.label === "click (read)").length, 1);
  assert.equal(envelope.memory?.progress?.next, "continue");
  assert.equal(JSON.stringify(envelope.memory?.progress).includes("control:1"), false);
  assert.equal(JSON.stringify(envelope.memory?.progress).includes("control:2"), false);
  const assistantCalls = provider.requests[1]?.input.filter((item) => item.role === "assistant").flatMap((item) => item.calls ?? []);
  assert.equal(assistantCalls?.filter((call) => call.id === "call-multi-step").length, 1);
});

test("Host agent exposes an unverified commit outcome without turning scope into intent", async () => {
  const commitCapabilities = {
    ...capabilities,
    actions: [{ ...capabilities.actions[0], effects: ["read", "commit"] as const }],
  };
  const provider = new QueueProvider([
    response("commit-step", { kind: "act", steps: [{ id: "send", action: "click", arguments: {}, effect: "commit", target: { reference: "control:send" } }] }),
    response("after-commit", { kind: "clarify", question: "结果还需要核对哪一项？" }),
    response("after-async-verifier", { kind: "clarify", question: "继续当前要求吗？" }),
  ]);
  const browser = {
    capabilities: () => commitCapabilities,
    async observeForAgent() { return { id: "obs-commit-progress", summary: "Compose · https://example.test", complete: true, fields: { "page:text": { value: "send" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-unverified-progress", revision: 2, controlGeneration: 2, scope: { maxEffect: "commit", allowCommit: true }, userRequest: "提交已准备好的内容", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "act", execution: { status: "executed" }, verification: { status: "unconfirmed" } });
  await port.next({ task, signal: new AbortController().signal });
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { progress?: { unverified?: readonly { effect?: string }[]; next?: string } } };
  assert.equal(envelope.memory?.progress?.unverified?.[0]?.effect, "commit");
  assert.equal(envelope.memory?.progress?.next, "verify");
  assert.equal(JSON.stringify(envelope).includes("allowCommit"), false);
  assert.equal(JSON.stringify(envelope).includes("approval"), false);
  // A later Host turn without a fresh receipt must not resurrect the old
  // unverified hint after an asynchronous verifier has had a chance to update
  // the durable operation ledger.
  await port.next({ task, signal: new AbortController().signal });
  const laterContent = provider.requests[2]?.input.at(-1)?.content?.[0];
  const laterEnvelope = JSON.parse(laterContent?.type === "text" ? laterContent.text : "") as { memory?: { progress?: { unverified?: readonly unknown[]; next?: string } } };
  assert.equal(laterEnvelope.memory?.progress?.unverified, undefined);
  assert.notEqual(laterEnvelope.memory?.progress?.next, "verify");
  assert.equal(JSON.stringify(provider.requests[2]).includes("unconfirmed"), false);
});

test("Host agent clears a verified operation from the retry hint before a revision", async () => {
  const commitCapabilities = {
    ...capabilities,
    actions: [{ ...capabilities.actions[0], effects: ["read", "commit"] as const }],
  };
  const provider = new QueueProvider([
    response("verified-transition", { kind: "act", steps: [{ id: "send", action: "click", arguments: {}, effect: "commit", target: { reference: "control:send" } }] }),
    response("revised-follow-up", { kind: "clarify", question: "需要查看哪个当前页面？" }),
  ]);
  const browser = {
    capabilities: () => commitCapabilities,
    async observeForAgent() { return { id: "obs-verified-transition", summary: "Compose · https://example.test", complete: true, fields: { "page:text": { value: "send" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-verified-transition", revision: 1, controlGeneration: 1, userRequest: "提交内容", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  const operationId = operationIdForStep(task.taskId, task.revision, task.controlGeneration, "send", "click", "commit", { reference: "control:send" });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { receipts: [{ operationId }] } }, verification: { status: "unconfirmed" } });
  // A verifier callback may arrive without another model turn. It updates the
  // same pending tool call and must resolve, rather than append, the operation.
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { receipts: [{ operationId }] } }, verification: { status: "confirmed" } });
  port.cancel(task.taskId);
  const revisedTask = { ...task, revision: 2, controlGeneration: 2, userRequest: "刚才的结果保留，继续查当前页面" };
  await port.next({ task: revisedTask, signal: new AbortController().signal });
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { progress?: { revision?: number; executed?: readonly unknown[]; unverified?: readonly unknown[]; next?: string } } };
  assert.equal(envelope.memory?.progress?.revision, 2);
  assert.equal((envelope.memory?.progress?.executed?.length ?? 0) >= 1, true);
  assert.equal(envelope.memory?.progress?.unverified, undefined);
  assert.notEqual(envelope.memory?.progress?.next, "verify");
});

test("Host agent consumes only an explicit public continuation on a new task id", async () => {
  const provider = new QueueProvider([response("new-task-follow-up", { kind: "clarify", question: "哪一项？" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs-new-task", summary: "Calendar · https://example.test/calendar", complete: true, fields: { "page:text": { value: "A\nB" } } }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = {
    taskId: "task-new-id-follow-up",
    revision: 0,
    controlGeneration: 0,
    userRequest: "刚才第二个，其他不变",
    facts: [],
    continuation: {
      originalRequest: "列出最近两个会议",
      latestAnswer: { status: "success" as const, summary: "第一项是 A，第二项是 B。", revision: 0, sourceKind: "body" as const, sourceUrl: "https://example.test/calendar?private=1" },
      latestProgress: "上一轮列表已读取，当前任务没有继承旧授权。",
    },
  };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "clarify");
  const content = provider.requests[0]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { originalRequest?: string; latestAnswer?: { summary?: string; sourceUrl?: string }; latestProgress?: string } };
  assert.equal(envelope.memory?.originalRequest, "列出最近两个会议");
  assert.equal(envelope.memory?.latestAnswer?.summary, "第一项是 A，第二项是 B。");
  assert.equal(envelope.memory?.latestAnswer?.sourceUrl, "https://example.test/calendar");
  assert.equal(envelope.memory?.latestProgress, "上一轮列表已读取，当前任务没有继承旧授权。");
});

test("Host agent uses an authorized screenshot as the source basis without fabricating a quote", async () => {
  const provider = new QueueProvider([response("screen-answer", { kind: "finish", status: "success", summary: "画面显示一个入口。" })]);
  const screenshotCapabilities = { ...capabilities, observe: { ...capabilities.observe, supportsScreenshot: true } };
  const browser = {
    capabilities: () => screenshotCapabilities,
    async observeForAgent() {
      return { id: "obs-screen", summary: "Authorized page · https://example.test", complete: true, fields: {}, image: { mediaType: "image/png", dataBase64: "cGl4ZWw=" } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-screen-source", revision: 1, controlGeneration: 1, userRequest: "看一下页面", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  const evidence = (result.proposal.result as { evidence?: { sourceBasis?: string; sourceKinds?: readonly string[]; sourceExcerpts?: readonly string[]; relevant?: boolean; independentVerification?: boolean } }).evidence;
  assert.equal(evidence?.sourceBasis, "authorized-screen");
  assert.deepEqual(evidence?.sourceKinds, ["authorized-screen"]);
  assert.deepEqual(evidence?.sourceExcerpts, []);
  assert.equal(evidence?.relevant, true);
  assert.equal(evidence?.independentVerification, false);
});

test("Host agent reports a concrete gap when no body, controls, or authorized screen is available", async () => {
  const provider = new QueueProvider([response("no-source", { kind: "finish", status: "success", summary: "页面有开放时间。" })]);
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() { return { id: "obs-empty", summary: "Blank page · https://example.test", complete: true, fields: {} }; },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-no-source", revision: 1, controlGeneration: 1, userRequest: "查开放时间", facts: [] };
  const result = await port.next({ task, signal: new AbortController().signal });
  assert.equal(result.proposal.kind, "finish");
  if (result.proposal.kind !== "finish") return;
  assert.equal((result.proposal.result as { status?: string }).status, "partial");
  assert.match(String((result.proposal.result as { summary?: string }).summary), /没有足够/u);
});

test("Host trace serializes feedback and omits raw screenshots", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-trace-"));
  const tracePath = join(directory, "agent-trace.jsonl");
  try {
    const provider = new QueueProvider([response("trace", { kind: "act", steps: [{ id: "read", action: "click", arguments: {}, effect: "read", target: { reference: "control:read" } }] })]);
    const browser = {
      capabilities: () => capabilities,
      async observeForAgent() { return { id: "obs-trace", summary: "screen", complete: true, fields: {}, image: { mediaType: "image/png", dataBase64: "x".repeat(800_000) } }; },
    };
    const port = createHostAgentPort({ provider, browser, config: { agentTraceFile: tracePath } });
    const task = { taskId: "task-trace-redaction", revision: 0, controlGeneration: 0, userRequest: "read", facts: [] };
    await port.next({ task, signal: new AbortController().signal });
    port.record(task.taskId, { kind: "act", execution: { status: "executed", observation: { image: { dataBase64: "x".repeat(800_000) } }, receipt: { status: "performed" } } });
    await port.close();
    const trace = readFileSync(tracePath, "utf8");
    const lines = trace.split(/\r?\n/u).filter(Boolean);
    assert.equal(lines.length, 3);
    for (const line of lines) assert.doesNotThrow(() => JSON.parse(line));
    assert.equal(trace.includes("dataBase64"), false);
    assert.equal(trace.length < 20_000, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Host tells the model when a fresh observation is actually unchanged without stopping the loop", async () => {
  const act = { kind: "act" as const, steps: [{ id: "click", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:1" } }] };
  const provider = new QueueProvider([response("same-one", act), response("same-two", act)]);
  let observationCount = 0;
  const browser = {
    capabilities: () => ({ ...capabilities, observe: { ...capabilities.observe, supportsScreenshot: true } }),
    async observeForAgent() {
      observationCount += 1;
      return { id: `same-observation-id-${observationCount}`, summary: "authorized desktop", complete: true, fields: { "backend.id": { value: "cua" }, "backend.environmentId": { value: "env" }, "backend.epoch": { value: 1 }, desktop: { width: 100, height: 80 } }, image: { mediaType: "image/png", dataBase64: "same-frame" } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-unchanged-observation", revision: 0, controlGeneration: 0, userRequest: "继续查当前页面", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { status: "performed" } } });
  const second = await port.next({ task, signal: new AbortController().signal });
  assert.equal(second.proposal.kind, "act");
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { latestProgress?: string } };
  assert.match(envelope.memory?.latestProgress ?? "", /当前观察与上一轮没有可见变化/u);
});

test("Host does not mark a changed CUA image as unchanged", async () => {
  const act = { kind: "act" as const, steps: [{ id: "click", action: "click", arguments: {}, effect: "read" as const, target: { reference: "control:1" } }] };
  const provider = new QueueProvider([response("changed-one", act), response("changed-two", act)]);
  let observationCount = 0;
  const browser = {
    capabilities: () => ({ ...capabilities, observe: { ...capabilities.observe, supportsScreenshot: true } }),
    async observeForAgent() {
      observationCount += 1;
      return { id: `changed-observation-id-${observationCount}`, summary: "authorized desktop", complete: true, fields: { "backend.id": { value: "cua" }, "backend.environmentId": { value: "env" }, "backend.epoch": { value: 1 }, desktop: { width: 100, height: 80 } }, image: { mediaType: "image/png", dataBase64: observationCount === 1 ? "frame-one" : "frame-two" } };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task = { taskId: "task-changed-observation", revision: 0, controlGeneration: 0, userRequest: "继续查当前页面", facts: [] };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { status: "performed" } } });
  await port.next({ task, signal: new AbortController().signal });
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { memory?: { latestProgress?: string } };
  assert.equal(envelope.memory?.latestProgress?.includes("当前观察与上一轮没有可见变化") ?? false, false);
});

test("Host carries bounded public facts and remaining goals into the first post-switch model request", async () => {
  const handoffCapabilities: GuiBackendCapabilities = {
    observe: { scopes: ["focused", "workspace"], supportsText: true, supportsStructured: true, supportsScreenshot: true },
    actions: [
      { name: "switch_app", description: "route", inputSchema: { type: "object", additionalProperties: false, properties: { backend: { type: "string" }, app: { type: "string" } } }, effects: ["read"], target: "none" },
      { name: "scroll", description: "scroll", inputSchema: { type: "object", additionalProperties: false, properties: { direction: { type: "string" } } }, effects: ["read"], target: "coordinates" },
    ],
  };
  const provider = new QueueProvider([
    response("route-to-cua", { kind: "act", goals: ["查开放时间", "写入新记事本文档"], remaining: ["写入新记事本文档"], steps: [{ id: "route", action: "switch_app", arguments: { backend: "cua", app: "document" }, effect: "read", target: {} }] }),
    response("use-current-cua-frame", { kind: "act", steps: [{ id: "scroll", action: "scroll", arguments: { direction: "down" }, effect: "read", target: { coordinates: [10, 10] } }] }),
  ]);
  let observationCount = 0;
  const browserFacade = new HostBrowserFacade({} as unknown as ExecutionPort, { approvedOrigins: ["https://example.test"] });
  const browser = {
    capabilities: () => handoffCapabilities,
    handoffObservation: (observation: Parameters<HostBrowserFacade["handoffObservation"]>[0]) => browserFacade.handoffObservation(observation),
    async observeForAgent() {
      observationCount += 1;
      if (observationCount === 1) return {
        id: "edge-observation-old",
        summary: "开放时间 · https://example.test/library",
        complete: true,
        fields: { "backend.id": { value: "edge" }, "backend.environmentId": { value: "edge-env" }, "page:text": { value: "周六、周日 09:00—16:00 开放。" }, "control:1": { reference: "expired-edge-control", role: "link", name: "旧入口" } },
      };
      return {
        id: "cua-observation-current",
        summary: "CUA authorized desktop observation",
        complete: true,
        fields: { "backend.id": { value: "cua" }, "backend.environmentId": { value: "cua-env" }, desktop: { width: 100, height: 80 } },
        image: { mediaType: "image/png", dataBase64: "current-frame" },
      };
    },
  };
  const port = createHostAgentPort({ provider, browser });
  const task: { taskId: string; revision: number; controlGeneration: number; userRequest: string; facts: readonly { key: string; source: string; value: unknown }[] } = {
    taskId: "task-cross-backend-handoff",
    revision: 0,
    controlGeneration: 0,
    userRequest: "查上海图书馆周末开放时间并写入新记事本文档，保留草稿不外发",
    facts: [],
  };
  await port.next({ task, signal: new AbortController().signal });
  port.record(task.taskId, { kind: "act", execution: { status: "executed", receipt: { status: "performed" } } });
  const second = await port.next({ task, signal: new AbortController().signal });
  assert.equal(second.proposal.kind, "act");
  const content = provider.requests[1]?.input.at(-1)?.content?.[0];
  const envelope = JSON.parse(content?.type === "text" ? content.text : "") as { userRequest?: string; facts?: unknown; observations?: readonly { fields?: Record<string, unknown> }[] };
  const serialized = JSON.stringify(envelope);
  assert.equal(envelope.userRequest, task.userRequest);
  assert.equal(serialized.includes("周六、周日 09:00—16:00"), true);
  assert.equal(serialized.includes("写入新记事本文档"), true);
  assert.equal(serialized.includes("expired-edge-control"), false);
  assert.equal(serialized.includes("private@example.test"), false);
  assert.equal(serialized.includes("edge-observation-old"), false);
  assert.equal(serialized.includes("approved-public-body"), true);
  assert.equal(serialized.includes("sourceUrl"), true);
  assert.equal(JSON.stringify(envelope.observations?.[0]?.fields).includes("cua"), true);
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

function operationIdForStep(taskId: string, revision: number, generation: number, id: string, action: string, effect: string, target: Record<string, unknown>): string {
  const argumentsValue = {};
  const sourceId = `${taskId}:${id}:${stableDigest({ action, effect, target, arguments: argumentsValue }).slice(0, 24)}`;
  return `${taskId}:${revision}:${generation}:${stableDigest({ sourceId, action, effect, target, arguments: argumentsValue }).slice(0, 24)}`;
}

function response(id: string, decision: ProviderResponse["decision"]): ProviderResponse {
  return {
    responseId: id,
    decision,
    toolCall: { id: `call-${id}`, name: "act", arguments: { steps: [] } },
    rawResponse: { id },
  };
}
