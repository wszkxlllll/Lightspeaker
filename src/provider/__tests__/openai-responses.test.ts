import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGuiToolDefinitions, validateActProposal } from "../../agent/tool-schema.js";
import { ProviderError, type GuiBackendCapabilities } from "../contracts.js";
import { OpenAiResponsesProvider, normalizeResponsesEndpoint } from "../openai-responses.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["focused", "page"], supportsText: true, supportsStructured: true, supportsScreenshot: true },
  actions: [{ name: "readText", description: "Read visible text", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
};

class FakeHttp {
  public readonly bodies: Record<string, unknown>[] = [];
  public constructor(private readonly payload: unknown) {}
  public async post(_url: string, body: Record<string, unknown>): Promise<unknown> {
    this.bodies.push(body);
    return this.payload;
  }
}

class FakeStreamHttp extends FakeHttp {
  public readonly streamBodies: Record<string, unknown>[] = [];
  public constructor(payload: unknown, private readonly chunks: readonly Uint8Array[]) { super(payload); }
  public async postStream(_url: string, body: Record<string, unknown>): Promise<AsyncIterable<Uint8Array>> {
    this.streamBodies.push(body);
    const chunks = this.chunks;
    return (async function* () { for (const chunk of chunks) yield chunk; })();
  }
}

class NetworkFailingStreamHttp extends FakeHttp {
  public readonly streamBodies: Record<string, unknown>[] = [];
  public async postStream(_url: string, body: Record<string, unknown>): Promise<AsyncIterable<Uint8Array>> {
    this.streamBodies.push(body);
    throw new ProviderError("synthetic stream network failure", "OPENAI_STREAM_NETWORK_ERROR", true);
  }
}

function sse(events: readonly { event: string; data: Record<string, unknown> }[], splitAt = 17): readonly Uint8Array[] {
  const text = events.map((entry) => `event: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += splitAt) chunks.push(bytes.slice(offset, Math.min(bytes.length, offset + splitAt)));
  return chunks;
}

function request() {
  return {
    requestId: "request-1",
    instructions: "synthetic GUI contract",
    input: [{ role: "user" as const, content: [{ type: "text" as const, text: "read the page" }] }],
    tools: buildGuiToolDefinitions(capabilities),
  };
}

test("normalizes Responses endpoint without accepting credentials or query strings", () => {
  assert.equal(normalizeResponsesEndpoint(), "https://api.openai.com/v1/responses");
  assert.equal(normalizeResponsesEndpoint("https://gateway.test/v1/responses/"), "https://gateway.test/v1/responses");
  assert.throws(() => normalizeResponsesEndpoint("https://u:p@gateway.test/v1"), /without credentials/u);
  assert.throws(() => normalizeResponsesEndpoint("https://gateway.test/v1?token=secret"), /without credentials/u);
});
test("uses non-streaming Terra Responses with only observe and act tools", async () => {
  const http = new FakeHttp({
    id: "resp-1",
    status: "completed",
    output: [{ type: "function_call", status: "completed", call_id: "call-1", name: "observe", arguments: JSON.stringify({ scope: "page" }) }],
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  });
  const provider = new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http });
  const result = await provider.decide(request(), { signal: new AbortController().signal });
  assert.equal(provider.id, "gpt-6.1-terra");
  assert.deepEqual(result.decision, { kind: "observe", request: { scope: "page" } });
  const body = http.bodies[0]!;
  assert.equal(body.store, false);
  assert.equal(body.stream, false);
  assert.equal(body.model, "gpt-6.1-terra");
  assert.equal(body.tool_choice, "auto");
  assert.equal(body.parallel_tool_calls, false);
  const format = (body.text as { format: { type: string; name: string; strict: boolean; schema: { required: string[] } } }).format;
  assert.equal(format.type, "json_schema");
  assert.equal(format.name, "lightspeaker_control_decision");
  assert.equal(format.strict, true);
  assert.deepEqual(format.schema.required, ["kind", "question", "status", "summary", "delivery", "remaining"]);
  assert.deepEqual((body.tools as Array<{ name: string }>).map((tool) => tool.name), ["observe", "act"]);
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
  assert.equal(result.rawResponse !== undefined, true);
});

test("provider preserves a real observe query offset instead of dropping it during parsing", async () => {
  const http = new FakeHttp({
    id: "resp-offset",
    status: "completed",
    output: [{ type: "function_call", status: "completed", call_id: "call-offset", name: "observe", arguments: JSON.stringify({ query: "results", scope: "page", offset: 160 }) }],
  });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http }).decide(request(), { signal: new AbortController().signal });
  assert.deepEqual(result.decision, { kind: "observe", request: { query: "results", scope: "page", offset: 160 } });
});

test("Responses parser preserves one legal dual target and Agent validation consumes both endpoints", async () => {
  const dragCapabilities: GuiBackendCapabilities = {
    ...capabilities,
    actions: [{ name: "drag", description: "Drag between two observed endpoints", inputSchema: { type: "object" }, effects: ["draft"], target: "dual" }],
  };
  const http = new FakeHttp({
    id: "resp-drag",
    status: "completed",
    output: [{ type: "function_call", status: "completed", call_id: "call-drag", name: "act", arguments: JSON.stringify({
      steps: [{ id: "drag-1", action: "drag", arguments: {}, effect: "draft", target: { from: { reference: "control:1" }, to: { coordinates: [20, 30] } } }],
    }) }],
  });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http }).decide({ ...request(), tools: buildGuiToolDefinitions(dragCapabilities) }, { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "act");
  if (result.decision.kind !== "act") return;
  assert.deepEqual(result.decision.steps[0]?.target, { from: { reference: "control:1" }, to: { coordinates: [20, 30] } });
  assert.deepEqual(validateActProposal(result.decision, dragCapabilities), { ok: true });
});

test("parses a complete Terra Responses stream only after ordered arguments and completed", async () => {
  const argumentsText = JSON.stringify({ steps: [{ id: "read", action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" } }] });
  const http = new FakeStreamHttp(undefined, sse([
    { event: "response.created", data: { sequence_number: 0, response: { id: "resp-stream", status: "in_progress" } } },
    { event: "response.output_item.added", data: { sequence_number: 1, item: { id: "item-stream", type: "function_call", call_id: "call-stream", name: "act" } } },
    { event: "response.function_call_arguments.delta", data: { sequence_number: 2, item_id: "item-stream", delta: argumentsText.slice(0, 13) } },
    { event: "response.function_call_arguments.done", data: { sequence_number: 3, item_id: "item-stream", arguments: argumentsText } },
    { event: "response.completed", data: { sequence_number: 4, response: { id: "resp-stream", status: "completed", output: [{ id: "item-stream", type: "function_call", call_id: "call-stream", name: "act" }], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } } },
  ], 3));
  const provider = new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true });
  const result = await provider.decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "act");
  if (result.decision.kind === "act") assert.equal(result.decision.steps[0]?.target.reference, "field-1");
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
  assert.equal(result.telemetry?.transport, "stream");
  assert.equal(typeof result.telemetry?.firstCandidateMs, "number");
  assert.equal(typeof result.telemetry?.finalDecisionMs, "number");
  assert.equal(result.telemetry?.readOnlyPreparation, "not_requested");
  assert.equal(http.streamBodies[0]?.stream, true);
});

test("runs only read-effect candidate preparation before completion and reports separate timings", async () => {
  const argumentsText = JSON.stringify({ steps: [{ id: "read", action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" } }] });
  const http = new FakeStreamHttp(undefined, sse([
    { event: "response.output_item.added", data: { sequence_number: 0, item: { id: "item-prep", type: "function_call", call_id: "call-prep", name: "act", arguments: "" } } },
    { event: "response.function_call_arguments.done", data: { sequence_number: 1, item_id: "item-prep", arguments: argumentsText } },
    { event: "response.completed", data: { sequence_number: 2, response: { id: "resp-prep", status: "completed", output: [{ id: "item-prep", type: "function_call", call_id: "call-prep", name: "act" }] } } },
  ]));
  const prepared: Array<{ callId: string; baseline?: unknown }> = [];
  const result = await new OpenAiResponsesProvider({
    apiKey: "fixture-key",
    httpClient: http,
    streaming: true,
    readOnlyPreparation: {
      baseline: { observationId: "baseline-1" },
      async prepareRead(input) {
        prepared.push({ callId: input.callId, baseline: input.baseline });
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { ready: true };
      },
    },
  }).decide(request(), { signal: new AbortController().signal });
  assert.deepEqual(prepared, [{ callId: "call-prep", baseline: { observationId: "baseline-1" } }]);
  assert.deepEqual(result.preparedRead, { ready: true });
  assert.equal(typeof result.telemetry?.firstCandidateMs, "number");
  assert.equal(typeof result.telemetry?.finalDecisionMs, "number");
  assert.equal(result.telemetry?.readOnlyPreparation, "used");
  assert.equal(typeof result.telemetry?.readOnlyPreparationMs, "number");
  assert.equal((result.telemetry?.firstCandidateMs ?? -1) < (result.telemetry?.finalDecisionMs ?? -2), true);
});

test("discards a truncated stream and falls back to one complete non-streaming response", async () => {
  const http = new FakeStreamHttp({ id: "resp-fallback", status: "completed", output: [{ type: "function_call", call_id: "call-fallback", name: "observe", arguments: "{}" }] }, sse([
    { event: "response.created", data: { sequence_number: 0, response: { id: "resp-truncated", status: "in_progress" } } },
  ]));
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "observe");
  assert.equal(http.streamBodies[0]?.stream, true);
  assert.equal(http.bodies[0]?.stream, false);
  assert.equal(result.telemetry?.transport, "stream-fallback");
});

test("falls back to complete non-streaming Responses after a stream network failure", async () => {
  const http = new NetworkFailingStreamHttp({ id: "resp-network-fallback", status: "completed", output: [{ type: "function_call", call_id: "call-network-fallback", name: "observe", arguments: "{}" }] });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "observe");
  assert.equal(http.streamBodies[0]?.stream, true);
  assert.equal(http.bodies[0]?.stream, false);
  assert.equal(result.telemetry?.transport, "stream-fallback");
});

test("discards a prepared read when the stream truncates before response.completed", async () => {
  const argumentsText = JSON.stringify({ steps: [{ id: "read", action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" } }] });
  const http = new FakeStreamHttp({ id: "resp-safe-fallback", status: "completed", output: [{ type: "function_call", call_id: "call-safe-fallback", name: "observe", arguments: "{}" }] }, sse([
    { event: "response.output_item.added", data: { sequence_number: 0, item: { id: "item-safe", type: "function_call", call_id: "call-safe", name: "act", arguments: "" } } },
    { event: "response.function_call_arguments.done", data: { sequence_number: 1, item_id: "item-safe", arguments: argumentsText } },
  ]));
  let prepareCount = 0;
  const result = await new OpenAiResponsesProvider({
    apiKey: "fixture-key",
    httpClient: http,
    streaming: true,
    readOnlyPreparation: { async prepareRead() { prepareCount += 1; return { shouldNotEscape: true }; } },
  }).decide(request(), { signal: new AbortController().signal });
  assert.equal(prepareCount, 1);
  assert.equal(result.preparedRead, undefined);
  assert.equal(result.telemetry?.transport, "stream-fallback");
});

test("rejects an out-of-order streaming sequence without dispatching a decision", async () => {
  const http = new FakeStreamHttp(undefined, sse([
    { event: "response.created", data: { sequence_number: 0, response: { id: "resp-order", status: "in_progress" } } },
    { event: "response.completed", data: { sequence_number: 2, response: { id: "resp-order", status: "completed", output: [] } } },
  ]));
  await assert.rejects(
    () => new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true }).decide(request(), { signal: new AbortController().signal }),
    (error: unknown) => error instanceof Error && error.message.includes("sequence"),
  );
  assert.equal(http.bodies.length, 0);
});

test("parses one multi-step act proposal and retains complete Responses output", async () => {
  const output = [{
    type: "function_call",
    status: "completed",
    call_id: "call-act",
    name: "act",
    arguments: JSON.stringify({
      steps: [
        { id: "read-1", action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" }, expected: [{ description: "text remains visible" }] },
        { id: "read-2", action: "readText", arguments: {}, effect: "read", target: { reference: "field-2" } },
      ],
    }),
  }];
  const http = new FakeHttp({ id: "resp-act", status: "completed", output });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "act");
  if (result.decision.kind === "act") {
    assert.equal(result.decision.steps.length, 2);
    assert.deepEqual(result.decision.steps[0]?.expected, [{ description: "text remains visible" }]);
  }
  assert.deepEqual(result.continuation, output);
  assert.equal(result.toolCall?.name, "act");
});

test("accepts only structured clarify/finish text and rejects a third GUI tool", async () => {
  const clarifyHttp = new FakeHttp({ id: "resp-q", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ kind: "clarify", question: "Which record?" }) }] }] });
  const clarify = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: clarifyHttp }).decide(request(), { signal: new AbortController().signal });
  assert.deepEqual(clarify.decision, { kind: "clarify", question: "Which record?" });

  const badHttp = new FakeHttp({ id: "resp-bad", status: "completed", output: [{ type: "function_call", call_id: "bad", name: "submit", arguments: "{}" }] });
  await assert.rejects(
    () => new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: badHttp }).decide(request(), { signal: new AbortController().signal }),
    (error: unknown) => error instanceof Error && error.message.includes("not offered"),
  );
});

test("aborted caller signal is checked before any provider request", async () => {
  const http = new FakeHttp({ status: "completed", output: [] });
  const controller = new AbortController();
  controller.abort(new Error("pause"));
  await assert.rejects(() => new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http }).decide(request(), { signal: controller.signal }), /pause/u);
  assert.equal(http.bodies.length, 0);
});

test("optional usage sink records model accounting without prompt or image data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lightspeaker-provider-usage-"));
  const usageFile = join(directory, "usage.jsonl");
  try {
    const http = new FakeHttp({
      id: "resp-usage",
      status: "completed",
      output: [{ type: "function_call", status: "completed", call_id: "call-usage", name: "observe", arguments: "{}" }],
      usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
    });
    const provider = new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, usageFile });
    await provider.decide(request(), { signal: new AbortController().signal });
    const entry = JSON.parse(await readFile(usageFile, "utf8")) as Record<string, unknown>;
    assert.equal(entry.model, "gpt-6.1-terra");
    assert.deepEqual(entry.usage, { inputTokens: 12, outputTokens: 3, totalTokens: 15 });
    assert.equal("input" in entry, false);
    assert.equal("rawResponse" in entry, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

