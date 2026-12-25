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

/**
 * Optional model-maintained task state. These values are context-only: they
 * are not observations, approvals, targets, coordinates, receipts, or a
 * second execution state machine. Keeping the contracts here lets both GUI
 * tools carry an update without adding a third public tool.
 */
export type ModelPlanStepStatus = "pending" | "active" | "done" | "blocked";

export interface ModelPlanStep {
  readonly id: string;
  readonly label: string;
  readonly status?: ModelPlanStepStatus;
  readonly note?: string;
}

export interface ModelPlanUpdate {
  readonly mode?: "merge" | "replace";
  readonly goal?: string;
  readonly current?: string;
  readonly steps?: readonly ModelPlanStep[];
  readonly remaining?: readonly string[];
  /** Step ids to remove when a merge update corrects an earlier plan. */
  readonly remove?: readonly string[];
}

/** Normalized plan retained after applying one or more model updates. */
export interface ModelPlan {
  readonly goal?: string;
  readonly current?: string;
  readonly steps: readonly ModelPlanStep[];
  readonly remaining?: readonly string[];
}

export type ModelMemoryKind = "fact" | "excerpt" | "material" | "source" | "note";
export type ModelMemorySourceKind = "user" | "approved" | "current-observation" | "authorized-screen" | "model";

export interface ModelMemoryEntry {
  readonly id: string;
  readonly text: string;
  readonly kind?: ModelMemoryKind;
  /** Human-readable provenance or a public URL; never an executable handle. */
  readonly source?: string;
  readonly sourceKind?: ModelMemorySourceKind;
}

export interface ModelMemoryUpdate {
  readonly mode?: "merge" | "replace";
  readonly entries?: readonly ModelMemoryEntry[];
  /** Entry ids to remove when a merge update corrects earlier memory. */
  readonly remove?: readonly string[];
}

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
  /** Optional short fact about the current visible observation only. */
  readonly observationNote?: string;
  /** Optional model-owned plan revision carried with this normal GUI call. */
  readonly plan?: ModelPlanUpdate;
  /** Optional model-owned task memory revision carried with this normal GUI call. */
  readonly memory?: ModelMemoryUpdate;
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
  /** Optional short fact about the current visible observation only. */
  readonly observationNote?: string;
  /** Optional user-goal projection carried with the normal action turn. */
  readonly goals?: readonly string[];
  readonly remaining?: readonly string[];
  /** Optional model-owned plan revision carried with this normal GUI call. */
  readonly plan?: ModelPlanUpdate;
  /** Optional model-owned task memory revision carried with this normal GUI call. */
  readonly memory?: ModelMemoryUpdate;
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
  /** Provider-local transport fallback count; Host model recovery is logged separately. */
  readonly recoveryCount?: number;
  /** Bytes in the serialized request body; useful for detecting context growth without logging it. */
  readonly requestBytes?: number;
  /** Bytes consumed from the response transport, when the adapter can count them. */
  readonly responseBytes?: number;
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
export type ProviderErrorCategory = "model_timeout" | "model_network";

export type ProviderTimeoutPhase = "first_response" | "response_body" | "stream_idle" | "stream_total" | "soft_deadline";

/** Redacted transport facts safe for Host diagnostics; never includes prompts or headers. */
export interface ProviderFailureTelemetry {
  readonly phase?: ProviderTimeoutPhase;
  readonly elapsedMs?: number;
  readonly requestBytes?: number;
  readonly responseBytes?: number;
  /** Number of stream-to-complete transport fallbacks already attempted. */
  readonly fallbackCount?: number;
}

export class ProviderError extends Error {
  public constructor(
    message: string,
    public readonly code: string,
    public readonly retryable = false,
    public readonly httpStatus?: number,
    options?: ErrorOptions,
    public readonly category?: ProviderErrorCategory,
    public readonly telemetry?: ProviderFailureTelemetry,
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
