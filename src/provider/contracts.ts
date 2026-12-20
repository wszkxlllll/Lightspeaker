/**
 * Provider-facing contracts for the Lightspeaker V2 agent.
 *
 * This file deliberately contains no OpenAI, browser, or task-store imports.
 * The provider is a transport/parser; the Agent owns task context and the
 * executor owns the real GUI driver.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export type JsonSchema = JsonObject;

export type ActionEffect = "read" | "draft" | "commit" | "unknown";
export type TargetMode = "reference" | "coordinates" | "either" | "dual" | "none";

/** A backend capability, not a site-specific skill or workflow rule. */
export interface GuiActionCapability {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly effects: readonly ActionEffect[];
  readonly target: TargetMode;
  readonly coordinateSpace?: string;
}

export interface ObserveCapability {
  readonly description?: string;
  readonly scopes: readonly ("focused" | "page" | "window" | "workspace")[];
  readonly supportsText: boolean;
  readonly supportsStructured: boolean;
  readonly supportsScreenshot: boolean;
  readonly screenshotDescription?: string;
}

export interface GuiBackendCapabilities {
  readonly observe: ObserveCapability;
  readonly actions: readonly GuiActionCapability[];
  readonly backendId?: string;
  readonly version?: string;
}

export interface ObserveProposal {
  readonly kind: "observe";
  readonly request: ObserveRequest;
}

export interface ObserveRequest {
  /** A narrow, user-relevant query. Empty means the focused context. */
  readonly query?: string;
  readonly scope?: "focused" | "page" | "window" | "workspace";
  /** Zero-based offset into the backend's ranked query result window. */
  readonly offset?: number;
  /** Screenshots are opt-in and should be requested only when useful. */
  readonly includeScreenshot?: boolean;
  readonly screenshotReason?: string;
}

export interface TargetReference {
  readonly description?: string;
  readonly reference?: string;
  readonly coordinates?: readonly [number, number];
  /** Dual endpoint target used by the generic drag action. */
  readonly from?: TargetReference;
  readonly to?: TargetReference;
}

export interface ExpectedState {
  readonly description: string;
}

/**
 * One declarative step proposed by the model. `effect` is a claim to be
 * checked by Review/Execution; it is never an approval and never authorizes a
 * driver call by itself.
 */
export interface ActStepProposal {
  readonly id: string;
  readonly action: string;
  readonly arguments: JsonObject;
  readonly effect: ActionEffect;
  readonly target: TargetReference;
  readonly expected?: readonly ExpectedState[];
}

export interface ActProposal {
  readonly kind: "act";
  readonly steps: readonly ActStepProposal[];
  /** Optional user-goal projection carried with the normal action turn. */
  readonly goals?: readonly string[];
  readonly remaining?: readonly string[];
}

export interface ClarifyProposal {
  readonly kind: "clarify";
  readonly question: string;
}

/**
 * A model report is still a proposal. Task/Verifier must decide whether its
 * status can be exposed as a completed business result.
 */
export interface FinishProposal {
  readonly kind: "finish";
  readonly status: "success" | "partial" | "blocked";
  readonly summary: string;
  /** Structured delivery classification, supplied with the normal finish turn. */
  readonly delivery?: "answer" | "draft_ready" | "external_effect" | "none";
  /** Explicit remaining goal items when the model detected an early finish. */
  readonly remaining?: readonly string[];
}

export type GuiProposal = ObserveProposal | ActProposal;
export type ModelDecision = GuiProposal | ClarifyProposal | FinishProposal;

export interface ProviderToolCall {
  readonly id: string;
  readonly name: "observe" | "act";
  readonly arguments: JsonObject;
}

export interface ProviderToolResult {
  readonly callId: string;
  /** This is the model-visible, already redacted result from Execution. */
  readonly output: JsonValue;
}

export type ProviderContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mediaType: string; readonly dataBase64: string }
  | { readonly type: "tool_result"; readonly result: ProviderToolResult };

export interface ProviderInputItem {
  readonly role: "user" | "assistant" | "tool";
  readonly content?: readonly ProviderContent[];
  readonly calls?: readonly ProviderToolCall[];
  /** Raw provider output items used to continue a Responses conversation. */
  readonly continuation?: readonly JsonObject[];
}

export interface ProviderToolDefinition {
  readonly type: "function";
  readonly name: "observe" | "act";
  readonly description: string;
  readonly parameters: JsonSchema;
}

export interface ProviderRequest {
  readonly requestId: string;
  readonly instructions: string;
  readonly input: readonly ProviderInputItem[];
  readonly tools: readonly ProviderToolDefinition[];
  /** Host-owned control identity; never sent as a model-visible tool result. */
  readonly taskContext?: {
    readonly taskId: string;
    readonly revision: number;
    readonly controlGeneration: number;
    readonly observation?: { readonly id: string; readonly summary: string };
  };
}

export interface ProviderUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cachedInputTokens?: number;
}

export interface ProviderTelemetry {
  readonly transport: "stream" | "nonstream" | "stream-fallback";
  readonly durationMs: number;
  /** First complete, validated candidate; never a partial stream preview. */
  readonly firstCandidateMs?: number;
  /** Final complete, validated decision. */
  readonly finalDecisionMs: number;
  /** Whether a complete stream candidate was prepared through the read-only integration hook. */
  readonly readOnlyPreparation?: "used" | "discarded" | "not_requested";
  readonly readOnlyPreparationMs?: number;
}

export interface ProviderResponse {
  readonly responseId?: string;
  readonly decision: ModelDecision;
  readonly toolCall?: ProviderToolCall;
  readonly usage?: ProviderUsage;
  readonly telemetry?: ProviderTelemetry;
  /** Read-only preparation result; present only when a completed stream wins. */
  readonly preparedRead?: JsonValue;
  /**
   * Complete response retained for audit/replay fallback. Callers decide what
   * may be persisted; this adapter does not write it to disk.
   */
  readonly rawResponse: unknown;
  readonly continuation?: readonly JsonObject[];
}

export interface ModelProvider {
  readonly id: string;
  decide(request: ProviderRequest, options: { readonly signal: AbortSignal }): Promise<ProviderResponse>;
  close?(): Promise<void>;
}

/** Stable cross-provider categories used only for public failure projection. */
export type ProviderErrorCategory = "model_timeout";

export class ProviderError extends Error {
  public constructor(
    message: string,
    public readonly code: string,
    public readonly retryable = false,
    public readonly httpStatus?: number,
    options?: ErrorOptions,
    public readonly category?: ProviderErrorCategory,
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value) && Object.values(value).every(isJsonValue);
}
