import {
  isJsonObject,
  isJsonValue,
  type ActProposal,
  type ActStepProposal,
  type JsonObject,
  type JsonValue,
  type ModelDecision,
  type ObserveProposal,
  type ObserveRequest,
  type ProviderContent,
  type ProviderInputItem,
  type ProviderRequest,
  type ProviderResponse,
  ProviderError,
  type ProviderToolCall,
  type ProviderToolDefinition,
  type ProviderUsage,
  type FinishProposal,
  type ClarifyProposal,
  type ModelProvider,
} from "./contracts.js";
import { appendFile } from "node:fs/promises";

export const openAiModels = ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra"] as const;
export type OpenAiModel = (typeof openAiModels)[number];
export type OpenAiReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export function isOpenAiModel(value: unknown): value is OpenAiModel {
  return typeof value === "string" && (openAiModels as readonly string[]).includes(value);
}
export function validateReasoningEffort(model: OpenAiModel, value: string): asserts value is OpenAiReasoningEffort {
  if (!( ["none", "low", "medium", "high", "xhigh", "max"] as readonly string[]).includes(value)) {
    throw new Error(`Unsupported OpenAI reasoning effort: ${value}`);
  }
  if (value === "none" && model !== "gpt-6.1-terra") {
    throw new Error(`Reasoning effort none is supported only by gpt-6.1-terra.`);
  }
}

export function normalizeResponsesEndpoint(value = "https://api.openai.com/v1"): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("OpenAI endpoint must be an HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("OpenAI endpoint must be an HTTP(S) URL without credentials, query or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "");
  if (!url.pathname.endsWith("/responses")) url.pathname += "/responses";
  return url.href;
}

export interface ResponsesHttpClient {
  post(url: string, body: Record<string, unknown>, headers: Readonly<Record<string, string>>, signal: AbortSignal): Promise<unknown>;
  close?(): Promise<void>;
}

export interface FetchResponsesHttpClientOptions {
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/** Small injectable HTTP boundary. It never logs request bodies or headers. */
export class FetchResponsesHttpClient implements ResponsesHttpClient {
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: FetchResponsesHttpClientOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1 || this.requestTimeoutMs > 600_000) {
      throw new Error("OpenAI request timeout must be an integer from 1 to 600000");
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async post(
    url: string,
    body: Record<string, unknown>,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error("request timeout")), this.requestTimeoutMs);
    const onAbort = () => timeoutController.abort(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        body: JSON.stringify(body),
        headers: { ...headers },
        signal: timeoutController.signal,
      });
      const text = await response.text();
      let payload: unknown;
      try {
        payload = text.length ? JSON.parse(text) : undefined;
      } catch {
        if (!response.ok) {
          throw new ProviderError(`OpenAI returned HTTP ${response.status}.`, `OPENAI_HTTP_${response.status}`, response.status === 429 || response.status >= 500, response.status);
        }
        throw new ProviderError("OpenAI response body is not valid JSON.", "OPENAI_BODY_DECODE_FAILED", false, response.status);
      }
      if (!response.ok) {
        const errorCode = readSafeErrorCode(payload);
        const suffix = errorCode ? ` (${errorCode})` : "";
        const retryable = (response.status === 429 && errorCode !== "insufficient_quota") || response.status >= 500;
        throw new ProviderError(`OpenAI returned HTTP ${response.status}${suffix}.`, `OPENAI_HTTP_${response.status}`, retryable, response.status);
      }
      return payload;
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      if (timeoutController.signal.aborted) {
        throw new ProviderError("OpenAI request timed out.", "OPENAI_REQUEST_TIMEOUT", true);
      }
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("OpenAI network request failed.", "OPENAI_NETWORK_ERROR", true);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface OpenAiResponsesProviderOptions {
  readonly apiKey: string;
  readonly model?: OpenAiModel;
  readonly endpoint?: string;
  readonly reasoningEffort?: OpenAiReasoningEffort;
  readonly maxOutputTokens?: number;
  readonly requestTimeoutMs?: number;
  readonly httpClient?: ResponsesHttpClient;
  /** Optional JSONL usage sink. It never contains prompts, images, or keys. */
  readonly usageFile?: string;
}

/**
 * Non-streaming OpenAI Responses adapter. It exposes no driver and accepts
 * exactly the two GUI tools supplied by Agent. Complete responses are kept in
 * `rawResponse` and `continuation` so a caller can recover without guessing.
 */
export class OpenAiResponsesProvider implements ModelProvider {
  public readonly id: OpenAiModel;
  private readonly endpoint: string;
  private readonly reasoningEffort: OpenAiReasoningEffort;
  private readonly maxOutputTokens: number;
  private readonly httpClient: ResponsesHttpClient;
  private readonly usageFile: string | undefined;

  public constructor(private readonly options: OpenAiResponsesProviderOptions) {
    const model = options.model ?? "gpt-6.1-terra";
    if (!isOpenAiModel(model)) throw new Error("Unsupported OpenAI model");
    if (!options.apiKey.trim()) throw new Error("OPENAI_API_KEY is required");
    this.id = model;
    this.endpoint = normalizeResponsesEndpoint(options.endpoint);
    this.reasoningEffort = options.reasoningEffort ?? (model === "gpt-6.1-terra" ? "none" : "low");
    validateReasoningEffort(model, this.reasoningEffort);
    this.maxOutputTokens = options.maxOutputTokens ?? 8192;
    if (!Number.isSafeInteger(this.maxOutputTokens) || this.maxOutputTokens < 128 || this.maxOutputTokens > 128_000) {
      throw new Error("OpenAI max output tokens must be an integer from 128 to 128000");
    }
    this.httpClient = options.httpClient ?? new FetchResponsesHttpClient({ requestTimeoutMs: options.requestTimeoutMs });
    this.usageFile = options.usageFile ?? process.env.LIGHTSPEAKER_MODEL_USAGE_FILE;
  }

  public async decide(request: ProviderRequest, options: { readonly signal: AbortSignal }): Promise<ProviderResponse> {
    if (options.signal.aborted) throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const body = this.buildBody(request);
    const payload = await this.httpClient.post(
      this.endpoint,
      body,
      { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" },
      options.signal,
    );
    if (options.signal.aborted) throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const result = parseResponsesDecision(payload, request.tools, this.id);
    await this.recordUsage(result);
    return result;
  }

  public async close(): Promise<void> {
    await this.httpClient.close?.();
  }

  private async recordUsage(result: ProviderResponse): Promise<void> {
    if (this.usageFile === undefined || this.usageFile.trim() === "") return;
    const entry = {
      recordedAt: new Date().toISOString(),
      provider: "openai_responses",
      model: this.id,
      ...(result.responseId === undefined ? {} : { responseId: result.responseId }),
      usage: result.usage ?? null,
      decisionKind: result.decision.kind,
    };
    try {
      await appendFile(this.usageFile, `${JSON.stringify(entry)}\n`, { encoding: "utf8" });
    } catch {
      // Usage telemetry is a diagnostic fallback; it must never turn a valid
      // model decision into a task failure or affect the control path.
    }
  }

  private buildBody(request: ProviderRequest): Record<string, unknown> {
    if (!request.requestId.trim()) throw new ProviderError("OpenAI request id is required.", "OPENAI_INVALID_REQUEST");
    const tools = request.tools.map(projectTool);
    if (tools.some((tool) => tool.name !== "observe" && tool.name !== "act")) {
      throw new ProviderError("Only observe and act are valid GUI tools.", "OPENAI_INVALID_TOOL_CATALOG");
    }
    const body: Record<string, unknown> = {
      model: this.id,
      store: false,
      stream: false,
      instructions: request.instructions,
      input: serializeInput(request.input),
      text: { format: structuredDecisionFormat() },
      reasoning: { effort: this.reasoningEffort },
      max_output_tokens: this.maxOutputTokens,
      ...(tools.length ? { tools, tool_choice: "auto", parallel_tool_calls: false } : {}),
    };
    return deepFreeze(body);
  }
}

function structuredDecisionFormat(): Record<string, unknown> {
  return {
    type: "json_schema",
    name: "lightspeaker_control_decision",
    strict: true,
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: ["clarify", "finish"] },
        question: { type: "string", description: "Clarification question; use an empty string for finish." },
        status: { type: "string", enum: ["success", "partial", "blocked"], description: "Finish status; use blocked for clarify." },
        summary: { type: "string", description: "Finish summary; use an empty string for clarify." },
      },
      required: ["kind", "question", "status", "summary"],
    },
  };
}

function projectTool(tool: ProviderToolDefinition): Record<string, unknown> {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  };
}

function serializeInput(input: readonly ProviderInputItem[]): unknown[] {
  const result: unknown[] = [];
  for (const item of input) {
    if (item.role === "assistant" && item.continuation?.length) {
      result.push(...item.continuation);
      continue;
    }
    if (item.role === "assistant" && item.calls?.length) {
      for (const call of item.calls) {
        result.push({ type: "function_call", call_id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) });
      }
      const text = textContent(item.content);
      if (text) result.push({ role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
      continue;
    }
    if (item.role === "tool") {
      for (const block of item.content ?? []) {
        if (block.type !== "tool_result") continue;
        result.push({ type: "function_call_output", call_id: block.result.callId, output: JSON.stringify(block.result.output) });
      }
      continue;
    }
    const content = (item.content ?? []).map((block) => serializeContent(block, item.role));
    if (content.length) result.push({ role: item.role, content });
  }
  return result;
}

function serializeContent(block: ProviderContent, role: ProviderInputItem["role"]): Record<string, unknown> {
  if (block.type === "text") return { type: role === "assistant" ? "output_text" : "input_text", text: block.text, ...(role === "assistant" ? { annotations: [] } : {}) };
  if (block.type === "image") {
    if (role !== "user") throw new ProviderError("Images are only valid in user input.", "OPENAI_INVALID_IMAGE_HISTORY");
    return { type: "input_image", image_url: `data:${block.mediaType};base64,${block.dataBase64}`, detail: "auto" };
  }
  throw new ProviderError("Tool results must be sent as tool input items.", "OPENAI_INVALID_TOOL_HISTORY");
}

function textContent(content: readonly ProviderContent[] | undefined): string {
  return (content ?? []).filter((block): block is Extract<ProviderContent, { type: "text" }> => block.type === "text").map((block) => block.text).join("\n");
}

function parseResponsesDecision(value: unknown, offeredTools: readonly ProviderToolDefinition[], model: OpenAiModel): ProviderResponse {
  if (!isJsonObject(value) || value.status !== "completed" || !Array.isArray(value.output)) {
    throw new ProviderError("OpenAI did not complete this response; no GUI input was executed.", "OPENAI_INCOMPLETE_RESPONSE", true);
  }
  const output = value.output.filter(isJsonObject);
  const functionCalls = output.filter((item) => item.type === "function_call");
  if (functionCalls.length > 1) throw invalidResponse("OpenAI must return one GUI call at a time; put multiple steps in one act call.");
  const continuation = output.length === value.output.length ? output : undefined;
  const responseId = typeof value.id === "string" ? value.id : undefined;
  const usage = parseUsage(value.usage);
  if (functionCalls.length === 1) {
    const item = functionCalls[0];
    if (!item || typeof item.call_id !== "string" || !item.call_id.trim() || typeof item.name !== "string" || typeof item.arguments !== "string") {
      throw invalidResponse("OpenAI returned an invalid GUI function call.");
    }
    if (item.name !== "observe" && item.name !== "act") throw new ProviderError("OpenAI selected a tool that was not offered.", "OPENAI_UNAVAILABLE_TOOL", true);
    if (!offeredTools.some((tool) => tool.name === item.name)) throw new ProviderError("OpenAI selected a tool that was not offered.", "OPENAI_UNAVAILABLE_TOOL", true);
    const args = parseObjectArguments(item.arguments);
    const toolCall: ProviderToolCall = { id: item.call_id, name: item.name, arguments: args };
    const decision = item.name === "observe" ? parseObserve(args) : parseAct(args);
    return { responseId, decision, toolCall, usage, rawResponse: value, ...(continuation ? { continuation } : {}) };
  }
  const messageText = extractOutputText(output);
  if (!messageText.trim()) throw invalidResponse("OpenAI returned neither observe/act nor a structured decision.");
  const decision = parseStructuredDecision(messageText);
  return { responseId, decision, usage, rawResponse: value, ...(continuation ? { continuation } : {}) };
}

function parseObserve(args: JsonObject): ObserveProposal {
  const query = optionalString(args.query, "observe.query");
  const scope = args.scope === undefined ? undefined : readScope(args.scope);
  const includeScreenshot = args.includeScreenshot === undefined ? undefined : requireBoolean(args.includeScreenshot, "observe.includeScreenshot");
  const screenshotReason = optionalString(args.screenshotReason, "observe.screenshotReason");
  if (includeScreenshot === true && !screenshotReason?.trim()) throw invalidResponse("A screenshot request needs a reason.");
  const request: ObserveRequest = {
    ...(query === undefined ? {} : { query }),
    ...(scope === undefined ? {} : { scope }),
    ...(includeScreenshot === undefined ? {} : { includeScreenshot }),
    ...(screenshotReason === undefined ? {} : { screenshotReason }),
  };
  return { kind: "observe", request };
}

function parseAct(args: JsonObject): ActProposal {
  if (!Array.isArray(args.steps) || args.steps.length === 0) throw invalidResponse("act.steps must be a non-empty array.");
  const steps: ActStepProposal[] = args.steps.map((value, index) => parseActStep(value, index));
  return { kind: "act", steps };
}

function parseActStep(value: unknown, index: number): ActStepProposal {
  if (!isJsonObject(value)) throw invalidResponse(`act.steps[${index}] must be an object.`);
  const id = value.id === undefined ? `step-${index + 1}` : requiredString(value.id, `act.steps[${index}].id`);
  const action = requiredString(value.action, `act.steps[${index}].action`);
  const args = value.arguments;
  if (!isJsonObject(args)) throw invalidResponse(`act.steps[${index}].arguments must be an object.`);
  const effect = value.effect;
  if (effect !== "read" && effect !== "draft" && effect !== "commit" && effect !== "unknown") throw invalidResponse(`act.steps[${index}].effect is invalid.`);
  if (!isJsonObject(value.target)) throw invalidResponse(`act.steps[${index}].target must be an object.`);
  const target = parseTarget(value.target, index);
  const expectedValue = value.expected;
  let expected: readonly { readonly description: string }[] | undefined;
  if (expectedValue !== undefined) {
    if (!Array.isArray(expectedValue)) throw invalidResponse(`act.steps[${index}].expected must be an array.`);
    expected = expectedValue.map((entry, expectedIndex) => ({ description: requiredString(entry, `act.steps[${index}].expected[${expectedIndex}]`) }));
  }
  return { id, action, arguments: args, effect, target, ...(expected ? { expected } : {}) };
}

function parseTarget(value: JsonObject, index: number): { readonly description?: string; readonly reference?: string; readonly coordinates?: readonly [number, number] } {
  const description = optionalString(value.description, `act.steps[${index}].target.description`);
  const reference = optionalString(value.reference, `act.steps[${index}].target.reference`);
  const coordinatesValue = value.coordinates;
  let coordinates: readonly [number, number] | undefined;
  if (coordinatesValue !== undefined) {
    if (!Array.isArray(coordinatesValue) || coordinatesValue.length !== 2 || !coordinatesValue.every((entry) => typeof entry === "number" && Number.isFinite(entry))) {
      throw invalidResponse(`act.steps[${index}].target.coordinates must be [x, y].`);
    }
    coordinates = [coordinatesValue[0] as number, coordinatesValue[1] as number];
  }
  // Target-less capabilities (for example a bounded wait) legitimately use
  // an empty target object. Capability validation in Agent enforces whether a
  // reference or coordinates are required for the selected action.
  return { ...(description ? { description } : {}), ...(reference ? { reference } : {}), ...(coordinates ? { coordinates } : {}) };
}

function parseStructuredDecision(text: string): ModelDecision {
  let value: unknown;
  try {
    value = JSON.parse(text.trim());
  } catch {
    throw invalidResponse("OpenAI decision text was not valid JSON.");
  }
  if (!isJsonObject(value) || typeof value.kind !== "string") throw invalidResponse("OpenAI decision JSON needs a kind.");
  if (value.kind === "clarify") {
    const question = requiredString(value.question, "clarify.question");
    const result: ClarifyProposal = { kind: "clarify", question };
    return result;
  }
  if (value.kind === "finish") {
    if (value.status !== "success" && value.status !== "partial" && value.status !== "blocked") throw invalidResponse("finish.status is invalid.");
    const result: FinishProposal = { kind: "finish", status: value.status, summary: requiredString(value.summary, "finish.summary") };
    return result;
  }
  throw invalidResponse("Decision text may only be clarify or finish; GUI actions must use observe or act.");
}

function extractOutputText(output: readonly JsonObject[]): string {
  const pieces: string[] = [];
  for (const item of output) {
    if (item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (isJsonObject(block) && block.type === "output_text" && typeof block.text === "string") pieces.push(block.text);
      if (isJsonObject(block) && block.type === "refusal") throw new ProviderError("OpenAI declined this request.", "OPENAI_REFUSAL", false);
    }
  }
  return pieces.join("\n");
}

function parseUsage(value: JsonValue | undefined): ProviderUsage | undefined {
  if (!isJsonObject(value)) return undefined;
  const inputTokens = nonNegativeInteger(value.input_tokens);
  const outputTokens = nonNegativeInteger(value.output_tokens);
  const totalTokens = nonNegativeInteger(value.total_tokens);
  const details = isJsonObject(value.input_tokens_details) ? value.input_tokens_details : undefined;
  const cachedInputTokens = nonNegativeInteger(details?.cached_tokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && cachedInputTokens === undefined) return undefined;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
  };
}

function readSafeErrorCode(value: unknown): string | undefined {
  if (!isJsonObject(value) || !isJsonObject(value.error) || typeof value.error.code !== "string") return undefined;
  return /^[a-zA-Z0-9_.-]{1,100}$/u.test(value.error.code) ? value.error.code : undefined;
}

function parseObjectArguments(value: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalidResponse("OpenAI GUI arguments were not valid JSON.");
  }
  if (!isJsonObject(parsed) || !isJsonValue(parsed)) throw invalidResponse("OpenAI GUI arguments must be a JSON object.");
  return parsed;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw invalidResponse(`${label} must be a non-empty string.`);
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, label);
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw invalidResponse(`${label} must be boolean.`);
  return value;
}

function readScope(value: unknown): "focused" | "page" | "workspace" {
  if (value !== "focused" && value !== "page" && value !== "workspace") throw invalidResponse("observe.scope is invalid.");
  return value;
}

function nonNegativeInteger(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function invalidResponse(message: string): ProviderError {
  return new ProviderError(message, "OPENAI_INVALID_RESPONSE", true);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

