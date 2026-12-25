import {
  isJsonObject,
  isJsonValue,
  type ActProposal,
  type ActStepProposal,
  type JsonObject,
  type JsonValue,
  type ModelDecision,
  type ModelMemoryEntry,
  type ModelMemoryUpdate,
  type ModelPlanStep,
  type ModelPlanUpdate,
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
  type ProviderTimeoutPhase,
  type ProviderFailureTelemetry,
  type TargetReference,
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
  /** Optional SSE transport. A provider may fall back to post() when absent. */
  postStream?(url: string, body: Record<string, unknown>, headers: Readonly<Record<string, string>>, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
  close?(): Promise<void>;
}

export interface FetchResponsesHttpClientOptions {
  /** Backwards-compatible alias for the total request budget. */
  readonly requestTimeoutMs?: number;
  /** Maximum time until a streaming fetch resolves response headers. */
  readonly firstResponseTimeoutMs?: number;
  /** Non-streaming Responses often delay headers until model thinking is done. */
  readonly nonStreamingFirstResponseTimeoutMs?: number;
  /** Maximum quiet period between SSE chunks. */
  readonly streamIdleTimeoutMs?: number;
  /** End-to-end budget, including response body/stream consumption. */
  readonly totalTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ReadOnlyPreparationInput {
  readonly requestId: string;
  readonly callId: string;
  readonly taskId?: string;
  readonly revision?: number;
  readonly controlGeneration?: number;
  readonly arguments: JsonObject;
  readonly baseline?: JsonValue;
  readonly signal: AbortSignal;
}

export interface ReadOnlyPreparation {
  readonly baseline?: JsonValue;
  /** Must only read against the caller-owned live surface; never dispatch input. */
  prepareRead(input: ReadOnlyPreparationInput): Promise<JsonValue | undefined>;
}

interface TransportTimeoutState {
  readonly controller: AbortController;
  readonly startedAt: number;
  readonly requestBytes: number;
  readonly onAbort: () => void;
  phase: ProviderTimeoutPhase;
  responseBytes: number;
  firstTimer?: ReturnType<typeof setTimeout>;
  totalTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function validTimeout(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 600_000) throw new Error(`${label} must be an integer from 1 to 600000`);
  return value;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function bodyByteLength(body: Record<string, unknown>): number {
  return byteLength(JSON.stringify(body));
}

function startTransportTimeouts(signal: AbortSignal, firstResponseTimeoutMs: number, totalTimeoutMs: number, requestBytes: number): TransportTimeoutState {
  const controller = new AbortController();
  const state: TransportTimeoutState = {
    controller,
    startedAt: Date.now(),
    requestBytes,
    phase: "first_response",
    responseBytes: 0,
    onAbort: () => controller.abort(signal.reason ?? new DOMException("The operation was aborted", "AbortError")),
  };
  signal.addEventListener("abort", state.onAbort, { once: true });
  state.firstTimer = setTimeout(() => {
    state.phase = "first_response";
    controller.abort(new Error("first response timeout"));
  }, firstResponseTimeoutMs);
  state.totalTimer = setTimeout(() => {
    if (state.phase === "stream_idle") state.phase = "stream_total";
    controller.abort(new Error("total request timeout"));
  }, totalTimeoutMs);
  return state;
}

function clearFirstResponseTimer(state: TransportTimeoutState): void {
  if (state.firstTimer === undefined) return;
  clearTimeout(state.firstTimer);
  state.firstTimer = undefined;
}

function resetStreamIdleTimer(state: TransportTimeoutState, timeoutMs: number): void {
  if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => {
    state.phase = "stream_idle";
    state.controller.abort(new Error("stream idle timeout"));
  }, timeoutMs);
}

function finishTransportTimeouts(state: TransportTimeoutState, signal: AbortSignal): void {
  clearFirstResponseTimer(state);
  if (state.totalTimer !== undefined) clearTimeout(state.totalTimer);
  if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
  state.totalTimer = undefined;
  state.idleTimer = undefined;
  signal.removeEventListener("abort", state.onAbort);
}

function transportTimeoutError(state: TransportTimeoutState): ProviderError {
  const telemetry: ProviderFailureTelemetry = {
    phase: state.phase,
    elapsedMs: Math.max(0, Date.now() - state.startedAt),
    requestBytes: state.requestBytes,
    responseBytes: state.responseBytes,
  };
  return new ProviderError("OpenAI request timed out.", "OPENAI_REQUEST_TIMEOUT", true, undefined, undefined, "model_timeout", telemetry);
}

/** Small injectable HTTP boundary. It never logs request bodies or headers. */
export class FetchResponsesHttpClient implements ResponsesHttpClient {
  private readonly firstResponseTimeoutMs: number;
  private readonly nonStreamingFirstResponseTimeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: FetchResponsesHttpClientOptions = {}) {
    const totalTimeoutMs = options.totalTimeoutMs ?? options.requestTimeoutMs ?? 120_000;
    this.totalTimeoutMs = validTimeout(totalTimeoutMs, "OpenAI total request timeout");
    this.firstResponseTimeoutMs = validTimeout(options.firstResponseTimeoutMs ?? Math.min(this.totalTimeoutMs, 30_000), "OpenAI first response timeout");
    this.nonStreamingFirstResponseTimeoutMs = validTimeout(options.nonStreamingFirstResponseTimeoutMs ?? options.firstResponseTimeoutMs ?? this.totalTimeoutMs, "OpenAI non-streaming first response timeout");
    this.streamIdleTimeoutMs = validTimeout(options.streamIdleTimeoutMs ?? Math.min(this.totalTimeoutMs, 30_000), "OpenAI stream idle timeout");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async post(
    url: string,
    body: Record<string, unknown>,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const serializedBody = JSON.stringify(body);
    const state = startTransportTimeouts(signal, this.nonStreamingFirstResponseTimeoutMs, this.totalTimeoutMs, byteLength(serializedBody));
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        body: serializedBody,
        headers: { ...headers },
        signal: state.controller.signal,
      });
      clearFirstResponseTimer(state);
      state.phase = "response_body";
      const text = await response.text();
      state.responseBytes = byteLength(text);
      let payload: unknown;
      try {
        payload = text.length ? JSON.parse(text) : undefined;
      } catch {
        if (!response.ok) throw openAiHttpError(response.status);
        throw new ProviderError("OpenAI response body is not valid JSON.", "OPENAI_BODY_DECODE_FAILED", false, response.status);
      }
      if (!response.ok) {
        const errorCode = readSafeErrorCode(payload);
        throw openAiHttpError(response.status, errorCode);
      }
      return payload;
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      if (state.controller.signal.aborted) throw transportTimeoutError(state);
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("OpenAI network request failed.", "OPENAI_NETWORK_ERROR", true, undefined, undefined, "model_network");
    } finally {
      finishTransportTimeouts(state, signal);
    }
  }

  public async postStream(
    url: string,
    body: Record<string, unknown>,
    headers: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<AsyncIterable<Uint8Array>> {
    if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const serializedBody = JSON.stringify(body);
    const state = startTransportTimeouts(signal, this.firstResponseTimeoutMs, this.totalTimeoutMs, byteLength(serializedBody));
    let response: Response;
    let handedOff = false;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        redirect: "error",
        body: serializedBody,
        headers: { ...headers, Accept: "text/event-stream" },
        signal: state.controller.signal,
      });
      clearFirstResponseTimer(state);
      state.phase = "response_body";
      if (!response.ok) {
        const text = await response.text();
        let payload: unknown;
        try { payload = text.length ? JSON.parse(text) : undefined; } catch { payload = undefined; }
        const errorCode = readSafeErrorCode(payload);
        throw openAiHttpError(response.status, errorCode);
      }
      if (response.body === null) throw new ProviderError("OpenAI streaming response had no body.", "OPENAI_STREAM_BODY_MISSING", true);
      const reader = response.body.getReader();
      state.phase = "stream_idle";
      resetStreamIdleTimer(state, this.streamIdleTimeoutMs);
      const streamIdleTimeoutMs = this.streamIdleTimeoutMs;
      handedOff = true;
      return (async function* (): AsyncGenerator<Uint8Array> {
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) return;
            if (chunk.value !== undefined) {
              state.responseBytes += chunk.value.byteLength;
              resetStreamIdleTimer(state, streamIdleTimeoutMs);
              yield chunk.value;
            }
          }
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? error;
          if (state.controller.signal.aborted) throw transportTimeoutError(state);
          if (error instanceof ProviderError) throw error;
          throw new ProviderError("OpenAI streaming request failed.", "OPENAI_STREAM_NETWORK_ERROR", true, undefined, undefined, "model_network");
        } finally {
          await reader.cancel().catch(() => undefined);
          finishTransportTimeouts(state, signal);
        }
      })();
    } catch (error) {
      if (!handedOff) finishTransportTimeouts(state, signal);
      if (signal.aborted) throw signal.reason ?? error;
      if (state.controller.signal.aborted) throw transportTimeoutError(state);
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("OpenAI streaming request failed.", "OPENAI_STREAM_NETWORK_ERROR", true, undefined, undefined, "model_network");
    }
  }
}

export interface OpenAiResponsesProviderOptions {
  readonly apiKey: string;
  readonly model?: OpenAiModel;
  readonly endpoint?: string;
  readonly reasoningEffort?: OpenAiReasoningEffort;
  readonly maxOutputTokens?: number;
  /** Backwards-compatible alias for the total transport budget. */
  readonly requestTimeoutMs?: number;
  readonly firstResponseTimeoutMs?: number;
  readonly nonStreamingFirstResponseTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly httpClient?: ResponsesHttpClient;
  /** Opt-in SSE Responses transport; default remains complete non-streaming. */
  readonly streaming?: boolean;
  /** Retry one truncated stream through the complete non-streaming path. */
  readonly fallbackToNonStreaming?: boolean;
  /** Optional integration-owned, read-only candidate preparation. */
  readonly readOnlyPreparation?: ReadOnlyPreparation;
  /** Optional JSONL usage sink. It never contains prompts, images, or keys. */
  readonly usageFile?: string;
}

/**
 * OpenAI Responses adapter. It exposes no driver and accepts exactly the two
 * GUI tools supplied by Agent. Complete responses are kept in `rawResponse`
 * and `continuation`; SSE is opt-in and only emits a decision after a valid
 * response.completed event, with the complete path retained as a fallback.
 */
export class OpenAiResponsesProvider implements ModelProvider {
  public readonly id: OpenAiModel;
  private readonly endpoint: string;
  private readonly reasoningEffort: OpenAiReasoningEffort;
  private readonly maxOutputTokens: number;
  private readonly httpClient: ResponsesHttpClient;
  private readonly usageFile: string | undefined;
  private readonly streaming: boolean;
  private readonly fallbackToNonStreaming: boolean;
  private readonly readOnlyPreparation: ReadOnlyPreparation | undefined;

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
    this.httpClient = options.httpClient ?? new FetchResponsesHttpClient({
      ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
      ...(options.firstResponseTimeoutMs === undefined ? {} : { firstResponseTimeoutMs: options.firstResponseTimeoutMs }),
      ...(options.nonStreamingFirstResponseTimeoutMs === undefined ? {} : { nonStreamingFirstResponseTimeoutMs: options.nonStreamingFirstResponseTimeoutMs }),
      ...(options.streamIdleTimeoutMs === undefined ? {} : { streamIdleTimeoutMs: options.streamIdleTimeoutMs }),
      ...(options.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: options.totalTimeoutMs }),
    });
    this.usageFile = options.usageFile ?? process.env.LIGHTSPEAKER_MODEL_USAGE_FILE;
    this.streaming = options.streaming ?? process.env.LIGHTSPEAKER_MODEL_STREAM === "true";
    this.fallbackToNonStreaming = options.fallbackToNonStreaming ?? true;
    this.readOnlyPreparation = options.readOnlyPreparation;
  }

  public async decide(request: ProviderRequest, options: { readonly signal: AbortSignal }): Promise<ProviderResponse> {
    if (options.signal.aborted) throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const startedAt = Date.now();
    const streamAvailable = this.streaming && typeof this.httpClient.postStream === "function";
    let result: ProviderResponse;
    let firstCandidateMs: number | undefined;
    let readOnlyPreparation: ProviderTelemetryPreparation | undefined;
    let readOnlyPreparationMs: number | undefined;
    let requestBytes: number | undefined;
    let responseBytes: number | undefined;
    let transport: "stream" | "nonstream" | "stream-fallback" = streamAvailable ? "stream" : "nonstream";
    try {
      if (streamAvailable) {
        const streamed = await this.decideStream(request, options.signal, startedAt);
        result = streamed.response;
        requestBytes = streamed.requestBytes;
        responseBytes = streamed.responseBytes;
        firstCandidateMs = streamed.firstCandidateMs;
        readOnlyPreparation = streamed.readOnlyPreparation;
        readOnlyPreparationMs = streamed.readOnlyPreparationMs;
      } else {
        const complete = await this.decideNonStream(request, options.signal);
        result = complete.response;
        requestBytes = complete.requestBytes;
        responseBytes = complete.responseBytes;
        readOnlyPreparation = "not_requested";
      }
    } catch (error) {
      if (!streamAvailable || !this.fallbackToNonStreaming || !shouldFallbackToNonStreaming(error)) throw error;
      transport = "stream-fallback";
      try {
        const complete = await this.decideNonStream(request, options.signal);
        result = complete.response;
        requestBytes = complete.requestBytes;
        responseBytes = complete.responseBytes;
      } catch (fallbackError) {
        if (options.signal.aborted) throw options.signal.reason ?? fallbackError;
        throw withTransportFallbackTelemetry(fallbackError);
      }
    }
    if (options.signal.aborted) throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    const durationMs = Math.max(0, Date.now() - startedAt);
    const enriched = {
      ...result,
      telemetry: {
        transport,
        durationMs,
        recoveryCount: transport === "stream-fallback" ? 1 : 0,
        ...(requestBytes === undefined ? {} : { requestBytes }),
        ...(responseBytes === undefined ? {} : { responseBytes }),
        ...(firstCandidateMs === undefined ? {} : { firstCandidateMs }),
        finalDecisionMs: durationMs,
        ...(readOnlyPreparation === undefined ? {} : { readOnlyPreparation }),
        ...(readOnlyPreparationMs === undefined ? {} : { readOnlyPreparationMs }),
      },
    };
    await this.recordUsage(enriched);
    return enriched;
  }

  public async close(): Promise<void> {
    await this.httpClient.close?.();
  }

  private async decideNonStream(request: ProviderRequest, signal: AbortSignal): Promise<CompleteDecisionResult> {
    const body = this.buildBody(request, false);
    const payload = await this.httpClient.post(
      this.endpoint,
      body,
      { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" },
      signal,
    );
    if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    return {
      response: parseResponsesDecision(payload, request.tools, this.id),
      requestBytes: bodyByteLength(body),
      responseBytes: byteLength(JSON.stringify(payload) ?? ""),
    };
  }

  private async decideStream(request: ProviderRequest, signal: AbortSignal, startedAt: number): Promise<StreamingDecisionResult> {
    const postStream = this.httpClient.postStream;
    if (postStream === undefined) throw new ProviderError("OpenAI streaming transport is unavailable.", "OPENAI_STREAM_UNAVAILABLE", true);
    const body = this.buildBody(request, true);
    const chunks = await postStream.call(this.httpClient, this.endpoint, body, { Authorization: `Bearer ${this.options.apiKey}`, "Content-Type": "application/json" }, signal);
    let responseBytes = 0;
    const countedChunks = (async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of chunks) {
        responseBytes += chunk.byteLength;
        yield chunk;
      }
    })();
    const result = await parseStreamingResponsesDecision(countedChunks, request.tools, this.id, signal, request.requestId, this.readOnlyPreparation, startedAt, request.taskContext);
    return { ...result, requestBytes: bodyByteLength(body), responseBytes };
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
      ...(result.telemetry === undefined ? {} : { telemetry: result.telemetry }),
    };
    try {
      await appendFile(this.usageFile, `${JSON.stringify(entry)}\n`, { encoding: "utf8" });
    } catch {
      // Usage telemetry is a diagnostic fallback; it must never turn a valid
      // model decision into a task failure or affect the control path.
    }
  }

  private buildBody(request: ProviderRequest, stream: boolean): Record<string, unknown> {
    if (!request.requestId.trim()) throw new ProviderError("OpenAI request id is required.", "OPENAI_INVALID_REQUEST");
    const tools = request.tools.map(projectTool);
    if (tools.some((tool) => tool.name !== "observe" && tool.name !== "act")) {
      throw new ProviderError("Only observe and act are valid GUI tools.", "OPENAI_INVALID_TOOL_CATALOG");
    }
    const toolNames = tools.map((tool) => tool.name);
    if (tools.length !== 2 || new Set(toolNames).size !== 2 || !toolNames.includes("observe") || !toolNames.includes("act")) {
      throw new ProviderError("The GUI model contract must expose exactly one observe tool and one act tool.", "OPENAI_INVALID_TOOL_CATALOG");
    }
    const body: Record<string, unknown> = {
      model: this.id,
      store: false,
      stream,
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

function shouldFallbackToNonStreaming(error: unknown): error is ProviderError {
  if (!(error instanceof ProviderError)) return false;
  // A stream can fail before a complete decision exists (for example an API
  // gateway closing an SSE connection).  A complete Responses request is the
  // stable, non-dispatching fallback.  Semantic/parser-integrity errors stay
  // failures so a malformed stream cannot be silently reinterpreted.
  return error.code === "OPENAI_STREAM_INCOMPLETE"
    || error.code === "OPENAI_STREAM_NETWORK_ERROR"
    || error.code === "OPENAI_STREAM_BODY_MISSING"
    || error.code === "OPENAI_REQUEST_TIMEOUT" && error.telemetry?.phase === "first_response";
}

function withTransportFallbackTelemetry(error: unknown): unknown {
  if (!(error instanceof ProviderError)) return error;
  const fallbackCount = (error.telemetry?.fallbackCount ?? 0) + 1;
  return new ProviderError(error.message, error.code, error.retryable, error.httpStatus, { cause: error }, error.category, {
    ...(error.telemetry ?? {}),
    fallbackCount,
  });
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
        delivery: { type: "string", enum: ["none", "answer", "draft_ready", "external_effect"], description: "Finish category." },
        remaining: { type: "array", items: { type: "string" }, maxItems: 8, description: "Unfinished goals, or []." },
      },
      required: ["kind", "question", "status", "summary", "delivery", "remaining"],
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

interface StreamFunctionCall {
  readonly itemId: string;
  readonly callId: string;
  readonly name: string;
  argumentsText: string;
  complete: boolean;
  prepared: boolean;
}

interface StreamingDecisionResult {
  readonly response: ProviderResponse;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly firstCandidateMs?: number;
  readonly readOnlyPreparation?: ProviderTelemetryPreparation;
  readonly readOnlyPreparationMs?: number;
}

interface CompleteDecisionResult {
  readonly response: ProviderResponse;
  readonly requestBytes: number;
  readonly responseBytes: number;
}

type ProviderTelemetryPreparation = "used" | "discarded" | "not_requested";

/** Parse Responses SSE only at complete response.completed boundaries. */
async function parseStreamingResponsesDecision(
  chunks: AsyncIterable<Uint8Array>,
  offeredTools: readonly ProviderToolDefinition[],
  model: OpenAiModel,
  signal: AbortSignal,
  requestId: string,
  readOnlyPreparation: ReadOnlyPreparation | undefined,
  startedAt: number,
  taskContext: ProviderRequest["taskContext"],
): Promise<Omit<StreamingDecisionResult, "requestBytes" | "responseBytes">> {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let lastSequence = -1;
  let sequenceSeen = false;
  let responseId: string | undefined;
  let attempt: string | undefined;
  let completed: JsonObject | undefined;
  let preparedRead: JsonValue | undefined;
  let firstCandidateMs: number | undefined;
  let preparationStartedAt: number | undefined;
  let preparationInvoked = false;
  const calls = new Map<string, StreamFunctionCall>();

  const prepareCandidate = async (call: StreamFunctionCall): Promise<void> => {
    if (call.name !== "act" || call.prepared || !call.complete || !call.argumentsText.trim()) return;
    firstCandidateMs ??= Math.max(0, Date.now() - startedAt);
    if (readOnlyPreparation === undefined) return;
    const args = parseObjectArguments(call.argumentsText);
    const candidate = parseAct(args);
    if (candidate.steps.some((step) => step.effect !== "read")) return;
    preparationInvoked = true;
    preparationStartedAt ??= Date.now();
    const value = await readOnlyPreparation.prepareRead({
        requestId,
        callId: call.callId,
        ...(taskContext === undefined ? {} : { taskId: taskContext.taskId, revision: taskContext.revision, controlGeneration: taskContext.controlGeneration }),
        arguments: args,
        ...(readOnlyPreparation.baseline === undefined && taskContext?.observation === undefined ? {} : { baseline: readOnlyPreparation.baseline ?? taskContext?.observation }),
        signal,
      });
    if (value !== undefined && !isJsonValue(value)) throw new ProviderError("Read-only preparation returned a non-JSON result.", "OPENAI_READ_PREPARATION_INVALID", false);
    call.prepared = true;
    if (value !== undefined) preparedRead = value;
  };

  const handle = async (name: string, rawData: string): Promise<void> => {
    if (rawData === "[DONE]") return;
    let value: unknown;
    try { value = JSON.parse(rawData); } catch { throw streamInvalid("OpenAI stream event was not valid JSON."); }
    if (!isJsonObject(value)) throw streamInvalid("OpenAI stream event must be an object.");
    const sequence = value.sequence_number;
    if (sequence !== undefined) {
      if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0 || sequenceSeen && sequence !== lastSequence + 1) throw streamInvalidSequence();
      lastSequence = sequence;
      sequenceSeen = true;
    } else if (sequenceSeen) {
      throw streamInvalidSequence();
    }
    const eventResponse = isJsonObject(value.response) ? value.response : undefined;
    const id = typeof value.response_id === "string" ? value.response_id : typeof eventResponse?.id === "string" ? eventResponse.id : undefined;
    if (id !== undefined) {
      if (responseId !== undefined && responseId !== id) throw streamInvalid("OpenAI stream changed response attempt.");
      responseId = id;
    }
    const eventAttempt = typeof value.attempt === "string" ? value.attempt : typeof eventResponse?.attempt === "string" ? eventResponse.attempt : undefined;
    if (eventAttempt !== undefined) {
      if (attempt !== undefined && attempt !== eventAttempt) throw streamInvalid("OpenAI stream changed attempt.");
      attempt = eventAttempt;
    }
    const eventType = name || (typeof value.type === "string" ? value.type : "");
    if (eventType === "response.output_item.added") {
      const item = isJsonObject(value.item) ? value.item : undefined;
      if (item?.type !== "function_call") return;
      const callId = typeof item.call_id === "string" ? item.call_id : "";
      const itemId = typeof item.id === "string" ? item.id : callId;
      const functionName = typeof item.name === "string" ? item.name : "";
      if (!callId || !itemId || !functionName || calls.has(itemId)) throw streamInvalid("OpenAI stream returned an invalid function-call item.");
      if (calls.size >= 1) throw new ProviderError("OpenAI must return one GUI call at a time; put multiple steps in one act call.", "OPENAI_STREAM_MULTIPLE_TOOLS", true);
      const initialArguments = typeof item.arguments === "string" ? item.arguments : "";
      calls.set(itemId, { itemId, callId, name: functionName, argumentsText: initialArguments, complete: initialArguments.trim().length > 0, prepared: false });
      await prepareCandidate(calls.get(itemId)!);
      return;
    }
    if (eventType === "response.function_call_arguments.delta") {
      const itemId = typeof value.item_id === "string" ? value.item_id : "";
      const delta = typeof value.delta === "string" ? value.delta : undefined;
      const call = calls.get(itemId);
      if (!call || delta === undefined || call.complete) throw streamInvalid("OpenAI stream function arguments were out of order.");
      call.argumentsText += delta;
      return;
    }
    if (eventType === "response.function_call_arguments.done") {
      const itemId = typeof value.item_id === "string" ? value.item_id : "";
      const argumentsText = typeof value.arguments === "string" ? value.arguments : undefined;
      const call = calls.get(itemId);
      if (!call || argumentsText === undefined) throw streamInvalid("OpenAI stream function arguments did not complete.");
      call.argumentsText = argumentsText;
      call.complete = true;
      await prepareCandidate(call);
      return;
    }
    if (eventType === "response.completed") {
      const response = eventResponse ?? value;
      if (response.status !== "completed" || !Array.isArray(response.output)) throw streamInvalid("OpenAI stream completed without a complete response.");
      completed = response;
      return;
    }
    if (eventType === "response.failed" || eventType === "response.incomplete" || eventType === "error") throw streamInvalid("OpenAI stream did not complete.");
  };

  const dispatchLine = async (line: string): Promise<void> => {
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) { eventName = line.slice(6).trim(); return; }
    if (line.startsWith("data:")) { dataLines.push(line.slice(5).replace(/^ /u, "")); return; }
    if (line === "" && dataLines.length > 0) {
      const data = dataLines.join("\n");
      dataLines = [];
      const name = eventName;
      eventName = "";
      await handle(name, data);
    }
  };

  for await (const chunk of chunks) {
    if (signal.aborted) throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/u);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      await dispatchLine(line);
      if (completed !== undefined) break;
    }
    if (completed !== undefined) break;
  }
  if (completed === undefined) throw streamInvalid("OpenAI stream ended before response.completed.");
  const response = parseResponsesDecision(mergeStreamFunctionCalls(completed, calls), offeredTools, model);
  const preparationStatus: ProviderTelemetryPreparation = preparedRead === undefined ? preparationInvoked ? "discarded" : "not_requested" : "used";
  return {
    response: { ...response, ...(preparedRead === undefined ? {} : { preparedRead }) },
    ...(firstCandidateMs === undefined ? {} : { firstCandidateMs }),
    readOnlyPreparation: preparationStatus,
    ...(preparationStartedAt === undefined ? {} : { readOnlyPreparationMs: Math.max(0, Date.now() - preparationStartedAt) }),
  };
}

function mergeStreamFunctionCalls(response: JsonObject, calls: ReadonlyMap<string, StreamFunctionCall>): JsonObject {
  if (calls.size === 0) return response;
  const output = Array.isArray(response.output) ? [...response.output] : [];
  for (const call of calls.values()) {
    let found = false;
    for (let index = 0; index < output.length; index += 1) {
      const item = output[index];
      if (!isJsonObject(item) || item.type !== "function_call") continue;
      if (item.id === call.itemId || item.call_id === call.callId) {
        const completedArguments = typeof item.arguments === "string" && item.arguments.trim().length > 0 ? item.arguments : call.argumentsText;
        if (!completedArguments.trim()) throw streamInvalid("OpenAI stream ended before function arguments completed.");
        output[index] = { ...item, call_id: call.callId, name: call.name, arguments: completedArguments };
        found = true;
        break;
      }
    }
    if (!found) {
      if (!call.complete || !call.argumentsText.trim()) throw streamInvalid("OpenAI stream ended before function arguments completed.");
      output.push({ type: "function_call", call_id: call.callId, name: call.name, arguments: call.argumentsText });
    }
  }
  return { ...response, output };
}

function streamInvalid(message: string): ProviderError {
  return new ProviderError(message, "OPENAI_STREAM_INCOMPLETE", true);
}

function streamInvalidSequence(): ProviderError {
  return new ProviderError("OpenAI stream sequence or attempt integrity failed.", "OPENAI_STREAM_INVALID_SEQUENCE", true);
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
  const offset = args.offset === undefined ? undefined : nonNegativeIntegerOrThrow(args.offset, "observe.offset");
  const includeScreenshot = args.includeScreenshot === undefined ? undefined : requireBoolean(args.includeScreenshot, "observe.includeScreenshot");
  const screenshotReason = optionalString(args.screenshotReason, "observe.screenshotReason");
  const observationNote = optionalString(args.observationNote, "observe.observationNote");
  if (includeScreenshot === true && !screenshotReason?.trim()) throw invalidResponse("A screenshot request needs a reason.");
  const plan = parsePlanUpdate(args.plan, "observe.plan");
  const memory = parseMemoryUpdate(args.memory, "observe.memory");
  const request: ObserveRequest = {
    ...(query === undefined ? {} : { query }),
    ...(scope === undefined ? {} : { scope }),
    ...(offset === undefined ? {} : { offset }),
    ...(includeScreenshot === undefined ? {} : { includeScreenshot }),
    ...(screenshotReason === undefined ? {} : { screenshotReason }),
  };
  return { kind: "observe", request, ...(observationNote === undefined ? {} : { observationNote: observationNote.slice(0, 240) }), ...(plan === undefined ? {} : { plan }), ...(memory === undefined ? {} : { memory }) };
}

function parseAct(args: JsonObject): ActProposal {
  if (!Array.isArray(args.steps) || args.steps.length === 0) throw invalidResponse("act.steps must be a non-empty array.");
  const steps: ActStepProposal[] = args.steps.map((value, index) => parseActStep(value, index));
  const goals = parseGoalList(args.goals, "act.goals");
  const remaining = parseGoalList(args.remaining, "act.remaining");
  const observationNote = optionalString(args.observationNote, "act.observationNote");
  const plan = parsePlanUpdate(args.plan, "act.plan");
  const memory = parseMemoryUpdate(args.memory, "act.memory");
  return { kind: "act", steps, ...(observationNote === undefined ? {} : { observationNote: observationNote.slice(0, 240) }), ...(goals === undefined ? {} : { goals }), ...(remaining === undefined ? {} : { remaining }), ...(plan === undefined ? {} : { plan }), ...(memory === undefined ? {} : { memory }) };
}

function parsePlanUpdate(value: unknown, label: string): ModelPlanUpdate | undefined {
  if (value === undefined) return undefined;
  if (!isJsonObject(value)) throw invalidResponse(`${label} must be an object.`);
  const mode = parseUpdateMode(value.mode, label);
  const goal = optionalString(value.goal, `${label}.goal`);
  const current = optionalString(value.current, `${label}.current`);
  const steps = parsePlanSteps(value.steps, label);
  const remaining = parseGoalList(value.remaining, `${label}.remaining`);
  const remove = parseIdList(value.remove, `${label}.remove`, 12);
  if (mode === undefined && goal === undefined && current === undefined && steps === undefined && remaining === undefined && remove === undefined) {
    throw invalidResponse(`${label} must contain a plan field.`);
  }
  return { ...(mode === undefined ? {} : { mode }), ...(goal === undefined ? {} : { goal: goal.slice(0, 600) }), ...(current === undefined ? {} : { current: current.slice(0, 240) }), ...(steps === undefined ? {} : { steps }), ...(remaining === undefined ? {} : { remaining }), ...(remove === undefined ? {} : { remove }) };
}

function parsePlanSteps(value: unknown, label: string): readonly ModelPlanStep[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidResponse(`${label}.steps must be an array.`);
  if (value.length > 12) throw invalidResponse(`${label}.steps has too many entries.`);
  return value.map((entry, index) => {
    if (!isJsonObject(entry)) throw invalidResponse(`${label}.steps[${index}] must be an object.`);
    const id = requiredString(entry.id, `${label}.steps[${index}].id`).slice(0, 120);
    const stepLabel = requiredString(entry.label, `${label}.steps[${index}].label`).slice(0, 240);
    const status = entry.status === undefined ? undefined : entry.status;
    if (status !== undefined && status !== "pending" && status !== "active" && status !== "done" && status !== "blocked") throw invalidResponse(`${label}.steps[${index}].status is invalid.`);
    const note = optionalString(entry.note, `${label}.steps[${index}].note`);
    return { id, label: stepLabel, ...(status === undefined ? {} : { status }), ...(note === undefined ? {} : { note: note.slice(0, 320) }) };
  });
}

function parseMemoryUpdate(value: unknown, label: string): ModelMemoryUpdate | undefined {
  if (value === undefined) return undefined;
  if (!isJsonObject(value)) throw invalidResponse(`${label} must be an object.`);
  const mode = parseUpdateMode(value.mode, label);
  const entries = parseMemoryEntries(value.entries, label);
  const remove = parseIdList(value.remove, `${label}.remove`, 16);
  if (mode === undefined && entries === undefined && remove === undefined) throw invalidResponse(`${label} must contain entries or remove.`);
  return { ...(mode === undefined ? {} : { mode }), ...(entries === undefined ? {} : { entries }), ...(remove === undefined ? {} : { remove }) };
}

function parseMemoryEntries(value: unknown, label: string): readonly ModelMemoryEntry[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidResponse(`${label}.entries must be an array.`);
  if (value.length > 16) throw invalidResponse(`${label}.entries has too many entries.`);
  return value.map((entry, index) => {
    if (!isJsonObject(entry)) throw invalidResponse(`${label}.entries[${index}] must be an object.`);
    const id = requiredString(entry.id, `${label}.entries[${index}].id`).slice(0, 120);
    const text = requiredString(entry.text, `${label}.entries[${index}].text`).slice(0, 800);
    const kind = entry.kind === undefined ? undefined : entry.kind;
    if (kind !== undefined && kind !== "fact" && kind !== "excerpt" && kind !== "material" && kind !== "source" && kind !== "note") throw invalidResponse(`${label}.entries[${index}].kind is invalid.`);
    const sourceKind = entry.sourceKind === undefined ? undefined : entry.sourceKind;
    if (sourceKind !== undefined && sourceKind !== "user" && sourceKind !== "approved" && sourceKind !== "current-observation" && sourceKind !== "authorized-screen" && sourceKind !== "model") throw invalidResponse(`${label}.entries[${index}].sourceKind is invalid.`);
    const source = optionalString(entry.source, `${label}.entries[${index}].source`);
    return { id, text, ...(kind === undefined ? {} : { kind }), ...(source === undefined ? {} : { source: source.slice(0, 300) }), ...(sourceKind === undefined ? {} : { sourceKind }) };
  });
}

function parseIdList(value: unknown, label: string, maxItems: number): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidResponse(`${label} must be an array.`);
  if (value.length > maxItems) throw invalidResponse(`${label} has too many entries.`);
  return value.map((entry, index) => requiredString(entry, `${label}[${index}]`).slice(0, 120));
}

function parseUpdateMode(value: unknown, label: string): "merge" | "replace" | undefined {
  if (value === undefined) return undefined;
  if (value !== "merge" && value !== "replace") throw invalidResponse(`${label}.mode must be merge or replace.`);
  return value;
}

function parseGoalList(value: unknown, label: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidResponse(`${label} must be an array.`);
  return value.filter((item) => typeof item === "string" && item.trim().length > 0).map((item) => String(item).trim().slice(0, 240)).slice(0, 8);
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
    expected = expectedValue.map((entry, expectedIndex) => {
      if (!isJsonObject(entry)) throw invalidResponse(`act.steps[${index}].expected[${expectedIndex}] must be an object.`);
      return { description: requiredString(entry.description, `act.steps[${index}].expected[${expectedIndex}].description`) };
    });
  }
  return { id, action, arguments: args, effect, target, ...(expected ? { expected } : {}) };
}

function parseTarget(value: JsonObject, index: number, depth = 0): TargetReference {
  if (depth > 1) throw invalidResponse(`act.steps[${index}].target endpoints may not nest.`);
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
  let from: TargetReference | undefined;
  let to: TargetReference | undefined;
  if (depth === 0) {
    if (value.from !== undefined) {
      if (!isJsonObject(value.from)) throw invalidResponse(`act.steps[${index}].target.from must be an object.`);
      from = parseTarget(value.from, index, 1);
    }
    if (value.to !== undefined) {
      if (!isJsonObject(value.to)) throw invalidResponse(`act.steps[${index}].target.to must be an object.`);
      to = parseTarget(value.to, index, 1);
    }
  } else if (value.from !== undefined || value.to !== undefined) {
    throw invalidResponse(`act.steps[${index}].target endpoints may not nest.`);
  }
  if ((from !== undefined || to !== undefined) && (reference !== undefined || coordinates !== undefined)) {
    throw invalidResponse(`act.steps[${index}].target cannot mix endpoints with reference or coordinates.`);
  }
  // Target-less capabilities (for example a bounded wait) legitimately use
  // an empty target object. Capability validation in Agent enforces whether a
  // reference or coordinates are required for the selected action.
  return { ...(description ? { description } : {}), ...(reference ? { reference } : {}), ...(coordinates ? { coordinates } : {}), ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) };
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
    const delivery: FinishProposal["delivery"] = value.delivery === "none" || value.delivery === "answer" || value.delivery === "draft_ready" || value.delivery === "external_effect"
      ? value.delivery as FinishProposal["delivery"]
      : undefined;
    const remaining = Array.isArray(value.remaining)
      ? value.remaining.filter((item) => typeof item === "string" && item.trim().length > 0).map((item) => String(item).trim().slice(0, 240)).slice(0, 8)
      : undefined;
    const result: FinishProposal = {
      kind: "finish",
      status: value.status,
      summary: requiredString(value.summary, "finish.summary"),
      ...(delivery === undefined ? {} : { delivery }),
      ...(remaining === undefined || remaining.length === 0 ? {} : { remaining }),
    };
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

function openAiHttpError(status: number, providerCode?: string): ProviderError {
  if (status === 429) {
    const normalizedCode = providerCode?.toLowerCase();
    if (normalizedCode === "creditbalanceexhausted" || normalizedCode === "insufficient_quota") {
      const diagnosticCode = providerCode?.toUpperCase() ?? "QUOTA_EXHAUSTED";
      return new ProviderError(
        "模型服务的可用额度已用完，请检查电脑端的模型配置。",
        `OPENAI_HTTP_429_${diagnosticCode}`,
        false,
        status,
      );
    }
    return new ProviderError("模型服务暂时繁忙，请稍后再试。", "OPENAI_HTTP_429", true, status);
  }
  const suffix = providerCode ? ` (${providerCode})` : "";
  return new ProviderError(`OpenAI returned HTTP ${status}${suffix}.`, `OPENAI_HTTP_${status}`, status >= 500, status);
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

function readScope(value: unknown): "focused" | "page" | "window" | "workspace" {
  if (value !== "focused" && value !== "page" && value !== "window" && value !== "workspace") throw invalidResponse("observe.scope is invalid.");
  return value;
}

function nonNegativeInteger(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nonNegativeIntegerOrThrow(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalidResponse(`${label} must be a non-negative integer.`);
  return value;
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

