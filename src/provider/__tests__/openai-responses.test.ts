import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGuiToolDefinitions, validateActProposal } from "../../agent/tool-schema.js";
import { ProviderError, type GuiBackendCapabilities } from "../contracts.js";
import { FetchResponsesHttpClient, OpenAiResponsesProvider, normalizeResponsesEndpoint } from "../openai-responses.js";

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

class FailingFallbackHttp extends FakeStreamHttp {
  public fallbackCalls = 0;
  public async post(_url: string, _body: Record<string, unknown>): Promise<unknown> {
    this.fallbackCalls += 1;
    throw new ProviderError("synthetic fallback timeout", "OPENAI_REQUEST_TIMEOUT", true, undefined, undefined, "model_timeout", { phase: "first_response", elapsedMs: 12 });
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

function abortAwareNever(): typeof fetch {
  return (async (_input, init) => {
    const signal = init?.signal;
    return await new Promise<Response>((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
    });
  }) as typeof fetch;
}

test("transport reports a first-response timeout separately from the total budget", async () => {
  const startedAt = Date.now();
  const client = new FetchResponsesHttpClient({ firstResponseTimeoutMs: 15, totalTimeoutMs: 100, fetchImpl: abortAwareNever() });
  await assert.rejects(
    () => client.post("https://gateway.test/v1/responses", { model: "fixture" }, {}, new AbortController().signal),
    (error: unknown) => error instanceof ProviderError
      && error.code === "OPENAI_REQUEST_TIMEOUT"
      && error.category === "model_timeout"
      && error.telemetry?.phase === "first_response"
      && (error.telemetry.elapsedMs ?? 0) >= 10,
  );
  console.log(`[timeout-evidence] ${JSON.stringify({ case: "first_response", wallMs: Date.now() - startedAt, phase: "first_response", recoveryCount: 0 })}`);
});

test("caller cancellation wins over transport timeout and does not enter recovery", async () => {
  const client = new FetchResponsesHttpClient({ firstResponseTimeoutMs: 80, totalTimeoutMs: 160, fetchImpl: abortAwareNever() });
  const controller = new AbortController();
  const pending = client.post("https://gateway.test/v1/responses", { model: "fixture" }, {}, controller.signal);
  setTimeout(() => controller.abort(new Error("user paused")), 5);
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.message === "user paused");
});

test("network transport failures carry a stable redacted category", async () => {
  const fetchImpl = (async () => { throw new Error("synthetic DNS detail"); }) as typeof fetch;
  const client = new FetchResponsesHttpClient({ requestTimeoutMs: 100, fetchImpl });
  await assert.rejects(
    () => client.post("https://gateway.test/v1/responses", { model: "fixture" }, {}, new AbortController().signal),
    (error: unknown) => error instanceof ProviderError
      && error.code === "OPENAI_NETWORK_ERROR"
      && error.category === "model_network"
      && !error.message.includes("synthetic DNS"),
  );
});

test("quota exhaustion is friendly, diagnostic, and non-retryable on the complete HTTP path", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ error: { code: "creditbalanceexhausted" } }), {
    status: 429,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  const client = new FetchResponsesHttpClient({ requestTimeoutMs: 100, fetchImpl });
  await assert.rejects(
    () => client.post("https://gateway.test/v1/responses", { model: "fixture" }, {}, new AbortController().signal),
    (error: unknown) => error instanceof ProviderError
      && error.message === "模型服务的可用额度已用完，请检查电脑端的模型配置。"
      && error.code === "OPENAI_HTTP_429_CREDITBALANCEEXHAUSTED"
      && error.httpStatus === 429
      && error.retryable === false,
  );
});

test("ordinary rate limiting stays retryable and uses the busy message", async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ error: { code: "rate_limit_exceeded" } }), {
    status: 429,
    headers: { "content-type": "application/json" },
  })) as typeof fetch;
  const client = new FetchResponsesHttpClient({ requestTimeoutMs: 100, fetchImpl });
  await assert.rejects(
    () => client.post("https://gateway.test/v1/responses", { model: "fixture" }, {}, new AbortController().signal),
    (error: unknown) => error instanceof ProviderError
      && error.message === "模型服务暂时繁忙，请稍后再试。"
      && error.code === "OPENAI_HTTP_429"
      && error.httpStatus === 429
      && error.retryable === true,
  );
});

test("quota exhaustion uses the same non-retryable boundary for streaming HTTP errors", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ error: { code: "creditbalanceexhausted" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const client = new FetchResponsesHttpClient({ requestTimeoutMs: 100, fetchImpl });
  const provider = new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: client, streaming: true });
  await assert.rejects(
    () => provider.decide(request(), { signal: new AbortController().signal }),
    (error: unknown) => error instanceof ProviderError
      && error.message === "模型服务的可用额度已用完，请检查电脑端的模型配置。"
      && error.code === "OPENAI_HTTP_429_CREDITBALANCEEXHAUSTED"
      && error.httpStatus === 429
      && error.retryable === false,
  );
  assert.equal(fetchCalls, 1);
});

test("stream first-response timeout safely falls back once to non-streaming", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async (_input, init) => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
      });
    }
    return new Response(JSON.stringify({ status: "completed", output: [{ type: "function_call", call_id: "fallback-first-response", name: "observe", arguments: "{}" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const client = new FetchResponsesHttpClient({ firstResponseTimeoutMs: 15, nonStreamingFirstResponseTimeoutMs: 100, streamIdleTimeoutMs: 30, totalTimeoutMs: 120, fetchImpl });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: client, streaming: true }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "observe");
  assert.equal(fetchCalls, 2);
  assert.equal(result.telemetry?.transport, "stream-fallback");
  assert.equal(result.telemetry?.recoveryCount, 1);
  console.log(`[timeout-evidence] ${JSON.stringify({ case: "stream_first_response_fallback", httpCalls: fetchCalls, fallbackCount: result.telemetry?.recoveryCount ?? 0, dispatched: false })}`);
});

test("slow non-streaming model thinking may complete within the total budget without a duplicate request", async () => {
  let fetchCalls = 0;
  const fetchImpl = (async (_input, init) => {
    fetchCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (init?.signal?.aborted) throw init.signal.reason ?? new Error("aborted");
    return new Response(JSON.stringify({ status: "completed", output: [{ type: "function_call", call_id: "slow-call", name: "observe", arguments: "{}" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const client = new FetchResponsesHttpClient({ firstResponseTimeoutMs: 10, nonStreamingFirstResponseTimeoutMs: 100, totalTimeoutMs: 120, fetchImpl });
  const provider = new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: client });
  const startedAt = Date.now();
  const result = await provider.decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "observe");
  assert.equal(fetchCalls, 1);
  assert.equal(result.telemetry?.recoveryCount, 0);
  console.log(`[timeout-evidence] ${JSON.stringify({ case: "slow_nonstream_success", wallMs: Date.now() - startedAt, fetchCalls, recoveryCount: 0, duplicateRequest: false })}`);
});

test("transport reports a stalled complete response body as response_body timeout", async () => {
  const startedAt = Date.now();
  const fetchImpl = (async (_input, init) => {
    const signal = init?.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const client = new FetchResponsesHttpClient({ firstResponseTimeoutMs: 15, totalTimeoutMs: 45, fetchImpl });
  await assert.rejects(
    () => client.post("https://gateway.test/v1/responses", { model: "fixture" }, {}, new AbortController().signal),
    (error: unknown) => error instanceof ProviderError && error.telemetry?.phase === "response_body",
  );
  console.log(`[timeout-evidence] ${JSON.stringify({ case: "response_body", wallMs: Date.now() - startedAt, phase: "response_body", recoveryCount: 0 })}`);
});

test("a half-started SSE response fails on stream idle without falling back or dispatching a call", async () => {
  const startedAt = Date.now();
  const firstChunk = new TextEncoder().encode("event: response.created\ndata: {\"sequence_number\":0,\"response\":{\"id\":\"resp-half\",\"status\":\"in_progress\"}}\n\n");
  const fetchImpl = (async (_input, init) => {
    const signal = init?.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(firstChunk);
        signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")), { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const client = new FetchResponsesHttpClient({ firstResponseTimeoutMs: 15, streamIdleTimeoutMs: 20, totalTimeoutMs: 100, fetchImpl });
  const provider = new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: client, streaming: true });
  await assert.rejects(
    () => provider.decide(request(), { signal: new AbortController().signal }),
    (error: unknown) => error instanceof ProviderError
      && error.code === "OPENAI_REQUEST_TIMEOUT"
      && error.telemetry?.phase === "stream_idle",
  );
  console.log(`[timeout-evidence] ${JSON.stringify({ case: "stream_idle", wallMs: Date.now() - startedAt, phase: "stream_idle", recoveryCount: 0, dispatched: false })}`);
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
  assert.equal((result.telemetry?.requestBytes ?? 0) > 0, true);
  assert.equal((result.telemetry?.responseBytes ?? 0) > 0, true);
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

test("provider parses an optional observation note on the same observe/act call", async () => {
  const observeHttp = new FakeHttp({
    id: "resp-observation-note",
    status: "completed",
    output: [{ type: "function_call", call_id: "call-observation-note", name: "observe", arguments: JSON.stringify({ scope: "page", observationNote: "当前页面已显示周六开放安排。" }) }],
  });
  const observed = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: observeHttp }).decide(request(), { signal: new AbortController().signal });
  assert.equal(observed.decision.kind, "observe");
  if (observed.decision.kind === "observe") assert.equal(observed.decision.observationNote, "当前页面已显示周六开放安排。");

  const actHttp = new FakeHttp({
    id: "resp-act-observation-note",
    status: "completed",
    output: [{ type: "function_call", call_id: "call-act-observation-note", name: "act", arguments: JSON.stringify({ observationNote: "当前可见结果区域已展开。", steps: [{ id: "read", action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" } }] }) }],
  });
  const acted = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: actHttp }).decide(request(), { signal: new AbortController().signal });
  assert.equal(acted.decision.kind, "act");
  if (acted.decision.kind === "act") assert.equal(acted.decision.observationNote, "当前可见结果区域已展开。");
});

test("provider parses model plan and memory writes without adding a third GUI tool", async () => {
  const http = new FakeHttp({
    id: "resp-model-state",
    status: "completed",
    output: [{
      type: "function_call",
      status: "completed",
      call_id: "call-model-state",
      name: "observe",
      arguments: JSON.stringify({
        scope: "page",
        plan: { mode: "replace", goal: "collect and organize", steps: [{ id: "read", label: "read source", status: "active" }] },
        memory: { entries: [{ id: "source", text: "public source excerpt", kind: "excerpt", source: "https://example.test/source", sourceKind: "approved" }] },
      }),
    }],
  });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "observe");
  if (result.decision.kind !== "observe") return;
  assert.deepEqual(result.decision.plan, { mode: "replace", goal: "collect and organize", steps: [{ id: "read", label: "read source", status: "active" }] });
  assert.deepEqual(result.decision.memory, { entries: [{ id: "source", text: "public source excerpt", kind: "excerpt", source: "https://example.test/source", sourceKind: "approved" }] });
  assert.deepEqual((http.bodies[0]?.tools as Array<{ name: string }>).map((tool) => tool.name), ["observe", "act"]);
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

test("stream observe arguments are not sent through the act-only candidate parser", async () => {
  const observeArguments = JSON.stringify({ scope: "page" });
  const http = new FakeStreamHttp(undefined, sse([
    { event: "response.output_item.added", data: { sequence_number: 0, item: { id: "item-observe", type: "function_call", call_id: "call-observe", name: "observe", arguments: "" } } },
    { event: "response.function_call_arguments.done", data: { sequence_number: 1, item_id: "item-observe", arguments: observeArguments } },
    { event: "response.completed", data: { sequence_number: 2, response: { id: "resp-observe-stream", status: "completed", output: [{ id: "item-observe", type: "function_call", call_id: "call-observe", name: "observe", arguments: observeArguments }] } } },
  ]));
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true }).decide(request(), { signal: new AbortController().signal });
  assert.deepEqual(result.decision, { kind: "observe", request: { scope: "page" } });
  assert.equal(result.telemetry?.transport, "stream");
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
  assert.equal(result.telemetry?.recoveryCount, 1);
});

test("a failed stream fallback is marked and is not eligible for another Host retry", async () => {
  const http = new FailingFallbackHttp(undefined, sse([
    { event: "response.created", data: { sequence_number: 0, response: { id: "resp-fallback-fail", status: "in_progress" } } },
  ]));
  await assert.rejects(
    () => new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true }).decide(request(), { signal: new AbortController().signal }),
    (error: unknown) => error instanceof ProviderError && error.telemetry?.fallbackCount === 1,
  );
  assert.equal(http.streamBodies.length, 1);
  assert.equal(http.fallbackCalls, 1);
});

test("falls back to complete non-streaming Responses after a stream network failure", async () => {
  const http = new NetworkFailingStreamHttp({ id: "resp-network-fallback", status: "completed", output: [{ type: "function_call", call_id: "call-network-fallback", name: "observe", arguments: "{}" }] });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http, streaming: true }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "observe");
  assert.equal(http.streamBodies[0]?.stream, true);
  assert.equal(http.bodies[0]?.stream, false);
  assert.equal(result.telemetry?.transport, "stream-fallback");
  assert.equal(result.telemetry?.recoveryCount, 1);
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

