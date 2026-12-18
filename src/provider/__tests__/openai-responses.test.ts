import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGuiToolDefinitions } from "../../agent/tool-schema.js";
import type { GuiBackendCapabilities } from "../contracts.js";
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
  assert.deepEqual(format.schema.required, ["kind", "question", "status", "summary"]);
  assert.deepEqual((body.tools as Array<{ name: string }>).map((tool) => tool.name), ["observe", "act"]);
  assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 4, totalTokens: 14 });
  assert.equal(result.rawResponse !== undefined, true);
});

test("parses one multi-step act proposal and retains complete Responses output", async () => {
  const output = [{
    type: "function_call",
    status: "completed",
    call_id: "call-act",
    name: "act",
    arguments: JSON.stringify({
      steps: [
        { id: "read-1", action: "readText", arguments: {}, effect: "read", target: { reference: "field-1" } },
        { id: "read-2", action: "readText", arguments: {}, effect: "read", target: { reference: "field-2" } },
      ],
    }),
  }];
  const http = new FakeHttp({ id: "resp-act", status: "completed", output });
  const result = await new OpenAiResponsesProvider({ apiKey: "fixture-key", httpClient: http }).decide(request(), { signal: new AbortController().signal });
  assert.equal(result.decision.kind, "act");
  if (result.decision.kind === "act") assert.equal(result.decision.steps.length, 2);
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

