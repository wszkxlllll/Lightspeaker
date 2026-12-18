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
    evidence: { source: "browser-observation", taskId: "task-finish-evidence", revision: 1, generation: 1, observationId: "obs-live", sourceUrl: "https://example.test", summary: "official page · https://example.test", complete: true, fieldCount: 2, sourceExcerpts: ["hours"], relatedFields: [], relevant: true },
  });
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
