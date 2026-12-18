import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentLoop, type AgentTaskInput, type ProposalExecutionResult } from "../index.js";
import type {
  ActProposal,
  GuiProposal,
  GuiBackendCapabilities,
  JsonObject,
  ModelProvider,
  ProviderRequest,
  ProviderResponse,
} from "../../provider/index.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["focused", "page"], supportsText: true, supportsStructured: true, supportsScreenshot: true },
  actions: [
    { name: "readText", description: "Read visible text", inputSchema: { type: "object" }, effects: ["read"], target: "reference" },
    { name: "click", description: "Activate a visible control", inputSchema: { type: "object" }, effects: ["read", "draft", "commit"], target: "reference" },
  ],
};

function input(overrides: Partial<AgentTaskInput> = {}): AgentTaskInput {
  return {
    taskId: "task-1",
    revision: 1,
    controlGeneration: 1,
    userRequest: "inspect the page",
    facts: [],
    observations: [],
    capabilities,
    ...overrides,
  };
}

function call(id: string, decision: ProviderResponse["decision"]): ProviderResponse {
  const toolCall = decision.kind === "observe"
    ? { id, name: "observe" as const, arguments: decision.request as unknown as JsonObject }
    : decision.kind === "act"
      ? { id, name: "act" as const, arguments: { steps: decision.steps } as unknown as JsonObject }
      : undefined;
  return { responseId: `response-${id}`, decision, ...(toolCall ? { toolCall } : {}), rawResponse: { id } };
}

function actProposal(id = "act-1"): ActProposal {
  return {
    kind: "act",
    steps: [
      { id: `${id}-1`, action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" } },
      { id: `${id}-2`, action: "click", arguments: {}, effect: "draft", target: { reference: "control-1" }, expected: [{ description: "draft remains visible" }] },
    ],
  };
}

class QueueProvider implements ModelProvider {
  public readonly id = "fixture-provider";
  public readonly requests: ProviderRequest[] = [];
  public pendingResolve: ((value: ProviderResponse) => void) | undefined;
  public constructor(private readonly queue: Array<ProviderResponse | Error | "pending">) {}
  public decide(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (next === "pending") return new Promise<ProviderResponse>((resolve) => { this.pendingResolve = resolve; });
    if (next instanceof Error) return Promise.reject(next);
    if (!next) return Promise.reject(new Error("fixture provider queue exhausted"));
    return Promise.resolve(next);
  }
}

class RecordingExecutor {
  public readonly proposals: GuiProposal[] = [];
  public constructor(private readonly result: ProposalExecutionResult = { output: { ok: true }, progressed: true }) {}
  public async execute(proposal: GuiProposal): Promise<ProposalExecutionResult> {
    this.proposals.push(proposal);
    return this.result;
  }
}

test("runs observe and one multi-step act before returning a non-authoritative report", async () => {
  const observe = { kind: "observe" as const, request: { scope: "page" as const, query: "title" } };
  const act = actProposal();
  const provider = new QueueProvider([
    call("observe-1", observe),
    call("act-1", act),
    { responseId: "response-finish", decision: { kind: "finish", status: "success", summary: "The page was read." }, rawResponse: { status: "completed" } },
  ]);
  const executor = new RecordingExecutor({ output: { ok: true, evidence: "fixture" }, progressed: true });
  const events: string[] = [];
  const loop = new AgentLoop({ provider, executor, onEvent: (event) => events.push(event.type) });
  const result = await loop.run(input());
  assert.equal(result.status, "reported");
  assert.equal(result.report?.status, "success");
  assert.equal(executor.proposals.length, 2);
  assert.equal(executor.proposals[1]?.kind, "act");
  assert.equal(executor.proposals[1]?.kind === "act" ? executor.proposals[1].steps.length : 0, 2);
  assert.deepEqual(events.filter((event) => event === "proposal.executed"), ["proposal.executed", "proposal.executed"]);
  assert.equal(provider.requests.length, 3);
  assert.match(provider.requests[0]?.instructions ?? "", /field named text/u);
  assert.match(provider.requests[0]?.instructions ?? "", /Never repeat an identical observe request/u);
});
test("pause invalidates a late model response without calling the executor", async () => {
  const provider = new QueueProvider(["pending"]);
  const executor = new RecordingExecutor();
  const events: string[] = [];
  const loop = new AgentLoop({ provider, executor, onEvent: (event) => events.push(event.type) });
  const running = loop.run(input());
  await Promise.resolve();
  assert.equal(loop.pause("user said wait"), true);
  provider.pendingResolve?.(call("late", { kind: "observe", request: { scope: "page" } }));
  const result = await running;
  assert.equal(result.status, "paused");
  assert.equal(executor.proposals.length, 0);
  assert.equal(events.includes("stale.response"), true);
});

test("stops on an identical no-progress proposal instead of guessing completion", async () => {
  const act = actProposal("repeat");
  const provider = new QueueProvider([call("a1", act), call("a2", act)]);
  const executor = new RecordingExecutor({ output: { ok: false, reason: "no change" }, progressed: false, progressKey: "same-page" });
  const loop = new AgentLoop({ provider, executor });
  const result = await loop.run(input());
  assert.equal(result.status, "blocked");
  assert.ok(/no new evidence/u.test(result.reason ?? ""));
  assert.equal(executor.proposals.length, 2);
});

test("rejects an effect unavailable from the backend without dispatching it", async () => {
  const unsafe: ActProposal = {
    kind: "act",
    steps: [{ id: "unsafe", action: "readText", arguments: {}, effect: "commit", target: { reference: "field-1" } }],
  };
  const provider = new QueueProvider([
    call("unsafe", unsafe),
    { responseId: "finish", decision: { kind: "finish", status: "blocked", summary: "The requested effect is not available." }, rawResponse: {} },
  ]);
  const executor = new RecordingExecutor();
  const loop = new AgentLoop({ provider, executor });
  const result = await loop.run(input());
  assert.equal(result.status, "reported");
  assert.equal(executor.proposals.length, 0);
});

test("returns a real model error without fabricating a finish", async () => {
  const provider = new QueueProvider([new Error("network unavailable")]);
  const loop = new AgentLoop({ provider, executor: new RecordingExecutor() });
  const result = await loop.run(input());
  assert.equal(result.status, "failed");
  assert.ok(/network unavailable/u.test(result.reason ?? ""));
});

