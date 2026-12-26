import type {
  ActionEffect,
  FinishProposal,
  GuiBackendCapabilities,
  GuiProposal,
  JsonObject,
  JsonValue,
  ModelDecision,
  ModelMemoryEntry,
  ModelPlan,
  ModelProvider,
  ProviderInputItem,
  ProviderResponse,
} from "../provider/contracts.js";
import type { ExperienceHint } from "../shared/experience.js";

/** Advisory method description from the explicitly enabled local experience store. */
export type AgentExperienceHint = ExperienceHint;

export interface AgentFact {
  readonly key: string;
  readonly value: JsonValue;
  readonly source?: string;
}
/** Only facts explicitly cleared for model use belong in this snapshot. */
export interface AgentObservation {
  readonly id: string;
  readonly summary: string;
  readonly complete: boolean;
  readonly fields?: JsonObject;
  readonly image?: { readonly mediaType: string; readonly dataBase64: string; readonly width?: number; readonly height?: number };
}

/** Short, backend-approved public context handed across an environment switch. */
export interface AgentHandoff {
  readonly sourceUrl: string;
  readonly title?: string;
  readonly text: string;
  readonly sourceKind: "approved-public-body";
  readonly sourceBackend?: string;
}

/**
 * A model-only view of work already attempted in this task.  It is derived
 * from Task facts (or the current Host feedback before those facts are
 * visible), never used as permission or business-result evidence.
 */
export interface AgentProgressItem {
  readonly revision: number;
  readonly label: string;
  readonly effect?: ActionEffect;
  /** Host-local identity used only to reconcile one real receipt. */
  readonly key?: string;
}

export interface AgentTaskProgress {
  /** Revision of the task view that produced the latest projection. */
  readonly revision: number;
  readonly executed?: readonly AgentProgressItem[];
  readonly unverified?: readonly AgentProgressItem[];
  readonly notDone?: readonly AgentProgressItem[];
  /** A bounded scheduling hint; it never authorizes an action. */
  readonly next?: "verify" | "continue" | "clarify";
}

/** Stable model-maintained plan retained as task context only. */
export type AgentTaskPlan = ModelPlan;

/**
 * Small, model-safe state carried across ordinary follow-up turns.  This is
 * deliberately not a second task state machine: Task remains the durable
 * source of facts and approvals, while Agent only remembers enough of the
 * latest conversation to resolve a natural follow-up.
 */
export interface AgentTaskMemory {
  readonly originalRequest?: string;
  readonly previousRequests?: readonly string[];
  readonly latestAnswer?: {
    readonly status: "success" | "partial" | "blocked";
    readonly summary: string;
    readonly revision: number;
    readonly observationId?: string;
    readonly sourceUrl?: string;
    readonly sourceKind?: "body" | "controls" | "authorized-screen";
  };
  readonly latestProgress?: string;
  readonly remainingGoals?: readonly string[];
  readonly handoff?: AgentHandoff;
  readonly progress?: AgentTaskProgress;
  /** Optional plan explicitly written or revised by the model. */
  readonly plan?: AgentTaskPlan;
  /** Optional bounded notes/facts explicitly written by the model. */
  readonly entries?: readonly ModelMemoryEntry[];
}

export interface AgentTaskInput {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly userRequest: string;
  /** Explicit Host-selected cloud Writer task; never inferred from user text. */
  readonly cloudDocument?: boolean;
  readonly referenceMaterial?: { readonly filename: string; readonly mimeType: string; readonly text: string };
  readonly facts: readonly AgentFact[];
  readonly observations: readonly AgentObservation[];
  readonly capabilities: GuiBackendCapabilities;
  readonly history?: readonly ProviderInputItem[];
  /** Optional compact context for a natural follow-up; never an approval. */
  readonly memory?: AgentTaskMemory;
  /** Optional cross-task method hint; never evidence, permission, or replay data. */
  readonly experienceHints?: readonly AgentExperienceHint[];
}

export interface ProposalExecutionContext {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly requestId: string;
  readonly signal: AbortSignal;
}

export interface ProposalExecutionResult {
  /** Model-visible, already-redacted result. It is not an independent success claim. */
  readonly output: JsonValue;
  readonly progressed?: boolean;
  readonly progressKey?: string;
  readonly nextInput?: Partial<AgentTaskInput>;
}

export interface ProposalExecutor {
  execute(proposal: GuiProposal, context: ProposalExecutionContext): Promise<ProposalExecutionResult>;
}

export type AgentLoopState = "idle" | "running" | "paused" | "waiting_user" | "reported" | "blocked" | "failed" | "cancelled";

export interface AgentLoopOptions {
  readonly provider: ModelProvider;
  readonly executor: ProposalExecutor;
  readonly onEvent?: (event: AgentEvent) => void;
  /** Optional caller-owned budget. Undefined means no hidden turn limit. */
  readonly maxTurns?: number;
}

export type AgentEvent =
  | { readonly type: "started"; readonly taskId: string; readonly requestId: string }
  | { readonly type: "model.requested"; readonly taskId: string; readonly requestId: string; readonly turn: number }
  | { readonly type: "proposal.received"; readonly taskId: string; readonly requestId: string; readonly proposal: ModelDecision; readonly responseId?: string }
  | { readonly type: "proposal.executed"; readonly taskId: string; readonly requestId: string; readonly proposal: GuiProposal; readonly output: JsonValue }
  | { readonly type: "waiting_user"; readonly taskId: string; readonly question: string }
  | { readonly type: "reported"; readonly taskId: string; readonly report: FinishProposal }
  | { readonly type: "paused"; readonly taskId: string; readonly reason: string }
  | { readonly type: "stale.response"; readonly taskId: string; readonly requestId: string }
  | { readonly type: "error"; readonly taskId: string; readonly code: string; readonly message: string; readonly retryable: boolean }
  | { readonly type: "blocked"; readonly taskId: string; readonly reason: string };

export interface AgentRunResult {
  readonly status: Exclude<AgentLoopState, "idle" | "running">;
  readonly taskId: string;
  readonly turns: number;
  readonly proposal?: GuiProposal;
  readonly report?: FinishProposal;
  readonly question?: string;
  readonly reason?: string;
  readonly response?: ProviderResponse;
}

