import { createHash, randomUUID } from "node:crypto";

/**
 * Public facts exchanged by the phone and the Host.  This module deliberately
 * does not import Task, Review, Execution or a browser driver: it only owns
 * interaction timing, playback/listening binding and the user's control lane.
 */

export const INTERACTION_PROTOCOL = "lightspeaker.interaction.v1" as const;
// The Host can keep settling a driver operation. Do not hold the phone
// command queue (especially an explicit cancel behind pause) indefinitely.
const STOP_ACK_WAIT_MS = 3_000;

export type InteractionStatus =
  | "idle"
  | "working"
  | "waiting_user"
  | "waiting_verification"
  | "paused"
  | "disconnected"
  | "completed"
  | "cancelled"
  | "error";

export type ConnectionState = "connected" | "reconnecting" | "offline";

export type PlaybackState = "queued" | "started" | "ended" | "stopped" | "invalidated";

export type DecisionKind = "approve" | "reject" | "revise";

export interface ApprovalField {
  readonly key?: string;
  readonly label: string;
  readonly value: string;
  readonly changed?: boolean;
  readonly required?: boolean;
  readonly redacted?: boolean;
  readonly truncated?: boolean;
  readonly segments?: readonly string[];
}

export interface ApprovalDifference {
  readonly key: string;
  readonly label: string;
  readonly kind: "added" | "removed" | "changed" | "unchanged";
  readonly before?: string;
  readonly after?: string;
  readonly beforeRedacted?: boolean;
  readonly afterRedacted?: boolean;
  readonly beforeTruncated?: boolean;
  readonly afterTruncated?: boolean;
  readonly beforeSegments?: readonly string[];
  readonly afterSegments?: readonly string[];
}

export interface ApprovalConsequence {
  readonly kind?: string;
  readonly label: string;
  readonly value: string;
  readonly status?: "confirmed" | "possible" | "unknown";
  readonly requiresSeparateDecision?: boolean;
  readonly redacted?: boolean;
  readonly truncated?: boolean;
  readonly segments?: readonly string[];
}

export interface ApprovalView {
  readonly approvalId: string;
  readonly operationId: string;
  readonly revision: number;
  readonly title: string;
  readonly consequence: string;
  readonly fields: readonly ApprovalField[];
  readonly action?: string;
  readonly target?: { readonly kind: string; readonly displayName: string };
  readonly differences?: readonly ApprovalDifference[];
  readonly consequences?: readonly ApprovalConsequence[];
  readonly speechSegments?: readonly string[];
  readonly speechComplete?: boolean;
  /** Public confirmation completeness from Review/Task. */
  readonly completeness?: {
    readonly complete: boolean;
    readonly missing: readonly string[];
    readonly uncertain: readonly string[];
  };
  readonly speakText: string;
  readonly expiresAt: number;
  /** Buttons are an explicit, accessible decision channel. */
  readonly buttonAvailable: boolean;
  /** Voice requires a completed playback bound to this approval. */
  readonly voiceAvailable: boolean;
  /** Metadata only; the phone fetches the bounded image on demand. */
  readonly screenImage?: { readonly available: true; readonly label: string };
}

export type TaskScopeMode = "read" | "draft" | "ask_before_commit";

/** User-selected task ceiling. Host Task remains the source of persistence. */
export interface TaskScopeSelection {
  readonly mode: TaskScopeMode;
  readonly allowCommit: boolean;
  readonly explicit: true;
}

export interface TaskScopeView {
  readonly mode?: TaskScopeMode;
  readonly maxEffect?: "read" | "draft" | "commit";
  readonly allowCommit: boolean;
  readonly allowedTargetKinds?: readonly string[];
  readonly explicit?: boolean;
}

export interface UserTextReceipt {
  /** The Host already persisted this text as the task's initial requirement. */
  readonly initial?: boolean;
  /** The Host answered a durable clarification question. */
  readonly answered?: boolean;
  /** The Host explicitly rejected the bound clarification (usually stale). */
  readonly rejected?: boolean;
  readonly reason?: string;
}

export interface PlaybackView {
  readonly playbackId: string;
  readonly approvalId?: string;
  readonly revision: number;
  readonly text: string;
  readonly state: PlaybackState;
  readonly queuedAt: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly interruptedAt?: number;
}

export interface TranscriptView {
  readonly utteranceId: string;
  readonly revision: number;
  readonly text: string;
  readonly final: boolean;
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface PendingQuestionView {
  readonly questionId?: string;
  readonly question: string;
  readonly revision: number;
  readonly controlGeneration: number;
}

/** Host-owned terminal delivery markers safe to expose to the phone. */
export type PublicResultDelivery = "cloud-document-ready" | "cloud-document-unavailable";

export interface ResultView {
  readonly operationId?: string;
  readonly outcome: "succeeded" | "partial" | "rejected" | "cancelled" | "unknown";
  readonly text: string;
  readonly checkedAt: number;
  /** Public origin only; query strings and private paths are stripped. */
  readonly sourceUrl?: string;
  /** Host must state this explicitly; a model summary alone is not verified. */
  readonly verified?: boolean;
  /** Only copied from a Host-runtime cloud-document result after validation. */
  readonly delivery?: PublicResultDelivery;
}

/**
 * Public-only recap for the phone/result handoff. It is derived from the
 * durable Task continuation and current progress; it contains no events,
 * private evidence, permissions, or browser payloads.
 */
export interface RecapView {
  readonly previousAnswer?: string;
  readonly sourceUrl?: string;
  readonly stage?: string;
}

/**
 * A short, public progress projection.  It intentionally carries no model
 * output, browser evidence, credentials, or site-specific fields.  Host maps
 * its internal event stream to this view; Interaction owns presentation and
 * drops a projection that belongs to an older task generation.
 */
export type ProgressPhase =
  | "starting"
  | "thinking"
  | "observing"
  | "reviewing"
  | "waiting_user"
  | "executing"
  | "verifying"
  | "waiting_verification"
  | "paused"
  | "blocked"
  | "completed"
  | "error";

export interface ProgressView {
  readonly phase: ProgressPhase;
  readonly text: string;
  readonly waitingReason?: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly updatedAt: number;
}

export type ProgressInput = Omit<ProgressView, "revision" | "controlGeneration" | "updatedAt"> & {
  readonly revision?: number;
  readonly controlGeneration?: number;
  readonly updatedAt?: number;
  /** Marks a model observation note so presentation can keep it low priority. */
  readonly observationNote?: boolean;
};

export interface PublicInteractionSnapshot {
  readonly protocol: typeof INTERACTION_PROTOCOL;
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly status: InteractionStatus;
  readonly connection: ConnectionState;
  readonly controlPending: boolean;
  readonly latestNotice?: string;
  readonly recap?: RecapView;
  readonly progress?: ProgressView;
  readonly approval?: ApprovalView;
  readonly playback?: PlaybackView;
  readonly transcript?: TranscriptView;
  readonly question?: PendingQuestionView;
  readonly scope?: TaskScopeView;
  /** Server-computed, read-only continuation affordance for an unresolved write. */
  readonly canStartReadOnlyTask?: boolean;
  readonly result?: ResultView;
  readonly eventSequence: number;
}

export type InteractionCommandKind =
  | "pause"
  | "urgent_stop"
  | "cancel"
  | "resume"
  | "text"
  | "speech_onset"
  | "speech_partial"
  | "speech_final"
  | "approve"
  | "reject"
  | "revise"
  | "replay"
  | "status";

export interface InteractionCommand {
  readonly protocol?: typeof INTERACTION_PROTOCOL;
  readonly commandId: string;
  readonly sessionId: string;
  /** Injected by PhoneApi from the authenticated pairing session. */
  readonly pairingId?: string;
  readonly taskId: string;
  readonly kind: InteractionCommandKind;
  readonly sentAt?: number;
  readonly revision?: number;
  readonly controlGeneration?: number;
  readonly approvalId?: string;
  readonly playbackId?: string;
  readonly utteranceId?: string;
  readonly text?: string;
  readonly questionId?: string;
  readonly scope?: TaskScopeSelection;
}

export type InteractionEventType =
  | "control.requested"
  | "control.applied"
  | "control.uncertain"
  | "playback.queued"
  | "playback.started"
  | "playback.ended"
  | "playback.interrupted"
  | "playback.invalidated"
  | "speech.onset"
  | "speech.partial"
  | "speech.final"
  | "decision.recorded"
  | "decision.expired"
  | "revision.changed"
  | "connection.changed"
  | "notice"
  | "result";

export interface InteractionEvent {
  readonly protocol: typeof INTERACTION_PROTOCOL;
  readonly eventId: string;
  readonly sequence: number;
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly type: InteractionEventType;
  readonly at: number;
  readonly data: Readonly<Record<string, unknown>>;
}

export type ControlKind = "pause" | "urgent_stop" | "cancel" | "speech_onset" | "resume";

export interface ControlRequest {
  readonly taskId: string;
  readonly pairingId?: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly kind: ControlKind;
  readonly reason: "user" | "speech_onset" | "disconnect";
}

export interface ControlReceipt {
  readonly applied: boolean;
  readonly uncertain?: boolean;
  readonly message?: string;
}

export interface InteractionCallbacks {
  /** Unique sender of real input. This callback is the only Host control edge. */
  readonly requestControl?: (request: ControlRequest) => Promise<ControlReceipt> | ControlReceipt;
  /** Review receives a decision; Interaction never dispatches an external action. */
  readonly onDecision?: (decision: {
    readonly taskId: string;
    readonly pairingId?: string;
    readonly approvalId: string;
    readonly operationId: string;
    readonly revision: number;
    readonly kind: DecisionKind;
    readonly source: "button" | "voice" | "text";
    readonly readback: {
      readonly playbackId?: string;
      readonly completed: boolean;
      readonly voiceEligible?: boolean;
    };
    readonly text?: string;
  }) => Promise<void> | void;
  /** Newly accepted user input is handed to Task/Agent by the Host. */
  readonly onUserText?: (input: {
    readonly taskId: string;
    readonly pairingId?: string;
    readonly revision: number;
    readonly controlGeneration: number;
    readonly text: string;
    readonly utteranceId?: string;
    readonly questionId?: string;
    readonly answer?: boolean;
    readonly source: "text" | "speech";
  }) => Promise<UserTextReceipt | void> | UserTextReceipt | void;
  readonly now?: () => number;
  readonly id?: () => string;
}

interface InternalPlayback extends PlaybackView {
  readonly approvalId?: string;
}

interface AcceptedSpeechOnset {
  readonly utteranceId: string;
  readonly approvalId?: string;
  readonly playbackId?: string;
  readonly questionId?: string;
  readonly revision: number;
  readonly startedAt: number;
}

interface CommandRecord {
  readonly digest: string;
  readonly receipt: CommandReceipt;
}

export interface CommandReceipt {
  readonly commandId: string;
  readonly status: "accepted" | "applied" | "rejected" | "outcome_unknown";
  readonly message: string;
  readonly duplicate?: boolean;
  readonly eventSequence: number;
}

const DECISION_APPROVE = /^(好|好的|同意|批准|确认|确认发送|确认保存|可以|可以发送|发出去|执行|就这样|是的|yes|approve|confirm)[。！!，, ]*$/iu;
const DECISION_REJECT = /^(不|不用|不要|拒绝|否决|取消|别发|不要发送|不要保存|停止|算了|no|reject|cancel)[。！!，, ]*$/iu;
const EXPLICIT_REVISION = /(?:改成|改为|换成|换为|修改为|不要这个|改发|改到|改给|换给|其实|不对|等等|等一下|先停|暂停)/u;

/**
 * Interaction state machine.  Every mutating operation is serialized by the
 * async command method.  A duplicate command id returns its original receipt;
 * a command from an old revision/control generation cannot reopen a decision.
 */
export class InteractionController {
  private readonly now: () => number;
  private readonly id: () => string;
  private callbacks: InteractionCallbacks;
  private readonly seenCommands = new Map<string, CommandRecord>();
  private readonly eventLog: InteractionEvent[] = [];
  private snapshotValue: PublicInteractionSnapshot;
  private approvalValue: ApprovalView | undefined;
  private playbackValue: InternalPlayback | undefined;
  private transcriptValue: TranscriptView | undefined;
  private speechOnsetValue: AcceptedSpeechOnset | undefined;
  private resultValue: ResultView | undefined;
  private observationNoteValue: { readonly revision: number; readonly controlGeneration: number; readonly text: string } | undefined;
  private readonly retiredQuestionIds = new Set<string>();
  /** Utterances that were active when a stop became authoritative. */
  private readonly retiredUtteranceIds = new Set<string>();
  private sequence = 0;
  private revisionValue = 0;
  private generationValue = 0;
  // Suppress obsolete progress and approvals while the Host is stopping.
  // The phone must not advance the durable generation just by asking.
  private pendingStop?: { readonly generation: number; readonly kind: ControlKind; readonly commandId: string };
  private serial: Promise<unknown> = Promise.resolve();

  public constructor(taskId: string, callbacks: InteractionCallbacks = {}) {
    if (!isSafeId(taskId)) throw new Error("taskId must be a short opaque identifier");
    this.now = callbacks.now ?? Date.now;
    this.id = callbacks.id ?? randomUUID;
    this.callbacks = callbacks;
    this.snapshotValue = {
      protocol: INTERACTION_PROTOCOL,
      taskId,
      revision: 0,
      controlGeneration: 0,
      status: "idle",
      connection: "connected",
      controlPending: false,
      eventSequence: 0,
    };
  }

  public get taskId(): string { return this.snapshotValue.taskId; }

  /** Integration may attach HostRuntime callbacks after composition. */
  public bindCallbacks(callbacks: InteractionCallbacks): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public snapshot(): PublicInteractionSnapshot {
    return structuredClone(this.snapshotValue);
  }

  public events(afterSequence = 0): readonly InteractionEvent[] {
    return this.eventLog.filter((event) => event.sequence > afterSequence).map((event) => structuredClone(event));
  }

  /** Read-only idempotency lookup used after a phone response is lost. */
  public receipt(commandId: string): CommandReceipt | undefined {
    const record = this.seenCommands.get(commandId);
    return record === undefined ? undefined : structuredClone(record.receipt);
  }

  public setWorking(notice?: string): void {
    if (this.snapshotValue.status === "disconnected") return;
    this.snapshotValue = {
      ...this.snapshotValue,
      status: "working",
      latestNotice: notice,
      recap: updateRecapStage(this.snapshotValue.recap, notice ?? statusMessage("working")),
    };
    if (notice) this.emit("notice", { text: notice, delivery: "polite" });
  }

  public setWaiting(notice?: string): void {
    this.snapshotValue = {
      ...this.snapshotValue,
      status: "waiting_user",
      latestNotice: notice,
      recap: updateRecapStage(this.snapshotValue.recap, notice ?? statusMessage("waiting_user")),
    };
    if (notice) this.emit("notice", { text: notice, delivery: "polite" });
  }

  /**
   * Apply a Host-owned, public progress update.  This is deliberately a
   * projection rather than task state: it is useful while a model, browser,
   * or verifier is waiting, but it cannot grant a permit or advance a task.
   */
  public setProgress(input: ProgressInput): boolean {
    const text = input.text.trim();
    if (!text) return false;
    const revision = input.revision ?? this.revisionValue;
    const controlGeneration = input.controlGeneration ?? this.generationValue;
    // Progress is not an authority for either counter.  A delayed projection
    // may be ignored, while a future projection waits for Task's next view.
    if (revision !== this.revisionValue || controlGeneration !== this.generationValue) return false;
    if (this.pendingStop !== undefined || isTerminalInteractionStatus(this.snapshotValue.status)) return false;
    const previous = this.snapshotValue.progress;
    if (
      previous?.phase === input.phase
      && previous.text === text
      && previous.waitingReason === input.waitingReason
    ) return true;
    const progress: ProgressView = {
      phase: input.phase,
      text,
      ...(input.waitingReason === undefined ? {} : { waitingReason: input.waitingReason }),
      revision,
      controlGeneration,
      updatedAt: input.updatedAt ?? this.now(),
    };
    if (this.snapshotValue.status === "disconnected" && input.phase !== "paused") return false;
    if (input.observationNote === true) {
      const previousNote = this.observationNoteValue;
      if (previousNote?.revision === revision && previousNote.controlGeneration === controlGeneration && previousNote.text === text) return true;
      this.observationNoteValue = { revision, controlGeneration, text };
      this.emit("notice", { text, delivery: "polite", observationNote: true, phase: input.phase });
      return true;
    }
    // Progress is presentation only.  Task sync remains the sole authority
    // for status/terminal transitions; a notice must never open a new task or
    // hide a durable cancellation while it is still being persisted.
    this.snapshotValue = {
      ...this.snapshotValue,
      progress,
      latestNotice: text,
      recap: updateRecapStage(this.snapshotValue.recap, text),
    };
    this.emit("notice", {
      text,
      delivery: "polite",
      phase: input.phase,
      ...(input.waitingReason === undefined ? {} : { waitingReason: input.waitingReason }),
    });
    return true;
  }

  /**
   * Host-facing projection hook. It accepts only public task facts; the phone
   * cannot use it to grant a permit or dispatch an action.
   */
  public syncTaskView(view: {
    readonly taskId: string;
    readonly status?: string;
    readonly revision?: number;
    readonly controlGeneration?: number;
    /** Public Task continuation only; no private facts or permissions. */
    readonly continuation?: {
      readonly latestAnswer?: { readonly summary?: string; readonly sourceUrl?: string };
      readonly latestProgress?: string;
    };
    readonly pendingQuestion?: { readonly questionId?: string; readonly question: string; readonly revision?: number; readonly controlGeneration?: number };
    readonly pendingApproval?: {
      readonly approvalId: string;
      readonly operationId?: string;
      readonly summary?: string;
      readonly expiresAt?: number;
      readonly title?: string;
      readonly action?: string;
      readonly target?: { readonly kind: string; readonly displayName: string };
      readonly fields?: readonly ApprovalField[];
      readonly differences?: readonly ApprovalDifference[];
      readonly consequences?: readonly ApprovalConsequence[];
      readonly speech?: { readonly text: string; readonly segments?: readonly string[]; readonly complete?: boolean };
      readonly completeness?: { readonly complete: boolean; readonly missing: readonly string[]; readonly uncertain: readonly string[] };
      readonly confirmation?: {
        readonly completeness?: { readonly complete: boolean; readonly missing: readonly string[]; readonly uncertain: readonly string[] };
        readonly fields?: readonly ApprovalField[];
        readonly differences?: readonly ApprovalDifference[];
        readonly consequences?: readonly ApprovalConsequence[];
        readonly screenImage?: { readonly available: true; readonly label: string };
      };
    };
    readonly scope?: TaskScopeView;
    readonly lastResult?: unknown;
  }): void {
    if (view.taskId !== this.taskId) throw new Error("task view belongs to another interaction task");
    const nextRevision = Number.isSafeInteger(view.revision) && view.revision! >= 0 ? view.revision! : this.revisionValue;
    const nextGeneration = Number.isSafeInteger(view.controlGeneration) && view.controlGeneration! >= 0 ? view.controlGeneration! : this.generationValue;
    const status = normalizeStatus(view.status, this.snapshotValue.status);
    // Task is the authority for both counters. A delayed projection must not
    // reopen an old clarification or regress a terminal/working state while a
    // reconnect is catching up.
    // A terminal task is immutable from the phone's point of view. Runtime
    // work can finish an already-aborted model turn and publish its older
    // paused/clarification projection after cancel has committed. Accepting
    // that same-generation projection would make a refresh reopen the old
    // task and its question. A new task gets a new controller/task id, so it
    // does not need an escape hatch here.
    if (isTerminalInteractionStatus(this.snapshotValue.status) && status !== this.snapshotValue.status) return;
    const stop = this.pendingStop;
    // A slow pause and the cancel queued behind it may target the very same
    // generation. The pause must not acknowledge the newer cancel.
    if (stop && !isTerminalInteractionStatus(status)
      && (nextGeneration < stop.generation || stop.kind === "cancel" || status !== "paused")) return;
    const terminalRecovery = isTerminalInteractionStatus(status)
      && !isTerminalInteractionStatus(this.snapshotValue.status)
      && (this.snapshotValue.controlPending || this.snapshotValue.connection !== "connected");
    if ((nextRevision < this.revisionValue || nextGeneration < this.generationValue) && !terminalRecovery) return;
    // Only an accepted pause may retire speech. An old poll arriving after
    // resume must leave the current microphone's partial transcript intact.
    const enteringPaused = status === "paused"
      && (this.snapshotValue.status !== "paused" || nextGeneration > this.generationValue);
    if (enteringPaused) {
      this.retireUtterance(this.transcriptValue?.utteranceId);
      this.transcriptValue = undefined;
      this.speechOnsetValue = undefined;
    }
    if (stop !== undefined || isTerminalInteractionStatus(status)) {
      this.pendingStop = undefined;
      this.snapshotValue = { ...this.snapshotValue, controlPending: false };
    }
    if (terminalRecovery && (nextRevision < this.revisionValue || nextGeneration < this.generationValue)) {
      // A local pause/resume command may speculatively advance the generation
      // before the durable Task view catches up. A terminal Task view is the
      // one authoritative recovery allowed to roll that optimistic counter
      // back; ordinary delayed non-terminal views remain rejected above.
      this.revisionValue = nextRevision;
      this.generationValue = nextGeneration;
      this.approvalValue = undefined;
      this.invalidatePlayback("task_terminal_recovery");
      this.snapshotValue = { ...this.snapshotValue, progress: undefined };
      this.observationNoteValue = undefined;
    }
    if (nextRevision > this.revisionValue || nextGeneration > this.generationValue) {
      this.revisionValue = Math.max(this.revisionValue, nextRevision);
      this.generationValue = Math.max(this.generationValue, nextGeneration);
      this.approvalValue = undefined;
      this.invalidatePlayback("task_view_changed");
      this.snapshotValue = { ...this.snapshotValue, progress: undefined };
      this.observationNoteValue = undefined;
    }
    const priorNotice = this.snapshotValue.latestNotice;
    const progress = status === "completed" || status === "cancelled" || status === "error"
      ? undefined
      : this.snapshotValue.progress;
    const recap = recapFromTaskView(view.continuation, status, progress?.text);
    const currentQuestion = this.snapshotValue.question;
    const currentQuestionId = currentQuestion?.questionId;
    if (currentQuestion !== undefined && currentQuestionId !== undefined && (
      status !== "waiting_user"
      || view.pendingQuestion?.questionId !== currentQuestionId
      || (view.revision !== undefined && view.revision !== currentQuestion.revision)
      || (view.controlGeneration !== undefined && view.controlGeneration !== currentQuestion.controlGeneration)
    )) this.retireQuestion(currentQuestionId);
    const pendingQuestion = view.pendingQuestion;
    const pendingQuestionIsCurrent = status === "waiting_user"
      && pendingQuestion?.question !== undefined
      && (view.revision === undefined || view.revision === this.revisionValue)
      && (view.controlGeneration === undefined || view.controlGeneration === this.generationValue)
      && (pendingQuestion.revision === undefined || pendingQuestion.revision === this.revisionValue)
      && (pendingQuestion.controlGeneration === undefined || pendingQuestion.controlGeneration === this.generationValue);
    this.snapshotValue = {
      ...this.snapshotValue,
      revision: this.revisionValue,
      controlGeneration: this.generationValue,
      status,
      recap,
      progress,
      ...(enteringPaused ? { transcript: undefined } : {}),
      ...(view.scope === undefined ? {} : { scope: normalizeTaskScope(view.scope) }),
      ...(pendingQuestionIsCurrent
        ? { question: { ...(pendingQuestion.questionId === undefined ? {} : { questionId: pendingQuestion.questionId }), question: pendingQuestion.question, revision: this.revisionValue, controlGeneration: this.generationValue }, latestNotice: pendingQuestion.question }
        : status === "waiting_user" ? {} : { question: undefined }),
    };
    // A phone POST can finish before the desktop has acknowledged the stop.
    // Once the matching Task view arrives, polling the original command must
    // return the same answer as polling the task. Never send the command again.
    if (stop && status === (stop.kind === "cancel" ? "cancelled" : "paused")) {
      const record = this.seenCommands.get(stop.commandId);
      if (record?.receipt.status === "outcome_unknown") {
        const receipt = this.confirmStop(stop.commandId, stop.kind);
        this.seenCommands.set(stop.commandId, { digest: record.digest, receipt });
      }
    }
    if (pendingQuestionIsCurrent) {
      if (priorNotice !== pendingQuestion.question) this.emit("notice", { text: pendingQuestion.question, delivery: "polite" });
    }
    if (view.pendingApproval === undefined && status !== "waiting_user" && (this.approvalValue !== undefined || this.snapshotValue.approval !== undefined)) {
      // A terminal or resumed Host view without a new approval supersedes the
      // old card. Do not let its bound playback keep the confirmation visible
      // or compete with the result announcement.
      this.approvalValue = undefined;
      this.speechOnsetValue = undefined;
      this.playbackValue = undefined;
      this.snapshotValue = { ...this.snapshotValue, approval: undefined, playback: undefined };
    }
    if (view.pendingApproval !== undefined && view.pendingApproval.approvalId) {
      const pending = view.pendingApproval;
      const consequence = pending.summary || pending.consequences?.map((item) => `${item.label}：${item.value}`).join("；") || "请核对当前操作的对象和后果。";
      const speakText = pending.speech?.text || consequence;
      const completeness = pending.completeness ?? pending.confirmation?.completeness;
      const fields = pending.fields ?? pending.confirmation?.fields;
      const differences = pending.differences ?? pending.confirmation?.differences;
      const consequences = pending.consequences ?? pending.confirmation?.consequences;
      const accepted = this.presentApproval({
        approvalId: pending.approvalId,
        operationId: pending.operationId ?? `operation:${pending.approvalId}`,
        revision: this.revisionValue,
        title: pending.title ?? "请确认当前操作",
        consequence,
        fields: fields ?? [{ label: "操作", value: consequence, required: true }],
        ...(pending.action === undefined ? {} : { action: pending.action }),
        ...(pending.target === undefined ? {} : { target: pending.target }),
        ...(differences === undefined ? {} : { differences }),
        ...(consequences === undefined ? {} : { consequences }),
        ...(pending.speech?.segments === undefined ? {} : { speechSegments: pending.speech.segments }),
        ...(pending.speech?.complete === undefined ? {} : { speechComplete: pending.speech.complete }),
        ...(completeness === undefined ? {} : { completeness }),
        ...(pending.confirmation?.screenImage === undefined ? {} : { screenImage: pending.confirmation.screenImage }),
        speakText,
        expiresAt: pending.expiresAt ?? this.now() + 5 * 60_000,
        buttonAvailable: publicApprovalAllowsButton({ completeness, fields, differences, consequences }),
        voiceAvailable: false,
      });
      if (accepted && this.playbackValue === undefined) this.queuePlayback(speakText, pending.approvalId);
    }
    // Task uses a string lastOutcome for pause/cancel reasons; only consume
    // structured public result objects so a pause reason cannot become a fake
    // failed result on the phone.
    if (view.lastResult !== undefined && typeof view.lastResult === "object" && view.lastResult !== null) {
      const result = view.lastResult as Record<string, unknown>;
      const rawText = typeof result.text === "string" ? result.text : typeof result.message === "string" ? result.message : undefined;
      const text = publicResultText(rawText, result);
      const verified = result.verified === true || result.status === "verified";
      const sourceUrl = publicSourceOrigin(result.sourceUrl);
      const outcome = result.outcome === undefined && status === "completed"
        ? "succeeded"
        : result.outcome === "succeeded"
        ? "succeeded"
        : result.outcome === "cancelled"
          ? "cancelled"
          : result.outcome === "partial"
            ? "partial"
            : result.outcome === "failed"
              ? "rejected"
            : "unknown";
      // Task's source=task unknown value is a pause/cancel reason, not a
      // terminal user result. Only consume it when the Host explicitly marks
      // independent verification; otherwise keep the paused projection.
      const suppressTaskReason = result.source === "task"
        && !verified
        && result.status !== "verified"
        && result.outcome !== "failed";
      if (text && !suppressTaskReason) {
        const delivery = publicHostResultDelivery(result);
        this.setResult({
          outcome,
          text,
          checkedAt: this.now(),
          ...(verified ? { verified: true } : {}),
          ...(sourceUrl === undefined ? {} : { sourceUrl }),
          ...(delivery === undefined ? {} : { delivery }),
        });
      }
    }
  }

  public setResult(result: ResultView): void {
    this.retireQuestion(this.snapshotValue.question?.questionId);
    this.resultValue = structuredClone({ ...result, text: publicResultText(result.text, result as unknown as Record<string, unknown>) ?? result.text });
    const resultStatus = result.outcome === "succeeded"
      ? "completed"
      : result.outcome === "cancelled"
        ? "cancelled"
        : result.outcome === "unknown" && this.snapshotValue.status === "waiting_verification"
          ? "waiting_verification"
          : "error";
    this.snapshotValue = {
      ...this.snapshotValue,
      status: resultStatus,
      result: this.resultValue,
      latestNotice: result.text,
      question: undefined,
    };
    this.emit("result", result as unknown as Readonly<Record<string, unknown>>);
  }

  public setConnection(connection: ConnectionState): void {
    if (this.snapshotValue.connection === connection) return;
    const terminal = isTerminalInteractionStatus(this.snapshotValue.status);
    const recoveredStatus = terminal
      ? this.snapshotValue.status
      : connection === "connected" && this.snapshotValue.status === "disconnected" ? "paused" : this.snapshotValue.status;
    this.snapshotValue = {
      ...this.snapshotValue,
      connection,
      status: connection === "offline" && !terminal ? "disconnected" : recoveredStatus,
      controlPending: terminal ? false : connection !== "connected" || this.snapshotValue.controlPending,
    };
    if (connection !== "connected") {
      this.invalidatePlayback("connection");
      this.approvalValue = undefined;
      this.speechOnsetValue = undefined;
      this.snapshotValue = { ...this.snapshotValue, approval: undefined };
    }
    this.emit("connection.changed", { connection });
  }

  /** Update the server-side read-only continuation projection without emitting a user event. */
  public setReadOnlyTaskAvailability(allowed: boolean): void {
    if (this.snapshotValue.canStartReadOnlyTask === allowed) return;
    this.snapshotValue = { ...this.snapshotValue, canStartReadOnlyTask: allowed };
  }

  /** Host presents a newly reviewed confirmation. It is tied to the current revision. */
  public presentApproval(approval: ApprovalView): boolean {
    if (approval.revision !== this.revisionValue || approval.expiresAt <= this.now()) return false;
    if (!isSafeId(approval.approvalId) || !isSafeId(approval.operationId)) return false;
    if (this.approvalValue?.approvalId === approval.approvalId && this.approvalValue.revision === approval.revision) return true;
    const normalizedApproval = publicApprovalAllowsButton(approval) || !approval.buttonAvailable
      ? approval
      : { ...approval, buttonAvailable: false, voiceAvailable: false };
    this.approvalValue = structuredClone(normalizedApproval);
    this.playbackValue = undefined;
    this.transcriptValue = undefined;
    this.speechOnsetValue = undefined;
    this.snapshotValue = {
      ...this.snapshotValue,
      status: "waiting_user",
      approval: this.approvalValue,
      playback: undefined,
      transcript: undefined,
      controlPending: false,
      latestNotice: "等待你确认当前操作。",
    };
    this.emit("notice", { text: approval.speakText, delivery: "polite", approvalId: approval.approvalId });
    return true;
  }

  /** Queue playback. An approval is not listenable until this exact playback ends. */
  public queuePlayback(text: string, approvalId?: string): PlaybackView {
    const trimmed = text.trim();
    if (!trimmed) throw new Error("playback text cannot be empty");
    if (approvalId !== undefined && this.approvalValue?.approvalId !== approvalId) {
      throw new Error("playback approval is not current");
    }
    const playback: InternalPlayback = {
      playbackId: this.id(),
      approvalId,
      revision: this.revisionValue,
      text: trimmed,
      state: "queued",
      queuedAt: this.now(),
    };
    this.playbackValue = playback;
    this.snapshotValue = { ...this.snapshotValue, playback: playback, controlPending: false };
    if (this.approvalValue !== undefined && approvalId === this.approvalValue.approvalId) {
      this.approvalValue = { ...this.approvalValue, voiceAvailable: false };
      this.snapshotValue = { ...this.snapshotValue, approval: this.approvalValue };
    }
    this.emit("playback.queued", { playbackId: playback.playbackId, approvalId, text: trimmed });
    return structuredClone(playback);
  }

  /** Called by the actual audio output adapter when playback really starts. */
  public markPlaybackStarted(playbackId: string): boolean {
    const playback = this.playbackValue;
    if (playback === undefined || playback.playbackId !== playbackId || playback.state !== "queued") return false;
    const updated: InternalPlayback = { ...playback, state: "started", startedAt: this.now() };
    this.playbackValue = updated;
    this.snapshotValue = { ...this.snapshotValue, playback: updated };
    this.emit("playback.started", { playbackId });
    return true;
  }

  /** A browser speechSynthesis end callback is only an audio fact, never approval. */
  public markPlaybackEnded(playbackId: string): boolean {
    const playback = this.playbackValue;
    if (playback === undefined || playback.playbackId !== playbackId || playback.state !== "started") return false;
    const updated: InternalPlayback = { ...playback, state: "ended", endedAt: this.now() };
    this.playbackValue = updated;
    this.snapshotValue = { ...this.snapshotValue, playback: updated };
    if (this.approvalValue !== undefined && playback.approvalId === this.approvalValue.approvalId) {
      // A playback end callback is necessary but not sufficient. Review must
      // have supplied a complete public speech plan; legacy/summary-only cards
      // never become voice-eligible merely because a browser fired `ended`.
      this.approvalValue = { ...this.approvalValue, voiceAvailable: this.approvalValue.buttonAvailable && this.approvalValue.speechComplete === true };
      this.snapshotValue = { ...this.snapshotValue, approval: this.approvalValue };
    }
    this.emit("playback.ended", { playbackId });
    return true;
  }

  /** Local stop is immediate; the Host control receipt is reported separately. */
  public markPlaybackInterrupted(playbackId: string): boolean {
    const playback = this.playbackValue;
    if (playback === undefined || playback.playbackId !== playbackId || playback.state === "ended" || playback.state === "invalidated") return false;
    const updated: InternalPlayback = { ...playback, state: "stopped", interruptedAt: this.now() };
    this.playbackValue = updated;
    this.snapshotValue = { ...this.snapshotValue, playback: updated };
    if (this.approvalValue !== undefined && playback.approvalId === this.approvalValue.approvalId) {
      this.approvalValue = { ...this.approvalValue, voiceAvailable: false };
      this.snapshotValue = { ...this.snapshotValue, approval: this.approvalValue };
    }
    this.emit("playback.interrupted", { playbackId });
    return true;
  }

  public async handle(command: InteractionCommand): Promise<CommandReceipt> {
    const digest = digestCommand(command);
    // Check and store the receipt inside the same queue turn. A retry can
    // arrive while the original control is still awaiting the desktop.
    const operation = this.serial.then(async () => {
      const record = this.seenCommands.get(command.commandId);
      if (record !== undefined) {
        if (record.digest !== digest) return this.rejected(command.commandId, "同一个命令编号对应了不同内容。", "command_conflict");
        return { ...record.receipt, duplicate: true };
      }
      if (command.taskId !== this.taskId) return this.remember(command, this.rejected(command.commandId, "命令不属于当前任务。", "task_mismatch"), digest);
      return this.remember(command, await this.apply(command), digest);
    });
    this.serial = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async apply(command: InteractionCommand): Promise<CommandReceipt> {
    if (!isSafeId(command.commandId) || !isSafeId(command.sessionId)) return this.rejected(command.commandId, "命令编号无效。", "invalid_command");
    if (command.protocol !== undefined && command.protocol !== INTERACTION_PROTOCOL) return this.rejected(command.commandId, "手机和 Host 的交互协议版本不一致。", "protocol_mismatch");
    if (command.kind === "status") {
      const progress = this.snapshotValue.progress;
      const message = progress?.text ?? this.snapshotValue.latestNotice ?? statusMessage(this.snapshotValue.status);
      return this.accepted(command.commandId, message, false);
    }
    if (command.kind === "pause" || command.kind === "urgent_stop" || command.kind === "cancel" || command.kind === "speech_onset") {
      return this.applyControl(command);
    }
    if (command.kind === "resume") return this.applyResume(command);
    if (command.kind === "replay") return this.applyReplay(command);
    if (command.kind === "approve" || command.kind === "reject") return this.applyDecision(command.kind, command, command.kind === "approve" ? "button" : "button");
    if (command.kind === "speech_final") return this.applySpeechFinal(command);
    if (command.kind === "speech_partial") return this.applySpeechPartial(command);
    if (command.kind === "text" || command.kind === "revise") return this.applyText(command);
    return this.rejected(command.commandId, "不支持的交互命令。", "unsupported_command");
  }

  private questionMatches(command: InteractionCommand): boolean {
    const question = this.snapshotValue.question;
    return question !== undefined
      && question.questionId !== undefined
      && command.questionId === question.questionId
      && (command.revision === undefined || command.revision === question.revision)
      && (command.controlGeneration === undefined || command.controlGeneration === question.controlGeneration)
      && question.revision === this.revisionValue
      && question.controlGeneration === this.generationValue;
  }

  private retireQuestion(questionId: string | undefined): void {
    if (questionId === undefined) return;
    this.retiredQuestionIds.add(questionId);
    if (this.retiredQuestionIds.size > 128) this.retiredQuestionIds.delete(this.retiredQuestionIds.values().next().value!);
  }

  private retireUtterance(utteranceId: string | undefined): void {
    if (utteranceId === undefined) return;
    this.retiredUtteranceIds.add(utteranceId);
    if (this.retiredUtteranceIds.size > 128) this.retiredUtteranceIds.delete(this.retiredUtteranceIds.values().next().value!);
  }

  private clarificationAnswerRequired(command: InteractionCommand): CommandReceipt {
    if (command.questionId !== undefined && this.retiredQuestionIds.has(command.questionId)) return this.rejected(command.commandId, "这条回答对应的澄清问题已经失效，未创建新任务。", "clarification_not_current");
    return this.rejected(command.commandId, "请回答当前电脑提出的问题；如果要改口，请明确说出新的目标。", "clarification_answer_required");
  }

  private async applyControl(command: InteractionCommand): Promise<CommandReceipt> {
    const kind = command.kind as ControlKind;
    if (command.kind === "speech_onset" && this.snapshotValue.question !== undefined) {
      // A pending clarification owns the microphone onset.  A missing or
      // mismatched question binding must not fall through to the ordinary
      // speech-interruption pause path, otherwise a late answer could mutate
      // control state without ever being attached to the question.
      if (!this.questionMatches(command)) return this.clarificationAnswerRequired(command);
      if (!isSafeId(command.utteranceId ?? "")) return this.rejected(command.commandId, "没有可用的语音开始编号。", "invalid_transcript");
      const startedAt = this.now();
      this.transcriptValue = { utteranceId: command.utteranceId!, revision: this.revisionValue, text: "", final: false, startedAt };
      this.speechOnsetValue = { utteranceId: command.utteranceId!, questionId: command.questionId, revision: this.revisionValue, startedAt };
      this.snapshotValue = { ...this.snapshotValue, transcript: this.transcriptValue };
      this.emit("speech.onset", { utteranceId: command.utteranceId, questionId: command.questionId });
      return this.accepted(command.commandId, "已开始听取这条回答。", false);
    }
    // After a confirmation has finished playing, the microphone is the
    // decision channel. Do not send a second pause that would invalidate the
    // very approval the user is answering; bind the onset to a new utterance
    // and let speech_final perform the explicit decision check.
    if (command.kind === "speech_onset"
      && this.snapshotValue.status === "waiting_user"
      && this.approvalValue !== undefined
      && this.approvalValue.approvalId === command.approvalId
      && this.playbackValue?.playbackId === command.playbackId
      && this.playbackValue !== undefined
      && this.playbackValue.state === "ended") {
      if (command.utteranceId !== undefined && isSafeId(command.utteranceId)) {
        const startedAt = this.now();
        this.transcriptValue = { utteranceId: command.utteranceId, revision: this.revisionValue, text: "", final: false, startedAt };
        this.speechOnsetValue = {
          utteranceId: command.utteranceId,
          approvalId: command.approvalId!,
          playbackId: command.playbackId!,
          revision: this.revisionValue,
          startedAt,
        };
        this.snapshotValue = { ...this.snapshotValue, transcript: this.transcriptValue };
      }
      this.emit("speech.onset", { utteranceId: command.utteranceId, playbackId: command.playbackId });
      return this.accepted(command.commandId, "已开始听取当前确认单的回答。", false);
    }
    // A confirmed manual pause already stopped the old execution turn. A
    // speech onset after that point is a correction to the same task, not a
    // second pause control. Keep the durable generation unchanged and bind a
    // fresh utterance so its final transcript can revise the task.
    if (command.kind === "speech_onset" && this.snapshotValue.status === "paused") {
      if (this.snapshotValue.controlPending || this.snapshotValue.connection !== "connected") {
        return this.rejected(command.commandId, "暂停尚未确认，暂不能提交新的改口。", "control_pending");
      }
      if (!isSafeId(command.utteranceId ?? "")) return this.rejected(command.commandId, "没有可用的语音开始编号。", "invalid_transcript");
      const startedAt = this.now();
      this.transcriptValue = { utteranceId: command.utteranceId!, revision: this.revisionValue, text: "", final: false, startedAt };
      this.speechOnsetValue = { utteranceId: command.utteranceId!, revision: this.revisionValue, startedAt };
      this.snapshotValue = { ...this.snapshotValue, transcript: this.transcriptValue };
      this.emit("speech.onset", { utteranceId: command.utteranceId, correction: true });
      return this.accepted(command.commandId, "已开始听取新的改口要求。", false);
    }
    if (command.kind === "speech_onset" && this.snapshotValue.controlPending) {
      return this.rejected(command.commandId, "电脑正在确认上一条暂停或结束指令，暂不重复发送控制。", "control_pending");
    }
    if (isTerminalInteractionStatus(this.snapshotValue.status)) return this.rejected(command.commandId, "任务已经结束，请查看结果。");
    const nextGeneration = this.generationValue + 1;
    const stop = { generation: nextGeneration, kind, commandId: command.commandId };
    this.pendingStop = stop;
    const requestedStatus = kind === "cancel" ? "cancelled" : "paused";
    this.observationNoteValue = undefined;
    this.retireUtterance(this.transcriptValue?.utteranceId);
    this.speechOnsetValue = undefined;
    this.transcriptValue = undefined;
    this.invalidatePlayback("control");
    this.snapshotValue = {
      ...this.snapshotValue,
      controlPending: true,
      approval: undefined,
      playback: this.playbackValue ? this.snapshotValue.playback : undefined,
      progress: undefined,
      transcript: undefined,
      latestNotice: kind === "cancel" ? "正在取消当前任务。" : "正在暂停电脑操作。",
    };
    this.approvalValue = undefined;
    this.emit("control.requested", { kind, reason: command.kind === "speech_onset" ? "speech_onset" : "user" });
    let receipt: ControlReceipt | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: Promise<ControlReceipt | undefined> | undefined;
    try {
      pending = Promise.resolve(this.callbacks.requestControl?.({
        taskId: this.taskId,
        pairingId: command.pairingId,
        revision: this.revisionValue,
        controlGeneration: nextGeneration,
        kind,
        reason: command.kind === "speech_onset" ? "speech_onset" : "user",
      }));
      receipt = await Promise.race([
        pending,
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), STOP_ACK_WAIT_MS); }),
      ]);
    } catch {
      // A transport failure is not proof that the task stopped.
    } finally {
      clearTimeout(timer);
    }
    // A real Task publication may beat (or replace) the command response.
    // Never relabel an already finished task as cancelled or paused.
    if (this.pendingStop === undefined && this.snapshotValue.status !== requestedStatus) {
      return this.rejected(command.commandId, isTerminalInteractionStatus(this.snapshotValue.status)
        ? "任务已经结束，请查看结果。" : "任务状态已变化，请查看当前进度。");
    }
    if (receipt?.applied || this.pendingStop === undefined) {
      // A published terminal transition may keep the previous generation.
      // Only synthesize an increment for adapters returning just a receipt.
      if (this.pendingStop !== undefined) this.generationValue = nextGeneration;
      this.pendingStop = undefined;
      return this.confirmStop(command.commandId, kind, receipt?.applied ? receipt.message : undefined);
    }
    // Receipt-only adapters may finish after the response deadline. A newer
    // stop or authoritative publication always supersedes this callback.
    if (receipt === undefined && pending !== undefined) {
      void pending.then(async (late) => {
        if (!late?.applied) return;
        await this.serial;
        if (this.pendingStop !== stop) return;
        this.syncTaskView({ taskId: this.taskId, status: requestedStatus, controlGeneration: nextGeneration });
      }, () => {});
    }
    const message = kind === "cancel" ? "电脑还没有确认结束，请查看任务状态。" : "电脑还没有确认暂停，请查看任务状态。";
    this.snapshotValue = { ...this.snapshotValue, controlPending: true, connection: "reconnecting", latestNotice: message };
    this.emit("control.uncertain", { kind, message });
    return {
      commandId: command.commandId,
      status: "outcome_unknown",
      message,
      eventSequence: this.sequence,
    };
  }

  private confirmStop(commandId: string, kind: ControlKind, notice?: string): CommandReceipt {
    const message = notice ?? (kind === "cancel" ? "任务已取消。" : "任务已暂停，之后的操作先不继续。");
    this.snapshotValue = {
      ...this.snapshotValue,
      status: kind === "cancel" ? "cancelled" : "paused",
      connection: this.snapshotValue.connection === "reconnecting" ? "connected" : this.snapshotValue.connection,
      controlGeneration: this.generationValue,
      controlPending: false,
      latestNotice: message,
    };
    this.emit("control.applied", { kind, message });
    return this.accepted(commandId, message);
  }

  private async applyResume(command: InteractionCommand): Promise<CommandReceipt> {
    if (this.pendingStop) return this.rejected(command.commandId, "电脑正在确认暂停或取消，请稍后再继续。", "control_pending");
    if (this.snapshotValue.connection !== "connected") return this.rejected(command.commandId, "连接尚未恢复，不能继续。", "connection_unavailable");
    const priorGeneration = this.generationValue;
    this.generationValue += 1;
    this.observationNoteValue = undefined;
    this.snapshotValue = { ...this.snapshotValue, controlGeneration: this.generationValue, status: "working", controlPending: true, progress: undefined, latestNotice: "正在恢复任务。" };
    this.emit("control.requested", { kind: "resume", reason: "user" });
    const receipt = await this.callbacks.requestControl?.({ taskId: this.taskId, pairingId: command.pairingId, revision: this.revisionValue, controlGeneration: this.generationValue, kind: "resume", reason: "user" });
    if (!receipt?.applied) {
      const message = receipt?.message ?? "电脑还没确认继续。";
      // Task remains at the prior control generation when Host did not accept
      // the resume. Roll back the speculative generation so an explicit user
      // retry can target Task's current generation without replaying this id.
      this.generationValue = priorGeneration;
      this.snapshotValue = { ...this.snapshotValue, controlGeneration: priorGeneration, status: "paused", controlPending: true, latestNotice: message };
      this.emit("control.uncertain", { kind: "resume", message });
      return { commandId: command.commandId, status: "outcome_unknown", message, eventSequence: this.sequence };
    }
    const message = "任务已继续，电脑会播报新的进展。";
    this.snapshotValue = { ...this.snapshotValue, controlPending: false, latestNotice: message };
    this.emit("control.applied", { kind: "resume", message });
    return this.accepted(command.commandId, message);
  }

  private applyReplay(command: InteractionCommand): CommandReceipt {
    const approval = this.approvalValue;
    if (approval === undefined || approval.approvalId !== command.approvalId || approval.revision !== this.revisionValue) return this.rejected(command.commandId, "这张确认单已失效，请等待新的内容。", "approval_stale");
    if (!this.commandMatchesCurrent(command)) return this.rejected(command.commandId, "手机上的旧确认已失效，请刷新当前内容。", "approval_stale");
    if (approval.expiresAt <= this.now()) return this.expireApproval(command.commandId);
    this.playbackValue = undefined;
    this.speechOnsetValue = undefined;
    this.snapshotValue = { ...this.snapshotValue, playback: undefined, approval: { ...approval, voiceAvailable: false } };
    const playback = this.queuePlayback(approval.speakText, approval.approvalId);
    return this.accepted(command.commandId, `已重新朗读，播放编号 ${playback.playbackId}。`);
  }

  private applySpeechPartial(command: InteractionCommand): CommandReceipt {
    const text = command.text?.trim() ?? "";
    if (!text || !isSafeId(command.utteranceId ?? "")) return this.rejected(command.commandId, "没有可用的临时转写。", "invalid_transcript");
    if (this.retiredUtteranceIds.has(command.utteranceId!)) return this.rejected(command.commandId, "暂停前的语音转写已失效。", "utterance_stale");
    if (command.revision !== undefined && command.revision !== this.revisionValue) return this.rejected(command.commandId, "旧发言的转写已失效。", "utterance_stale");
    const utteranceId = command.utteranceId!;
    const existing = this.transcriptValue;
    if (existing !== undefined && existing.utteranceId !== utteranceId) return this.rejected(command.commandId, "旧发言的转写已失效。", "utterance_stale");
    this.transcriptValue = { utteranceId, revision: this.revisionValue, text, final: false, startedAt: existing?.startedAt ?? this.now() };
    this.snapshotValue = { ...this.snapshotValue, transcript: this.transcriptValue };
    this.emit("speech.partial", { utteranceId, text });
    return this.accepted(command.commandId, "已收到临时转写。", false);
  }

  private async applySpeechFinal(command: InteractionCommand): Promise<CommandReceipt> {
    const text = command.text?.trim() ?? "";
    if (!text || !isSafeId(command.utteranceId ?? "")) return this.rejected(command.commandId, "没有可用的完整转写。", "invalid_transcript");
    if (this.retiredUtteranceIds.has(command.utteranceId!)) return this.rejected(command.commandId, "暂停前的语音转写已失效。", "utterance_stale");
    if ((command.revision !== undefined && command.revision !== this.revisionValue)
      || (command.controlGeneration !== undefined && command.controlGeneration !== this.generationValue)) {
      return this.rejected(command.commandId, "语音对应的任务状态已变化，请重新说。", "utterance_stale");
    }
    const existing = this.transcriptValue;
    if (existing !== undefined && existing.utteranceId !== command.utteranceId) return this.rejected(command.commandId, "旧发言的转写已失效。", "utterance_stale");
    if (command.questionId !== undefined && this.retiredQuestionIds.has(command.questionId)) return this.clarificationAnswerRequired(command);
    if (this.snapshotValue.question !== undefined) {
      if (classifyDecision(text) === "revise") {
        // Explicitly saying 改口 is allowed to revise the current task, but a
        // command carrying another active question id is not allowed to jump
        // across clarification turns.
        if (command.questionId !== undefined && !this.questionMatches(command)) return this.clarificationAnswerRequired(command);
        return this.applyRevision(command, text, "speech");
      }
      if (!this.questionMatches(command)) return this.clarificationAnswerRequired(command);
      const onset = this.speechOnsetValue;
      if (onset === undefined || onset.questionId !== command.questionId || onset.utteranceId !== command.utteranceId) return this.rejected(command.commandId, "这条语音没有绑定到当前澄清问题，未提交回答。", "clarification_not_current");
      return this.applyClarificationAnswer(command, text, "speech");
    }
    const onset = this.speechOnsetValue;
    const startedAt = onset !== undefined && onset.utteranceId === command.utteranceId ? onset.startedAt : existing?.startedAt ?? this.now();
    const transcript: TranscriptView = { utteranceId: command.utteranceId!, revision: this.revisionValue, text, final: true, startedAt, endedAt: this.now() };
    this.transcriptValue = transcript;
    this.snapshotValue = { ...this.snapshotValue, transcript };
    this.emit("speech.final", { utteranceId: transcript.utteranceId, text });
    const approval = this.approvalValue;
    const playback = this.playbackValue;
    if (approval !== undefined && approval.expiresAt <= this.now()) {
      this.speechOnsetValue = undefined;
      return this.expireApproval(command.commandId);
    }
    const onsetMatchesCurrent = onset !== undefined && playback !== undefined
      && onset.utteranceId === command.utteranceId
      && onset.approvalId === approval?.approvalId
      && onset.playbackId === command.playbackId
      && onset.revision === this.revisionValue
      && playback.playbackId === onset.playbackId
      && playback.approvalId === onset.approvalId
      && playback.revision === this.revisionValue
      && playback.state === "ended"
      && playback.endedAt !== undefined
      && onset.startedAt > playback.endedAt;
    if (approval !== undefined && !onsetMatchesCurrent) {
      this.speechOnsetValue = undefined;
      return this.rejected(command.commandId, "这段语音没有绑定到当前确认单的已接受起声，不能批准或改口。", "voice_not_eligible");
    }
    if (approval !== undefined && onsetMatchesCurrent && !approval.voiceAvailable) {
      this.speechOnsetValue = undefined;
      return this.rejected(command.commandId, "当前确认内容未完整播放，语音不能批准或改写；请使用文字或重听。", "voice_not_eligible");
    }
    if (approval !== undefined && onsetMatchesCurrent && approval.voiceAvailable) {
      const decision = classifyDecision(text);
      if (decision === "approve" || decision === "reject") return this.applyDecision(decision, command, "voice", text);
      if (decision === "revise") return this.applyRevision(command, text, "speech");
      this.speechOnsetValue = undefined;
      return this.rejected(command.commandId, "没有听到明确的批准或拒绝；当前确认单仍在等待。", "decision_ambiguous");
    }
    if (approval === undefined && (command.approvalId !== undefined || command.playbackId !== undefined)) {
      this.speechOnsetValue = undefined;
      return this.rejected(command.commandId, "这段语音对应的旧确认已因改口失效。", "approval_stale");
    }
    return this.applyRevision(command, text, "speech");
  }

  private async applyText(command: InteractionCommand): Promise<CommandReceipt> {
    const text = command.text?.trim() ?? "";
    if (!text) return this.rejected(command.commandId, "请输入要委托或修改的内容。", "empty_text");
    if (command.questionId !== undefined && this.retiredQuestionIds.has(command.questionId)) return this.clarificationAnswerRequired(command);
    if (this.snapshotValue.question !== undefined) {
      if (command.kind === "revise" || classifyDecision(text) === "revise") {
        if (command.questionId !== undefined && !this.questionMatches(command)) return this.clarificationAnswerRequired(command);
        return this.applyRevision(command, text);
      }
      if (!this.questionMatches(command)) return this.clarificationAnswerRequired(command);
      return this.applyClarificationAnswer(command, text, "text");
    }
    const approval = this.approvalValue;
    if (approval !== undefined && approval.expiresAt <= this.now()) this.expireApproval(command.commandId);
    const currentApproval = this.approvalValue;
    if (currentApproval !== undefined) {
      const decision = classifyDecision(text);
      if (decision === "approve" || decision === "reject") return this.applyDecision(decision, command, "text", text);
      return this.applyRevision(command, text);
    }
    return this.applyRevision(command, text);
  }

  private async applyClarificationAnswer(command: InteractionCommand, text: string, source: "text" | "speech"): Promise<CommandReceipt> {
    const question = this.snapshotValue.question;
    if (!question || !this.questionMatches(command) || question.questionId === undefined) return this.clarificationAnswerRequired(command);
    // The Host callback may publish the durable Task view before it returns.
    // Capture the pre-answer revision so that local fallback advancement does
    // not increment an already-authoritative Host revision a second time.
    const answerBaseRevision = this.revisionValue;
    if (source === "speech") {
      const onset = this.speechOnsetValue;
      if (onset?.questionId !== question.questionId || onset.utteranceId !== command.utteranceId) return this.rejected(command.commandId, "这条语音没有绑定到当前澄清问题，未提交回答。", "clarification_not_current");
      const transcript: TranscriptView = { utteranceId: command.utteranceId!, revision: this.revisionValue, text, final: true, startedAt: onset.startedAt, endedAt: this.now() };
      this.transcriptValue = transcript;
      this.snapshotValue = { ...this.snapshotValue, transcript };
      this.emit("speech.final", { utteranceId: transcript.utteranceId, text });
    }
    if (!this.callbacks.onUserText) return this.unknown(command.commandId, "Host 尚未接入澄清回答入口，本次回答没有提交。" );
    let callbackResult: UserTextReceipt | void;
    try {
      callbackResult = await this.callbacks.onUserText({
        taskId: this.taskId,
        pairingId: command.pairingId,
        revision: this.revisionValue,
        controlGeneration: this.generationValue,
        text,
        ...(command.utteranceId === undefined ? {} : { utteranceId: command.utteranceId }),
        questionId: question.questionId,
        answer: true,
        source,
      });
    } catch {
      return this.unknown(command.commandId, "电脑没有确认这次回答，当前问题仍在等待。" );
    }
    if (callbackResult?.answered !== true) {
      if (callbackResult?.rejected === true) return this.rejected(command.commandId, callbackResult.reason ?? "这条回答已失效，当前问题仍在等待。", "clarification_not_current");
      return this.unknown(command.commandId, "电脑尚未接入澄清回答入口，当前问题仍在等待。" );
    }
    const nextRevision = Math.max(this.revisionValue, answerBaseRevision + 1);
    const nextGeneration = Math.max(this.generationValue, question.controlGeneration + 1);
    this.revisionValue = nextRevision;
    this.generationValue = nextGeneration;
    this.observationNoteValue = undefined;
    this.retireQuestion(question.questionId);
    this.speechOnsetValue = undefined;
    this.snapshotValue = { ...this.snapshotValue, revision: nextRevision, controlGeneration: nextGeneration, status: "working", question: undefined, controlPending: false };
    this.emit("revision.changed", { text, source, answered: true, questionId: question.questionId });
    return this.accepted(command.commandId, "已回答电脑的问题，正在继续原任务。" );
  }

  private async applyRevision(command: InteractionCommand, text: string, source: "text" | "speech" = "text"): Promise<CommandReceipt> {
    if (!this.callbacks.onUserText) return this.unknown(command.commandId, "Host 尚未接入任务输入入口，最新要求没有提交。" );
    const invalidatesApproval = this.approvalValue !== undefined;
    const nextRevision = this.revisionValue + 1;
    // A revise closes the old Host/Execution turn before Task accepts it. The
    // durable generation therefore advances with the revision; otherwise the
    // stopped Execution lane would be one generation ahead of Task and the
    // next proposal would be rejected as stale.
    const nextGeneration = this.generationValue + 1;
    let callbackResult: UserTextReceipt | void;
    try {
      callbackResult = await this.callbacks.onUserText({ taskId: this.taskId, pairingId: command.pairingId, revision: nextRevision, controlGeneration: nextGeneration, text, utteranceId: command.utteranceId, source });
    } catch {
      return this.unknown(command.commandId, "电脑没有确认这次最新要求，当前任务保持暂停。" );
    }
    if (callbackResult?.initial === true) {
      this.approvalValue = undefined;
      this.speechOnsetValue = undefined;
      this.invalidatePlayback("initial_requirement");
      this.snapshotValue = {
        ...this.snapshotValue,
        status: "working",
        approval: undefined,
        question: undefined,
        playback: undefined,
        controlPending: false,
        progress: undefined,
        latestNotice: "收到你的要求，开始处理。",
      };
      return this.accepted(command.commandId, "收到你的要求，开始处理。" );
    }
    this.revisionValue = nextRevision;
    this.generationValue = nextGeneration;
    this.observationNoteValue = undefined;
    this.approvalValue = undefined;
    this.speechOnsetValue = undefined;
    this.invalidatePlayback("revision");
    this.snapshotValue = {
      ...this.snapshotValue,
      revision: this.revisionValue,
      controlGeneration: this.generationValue,
      status: "working",
      approval: undefined,
      question: undefined,
      playback: undefined,
      transcript: this.transcriptValue,
      controlPending: false,
      progress: undefined,
      latestNotice: invalidatesApproval ? "已按你最新的要求继续，之前的确认作废。" : "已按你最新的要求继续。",
    };
    this.emit("revision.changed", { text, source, approvalInvalidated: invalidatesApproval });
    return this.accepted(command.commandId, invalidatesApproval ? "已按你最新的要求继续，之前的确认作废。" : "已按你最新的要求继续。");
  }

  private async applyDecision(kind: "approve" | "reject", command: InteractionCommand, source: "button" | "voice" | "text", text?: string): Promise<CommandReceipt> {
    const approval = this.approvalValue;
    if (approval === undefined || approval.approvalId !== command.approvalId || approval.revision !== this.revisionValue) return this.rejected(command.commandId, "这张确认单已失效，请等待新的内容。", "approval_stale");
    if (!this.commandMatchesCurrent(command)) return this.rejected(command.commandId, "手机上的旧确认已失效，请刷新当前内容。", "approval_stale");
    if (approval.expiresAt <= this.now()) return this.expireApproval(command.commandId);
    if (kind === "approve" && !approval.buttonAvailable) return this.rejected(command.commandId, "确认单有内容未完整显示，不能批准；请让 Host 补齐后再决定。", "approval_incomplete");
    if (source === "voice" && (!approval.voiceAvailable || !this.isEligibleVoiceDecision(command))) return this.rejected(command.commandId, "语音决定没有绑定到完整听取的当前确认单。", "voice_not_eligible");
    if (!this.callbacks.onDecision) return this.unknown(command.commandId, "Host 尚未接入审批入口，本次决定没有记录。" );
    try {
      const playback = this.playbackValue;
      await this.callbacks.onDecision({
        taskId: this.taskId,
        pairingId: command.pairingId,
        approvalId: approval.approvalId,
        operationId: approval.operationId,
        revision: this.revisionValue,
        kind,
        source,
        readback: {
          ...(playback?.playbackId === undefined ? {} : { playbackId: playback.playbackId }),
          // Button/text decisions are explicit actions on the current card;
          // voice additionally passed the ended-playback check above.
          completed: true,
          ...(source === "voice" ? { voiceEligible: true } : {}),
        },
        text,
      });
    } catch {
      return this.unknown(command.commandId, "电脑没有确认这次决定，本次操作保持等待。" );
    }
    this.approvalValue = undefined;
    this.speechOnsetValue = undefined;
    const message = kind === "approve" ? "已收到你的确认，正在最后核对。" : "你拒绝了这次操作，没有发出去。";
    this.snapshotValue = {
      ...this.snapshotValue,
      approval: undefined,
      status: kind === "reject" ? "paused" : "working",
      controlPending: kind === "reject" ? false : true,
      progress: undefined,
      latestNotice: message,
    };
    this.emit("decision.recorded", { approvalId: approval.approvalId, operationId: approval.operationId, kind, source });
    if (kind === "approve") this.snapshotValue = { ...this.snapshotValue, controlPending: false };
    return this.accepted(command.commandId, message);
  }

  private isEligibleVoiceDecision(command: InteractionCommand): boolean {
    const transcript = this.transcriptValue;
    const playback = this.playbackValue;
    const onset = this.speechOnsetValue;
    return onset !== undefined && onset.utteranceId === command.utteranceId
      && onset.approvalId === command.approvalId
      && onset.playbackId === command.playbackId
      && onset.revision === this.revisionValue
      && transcript?.final === true && transcript.utteranceId === command.utteranceId && playback?.state === "ended"
      && playback.approvalId === command.approvalId && playback.revision === this.revisionValue
      && (playback.endedAt ?? Number.POSITIVE_INFINITY) < onset.startedAt;
  }

  private commandMatchesCurrent(command: InteractionCommand): boolean {
    return (command.revision === undefined || command.revision === this.revisionValue)
      && (command.controlGeneration === undefined || command.controlGeneration === this.generationValue);
  }

  private expireApproval(commandId: string): CommandReceipt {
    const approvalId = this.approvalValue?.approvalId;
    this.approvalValue = undefined;
    this.speechOnsetValue = undefined;
    this.invalidatePlayback("expired");
    this.snapshotValue = { ...this.snapshotValue, approval: undefined, playback: undefined, progress: undefined, status: "paused", latestNotice: "这张确认已过期，请重新查看后再决定。" };
    this.emit("decision.expired", { approvalId });
    return this.rejected(commandId, "这张确认已过期，请重新查看后再决定。", "approval_expired");
  }

  private invalidatePlayback(reason: string): void {
    const playback = this.playbackValue;
    if (playback === undefined || playback.state === "ended" || playback.state === "invalidated") return;
    this.playbackValue = { ...playback, state: "invalidated", interruptedAt: this.now() };
    this.snapshotValue = { ...this.snapshotValue, playback: this.playbackValue };
    this.emit("playback.invalidated", { playbackId: playback.playbackId, reason });
  }

  private emit(type: InteractionEventType, data: Readonly<Record<string, unknown>>): InteractionEvent {
    const event: InteractionEvent = {
      protocol: INTERACTION_PROTOCOL,
      eventId: this.id(),
      sequence: ++this.sequence,
      taskId: this.taskId,
      revision: this.revisionValue,
      controlGeneration: this.generationValue,
      type,
      at: this.now(),
      data,
    };
    this.eventLog.push(event);
    if (this.eventLog.length > 512) this.eventLog.shift();
    this.snapshotValue = { ...this.snapshotValue, eventSequence: event.sequence };
    return event;
  }

  private accepted(commandId: string, message: string, applied = true): CommandReceipt {
    return { commandId, status: applied ? "applied" : "accepted", message, eventSequence: this.sequence };
  }

  private rejected(commandId: string, message: string, _code?: string): CommandReceipt {
    return { commandId, status: "rejected", message, eventSequence: this.sequence };
  }

  private unknown(commandId: string, message: string): CommandReceipt {
    return { commandId, status: "outcome_unknown", message, eventSequence: this.sequence };
  }

  private remember(command: InteractionCommand, receipt: CommandReceipt, digest: string): CommandReceipt {
    this.seenCommands.set(command.commandId, { digest, receipt });
    if (this.seenCommands.size > 1024) this.seenCommands.delete(this.seenCommands.keys().next().value!);
    return receipt;
  }
}

export function classifyDecision(text: string): "approve" | "reject" | "revise" | "ambiguous" {
  const normalized = text.trim().replace(/[\u3000]/gu, " ");
  if (DECISION_APPROVE.test(normalized)) return "approve";
  if (DECISION_REJECT.test(normalized)) return "reject";
  if (EXPLICIT_REVISION.test(normalized)) return "revise";
  return "ambiguous";
}

function digestCommand(command: InteractionCommand): string {
  const content = JSON.stringify(command, Object.keys(command).sort());
  return createHash("sha256").update(content).digest("hex");
}

function isSafeId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
}

function isTerminalInteractionStatus(status: InteractionStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "error";
}

function normalizeStatus(value: string | undefined, fallback: InteractionStatus): InteractionStatus {
  if (value === "active" || value === "running") return "working";
  if (value === "waiting_approval" || value === "waiting_user") return "waiting_user";
  if (value === "waiting_verification") return "waiting_verification";
  if (value === "paused") return "paused";
  if (value === "completed" || value === "succeeded" || value === "finished") return "completed";
  if (value === "failed" || value === "error") return "error";
  if (value === "cancelled") return "cancelled";
  return fallback;
}

function statusMessage(status: InteractionStatus): string {
  if (status === "waiting_user") return "正在等待你的决定或补充。";
  if (status === "waiting_verification") return "正在等待结果核实。";
  if (status === "paused") return "任务已暂停，没确认的操作不会继续。";
  if (status === "completed") return "任务已有结果。";
  if (status === "cancelled") return "任务已取消。";
  if (status === "error") return "任务暂时受阻，保留已有进展。";
  if (status === "working") return "电脑正在处理当前任务。";
  return "当前没有进行中的任务。";
}

type PublicContinuationProjection = {
  readonly latestAnswer?: { readonly summary?: string; readonly sourceUrl?: string };
  readonly latestProgress?: string;
};

function recapFromTaskView(
  continuation: PublicContinuationProjection | undefined,
  status: InteractionStatus,
  progressText: string | undefined,
): RecapView {
  const previousAnswer = publicRecapText(continuation?.latestAnswer?.summary);
  const sourceUrl = publicSourceOrigin(continuation?.latestAnswer?.sourceUrl);
  const stage = status === "completed" || status === "cancelled" || status === "error"
    ? statusMessage(status)
    : publicRecapText(progressText) ?? publicRecapText(continuation?.latestProgress) ?? statusMessage(status);
  return {
    ...(previousAnswer === undefined ? {} : { previousAnswer }),
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
    stage,
  };
}

function updateRecapStage(recap: RecapView | undefined, stage: string): RecapView {
  const safeStage = publicRecapText(stage) ?? statusMessage("idle");
  return { ...(recap ?? {}), stage: safeStage };
}

function publicRecapText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text ? text.slice(0, 2_000) : undefined;
}

/**
 * Keep provider diagnostics in Host/task logs, but do not read raw transport
 * failures aloud on the phone. This is intentionally a narrow stable error
 * projection, not a general keyword classifier.
 */
function publicResultText(value: unknown, result: Record<string, unknown>): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const category = result.category ?? result.errorCategory ?? result.code;
  if (category === "model_timeout" || text === "MODEL_TIMEOUT") return "这次处理有点久，任务还没完成。";
  if (category === "model_network" || category === "OPENAI_NETWORK_ERROR" || category === "OPENAI_STREAM_NETWORK_ERROR") return "连接没有恢复，任务已停下；已保留当前进展。";
  return text;
}

function publicHostResultDelivery(result: Record<string, unknown>): PublicResultDelivery | undefined {
  if (result.source !== "host-runtime") return undefined;
  return result.delivery === "cloud-document-ready" || result.delivery === "cloud-document-unavailable"
    ? result.delivery
    : undefined;
}

function publicSourceOrigin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function normalizeTaskScope(value: TaskScopeView): TaskScopeView {
  const maxEffect = value.maxEffect ?? (value.mode === "ask_before_commit" ? "commit" : value.mode ?? (value.allowCommit ? "commit" : "read"));
  const mode = value.mode ?? (maxEffect === "commit" ? "ask_before_commit" : maxEffect);
  return { ...value, maxEffect, mode, allowCommit: value.allowCommit === true && maxEffect === "commit" };
}

function publicApprovalAllowsButton(input: {
  readonly completeness?: { readonly complete: boolean; readonly missing: readonly string[]; readonly uncertain: readonly string[] };
  readonly fields?: readonly ApprovalField[];
  readonly differences?: readonly ApprovalDifference[];
  readonly consequences?: readonly ApprovalConsequence[];
}): boolean {
  const completeness = input.completeness;
  if (completeness !== undefined && (!completeness.complete || completeness.missing.length > 0 || completeness.uncertain.length > 0)) return false;
  if (input.fields?.some((field) => field.redacted === true || field.truncated === true)) return false;
  if (input.differences?.some((difference) => difference.beforeRedacted === true || difference.afterRedacted === true || difference.beforeTruncated === true || difference.afterTruncated === true)) return false;
  if (input.consequences?.some((consequence) => consequence.redacted === true || consequence.truncated === true)) return false;
  return true;
}
