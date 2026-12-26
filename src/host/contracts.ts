import type { Clock } from "../shared/clock.js";
import type { EffectClass, PublicConfirmation } from "../review/contracts.js";
import type { PublicTaskContinuation, TaskApprovalCard, TaskRecoverySnapshot, TaskScope, TaskScopeInput } from "../task/types.js";
import type { ProgressInput } from "../interaction/protocol.js";
import type { ExperienceHint } from "../shared/experience.js";
import type { ExperiencePort } from "./experience-port.js";
import type { HostBackendBinding } from "./backend-contracts.js";

/**
 * The Host owns composition only.  These ports intentionally describe one
 * decision at a time; an adapter may keep richer private state, but it cannot
 * make a second dispatch path visible to the product entry point.
 */

export type HostCommand =
  | { type: "pause"; taskId: string; commandId: string; pairingId?: string }
  | { type: "resume"; taskId: string; commandId: string; pairingId?: string; controlGeneration?: number }
  | { type: "cancel"; taskId: string; commandId: string; pairingId?: string }
  | { type: "revise"; taskId: string; commandId: string; text: string; pairingId?: string; scope?: TaskScopeInput }
  | { type: "approve"; taskId: string; commandId: string; approvalId: string; pairingId?: string; decisionChannel?: "button" | "voice" | "text"; readback?: DecisionReadback }
  | { type: "reject"; taskId: string; commandId: string; approvalId: string; pairingId?: string; decisionChannel?: "button" | "voice" | "text"; readback?: DecisionReadback }
  | { type: "replay"; taskId: string; commandId: string; approvalId: string; pairingId?: string };

export interface DecisionReadback {
  readonly playbackId?: string;
  readonly completed: boolean;
  readonly voiceEligible?: boolean;
}

export interface TaskView {
  taskId: string;
  status: string;
  revision: number;
  controlGeneration: number;
  /** Supplied by Task state, never inferred from the model request. */
  scope?: TaskScope;
  userRequest?: string;
  /** Derived from the durable task.continuation fact for HostAgentPort. */
  continuation?: PublicTaskContinuation;
  facts?: readonly { key: string; value: unknown; source?: string }[];
  pendingQuestion?: { questionId: string; question: string; revision: number; controlGeneration: number };
  pendingApproval?: {
    approvalId: string;
    operationId?: string;
    revision: number;
    summary: string;
    confirmation?: TaskApprovalCard;
    title?: string;
    action?: string;
    target?: PublicConfirmation["target"];
    fields?: PublicConfirmation["fields"];
    differences?: PublicConfirmation["differences"];
    consequences?: PublicConfirmation["consequences"];
    speech?: PublicConfirmation["speech"];
    expiresAt?: number;
  };
  lastResult?: unknown;
  /** Host-owned marker for a task that explicitly requested a fresh cloud document. */
  cloudDocument?: boolean;
  /** Explicit user-provided UTF-8 reference material for the same task. */
  referenceMaterial?: TaskReferenceMaterial;
}

export interface TaskReferenceMaterial {
  readonly filename: string;
  readonly mimeType: string;
  readonly text: string;
}

export interface TaskPort {
  create(input: { text: string; pairingId?: string; scope?: TaskScopeInput; continuation?: PublicTaskContinuation; cloudDocument?: boolean; referenceMaterial?: TaskReferenceMaterial }): Promise<TaskView>;
  view(taskId: string): Promise<TaskView | undefined>;
  command(command: HostCommand): Promise<{ accepted: boolean; view: TaskView; reason?: string }>;
  /** Revoke an unconsumed Task approval when Review did not accept the same decision. */
  revokeApproval?(input: { taskId: string; approvalId: string; reason: string; outcome?: "not_dispatched" | "unknown" }): Promise<{ accepted: boolean; view: TaskView; reason?: string }>;
  requestClarification?(taskId: string, question: string): Promise<TaskView>;
  /** Persist an answer to the current Host-owned clarification question. */
  answerClarification?(input: {
    taskId: string;
    questionId: string;
    text: string;
    pairingId?: string;
  }): Promise<{ accepted: boolean; view: TaskView; reason?: string }>;
  /** Durable resume transition; optional until the storage adapter exposes it. */
  resume?(input: { taskId: string; commandId: string; pairingId?: string; controlGeneration?: number }): Promise<{ accepted: boolean; view: TaskView; reason?: string }>;
  requestApproval?(taskId: string, approval: { approvalId: string; operationId?: string; summary: string; confirmation?: TaskApprovalCard; expiresAt?: number }): Promise<void>;
  recordExecution?(taskId: string, result: unknown): Promise<void>;
  /** Protected dispatch reservation. A durable Task may reject the intent; callers must stop before driver input. */
  recordIntent?(taskId: string, intent: unknown): Promise<{ accepted: boolean; reason?: string } | void>;
  recordReceipt?(taskId: string, receipt: unknown): Promise<void>;
  recordVerification?(taskId: string, verification: unknown): Promise<void>;
  recordFact?(taskId: string, fact: { kind: string; source: string; payload: unknown }): Promise<void>;
  finish?(taskId: string, result: unknown): Promise<void | { accepted: boolean; reason?: string; view?: TaskView }>;
  fail?(taskId: string, reason: string): Promise<void>;
  /** Returns the startup-only durable recovery snapshot; no dispatch is implied. */
  recover?(): Promise<TaskRecoverySnapshot> | TaskRecoverySnapshot | void;
  close?(): Promise<void> | void;
}

export type AgentProposal =
  | { kind: "observe"; taskId: string; revision: number; generation: number; request?: unknown; observationNote?: string }
  | { kind: "act"; taskId: string; revision: number; generation: number; action: unknown; observationNote?: string }
  | { kind: "clarify"; taskId: string; revision: number; generation: number; question: string }
  | { kind: "finish"; taskId: string; revision: number; generation: number; result: unknown };

export interface AgentTurnInput {
  task: TaskView;
  signal: AbortSignal;
  /** Optional advisory method hints from the explicitly enabled experience adapter. */
  experienceHints?: readonly ExperienceHint[];
}

export interface AgentTurn {
  proposal: AgentProposal;
  /** The model/provider request id is for stale-response diagnostics only. */
  requestId?: string;
}

export interface AgentPort {
  next(input: AgentTurnInput): Promise<AgentTurn>;
  /** Stop an in-flight turn for a normal pause while keeping completed history. */
  pause?(taskId: string): void;
  /** Invalidate old executable history for a revised requirement, retaining only compact task memory. */
  revise?(taskId: string): void;
  cancel(taskId: string): void;
  /** Drop all continuation state once a task is terminal or revoked. */
  forget?(taskId: string): void;
  /** Re-dispatch the exact pending proposal after its one-shot approval. */
  resumeApproved?(taskId: string): void;
  record?(taskId: string, output: unknown): void;
  close?(): Promise<void> | void;
}

export interface ReviewContext {
  task: TaskView;
  proposal: Extract<AgentProposal, { kind: "act" }>;
  observation?: unknown;
  /** The active Host turn signal; live evidence must be cancellable by pause/revise/cancel. */
  signal?: AbortSignal;
}

export type ReviewDecision =
  /**
   * `effect` is the Review-owned classification of the live operation.  It is
   * deliberately separate from the model's step.effect: an adapter may prove
   * that an `unknown` declaration is an ordinary read/draft, or promote a
   * mislabeled ordinary step to a commit boundary.  Older embedders may omit
   * it while they migrate; production Review ports always provide it.
   */
  | { kind: "allow"; permit: unknown; effect?: EffectClass }
  | { kind: "approval"; effect?: "commit"; approval: { approvalId: string; operationId?: string; summary: string; confirmation?: PublicConfirmation; expiresAt?: number } }
  | { kind: "observe"; effect?: EffectClass; reason: string }
  | { kind: "stop"; effect?: EffectClass; reason: string };

export interface ReviewPort {
  evaluate(context: ReviewContext): Promise<ReviewDecision>;
  decide?(input: { task: TaskView; approvalId: string; decision: "approve" | "reject"; channel?: "button" | "voice" | "text"; readback?: DecisionReadback }): Promise<{ accepted: boolean; permit?: unknown; reason?: string }>;
  authorize?(input: { task: TaskView; step: unknown; permit: unknown; evidence: unknown }): Promise<{ authorized: boolean; reason?: string }>;
}

export interface ExecutionContext {
  task: TaskView;
  proposal: Extract<AgentProposal, { kind: "act" }>;
  permit?: unknown;
  signal: AbortSignal;
}

export interface ExecutionResult {
  status: "not_started" | "executed" | "uncertain" | "failed" | "blocked";
  observation?: unknown;
  receipt?: unknown;
  reason?: string;
}

/**
 * Initial environment selection for a newly created task. `auto` deliberately
 * leaves the first decision to the model after it has received only the user
 * request and the environments already authorized for this Host.
 */
export type HostStartBackend = "auto" | "edge" | "cua" | "e2b";

/**
 * A cloud document is only a transport artifact after the Host has exported
 * bytes from the task-owned sandbox.  A screenshot, model claim, or GUI
 * receipt is intentionally not this type.
 */
export interface CloudDocumentArtifact {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

export interface ExecutionPort {
  /** Optional task-start hook used by the lazy backend router. */
  prepareTask?(taskId: string, startBackend?: HostStartBackend, cloudDocument?: boolean): Promise<{ accepted: boolean; reason?: string } | void>;
  /** Export an explicitly requested cloud document, then release its sandbox. */
  finalizeTask?(taskId: string, status?: "completed" | "failed" | "cancelled"): Promise<{ released: boolean; document?: CloudDocumentArtifact; reason?: string }>;
  /** Release a task-owned cloud sandbox without exporting an artifact. */
  releaseTask?(taskId: string): Promise<void>;
  observe?(input: {
    task: TaskView;
    proposal: Extract<AgentProposal, { kind: "observe" }>;
    signal: AbortSignal;
  }): Promise<ExecutionResult>;
  /** Optional compact read used by a provider's read-only preparation hook. */
  prepareRead?(input: {
    taskId: string;
    revision: number;
    controlGeneration: number;
    request?: { scope?: "focused" | "page"; query?: string; offset?: number; maxElements?: number; includeScreenshot?: boolean };
    signal: AbortSignal;
  }): Promise<ExecutionResult>;
  execute(context: ExecutionContext): Promise<ExecutionResult>;
  stop(taskId: string, generation: number): Promise<{ confirmed: boolean; reason?: string }>;
  resume?(generation: number, taskId?: string): void;
  /** Optional self-owned visible Edge handoff; remote/headless backends omit it. */
  prepareForDesktopSwitch?(signal?: AbortSignal): Promise<{ action: "minimized" | "restored" | "unchanged"; changed: boolean; activated?: boolean; visible?: boolean; foreground?: boolean; reason?: string }>;
  restoreAfterDesktopSwitch?(signal?: AbortSignal): Promise<{ action: "minimized" | "restored" | "unchanged"; changed: boolean; activated?: boolean; visible?: boolean; foreground?: boolean; reason?: string }>;
  cancelForDesktopSwitch?(): Promise<void>;
  health(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export interface VerifierPort {
  verify(input: {
    task: TaskView;
    proposal: Extract<AgentProposal, { kind: "act" }>;
    execution: ExecutionResult;
  }): Promise<{ status: "confirmed" | "partial" | "unconfirmed"; result?: unknown; missing?: string[] }>;
}

export interface InteractionPort {
  publish(view: TaskView): Promise<void>;
  /** Host's redacted stage/waiting projection; no task truth is changed. */
  publishProgress?(taskId: string, progress: ProgressInput): void;
  close(): Promise<void>;
  phoneApi?: {
    handle(request: { method: string; path: string; headers?: Readonly<Record<string, string | undefined>>; body?: unknown; local?: boolean; origin?: string }): Promise<{ status: number; headers?: Readonly<Record<string, string>>; body?: unknown }>;
  };
  pairing?: { createChallenge(origin: string): { pairingUrl: string; code: string }; sessionsList?(): readonly unknown[] };
}

export interface HostServices {
  task: TaskPort;
  agent: AgentPort;
  review: ReviewPort;
  execution: ExecutionPort;
  verifier: VerifierPort;
  interaction?: InteractionPort;
  /** Optional, explicitly enabled cross-task experience adapter. */
  experience?: ExperiencePort;
  /** Concrete backend identity/capabilities assembled for this Host session. */
  backend?: HostBackendBinding;
  /** Read-only access to a previously exported task-owned cloud artifact. */
  getCloudDocument?(taskId: string): CloudDocumentArtifact | undefined;
  clock?: Clock;
}

export interface HostEvent {
  sequence: number;
  at: number;
  type: string;
  taskId?: string;
  data?: unknown;
}
