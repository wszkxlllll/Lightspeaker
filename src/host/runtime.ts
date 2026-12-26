import { newId, stableDigest } from "../shared/ids.js";
import type {
  AgentProposal,
  HostCommand,
  HostEvent,
  HostServices,
  HostStartBackend,
  ReviewDecision,
  TaskReferenceMaterial,
  TaskView,
} from "./contracts.js";
import type { PublicTaskContinuation, TaskScopeInput } from "../task/types.js";
import type { ProgressInput } from "../interaction/protocol.js";
import { TaskExperienceCoordinator, actualStageEvidence } from "./task-experience.js";
import { scheduleVerificationRecheck, shouldScheduleVerification, type VerificationRecheckHandle } from "./recovery.js";

type Listener = (event: HostEvent) => void;

interface PendingBatch {
  readonly revision: number;
  readonly controlGeneration: number;
  readonly signature: string;
  readonly nextIndex: number;
  readonly promoteToCommit?: boolean;
  /** Preserve the original Host operation id when Review promotes an
   * unknown/read-labelled step to the same approved commit boundary. */
  readonly operationId?: string;
}

interface ObservationFailure {
  readonly revision: number;
  readonly controlGeneration: number;
  readonly signature: string;
  readonly count: number;
  /** One fresh model recovery turn is allowed before a bounded partial result. */
  readonly recoveryIssued?: boolean;
}

interface ModelRecoveryState {
  readonly revision: number;
  readonly controlGeneration: number;
  recoveryCount: number;
  waitNoticeIssued: boolean;
  waitReminderIssued: boolean;
}

interface StepActResult {
  readonly status: "continue" | "wait";
  readonly protected: boolean;
  readonly approvalPending?: boolean;
  /** Review may promote a model-labeled read/draft after live evidence proves a commit boundary. */
  readonly promoteToCommit?: boolean;
  readonly stopBatch?: boolean;
  /** The driver proved the ordinary step was not dispatched; ask Agent for a
   * fresh observation/proposal instead of replaying this stale step. */
  readonly recoverWithFreshModel?: boolean;
  readonly agentOutput?: unknown;
}

interface CloudDocumentFinalization {
  readonly ready: boolean;
  readonly bindingMatches: boolean;
  readonly exportEvidence?: CloudDocumentExportEvidence;
}

interface CloudDocumentBinding {
  readonly revision: number;
  readonly generation: number;
  readonly status: string;
}

interface CloudDocumentExportEvidence {
  readonly source: "cloud-document-export";
  readonly taskId: string;
  readonly revision: number;
  readonly generation: number;
  readonly format: "docx";
  readonly readable: true;
  readonly byteLength: number;
}

const CLOUD_DOCUMENT_READY_TEXT = "云端文档已导出，文件已验证可读取，可在手机端下载。";
const CLOUD_DOCUMENT_UNAVAILABLE_TEXT = "云端文档未完成核验，暂不可下载。";
const CLOUD_DOCUMENT_CANCELLED_TEXT = "云端文档任务已取消，未提供可下载文件。";

/**
 * Product-level orchestration.  It does not know a web site, a mail field or a
 * model vendor.  All durable task facts stay in TaskPort; the runtime only
 * connects the current task view to the one Review -> Execution -> Verifier
 * path and drops stale model work.
 */
export class HostRuntime {
  private readonly controllers = new Map<string, AbortController>();
  /** A revision may arrive while the old model turn is still unwinding. */
  private readonly pendingRuns = new Set<string>();
  /**
   * A model act may contain a safe prefix followed by a protected step. Keep
   * only the next index while that step waits for the user; an approval replay
   * must resume at the protected step, never replay the already performed
   * prefix or run the old tail automatically.
   */
  private readonly pendingBatches = new Map<string, PendingBatch>();
  private readonly finishCorrections = new Set<string>();
  private readonly observationFailures = new Map<string, ObservationFailure>();
  /** One pure model-request recovery per task revision; never an action replay. */
  private readonly modelRecoveries = new Map<string, ModelRecoveryState>();
  private readonly verificationRechecks = new Map<string, VerificationRecheckHandle>();
  /** Cloud document delivery is task-local and must be proved before success is projected. */
  private readonly cloudDocumentTasks = new Set<string>();
  private readonly cloudDocumentFinalizations = new Map<string, CloudDocumentFinalization>();
  private readonly taskExperience: TaskExperienceCoordinator;
  private readonly listeners = new Set<Listener>();
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly services: HostServices,
    private readonly options: { maxTurns?: number; modelWaitFeedbackMs?: number; modelWaitReminderMs?: number; modelSoftDeadlineMs?: number } = {},
  ) {
    this.taskExperience = new TaskExperienceCoordinator({
      experience: services.experience,
      emit: (type, taskId, data) => this.emit(type, taskId, data),
    });
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  events(taskId?: string): HostEvent[] {
    // This is deliberately a stream hook, not a second source of task truth.
    // Consumers should subscribe before creating a task and retain only the
    // redacted events they need for the phone view.
    const events = this.eventLog.filter((event) => taskId === undefined || event.taskId === taskId);
    return events.slice();
  }

  private readonly eventLog: HostEvent[] = [];

  async createTask(input: { text: string; pairingId?: string; scope?: TaskScopeInput; continuation?: PublicTaskContinuation; startBackend?: HostStartBackend; cloudDocument?: boolean; referenceMaterial?: TaskReferenceMaterial }): Promise<TaskView> {
    this.ensureOpen();
    // Route preference is a Host/session concern. Keep it out of Task
    // persistence so a retry or later task does not inherit an old choice.
    const { startBackend, ...taskInput } = input;
    const cloudDocument = input.cloudDocument;
    const referenceMaterial = input.referenceMaterial;
    const view = await this.services.task.create(taskInput);
    if (cloudDocument === true) this.cloudDocumentTasks.add(view.taskId);
    const markedView = {
      ...view,
      ...(cloudDocument === true ? { cloudDocument: true } : {}),
      ...(referenceMaterial === undefined ? {} : { referenceMaterial }),
    };
    const prepared = await this.services.execution.prepareTask?.(view.taskId, startBackend, cloudDocument);
    if (prepared && "accepted" in prepared && prepared.accepted === false) {
      // Task persistence intentionally keeps no route preference, but the
      // materialized task must become an explicit terminal failure. Returning
      // a working view here would let the phone acknowledge its initial text
      // even though no model turn was scheduled.
      const reason = cloudDocument === true
        ? CLOUD_DOCUMENT_UNAVAILABLE_TEXT
        : prepared.reason ?? "initial backend selection was rejected";
      await this.services.task.fail?.(view.taskId, reason);
      const failed = await this.services.task.view(view.taskId);
      const result = failed ?? {
        ...markedView,
        status: "failed",
        lastResult: { outcome: "unknown", text: reason, checkedAt: Date.now(), source: "host-route" },
      };
      this.emit("backend.route.selection_failed", view.taskId, { reason, status: result.status });
      await this.publish(result);
      if (terminalTask(result.status)) this.taskExperience.terminal(result);
      return result;
    }
    await this.taskExperience.bindTask(markedView, input.pairingId);
    this.emit("task.created", markedView.taskId, { status: markedView.status, revision: markedView.revision, ...(cloudDocument === true ? { cloudDocument: true } : {}) });
    await this.publish(markedView);
    this.requestRun(markedView.taskId);
    return markedView;
  }

  async view(taskId: string): Promise<TaskView | undefined> {
    const view = await this.services.task.view(taskId);
    if (view === undefined || !terminalTask(view.status)) return view;
    const status = view.status.toLowerCase();
    const terminalStatus = status === "completed" || status === "succeeded"
      ? "completed"
      : status === "cancelled" || status === "canceled"
        ? "cancelled"
        : "failed";
    const finalized = await this.finalizeCloudDocument(taskId, terminalStatus, { revision: view.revision, generation: view.controlGeneration, status: view.status });
    return this.isCloudDocumentTask(view)
      ? terminalStatus === "completed" && finalized.ready ? withCloudDocumentReady(view) : withCloudDocumentUnavailable(view, terminalStatus)
      : view;
  }

  /**
   * Answer the current durable clarification without turning the answer into
   * a replacement user request. Task owns persistence and revision semantics;
   * Host only closes the old model turn, publishes the resulting view, and
   * resumes the same task when the answer was accepted.
   */
  async answerClarification(input: { taskId: string; questionId: string; text: string; pairingId?: string }): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
    this.ensureOpen();
    const current = await this.services.task.view(input.taskId);
    if (current === undefined) throw new Error("TASK_NOT_FOUND");
    if (current.pendingQuestion?.questionId !== input.questionId) return { accepted: false, view: current, reason: "CLARIFICATION_NOT_CURRENT" };
    const text = input.text.trim();
    if (!text) return { accepted: false, view: current, reason: "CLARIFICATION_ANSWER_EMPTY" };
    if (this.services.task.answerClarification === undefined) {
      // Compatibility with a Task adapter that only exposes requirement
      // revisions. Preserve the original business intent in the revised
      // requirement instead of replacing it with the answer alone. New Task
      // adapters should implement answerClarification to retain structured
      // question/answer facts and operation bindings.
      const preservedRequest = [
        `Original task: ${current.userRequest ?? ""}`,
        `Clarification answer: ${text}`,
      ].join("\n");
      return this.command({
        type: "revise",
        taskId: input.taskId,
        commandId: newId("command"),
        text: preservedRequest,
        ...(input.pairingId === undefined ? {} : { pairingId: input.pairingId }),
      });
    }

    // Invalidate only the live proposal first. Completed history remains until
    // the clarification/revision is actually accepted by Task.
    this.services.agent.pause?.(input.taskId);
    if (this.services.agent.pause === undefined) this.services.agent.cancel(input.taskId);
    const stopped = await this.services.execution.stop(input.taskId, current.controlGeneration);
    this.emit("execution.stop.requested", input.taskId, { kind: "clarification_answer", confirmed: stopped.confirmed, reason: stopped.reason });
    this.controllers.get(input.taskId)?.abort();
    // A clarification answer changes the durable task revision and resumes
    // the model only after the old execution lane confirms that no input can
    // still be admitted.  If the SDK reports an outcome-unknown stop, keep
    // the current question and task facts intact; the old input may still
    // finish and a new answer must not make the task look active beside it.
    if (!stopped.confirmed) {
      const reason = "EXECUTION_STOP_UNCONFIRMED";
      this.emit("execution.stop.unconfirmed", input.taskId, { kind: "clarification_answer", reason, ...(stopped.reason === undefined ? {} : { detail: stopped.reason }) });
      this.emit("task.clarification.answered", input.taskId, { accepted: false, reason });
      await this.publish(current);
      return { accepted: false, view: current, reason };
    }
    const result = await this.services.task.answerClarification({ taskId: input.taskId, questionId: input.questionId, text, ...(input.pairingId === undefined ? {} : { pairingId: input.pairingId }) });
    this.emit("task.clarification.answered", input.taskId, { accepted: result.accepted, reason: result.reason });
    await this.publish(result.view);
    if (result.accepted) {
      this.services.agent.revise?.(input.taskId);
      if (this.services.agent.revise === undefined) this.services.agent.cancel(input.taskId);
      this.pendingBatches.delete(input.taskId);
      this.services.execution.resume?.(result.view.controlGeneration, input.taskId);
      this.requestRun(input.taskId);
    }
    return result;
  }

  async health(): Promise<Record<string, unknown>> {
    return this.services.execution.health();
  }

  async command(command: HostCommand): Promise<{ accepted: boolean; view: TaskView; reason?: string }> {
    this.ensureOpen();
    const isStop = command.type === "pause" || command.type === "cancel" || command.type === "revise";
    let stopUnconfirmed: { view: TaskView; reason: string } | undefined;
    if (isStop) {
      // Stop the live proposal without discarding completed history. A
      // rejected or outcome-unknown control must remain recoverable.
      this.services.agent.pause?.(command.taskId);
      if (this.services.agent.pause === undefined) this.services.agent.cancel(command.taskId);
      // The execution port owns the last local gate.  It is called before the
      // task command so no old model result can enqueue a new input while the
      // user is asking to stop or change the request.
      const current = await this.services.task.view(command.taskId);
      if (current) {
        const stopped = await this.services.execution.stop(command.taskId, current.controlGeneration);
        this.emit("execution.stop.requested", command.taskId, {
          commandId: command.commandId,
          confirmed: stopped.confirmed,
          reason: stopped.reason,
        });
        if (!stopped.confirmed) {
          this.emit("execution.stop.unconfirmed", command.taskId, { commandId: command.commandId });
          stopUnconfirmed = {
            view: current,
            reason: "EXECUTION_STOP_UNCONFIRMED",
          };
        }
      }
      this.controllers.get(command.taskId)?.abort();
    }

    // Do not commit a pause/revision/cancel to durable Task state until the
    // local execution gate confirms that no old input can still be sent.  The
    // phone receives an outcome-unknown control receipt and remains unable to
    // approve or resume until a fresh connection/status sync resolves it.
    if (stopUnconfirmed !== undefined) {
      this.emit("task.command", command.taskId, {
        commandId: command.commandId,
        type: command.type,
        accepted: false,
        reason: stopUnconfirmed.reason,
      });
      await this.publish(stopUnconfirmed.view);
      return { accepted: false, view: stopUnconfirmed.view, reason: stopUnconfirmed.reason };
    }

    const result = command.type === "resume" && this.services.task.resume
      ? await this.services.task.resume({
          taskId: command.taskId,
          commandId: command.commandId,
          ...(command.pairingId === undefined ? {} : { pairingId: command.pairingId }),
          ...(command.controlGeneration === undefined ? {} : { controlGeneration: command.controlGeneration }),
        })
      : await this.services.task.command(command);
    this.emit("task.command", command.taskId, {
      commandId: command.commandId,
      type: command.type,
      accepted: result.accepted,
      reason: result.reason,
    });
    const decisionCommand = command.type === "approve" || command.type === "reject";
    // For a decision, do not project the Task transition until Review has
    // accepted the same current card.  Otherwise the phone can clear the card
    // while Task is already `approved`, even when Review rejects the stale or
    // incomplete readback a moment later.
    if (!decisionCommand || !result.accepted) {
      await this.publish(result.view);
      if (terminalTask(result.view.status)) this.taskExperience.terminal(result.view);
    }
    if (result.accepted && (isStop || command.type === "reject")) {
      this.pendingBatches.delete(command.taskId);
      if (isStop) this.modelRecoveries.delete(command.taskId);
    }
    if (result.accepted && command.type === "revise") {
      this.services.agent.revise?.(command.taskId);
      if (this.services.agent.revise === undefined) this.services.agent.cancel(command.taskId);
      this.taskExperience.revise(command.taskId, result.view);
    }
    if (result.accepted && command.type === "cancel") this.services.agent.cancel(command.taskId);
    if (result.accepted && (command.type === "approve" || command.type === "reject")) {
      const decided = await this.services.review.decide?.({
        task: result.view,
        approvalId: command.approvalId,
        decision: command.type === "approve" ? "approve" : "reject",
        channel: command.decisionChannel,
        readback: command.readback,
      });
      if (decided) this.emit("review.decision", command.taskId, { accepted: decided.accepted, reason: decided.reason });
      if (command.type === "approve" && decided?.accepted !== true) {
        const reason = decided?.reason ?? "REVIEW_DECISION_UNAVAILABLE";
        this.pendingBatches.delete(command.taskId);
        // Task.command runs first so pairing and command id checks remain the
        // authority. If Review then refuses the same decision, compensate the
        // unconsumed durable approval in one reducer transition; never leave a
        // ready work item that looks approved but has no executable permit.
        const revoked = await this.services.task.revokeApproval?.({ taskId: command.taskId, approvalId: command.approvalId, reason });
        const view = revoked?.view ?? await this.services.task.view(command.taskId) ?? result.view;
        await this.publish(view);
        if (terminalTask(view.status)) this.taskExperience.terminal(view);
        return { accepted: false, view, reason };
      }
      await this.publish(result.view);
      if (terminalTask(result.view.status)) this.taskExperience.terminal(result.view);
      if (command.type === "approve" && decided?.accepted) {
        // Approval is bound to the proposal that produced the card. Let the
        // Agent adapter replay that exact proposal once; asking the model for
        // a fresh step here would mint a different operation id and create a
        // second confirmation for the same user decision.
        this.services.agent.resumeApproved?.(command.taskId);
        this.requestRun(command.taskId);
      }
    }
    if (result.accepted && command.type === "revise") {
      this.services.execution.resume?.(result.view.controlGeneration, command.taskId);
      this.requestRun(command.taskId);
    }
    if (result.accepted && command.type === "resume") {
      this.services.execution.resume?.(result.view.controlGeneration, command.taskId);
      this.requestRun(command.taskId);
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.pendingRuns.clear();
    this.pendingBatches.clear();
    this.observationFailures.clear();
    this.modelRecoveries.clear();
    this.cloudDocumentTasks.clear();
    this.cloudDocumentFinalizations.clear();
    this.taskExperience.close();
    for (const handle of this.verificationRechecks.values()) handle.cancel();
    this.verificationRechecks.clear();
    await this.services.execution.close();
    await this.services.interaction?.close();
    await this.services.agent.close?.();
    await this.services.experience?.close?.();
    await this.services.task.close?.();
  }

  private async run(taskId: string): Promise<void> {
    if (this.closed || this.controllers.has(taskId)) return;
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    try {
      const maxTurns = this.options.maxTurns ?? 80;
      for (let turn = 0; turn < maxTurns && !controller.signal.aborted; turn += 1) {
        const task = await this.services.task.view(taskId);
        if (!task) return;
        if (terminalTask(task.status)) {
          this.services.agent.forget?.(taskId);
          this.taskExperience.terminal(task);
          this.modelRecoveries.delete(taskId);
          return;
        }
        this.emit("agent.turn.started", taskId, {
          turn,
          revision: task.revision,
          controlGeneration: task.controlGeneration,
        });
        let response;
        try {
          const experienceHints = await this.taskExperience.hintsFor(task, controller.signal);
          response = await this.nextModelTurn(task, turn, controller.signal, experienceHints);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (await this.tryModelRecovery(task, turn, error, controller.signal)) continue;
          let failureView: TaskView | undefined;
          try { failureView = await this.services.task.view(taskId); } catch { return; }
          if (controller.signal.aborted || failureView === undefined || failureView.revision !== task.revision || failureView.controlGeneration !== task.controlGeneration) return;
          const message = safeError(error);
          const category = failureCategory(error);
          this.emit("agent.failed", taskId, {
            turn,
            message,
            ...(category === undefined ? {} : { category }),
            ...failureTelemetry(error),
          });
          try {
            await this.services.task.recordFact?.(taskId, {
              kind: "agent.model.failure",
              source: "host",
              payload: { turn, ...(category === undefined ? {} : { category }), ...failureTelemetry(error) },
            });
          } catch {
            // Diagnostic persistence is best effort and cannot alter the failure boundary.
          }
          await this.failTask(taskId, publicFailureReason(error, message));
          return;
        }
        if (controller.signal.aborted) return;

        const current = await this.services.task.view(taskId);
        if (current !== undefined && terminalTask(current.status)) return;
        if (!current || stale(response.proposal, current)) {
          this.emit("agent.proposal.stale", taskId, {
            requestId: response.requestId,
            proposalRevision: response.proposal.revision,
            currentRevision: current?.revision,
            proposalGeneration: response.proposal.generation,
            currentGeneration: current?.controlGeneration,
          });
          continue;
        }
        const proposedAction = response.proposal.kind === "act" ? firstActionContext(response.proposal) : undefined;
        this.emit("agent.proposal", taskId, {
          requestId: response.requestId,
          kind: response.proposal.kind,
          revision: current.revision,
          controlGeneration: current.controlGeneration,
          ...(proposedAction === undefined ? {} : proposedAction),
        });
        // Presentation-only context from the same current observe/act
        // response. It is intentionally ignored for finish, execution,
        // approval, result, and authorization decisions.
        if (response.proposal.kind !== "finish"
          && response.proposal.kind !== "clarify"
          && response.proposal.observationNote
          && !terminalTask(current.status)
          && current.status !== "paused"
          && current.status !== "waiting_user"
          && current.status !== "waiting_approval"
          // The exact approval replay carries the old model observation. Its
          // pending batch is consumed by act(); never speak that stale note.
          && !(response.proposal.kind === "act" && this.pendingBatches.has(taskId))) {
          this.emit("agent.observation.note", taskId, {
            text: response.proposal.observationNote,
            revision: current.revision,
            controlGeneration: current.controlGeneration,
          });
        }

        if (response.proposal.kind === "clarify") {
          const waiting = this.services.task.requestClarification
            ? await this.services.task.requestClarification(taskId, response.proposal.question)
            : current;
          this.emit("task.waiting_for_user", taskId, {
            question: response.proposal.question,
            revision: current.revision,
            controlGeneration: current.controlGeneration,
          });
          await this.publish(waiting);
          return;
        }
        if (response.proposal.kind === "finish") {
          const correctionKey = `${taskId}\u0000${current.revision}\u0000${current.controlGeneration}`;
          const unfinished = mergeRemainingProgress(unfinishedProgress(current), remainingFromFinish(response.proposal.result));
          let finishResult = response.proposal.result;
          if (unfinished.length > 0 && !this.finishCorrections.has(correctionKey)) {
            this.finishCorrections.add(correctionKey);
            await this.services.task.recordFact?.(taskId, {
              kind: "agent.autocorrect",
              source: "host",
              payload: { reason: "模型结束时仍有明确未完成步骤", next: "continue", remaining: unfinished, automaticRetry: false },
            });
            this.emit("agent.autocorrect", taskId, { remaining: unfinished, revision: current.revision, controlGeneration: current.controlGeneration });
            continue;
          }
          if (unfinished.length > 0) {
            finishResult = partialFinishResult(response.proposal.result, unfinished);
            await this.services.task.recordFact?.(taskId, {
              kind: "agent.autocorrect.exhausted",
              source: "host",
              payload: { reason: "自动纠偏后仍存在未完成步骤", remaining: unfinished, automaticRetry: false },
            });
            this.emit("agent.partial", taskId, { remaining: unfinished, revision: current.revision, controlGeneration: current.controlGeneration });
          }
          this.emit("task.finished.proposed", taskId, { result: finishResult });
          // A cloud-document task is not terminally successful until the Host
          // has exported and externally validated the real DOCX bytes. Do this
          // before Task.finish, because a terminal Task cannot be changed to
          // failed if export later reports an error.
          if (this.isCloudDocumentTask(current)) {
            const canExportCloudDocument = finishStatus(finishResult) === "success" && unfinished.length === 0;
            if (!canExportCloudDocument) {
              // A partial/blocked model finish is never upgraded by the mere
              // presence of a non-empty DOCX. Release the sandbox without
              // exporting and preserve the bounded partial/blocked outcome.
              await this.finalizeCloudDocument(taskId, "failed");
              await this.recordCloudDocumentFact(taskId, false);
              finishResult = cloudDocumentIncompleteFinishResult(finishResult);
            } else {
            const finalized = await this.finalizeCloudDocument(taskId, "completed", { revision: current.revision, generation: current.controlGeneration, status: current.status });
            if (!finalized.bindingMatches) {
              const latest = await this.services.task.view(taskId);
              if (latest !== undefined) {
                await this.publish(latest);
                if (terminalTask(latest.status)) {
                  this.services.agent.forget?.(taskId);
                  this.taskExperience.terminal(latest);
                }
              }
              return;
            }
            if (!finalized.ready) {
                await this.recordCloudDocumentFact(taskId, false);
                // Never publish the model's claimed summary or an SDK reason as
                // a document result. The safe public notice is enough for the
                // phone to keep the task recoverable without offering a file.
                if (this.services.task.fail !== undefined) await this.services.task.fail(taskId, CLOUD_DOCUMENT_UNAVAILABLE_TEXT);
                else await this.services.task.finish?.(taskId, { status: "blocked", summary: CLOUD_DOCUMENT_UNAVAILABLE_TEXT });
                const failed = await this.services.task.view(taskId);
                if (failed !== undefined) {
                  await this.publish(failed);
                  this.services.agent.forget?.(taskId);
                  this.taskExperience.terminal(failed);
                }
                return;
              }
              await this.recordCloudDocumentFact(taskId, true, finalized.exportEvidence);
              finishResult = cloudDocumentReadyFinishResult(finishResult, finalized.exportEvidence);
            }
          }
          const finishedWrite = await this.services.task.finish?.(taskId, finishResult);
          if (finishedWrite && finishedWrite.accepted === false) {
            await this.handleFinishRejection(taskId, finishedWrite.reason, finishedWrite.view);
            return;
          }
          const finished = await this.services.task.view(taskId);
          if (finished) {
            const report = publicFinishResult(finishResult);
            const terminal = ["succeeded", "completed", "failed", "cancelled", "canceled"].includes(finished.status.toLowerCase());
            await this.publish(report !== undefined && terminal ? { ...finished, lastResult: report } : finished);
            // Learning is an optional local side effect. Do not hold the
            // successful task/result card on a disk write or retrieval lock.
            void this.taskExperience.finish(finished);
            if (terminal) this.services.agent.forget?.(taskId);
          }
          return;
        }

        const execution = response.proposal.kind === "observe"
          ? await this.observe(taskId, current, response.proposal, controller.signal)
          : await this.act(taskId, current, response.proposal, controller.signal);
        if (controller.signal.aborted) return;
        if (execution === "wait") return;
      }
      this.emit("agent.budget.exhausted", taskId);
      await this.failTask(taskId, "MODEL_TURN_BUDGET_EXHAUSTED");
    } catch (error) {
      // `agent.next()` has its local transport guard above, but Review,
      // Execution, Task persistence, and interaction publication can also
      // throw.  `requestRun()` is intentionally fire-and-forget, so without
      // this boundary a technical exception would only remove the controller
      // in `finally` and leave the phone showing an endless working state.
      if (!controller.signal.aborted) await this.handleRuntimeFailure(taskId, error);
    } finally {
      this.controllers.delete(taskId);
      if (!this.closed && this.pendingRuns.delete(taskId)) this.requestRun(taskId);
    }
  }

  private requestRun(taskId: string): void {
    if (this.closed) return;
    if (this.controllers.has(taskId)) {
      this.pendingRuns.add(taskId);
      return;
    }
    void this.run(taskId);
  }

  private async nextModelTurn(
    task: TaskView,
    turn: number,
    signal: AbortSignal,
    experienceHints: Parameters<HostServices["agent"]["next"]>[0]["experienceHints"],
  ): ReturnType<HostServices["agent"]["next"]> {
    const state = this.modelRecoveryState(task);
    const waitMs = this.options.modelWaitFeedbackMs ?? 8_000;
    const softDeadlineMs = this.options.modelSoftDeadlineMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reminderTimer: ReturnType<typeof setTimeout> | undefined;
    let softTimer: ReturnType<typeof setTimeout> | undefined;
    let softDeadlineReached = false;
    const requestController = new AbortController();
    const onAbort = () => requestController.abort(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (Number.isSafeInteger(waitMs) && waitMs > 0 && !state.waitNoticeIssued) {
      timer = setTimeout(() => {
        if (signal.aborted || state.waitNoticeIssued) return;
        state.waitNoticeIssued = true;
        try {
          this.emit("agent.model.waiting", task.taskId, {
            turn,
            revision: task.revision,
            controlGeneration: task.controlGeneration,
            waitMs,
          });
        } catch {
          // A feedback listener is optional and must never cancel the model request.
        }
      }, waitMs);
    }
    const reminderMs = this.options.modelWaitReminderMs ?? 30_000;
    if (Number.isSafeInteger(reminderMs) && reminderMs > waitMs && !state.waitReminderIssued) {
      reminderTimer = setTimeout(() => {
        if (signal.aborted || state.waitReminderIssued) return;
        state.waitReminderIssued = true;
        try {
          this.emit("agent.model.waiting", task.taskId, {
            turn,
            revision: task.revision,
            controlGeneration: task.controlGeneration,
            waitMs: reminderMs,
            reminder: true,
          });
        } catch {
          // A feedback listener is optional and must never cancel the model request.
        }
      }, reminderMs);
    }
    try {
      const request = this.services.agent.next({
        task,
        signal: requestController.signal,
        ...(experienceHints === undefined ? {} : { experienceHints }),
      });
      const boundedRequest = softDeadlineMs !== undefined && Number.isSafeInteger(softDeadlineMs) && softDeadlineMs > 0
        ? Promise.race([
            request,
            new Promise<never>((_, reject) => {
              softTimer = setTimeout(() => {
                softDeadlineReached = true;
                requestController.abort(new Error("model soft deadline"));
                reject(modelSoftDeadlineError(softDeadlineMs));
              }, softDeadlineMs);
            }),
          ])
        : request;
      try {
        return await boundedRequest;
      } catch (error) {
        if (softDeadlineReached && !signal.aborted) throw modelSoftDeadlineError(softDeadlineMs!);
        throw error;
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (reminderTimer !== undefined) clearTimeout(reminderTimer);
      if (softTimer !== undefined) clearTimeout(softTimer);
      requestController.abort(new Error("model request finished"));
      signal.removeEventListener("abort", onAbort);
    }
  }

  private modelRecoveryState(task: TaskView): ModelRecoveryState {
    const existing = this.modelRecoveries.get(task.taskId);
    if (existing?.revision === task.revision && existing.controlGeneration === task.controlGeneration) return existing;
    const next: ModelRecoveryState = {
      revision: task.revision,
      controlGeneration: task.controlGeneration,
      recoveryCount: 0,
      waitNoticeIssued: false,
      waitReminderIssued: false,
    };
    this.modelRecoveries.set(task.taskId, next);
    return next;
  }

  private async tryModelRecovery(task: TaskView, turn: number, error: unknown, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !isRecoverableModelFailure(error)) return false;
    try {
      const current = await this.services.task.view(task.taskId);
      if (!current || current.revision !== task.revision || current.controlGeneration !== task.controlGeneration) return false;
      if (!modelRecoveryAllowed(current)) return false;
      const state = this.modelRecoveryState(current);
      if (state.recoveryCount >= 1) return false;
      state.recoveryCount += 1;
      const telemetry = failureTelemetry(error);
      this.emit("agent.model.recovery", task.taskId, {
        turn,
        attempt: state.recoveryCount,
        maxAttempts: 1,
        revision: current.revision,
        controlGeneration: current.controlGeneration,
        ...(failureCategory(error) === undefined ? {} : { category: failureCategory(error) }),
        ...telemetry,
      });
      if (signal.aborted) return false;
      try {
        await this.services.task.recordFact?.(task.taskId, {
          kind: "agent.model.recovery",
          source: "host",
          payload: {
            attempt: state.recoveryCount,
            maxAttempts: 1,
            revision: current.revision,
            controlGeneration: current.controlGeneration,
            ...telemetry,
          },
        });
      } catch {
        // Recovery telemetry is best effort; it cannot turn a safe retry into a failure.
      }
      return !signal.aborted;
    } catch {
      return false;
    }
  }

  private async observe(
    taskId: string,
    task: TaskView,
    proposal: Extract<AgentProposal, { kind: "observe" }>,
    signal: AbortSignal,
  ): Promise<"continue" | "wait"> {
    const result = this.services.execution.observe
      ? await this.services.execution.observe({ task, proposal, signal })
      : await this.services.execution.execute({
          task,
          proposal: { ...proposal, kind: "act", action: { effect: "read", request: proposal.request } },
          signal,
        });
    this.emit("execution.observed", taskId, {
      status: result.status,
      receipt: result.receipt,
      revision: task.revision,
      controlGeneration: task.controlGeneration,
    });
    await this.services.task.recordFact?.(taskId, {
      kind: "read.observation",
      source: "browser",
      payload: readFact(result, taskId),
    });
    const reason = safeReadText(result.reason);
    this.services.agent.record?.(taskId, {
      kind: "observe",
      status: result.status,
      observation: result.observation,
      receipt: result.receipt,
      ...(reason === undefined ? {} : { reason }),
    });
    if (result.status === "executed") {
      this.taskExperience.appendStage(task, {
        action: "observe",
        effect: "read",
        status: result.status,
        dispatched: true,
        verified: true,
      });
      this.observationFailures.delete(taskId);
      return "continue";
    }
    return this.handleObservationFailure(taskId, task, result.status, reason);
  }

  private async handleObservationFailure(
    taskId: string,
    task: TaskView,
    status: string,
    reason: string | undefined,
  ): Promise<"continue" | "wait"> {
    const boundedReason = reason ?? `页面读取返回 ${status}`;
    const signature = stableDigest({ status, reason: boundedReason });
    const previous = this.observationFailures.get(taskId);
    const count = previous !== undefined
      && previous.revision === task.revision
      && previous.controlGeneration === task.controlGeneration
      && previous.signature === signature
      ? previous.count + 1
      : 1;
    const recoveryIssued = previous?.recoveryIssued === true;
    this.observationFailures.set(taskId, {
      revision: task.revision,
      controlGeneration: task.controlGeneration,
      signature,
      count,
      ...(recoveryIssued ? { recoveryIssued: true } : {}),
    });
    if (count >= 2 && !recoveryIssued) {
      // Keep the task active and give the model one fresh observation turn.
      // A repeated screenshot/query failure is a stale-evidence problem, not
      // a missing user choice. Never feed the failed observation back as
      // current and never ask the user to approve a technical retry.
      this.observationFailures.set(taskId, {
        revision: task.revision,
        controlGeneration: task.controlGeneration,
        signature,
        count,
        recoveryIssued: true,
      });
      this.emit("execution.observation.recovery", taskId, {
        status,
        reason: boundedReason,
        attempts: count,
        automaticRetry: false,
        next: "fresh_model_observation",
        revision: task.revision,
        controlGeneration: task.controlGeneration,
      });
      await this.services.task.recordFact?.(taskId, {
        kind: "read.observation.recovery",
        source: "execution",
        payload: {
          status,
          reason: boundedReason,
          attempts: count,
          next: "fresh_model_observation",
          completed: "previous execution facts are retained",
          notDone: "the failed observation-dependent step was not completed",
          unknown: "no business result is inferred from the failed read",
        },
      });
      return "continue";
    }
    if (count >= 3 && recoveryIssued) {
      const summary = `当前页面读取或控件定位连续失败（${boundedReason}）。已停止重复操作；已完成事实保留，当前步骤未完成，业务结果未知。`;
      this.emit("execution.observation.partial", taskId, {
        status,
        reason: boundedReason,
        attempts: count,
        automaticRetry: false,
        next: "revise_or_pause",
        revision: task.revision,
        controlGeneration: task.controlGeneration,
      });
      await this.services.task.recordFact?.(taskId, {
        kind: "read.observation.blocked",
        source: "execution",
        payload: {
          status,
          reason: boundedReason,
          attempts: count,
          next: "revise_or_pause",
          automaticRetry: false,
          completed: "previous execution facts are retained",
          notDone: "the failed observation-dependent step was not completed",
          unknown: "no business result is inferred from the failed read",
        },
      });
      const finished = await this.services.task.finish?.(taskId, { status: "partial", summary, delivery: "answer", remaining: [] });
      const view = finished && typeof finished === "object" && "view" in finished && finished.view !== undefined
        ? finished.view
        : await this.services.task.view(taskId);
      if (view) await this.publish(view);
      this.observationFailures.delete(taskId);
      return "wait";
    }
    if (count < 2) return "continue";
    // The branches above cover the bounded recovery path. Keep a safe
    // non-interactive fallback for an adapter that reports an inconsistent
    // attempt count; never turn a technical read failure into clarification.
    return "continue";
  }

  private async act(
    taskId: string,
    task: TaskView,
    proposal: Extract<AgentProposal, { kind: "act" }>,
    signal: AbortSignal,
  ): Promise<"continue" | "wait"> {
    const steps = actionSteps(proposal);
    if (steps.length === 0) return "wait";
    const declaredProgress = declaredProgressGoals(proposal);
    if (declaredProgress !== undefined) {
      await this.services.task.recordFact?.(taskId, {
        kind: "agent.goals",
        source: "agent",
        payload: { revision: task.revision, controlGeneration: task.controlGeneration, ...declaredProgress },
      });
    }
    const signature = batchSignature(proposal);
    const pending = this.pendingBatches.get(taskId);
    const startIndex = pending !== undefined
      && pending.revision === task.revision
      && pending.controlGeneration === task.controlGeneration
      && pending.signature === signature
      && pending.nextIndex >= 0
      && pending.nextIndex < steps.length
      ? pending.nextIndex
      : 0;
    if (startIndex === 0 && pending !== undefined) this.pendingBatches.delete(taskId);

    // Review and Execution still authorize one business operation at a time,
    // but a safe model batch is now consumed in this Host turn. Re-read the
    // durable task before every step so a revise/pause or a stale target stops
    // the prefix immediately. A commit step is a hard boundary: it waits for
    // approval and any tail in the old model proposal is never auto-run.
    for (let index = startIndex; index < steps.length; index += 1) {
      if (signal.aborted) return "wait";
      const current = await this.services.task.view(taskId);
      if (
        current === undefined
        || stale(proposal, current)
        || terminalTask(current.status)
        || current.status === "paused"
        || current.status === "waiting_approval"
      ) {
        this.pendingBatches.delete(taskId);
        return "wait";
      }
      const pendingStep = stepProposal(proposal, index, pending?.promoteToCommit === true && index === startIndex);
      const reboundStep = pending?.operationId !== undefined && index === startIndex
        ? withOperationId(pendingStep, pending.operationId)
        : pendingStep;
      const single = bindOperationId(current, reboundStep);
      const stepResult = await this.actStep(taskId, current, single, signal);
      if (stepResult.agentOutput !== undefined) {
        this.services.agent.record?.(taskId, {
          ...(asRecord(stepResult.agentOutput) ?? {}),
          stepIndex: index,
          ...(stepIdOf(single) === undefined ? {} : { stepId: stepIdOf(single) }),
          ...(proposalOperationId(single) === undefined ? {} : { operationId: proposalOperationId(single) }),
        });
      }
      if (stepResult.stopBatch) {
        this.pendingBatches.delete(taskId);
        return stepResult.status;
      }
      if (stepResult.recoverWithFreshModel) {
        this.pendingBatches.delete(taskId);
        return "continue";
      }
      if (stepResult.status === "wait") {
        if (stepResult.approvalPending) {
          this.pendingBatches.set(taskId, {
            revision: current.revision,
            controlGeneration: current.controlGeneration,
            signature,
            nextIndex: index,
            ...(stepResult.promoteToCommit === true ? { promoteToCommit: true } : {}),
            ...(proposalOperationId(single) === undefined ? {} : { operationId: proposalOperationId(single) }),
          });
        } else {
          this.pendingBatches.delete(taskId);
        }
        return "wait";
      }
      if (isBackendSwitchAction(single)) {
        // A backend/environment transition invalidates every later action in
        // the old batch. The manager returns a fresh observation, so the next
        // model turn can choose coordinates and capabilities for that target.
        this.pendingBatches.delete(taskId);
        return "continue";
      }
      if (stepResult.protected) {
        // A protected operation was approved and executed. Do not replay the
        // old proposal's tail; ask the model for a fresh current proposal.
        this.pendingBatches.delete(taskId);
        return "continue";
      }
    }
    this.pendingBatches.delete(taskId);
    return "continue";
  }

  private async actStep(
    taskId: string,
    task: TaskView,
    single: Extract<AgentProposal, { kind: "act" }>,
    signal: AbortSignal,
  ): Promise<StepActResult> {
    // Keep the model declaration only as a conservative fallback for legacy
    // Review adapters. Production Review returns `effect`, which is the live
    // evidence-backed classification shared with every downstream gate.
    const declaredProtected = proposalHasCommit(single);
    // Review remains the local effect-classification gate for every step.
    // Routine read/draft steps avoid the slower business verifier below, while
    // Review can still upgrade a mislabeled submit or Enter action.
    const decision = await this.services.review.evaluate({ task, proposal: single, signal });
    const reviewReasonClass = decision.kind === "stop" ? classifyReviewReason(decision.reason) : undefined;
    this.emit("review.finished", taskId, {
      kind: decision.kind,
      ...(!("effect" in decision) || decision.effect === undefined ? {} : { effect: decision.effect }),
      ...(decision.kind === "stop" ? { awaitsUser: decision.effect === "commit" || declaredProtected } : {}),
      ...(reviewReasonClass === undefined ? {} : { reasonClass: reviewReasonClass }),
      ...(decision.kind === "stop" && task.scope?.maxEffect !== undefined ? { scopeMaxEffect: task.scope.maxEffect } : {}),
      revision: task.revision,
      controlGeneration: task.controlGeneration,
      ...(proposalOperationId(single) === undefined ? {} : { operationId: proposalOperationId(single) }),
    });
    // An unresolved protected write keeps its own reconciliation boundary.
    // Review may still authorize a genuinely read-only action, but the model
    // declaration alone is never enough: draft/commit/approval decisions are
    // blocked here before any new input or approval is created.
    if (task.status === "waiting_verification") {
      const readAllowed = decision.kind === "allow" && decision.effect === "read";
      const needsFreshEvidence = decision.kind === "observe" && decision.effect !== "commit" && !declaredProtected;
      const retryableReadReview = decision.kind === "stop" && decision.effect !== "commit" && !declaredProtected;
      if (needsFreshEvidence) {
        return {
          status: "continue",
          protected: false,
          stopBatch: true,
          agentOutput: { kind: "review", status: "needs_evidence", reason: decision.reason },
        };
      }
      if (!readAllowed && !retryableReadReview) {
        const reason = "上一项操作结果仍在核实；当前只允许只读查看，不能修改或再次提交。";
        await this.services.task.recordFact?.(taskId, {
          kind: "verification.read.blocked",
          source: "host",
          payload: { reason, next: "read_only_or_wait", automaticRetry: false, revision: task.revision, controlGeneration: task.controlGeneration },
        });
        this.emit("verification.read.blocked", taskId, {
          reason,
          next: "read_only_or_wait",
          automaticRetry: false,
          revision: task.revision,
          controlGeneration: task.controlGeneration,
        });
        await this.publish(task);
        return {
          status: "wait",
          protected: true,
          stopBatch: true,
          agentOutput: { kind: "verification", status: "read_only_required", reason },
        };
      }
    }
    if (decision.kind === "stop") {
      const reason = (decision.reason?.trim() || "当前动作未通过安全检查").slice(0, 1_000);
      const reviewProtected = decision.effect === "commit" || declaredProtected;
      if (!reviewProtected) {
        await this.services.task.recordFact?.(taskId, {
          kind: "review.retryable",
          source: "review",
          payload: { reason, next: "observe_or_revise", automaticRetry: false },
        });
        return {
          status: "continue",
          protected: false,
          stopBatch: true,
          agentOutput: { kind: "review", status: "retryable", reason },
        };
      }
      // A stopped review is a user-visible state transition. Leaving the Task
      // active here made the phone look like it was still working while the
      // model had already lost its turn, and allowed a later resume to repeat
      // a rejected proposal. Persist the bounded reason and wait for an
      // explicit correction; no automatic retry is scheduled.
      await this.services.task.recordFact?.(taskId, {
        kind: "review.blocked",
        source: "review",
        payload: { reason, next: "revise_or_pause", automaticRetry: false },
      });
      let waiting = await this.services.task.view(taskId);
      if (this.services.task.requestClarification !== undefined) {
        try {
          waiting = await this.services.task.requestClarification(taskId, `当前动作未执行：${reason}。请明确改口说明新的目标，或暂停任务；Host 不会自动重试。`);
        } catch (error) {
          this.emit("review.blocked", taskId, { reason, clarificationError: safeError(error) });
        }
      }
      if (waiting) await this.publish(waiting);
      return { status: "wait", protected: reviewProtected };
    }
    if (decision.kind === "observe") {
      return { status: "continue", protected: decision.effect === "commit" || declaredProtected, stopBatch: true, agentOutput: { kind: "review", status: "needs_evidence", reason: decision.reason } };
    }
    if (decision.kind === "approval") {
      await this.services.task.requestApproval?.(taskId, decision.approval);
      const waiting = await this.services.task.view(taskId);
      if (waiting) await this.publish(waiting);
      this.emit("approval.requested", taskId, {
        approvalId: decision.approval.approvalId,
        ...(decision.approval.operationId === undefined && proposalOperationId(single) === undefined
          ? {}
          : { operationId: decision.approval.operationId ?? proposalOperationId(single) }),
        summary: decision.approval.summary,
        revision: task.revision,
        controlGeneration: task.controlGeneration,
      });
      return { status: "wait", protected: true, approvalPending: true, promoteToCommit: decision.effect === "commit" || !declaredProtected };
    }

    const canonicalEffect = decision.effect === "read" || decision.effect === "draft" || decision.effect === "commit"
      ? decision.effect
      : undefined;
    const executable = canonicalEffect === undefined ? single : withStepEffect(single, canonicalEffect);
    const protectedStep = proposalHasCommit(executable);
    const result = await this.services.execution.execute({ task, proposal: executable, permit: decision.permit, signal });
    this.emit("execution.finished", taskId, {
      status: result.status,
      receipt: result.receipt,
      revision: task.revision,
      controlGeneration: task.controlGeneration,
    });
    await this.services.task.recordReceipt?.(taskId, { proposal: executable, result });
    const postObservation = postActionObservation(result);
    if (postObservation !== undefined) {
      await this.services.task.recordFact?.(taskId, {
        kind: "read.post_action",
        source: "browser",
        payload: readFact({ ...result, observation: postObservation }, taskId),
      });
    }
    const stage = proposalStage(executable);
    const operationId = operationIdForExecution(executable, result);
    const durableProposal = operationId === undefined ? executable : { ...executable, operationId };
    const notDispatched = executionDidNotDispatch(result);
    if (result.status !== "executed" && result.status !== "uncertain") {
      // A non-executed action has no business result to verify.  A definite
      // blocked/not-started receipt can revoke an unconsumed approval; an
      // opaque failed result stays visible as unresolved and is never replayed.
      // Calling recordVerification for the blocked case used to throw against
      // a still-planned operation and silently killed the Host run immediately
      // after approval.
      const verification = { status: "unconfirmed" as const, missing: [result.reason ?? "execution did not dispatch"] };
      await this.services.task.recordExecution?.(taskId, {
        proposal: durableProposal,
        result,
        verification,
        ...(operationId === undefined ? {} : { operationId }),
      });
      if (stage !== undefined) this.taskExperience.appendStage(task, actualStageEvidence(stage, result, verification.status));
      let updated = await this.services.task.view(taskId);
      if (protectedStep && notDispatched) {
        const approvalId = approvalIdFromPermit(decision.permit);
        if (approvalId !== undefined) {
          const revoked = await this.services.task.revokeApproval?.({
            taskId,
            approvalId,
            reason: result.reason ?? "execution did not dispatch",
          });
          updated = revoked?.view ?? await this.services.task.view(taskId) ?? updated;
        }
      } else if (protectedStep) {
        // An opaque blocked/failed result is not proof of non-dispatch. Mark
        // the operation unknown, invalidate the approval, and never replay it
        // automatically; a possible in-flight side effect must remain visible.
        if (operationId !== undefined) {
          // If the driver crossed the intent boundary but omitted a receipt,
          // normalize that gap as possibly dispatched before reconciliation.
          // The Task adapter ignores this for a still-planned operation.
          await this.services.task.recordReceipt?.(taskId, {
            proposal: durableProposal,
            result: {
              status: "uncertain",
              receipt: { receipts: [{ operationId, status: "possibly-dispatched" }] },
            },
          });
        }
        const approvalId = approvalIdFromPermit(decision.permit);
        if (approvalId !== undefined) {
          const revoked = await this.services.task.revokeApproval?.({
            taskId,
            approvalId,
            reason: result.reason ?? "execution outcome is unresolved",
            outcome: "unknown",
          });
          updated = revoked?.view ?? await this.services.task.view(taskId) ?? updated;
        }
        await this.services.task.recordFact?.(taskId, {
          kind: "execution.blocked",
          source: "execution",
          payload: { status: result.status, reason: result.reason ?? "execution outcome is unresolved", next: "verify_or_revise", automaticRetry: false, outcome: "unknown" },
        });
        updated = await this.services.task.view(taskId) ?? updated;
      }
      if (updated) await this.publish(updated);
      return {
        // Ordinary dispatch failures are recoverable through a fresh model
        // turn; protected writes stay waiting because an opaque outcome can
        // represent an external side effect and must never be replayed.
        status: protectedStep ? "wait" : "continue",
        protected: protectedStep,
        recoverWithFreshModel: !protectedStep,
        agentOutput: { kind: "act", execution: result, verification },
      };
    }
    const verification = result.status !== "executed"
      ? {
          // An uncertain/blocked/failed dispatch is never a confirmed step,
          // even if a verifier can read a coincidentally matching screen.
          // The dispatch boundary must be resolved before any confirmation.
          status: "unconfirmed" as const,
          missing: [result.reason ?? `execution status is ${result.status}`],
        }
      : protectedStep
        ? await this.services.verifier.verify({ task, proposal: executable, execution: result })
        : {
            // A routine receipt confirms that the driver completed this step.
            // It does not claim an external business side effect was verified.
            status: "confirmed" as const,
            result: { status: "performed", businessVerified: false, receipt: result.receipt },
          };
    if (!protectedStep) {
      // Read/draft progress has no durable write operation. Never pass a
      // receipt-generated id to Task verification: those ids are local driver
      // bookkeeping and do not exist in the durable operation ledger.
      this.emit("verification.finished", taskId, {
        ...verification,
        revision: task.revision,
        controlGeneration: task.controlGeneration,
      });
      await this.services.task.recordExecution?.(taskId, {
        proposal: executable,
        result,
        verification,
        ...(proposalOperationId(executable) === undefined ? {} : { operationId: proposalOperationId(executable) }),
      });
      if (stage !== undefined) this.taskExperience.appendStage(task, actualStageEvidence(stage, result, verification.status));
      if (postObservation !== undefined && result.status === "executed" && verification.status === "confirmed") {
        this.taskExperience.appendStage(task, { action: "read", effect: "read", status: "executed", dispatched: true, verified: true });
      }
      const updated = await this.services.task.view(taskId);
      if (updated) await this.publish(updated);
      return {
        // Ordinary uncertain/failed steps may get a fresh current observation
        // and a new model decision. The old action is never replayed; only a
        // protected external effect remains waiting for reconciliation.
        status: "continue",
        protected: false,
        recoverWithFreshModel: result.status !== "executed",
        agentOutput: { kind: "act", execution: result, verification },
      };
    }
    const durableVerification = operationId === undefined ? verification : { ...verification, operationId };
    this.emit("verification.finished", taskId, {
      ...durableVerification,
      revision: task.revision,
      controlGeneration: task.controlGeneration,
    });
    await this.services.task.recordVerification?.(taskId, { proposal: durableProposal, verification: durableVerification });
    if (durableVerification.status !== "confirmed") {
      this.emit("verification.pending", taskId, {
        ...(operationId === undefined ? {} : { operationId }),
        status: durableVerification.status,
        missing: durableVerification.missing,
        next: "waiting_verification",
        automaticRetry: false,
        revision: task.revision,
        controlGeneration: task.controlGeneration,
      });
      await this.services.task.recordFact?.(taskId, {
        kind: "verification.pending",
        source: "verifier",
        payload: {
          ...(operationId === undefined ? {} : { operationId }),
          status: durableVerification.status,
          missing: durableVerification.missing ?? [],
          next: "waiting_verification",
          automaticRetry: false,
        },
      });
    }
    if (operationId !== undefined && shouldScheduleVerification(durableVerification)) this.scheduleVerificationRecheck(task, operationId);
    await this.services.task.recordExecution?.(taskId, {
      proposal: durableProposal,
      result,
      verification: durableVerification,
      ...(operationId === undefined ? {} : { operationId }),
    });
    if (stage !== undefined) this.taskExperience.appendStage(task, actualStageEvidence(stage, result, durableVerification.status));
    if (postObservation !== undefined && result.status === "executed" && durableVerification.status === "confirmed") {
      this.taskExperience.appendStage(task, { action: "read", effect: "read", status: "executed", dispatched: true, verified: true });
    }
    const updated = await this.services.task.view(taskId);
    if (updated) await this.publish(updated);
    // A protected action can cross the dispatch boundary and still lack an
    // independent business confirmation.  `uncertain` is the explicit driver
    // outcome; an `executed` receipt with an unconfirmed/partial verifier is
    // the other production path (the driver returned, but the side effect is
    // not yet proven).  Both paths may take one fresh model turn for a
    // read-only observation or an unrelated read, but neither may continue
    // the old batch or replay a write.  The durable Task status remains
    // waiting_verification and its operation/receipt are untouched.
    const protectedUncertain = result.status === "uncertain"
      || result.status === "executed" && durableVerification.status !== "confirmed";
    return {
      // An uncertain protected dispatch keeps its ledger/approval boundary,
      // but lets the same Agent turn obtain a fresh read-only observation or
      // report the unresolved state. `act()` will still refuse another
      // protected dispatch while the Task is waiting for reconciliation.
      status: protectedUncertain ? "continue" : result.status === "executed" && durableVerification.status === "confirmed" ? "continue" : "wait",
      ...(protectedUncertain ? { stopBatch: true } : {}),
      protected: true,
      agentOutput: { kind: "act", execution: result, verification: durableVerification },
    };
  }

  private async publish(view: TaskView): Promise<void> {
    let publicView = view;
    if (terminalTask(view.status)) {
      const status = view.status.toLowerCase();
      const terminalStatus = status === "completed" || status === "succeeded"
        ? "completed"
        : status === "cancelled" || status === "canceled"
          ? "cancelled"
          : "failed";
      const finalized = await this.finalizeCloudDocument(view.taskId, terminalStatus, { revision: view.revision, generation: view.controlGeneration, status: view.status });
      if (this.isCloudDocumentTask(view)) {
        publicView = terminalStatus === "completed" && finalized.ready
          ? withCloudDocumentReady(view)
          : withCloudDocumentUnavailable(view, terminalStatus);
      }
    }
    await this.services.interaction?.publish(publicView);
  }

  private isCloudDocumentTask(view: Pick<TaskView, "taskId" | "cloudDocument">): boolean {
    return view.cloudDocument === true || this.cloudDocumentTasks.has(view.taskId);
  }

  private async finalizeCloudDocument(taskId: string, status: "completed" | "failed" | "cancelled", expected?: CloudDocumentBinding): Promise<CloudDocumentFinalization> {
    const existing = this.cloudDocumentFinalizations.get(taskId);
    if (existing !== undefined) return existing;
    let finalization: CloudDocumentFinalization = { ready: false, bindingMatches: true };
    if (this.services.execution.finalizeTask !== undefined) {
      try {
        const result = await this.services.execution.finalizeTask(taskId, status);
        const artifact = result.document;
        const current = expected === undefined ? undefined : await this.services.task.view(taskId);
        const bindingMatches = expected === undefined
          || current !== undefined
            && current.revision === expected.revision
            && current.controlGeneration === expected.generation
            && current.status === expected.status;
        finalization = {
          ready: bindingMatches
            && status === "completed"
            && result.reason === undefined
            && artifact !== undefined
            && artifact.bytes instanceof Uint8Array
            && artifact.bytes.byteLength > 0
            && typeof artifact.filename === "string"
            && artifact.filename.trim().length > 0,
          bindingMatches,
        };
        if (finalization.ready && artifact !== undefined) {
          const task = await this.services.task.view(taskId);
          if (task !== undefined) {
            finalization = {
              ...finalization,
              exportEvidence: {
                source: "cloud-document-export",
                taskId,
                revision: task.revision,
                generation: task.controlGeneration,
                format: "docx",
                readable: true,
                byteLength: artifact.bytes.byteLength,
              },
            };
          }
        }
      } catch (error) {
        try { this.emit("cloud.document.finalize.failed", taskId, { code: cloudDocumentFinalizerFaultCode(error), status }); } catch { /* local diagnostics must not affect cleanup */ }
        try { await this.services.execution.releaseTask?.(taskId); } catch { /* best effort fallback cleanup */ }
        // The public boundary intentionally does not expose SDK, path, or
        // cleanup diagnostics. The task simply remains not downloadable.
      }
    } else {
      try { await this.services.execution.releaseTask?.(taskId); } catch { /* best effort fallback cleanup */ }
    }
    this.cloudDocumentFinalizations.set(taskId, finalization);
    return finalization;
  }

  private async recordCloudDocumentFact(taskId: string, ready: boolean, exportEvidence?: CloudDocumentExportEvidence): Promise<void> {
    try {
      await this.services.task.recordFact?.(taskId, {
        kind: ready ? "cloud.document.ready" : "cloud.document.unavailable",
        source: "host",
        payload: {
          delivery: ready ? "cloud-document-ready" : "cloud-document-unavailable",
          ...(exportEvidence === undefined ? {} : { exportEvidence }),
        },
      });
    } catch {
      // The terminal result below remains the public fallback if fact
      // persistence is unavailable.
    }
  }

  private scheduleVerificationRecheck(task: TaskView, operationId: string): void {
    const taskId = task.taskId;
    const key = `${taskId}\u0000${operationId}`;
    if (this.verificationRechecks.has(key)) return;
    const handle = scheduleVerificationRecheck({
      taskId,
      operationId,
      revision: task.revision,
      controlGeneration: task.controlGeneration,
      task: this.services.task,
      verifier: this.services.verifier,
      onUpdate: async (view) => {
        if (this.closed) return;
        this.emit("verification.recheck.updated", taskId, {
          operationId,
          status: view.status,
          lastResult: view.lastResult,
          revision: task.revision,
          controlGeneration: task.controlGeneration,
        });
        await this.publish(view);
      },
    });
    this.verificationRechecks.set(key, handle);
    void handle.done.then((outcome) => {
      if (this.verificationRechecks.get(key) === handle) this.verificationRechecks.delete(key);
      if (!this.closed) this.emit("verification.recheck.finished", taskId, outcome);
    }, (error) => {
      if (this.verificationRechecks.get(key) === handle) this.verificationRechecks.delete(key);
      if (!this.closed) this.emit("verification.recheck.failed", taskId, { operationId, reason: safeError(error) });
    });
  }

  private async failTask(taskId: string, reason: string): Promise<void> {
    await this.services.task.fail?.(taskId, reason);
    const view = await this.services.task.view(taskId);
    if (view) {
      await this.publish(view);
      if (terminalTask(view.status)) {
        this.services.agent.forget?.(taskId);
        this.taskExperience.terminal(view);
      }
    }
  }

  private async handleRuntimeFailure(taskId: string, error: unknown): Promise<void> {
    const reason = safeError(error).slice(0, 1_000) || "Host 执行链出现未处理错误";
    const category = failureCategory(error);
    try {
      this.emit("agent.failed", taskId, {
        message: reason,
        source: "host-runtime",
        ...(category === undefined ? {} : { category }),
        ...failureTelemetry(error),
      });
    } catch { /* failure reporting must not create another detached rejection */ }
    try {
      const current = await this.services.task.view(taskId);
      // A protected uncertain write remains an active reconciliation boundary;
      // a secondary technical failure must not turn it into a false failure or
      // permit a retry.  Re-publish the durable waiting state only.
      if (current?.status === "waiting_verification") {
        await this.publish(current);
        return;
      }
      await this.failTask(taskId, publicFailureReason(error, reason));
    } catch (failure) {
      // Failure reporting is best effort. Never let a second persistence or
      // UI exception become an unhandled rejection from the detached run.
      try { this.emit("agent.failed", taskId, { message: reason, source: "host-runtime", reportError: safeError(failure).slice(0, 500) }); } catch { /* best effort only */ }
      try {
        const view = await this.services.task.view(taskId);
        if (view) await this.publish(view);
      } catch {
        // There is no safe public state to publish after both the task and
        // interaction ports failed; the durable store remains authoritative.
      }
    }
  }

  private async handleFinishRejection(taskId: string, reason: string | undefined, suppliedView?: TaskView): Promise<void> {
    const bounded = (reason?.trim() || "结案证据不足，未把模型回答当作已完成").slice(0, 1_000);
    const verificationWait = bounded.startsWith("operation_requires_verification:") || bounded === "write_requires_verified_operation";
    // A protected uncertain operation is still waiting for reconciliation. The
    // finish rejection itself must remain visible on the existing progress
    // channel; otherwise a partial model report disappears after SQLite keeps
    // the task in waiting_verification. Only the bounded classification is
    // projected, never the model's claimed summary or private evidence.
    this.emit("task.finish.rejected", taskId, {
      reason: bounded,
      automaticRetry: false,
      verificationWait,
    });
    if (!verificationWait) {
      // A read answer without a current observation is a visible, recoverable
      // failure, not an active task that silently waits forever.  Task.fail
      // persists the bounded reason and cannot dispatch anything.
      await this.services.task.fail?.(taskId, `当前获准页面没有足够证据结案：${bounded}`);
    }
    const view = verificationWait ? suppliedView ?? await this.services.task.view(taskId) : await this.services.task.view(taskId);
    if (view) {
      await this.publish(view);
      if (terminalTask(view.status)) {
        this.services.agent.forget?.(taskId);
        this.taskExperience.terminal(view);
      }
    }
  }

  private emit(type: string, taskId?: string, data?: unknown): void {
    const event: HostEvent = { sequence: ++this.sequence, at: this.services.clock?.now() ?? Date.now(), type, taskId, data };
    this.eventLog.push(event);
    for (const listener of this.listeners) listener(event);
    this.projectProgress(event);
  }

  /** Keep public stage feedback on the existing Host -> Interaction lane. */
  private projectProgress(event: HostEvent): void {
    if (!event.taskId) return;
    const publish = this.services.interaction?.publishProgress;
    if (!publish) return;
    const progress = progressForEvent(event);
    if (!progress) return;
    const record = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : undefined;
    const revision = integerValue(record?.revision);
    const controlGeneration = integerValue(record?.controlGeneration);
    publish(event.taskId, {
      ...progress,
      ...(revision === undefined ? {} : { revision }),
      ...(controlGeneration === undefined ? {} : { controlGeneration }),
      updatedAt: event.at,
    });
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("HOST_CLOSED");
  }
}
function actionSteps(proposal: Extract<AgentProposal, { kind: "act" }>): readonly unknown[] {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  return Array.isArray(action.steps) ? action.steps : [];
}

function proposalStage(proposal: Extract<AgentProposal, { kind: "act" }>): { action: string; effect: string } | undefined {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
  const record = first as Record<string, unknown>;
  const name = typeof record.action === "string" ? record.action.trim() : "";
  const effect = typeof record.effect === "string" ? record.effect.trim() : "";
  return name && effect ? { action: name, effect } : undefined;
}

function stepProposal(
  proposal: Extract<AgentProposal, { kind: "act" }>,
  index: number,
  promoteToCommit = false,
): Extract<AgentProposal, { kind: "act" }> {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const steps = actionSteps(proposal);
  const step = steps[index];
  const promoted = promoteToCommit && step && typeof step === "object" && !Array.isArray(step)
    ? { ...step, effect: "commit" as const }
    : step;
  return { ...proposal, action: { ...action, steps: [promoted] } };
}

/**
 * Replace only the current Host-bound step with Review's live classification.
 * The model's remaining batch is intentionally untouched; a protected result
 * still ends that batch and gets a fresh proposal after the boundary.
 */
function withStepEffect(
  proposal: Extract<AgentProposal, { kind: "act" }>,
  effect: "read" | "draft" | "commit",
): Extract<AgentProposal, { kind: "act" }> {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const steps = actionSteps(proposal);
  const first = steps[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return proposal;
  if ((first as Record<string, unknown>).effect === effect) return proposal;
  return { ...proposal, action: { ...action, steps: [{ ...(first as Record<string, unknown>), effect }] } };
}

function withOperationId(
  proposal: Extract<AgentProposal, { kind: "act" }>,
  operationId: string,
): Extract<AgentProposal, { kind: "act" }> {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const steps = actionSteps(proposal);
  const first = steps[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return proposal;
  return { ...proposal, action: { ...action, steps: [{ ...(first as Record<string, unknown>), operationId }] } };
}

function unfinishedProgress(task: TaskView): readonly { readonly label: string; readonly effect?: string }[] {
  const latestGoals = [...(task.facts ?? [])].reverse().find((fact) => fact.key === "agent.goals" && fact.value && typeof fact.value === "object" && !Array.isArray(fact.value) && (fact.value as Record<string, unknown>).revision === task.revision && (fact.value as Record<string, unknown>).controlGeneration === task.controlGeneration);
  const factItems = (latestGoals?.value && typeof latestGoals.value === "object" && !Array.isArray(latestGoals.value) ? (latestGoals.value as Record<string, unknown>).remaining : []) as unknown[];
  const projectedItems = factItems
    .filter((item) => typeof item === "string" && item.trim())
    .map((label) => ({ label: String(label).trim().slice(0, 120) }));
  // A continuation belongs to a previous task. It is context for the Agent,
  // not proof that this task still has work. Only current-revision goals and
  // current execution facts can trigger the one bounded correction.
  return mergeRemainingProgress(projectedItems, unfinishedExecutionFacts(task)).slice(0, 8);
}

function unfinishedExecutionFacts(task: TaskView): readonly { readonly label: string; readonly effect?: string }[] {
  const items: { label: string; effect?: string }[] = [];
  for (const fact of task.facts ?? []) {
    if (fact.key !== "execution" || !fact.value || typeof fact.value !== "object" || Array.isArray(fact.value)) continue;
    const value = fact.value as Record<string, unknown>;
    const revision = value.revision;
    const generation = value.controlGeneration;
    if (typeof revision === "number" && revision !== task.revision) continue;
    if (typeof generation === "number" && generation !== task.controlGeneration) continue;
    const executionStatus = typeof value.executionStatus === "string" ? value.executionStatus.toLowerCase() : "";
    const verificationStatus = typeof value.verificationStatus === "string" ? value.verificationStatus.toLowerCase() : "";
    const effect = typeof value.effect === "string" ? value.effect : undefined;
    // A normal read/draft dispatch that later reports uncertainty is resolved
    // by the next fresh observation; it must not permanently block a truthful
    // finish. Protected commit effects remain pending until reconciliation.
    if (effect !== "commit") continue;
    const dispatchUnknown = ["blocked", "failed", "not_started", "not-dispatched", "not_dispatched", "rejected", "cancelled", "canceled", "unknown", "uncertain", "possibly-dispatched", "possibly_dispatched"].includes(executionStatus);
    const verificationUnknown = ["unconfirmed", "unknown", "uncertain", "pending", "verification_pending"].includes(verificationStatus);
    const commitUnverified = effect === "commit" && executionStatus === "executed" && verificationStatus !== "confirmed" && verificationStatus !== "verified";
    if (!dispatchUnknown && !verificationUnknown && !commitUnverified) continue;
    const reason = typeof value.reason === "string" && value.reason.trim() ? value.reason.trim().slice(0, 120) : undefined;
    const label = reason ?? (dispatchUnknown ? `${effect ?? "GUI"} 动作未完成` : `${effect ?? "GUI"} 结果尚未核验`);
    if (!items.some((item) => item.label === label)) items.push({ label, ...(effect === undefined ? {} : { effect }) });
  }
  return items.slice(0, 8);
}

function declaredProgressGoals(proposal: Extract<AgentProposal, { kind: "act" }>): { readonly goals?: readonly string[]; readonly remaining?: readonly string[] } | undefined {
  const action = proposal.action as { readonly remaining?: unknown };
  const goals = (proposal.action as { readonly goals?: unknown }).goals;
  const normalize = (value: unknown): readonly string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    return value
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => String(item).trim().slice(0, 240))
      .slice(0, 8);
  };
  const normalizedGoals = normalize(goals);
  const normalizedRemaining = normalize(action.remaining);
  if (normalizedGoals === undefined && normalizedRemaining === undefined) return undefined;
  return {
    ...(normalizedGoals === undefined ? {} : { goals: normalizedGoals }),
    ...(normalizedRemaining === undefined ? {} : { remaining: normalizedRemaining }),
  };
}

function remainingFromFinish(result: unknown): readonly { readonly label: string }[] {
  if (!result || typeof result !== "object" || Array.isArray(result)) return [];
  const remaining = (result as Record<string, unknown>).remaining;
  if (!Array.isArray(remaining)) return [];
  return remaining
    .filter((item) => typeof item === "string" && item.trim().length > 0)
    .slice(0, 8)
    .map((label) => ({ label: String(label).trim().slice(0, 120) }));
}

function partialFinishResult(result: unknown, unfinished: readonly { readonly label: string; readonly effect?: string }[]): unknown {
  const record = asRecord(result);
  const originalSummary = typeof record?.summary === "string" && record.summary.trim() ? record.summary.trim().slice(0, 1_000) : "模型结束时仍有步骤未完成";
  const remaining = unfinished.map((item) => item.label).slice(0, 8);
  return {
    ...(record ?? {}),
    status: "partial",
    summary: `${originalSummary} 当前未完成：${remaining.join("；")}。未将其视为已完成。`,
    remaining,
  };
}

function mergeRemainingProgress(
  left: readonly { readonly label: string; readonly effect?: string }[],
  right: readonly { readonly label: string; readonly effect?: string }[],
): readonly { readonly label: string; readonly effect?: string }[] {
  const result: { label: string; effect?: string }[] = [];
  for (const item of [...left, ...right]) {
    if (!result.some((candidate) => candidate.label === item.label)) result.push({ ...item });
  }
  return result.slice(0, 8);
}

function batchSignature(proposal: Extract<AgentProposal, { kind: "act" }>): string {
  return stableDigest({
    taskId: proposal.taskId,
    revision: proposal.revision,
    generation: proposal.generation,
    action: proposal.action,
  });
}

function bindOperationId(
  task: TaskView,
  proposal: Extract<AgentProposal, { kind: "act" }>,
): Extract<AgentProposal, { kind: "act" }> {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  if (!Array.isArray(action.steps) || action.steps.length === 0) return proposal;
  const first = action.steps[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return proposal;
  const step = first as Record<string, unknown>;
  const existing = typeof step.operationId === "string" && step.operationId.trim()
    ? step.operationId.trim()
    : undefined;
  // Explicit non-model operation ids are already owned by an adapter/recovery
  // path and must remain stable. HostAgent-generated ids have the exact
  // `${taskId}:${stepId}[:24-hex-fingerprint]` shape; only those proposal ids
  // are rebound to the current revision/generation.
  if (existing !== undefined && !isHostProposalOperationId(existing, task.taskId, String(step.id ?? "step"))) return proposal;
  const sourceId = existing ?? `${task.taskId}:${String(step.id ?? "step")}`;
  const operationId = `${task.taskId}:${task.revision}:${task.controlGeneration}:${stableDigest({
    sourceId,
    action: step.action,
    effect: step.effect,
    target: step.target,
    arguments: step.arguments,
  }).slice(0, 24)}`;
  return {
    ...proposal,
    action: { ...action, steps: [{ ...step, operationId }] },
  };
}

function isHostProposalOperationId(value: string, taskId: string, stepId: string): boolean {
  const prefix = `${taskId}:${stepId}`;
  if (value === prefix) return true;
  return new RegExp(`^${escapeRegExp(prefix)}:[0-9a-f]{24}$`, "u").test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function proposalOperationId(proposal: Extract<AgentProposal, { kind: "act" }>): string | undefined {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
  const operationId = (first as Record<string, unknown>).operationId;
  return typeof operationId === "string" && operationId.trim() ? operationId.trim() : undefined;
}

function stepIdOf(proposal: Extract<AgentProposal, { kind: "act" }>): string | undefined {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
  const id = (first as Record<string, unknown>).id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function definitelyNotDispatched(result: { readonly status: string; readonly receipt?: unknown }): boolean {
  if (result.status !== "blocked") return false;
  const receipt = asRecord(result.receipt);
  if (receipt === undefined || receipt.dispatched === true) return false;
  const nested = Array.isArray(receipt.receipts) ? receipt.receipts : [];
  const last = asRecord(nested.at(-1));
  if (last?.dispatched === true) return false;
  const status = String(last?.status ?? receipt.status ?? "").trim().toLowerCase();
  if (["possibly-dispatched", "possibly_dispatched", "uncertain", "unknown"].includes(status)) return false;
  return receipt.dispatched === false
    || last?.dispatched === false
    || ["not-dispatched", "not_dispatched", "not-sent", "not_sent", "rejected"].includes(status);
}

function executionDidNotDispatch(result: { readonly status: string; readonly receipt?: unknown }): boolean {
  return result.status === "not_started"
    || definitelyNotDispatched(result);
}

function approvalIdFromPermit(value: unknown): string | undefined {
  const record = asRecord(value);
  const approvalId = record?.approvalId;
  return typeof approvalId === "string" && approvalId.trim() ? approvalId.trim() : undefined;
}

function stale(proposal: AgentProposal, task: TaskView): boolean {
  return proposal.taskId !== task.taskId || proposal.revision !== task.revision || proposal.generation !== task.controlGeneration;
}

function cloudDocumentReadyFinishResult(value: unknown, exportEvidence?: CloudDocumentExportEvidence): Record<string, unknown> {
  const original = asRecord(value) ?? {};
  return {
    ...original,
    ...(original.evidence === undefined && exportEvidence === undefined ? {} : original.evidence === undefined ? { evidence: exportEvidence } : {}),
    status: "success",
    summary: CLOUD_DOCUMENT_READY_TEXT,
    delivery: "cloud-document-ready",
  };
}

function cloudDocumentIncompleteFinishResult(value: unknown): Record<string, unknown> {
  return {
    ...(asRecord(value) ?? {}),
    status: finishStatus(value) === "partial" ? "partial" : "blocked",
    summary: CLOUD_DOCUMENT_UNAVAILABLE_TEXT,
    delivery: "cloud-document-unavailable",
  };
}

function finishStatus(value: unknown): "success" | "partial" | "blocked" | undefined {
  const status = asRecord(value)?.status;
  return status === "success" || status === "partial" || status === "blocked" ? status : undefined;
}

function cloudDocumentFinalizerFaultCode(error: unknown): "FINALIZER_TIMEOUT" | "FINALIZER_ABORTED" | "FINALIZER_FAILED" {
  const message = error instanceof Error ? error.message : String(error);
  if (/(?:timeout|timed out)/iu.test(message)) return "FINALIZER_TIMEOUT";
  if (/(?:abort|cancel)/iu.test(message)) return "FINALIZER_ABORTED";
  return "FINALIZER_FAILED";
}

function withCloudDocumentReady(view: TaskView): TaskView {
  return {
    ...view,
    lastResult: {
      outcome: "succeeded",
      text: CLOUD_DOCUMENT_READY_TEXT,
      checkedAt: Date.now(),
      source: "host-runtime",
      delivery: "cloud-document-ready",
    },
  };
}

function withCloudDocumentUnavailable(view: TaskView, terminalStatus: "completed" | "failed" | "cancelled"): TaskView {
  if (terminalStatus === "cancelled") {
    return {
      ...view,
      lastResult: {
        outcome: "cancelled",
        text: CLOUD_DOCUMENT_CANCELLED_TEXT,
        checkedAt: Date.now(),
        source: "host-runtime",
        delivery: "cloud-document-unavailable",
      },
    };
  }
  return {
    ...view,
    ...(terminalStatus === "completed" ? { status: "failed" } : {}),
    lastResult: {
      outcome: terminalStatus === "failed" ? "failed" : "partial",
      text: CLOUD_DOCUMENT_UNAVAILABLE_TEXT,
      checkedAt: Date.now(),
      source: "host-runtime",
      delivery: "cloud-document-unavailable",
    },
  };
}

function terminalTask(status: string): boolean {
  return ["finished", "completed", "succeeded", "failed", "cancelled", "canceled"].includes(status.toLowerCase());
}

function publicFinishResult(value: unknown): { outcome: "succeeded" | "partial" | "unknown"; text: string; checkedAt: number; sourceUrl?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.summary !== "string" || !record.summary.trim()) return undefined;
  const outcome = record.status === "success" ? "succeeded" : record.status === "partial" ? "partial" : record.status === "blocked" ? "unknown" : undefined;
  const evidence = record.evidence && typeof record.evidence === "object" && !Array.isArray(record.evidence) ? record.evidence as Record<string, unknown> : undefined;
  const sourceUrl = publicSourceOrigin(evidence?.sourceUrl);
  return outcome === undefined ? undefined : { outcome, text: record.summary, checkedAt: Date.now(), ...(sourceUrl === undefined ? {} : { sourceUrl }) };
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

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function modelSoftDeadlineError(elapsedMs: number): Error {
  const error = new Error("模型等待达到展台软上限，已中断本次纯模型请求。") as Error & Record<string, unknown>;
  error.code = "MODEL_SOFT_DEADLINE";
  error.retryable = true;
  error.category = "model_timeout";
  error.telemetry = { phase: "soft_deadline", elapsedMs };
  return error;
}

function failureTelemetry(error: unknown): Record<string, string | number> {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined;
  const telemetry = record?.telemetry && typeof record.telemetry === "object" ? record.telemetry as Record<string, unknown> : undefined;
  const result: Record<string, string | number> = {};
  if (telemetry?.phase === "first_response" || telemetry?.phase === "response_body" || telemetry?.phase === "stream_idle" || telemetry?.phase === "stream_total" || telemetry?.phase === "soft_deadline") result.phase = telemetry.phase;
  if (typeof telemetry?.elapsedMs === "number" && Number.isSafeInteger(telemetry.elapsedMs) && telemetry.elapsedMs >= 0) result.durationMs = telemetry.elapsedMs;
  if (typeof telemetry?.requestBytes === "number" && Number.isSafeInteger(telemetry.requestBytes) && telemetry.requestBytes >= 0) result.requestBytes = telemetry.requestBytes;
  if (typeof telemetry?.responseBytes === "number" && Number.isSafeInteger(telemetry.responseBytes) && telemetry.responseBytes >= 0) result.responseBytes = telemetry.responseBytes;
  if (typeof telemetry?.fallbackCount === "number" && Number.isSafeInteger(telemetry.fallbackCount) && telemetry.fallbackCount >= 0) result.fallbackCount = telemetry.fallbackCount;
  return result;
}

function isRecoverableModelFailure(error: unknown): boolean {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined;
  const telemetry = record?.telemetry && typeof record.telemetry === "object" ? record.telemetry as Record<string, unknown> : undefined;
  if (typeof telemetry?.fallbackCount === "number" && telemetry.fallbackCount > 0) return false;
  if (record?.category === "model_timeout" || record?.category === "model_network") return true;
  if (record?.retryable !== true || typeof record.code !== "string") return false;
  return record.code === "OPENAI_NETWORK_ERROR"
    || record.code === "OPENAI_STREAM_NETWORK_ERROR"
    || record.code === "OPENAI_STREAM_INCOMPLETE"
    || record.code === "OPENAI_STREAM_BODY_MISSING"
    || record.code === "OPENAI_HTTP_429"
    || /^OPENAI_HTTP_5\d\d$/u.test(record.code);
}

function modelRecoveryAllowed(task: TaskView): boolean {
  if (task.pendingApproval !== undefined) return false;
  const status = task.status.trim().toLowerCase();
  return !["waiting_verification", "waiting_user", "waiting_approval", "paused", "cancelled", "canceled", "completed", "succeeded", "failed", "error"].includes(status);
}

function failureCategory(error: unknown): "model_timeout" | "model_network" | undefined {
  const record = error && typeof error === "object" ? error as { readonly category?: unknown; readonly code?: unknown } : undefined;
  if (record?.category === "model_timeout" || record?.category === "model_network") return record.category;
  if (record?.code === "OPENAI_NETWORK_ERROR" || record?.code === "OPENAI_STREAM_NETWORK_ERROR") return "model_network";
  return undefined;
}

function publicFailureReason(error: unknown, fallback: string): string {
  const category = failureCategory(error);
  if (category === "model_timeout") return "这次处理有点久，任务还没完成。";
  if (category === "model_network") return "连接没有恢复，任务已停下；已保留当前进展。";
  return fallback;
}

function firstActionContext(proposal: Extract<AgentProposal, { kind: "act" }>): Record<string, string> | undefined {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
  const record = first as Record<string, unknown>;
  const name = record.action;
  if (typeof name !== "string" || !name.trim()) return undefined;
  const argumentsRecord = asRecord(record.arguments);
  return {
    action: name.trim(),
    ...(typeof argumentsRecord?.backend === "string" && argumentsRecord.backend.trim() ? { backend: argumentsRecord.backend.trim() } : {}),
    ...(typeof argumentsRecord?.app === "string" && argumentsRecord.app.trim() ? { app: argumentsRecord.app.trim() } : {}),
  };
}

function progressForEvent(event: HostEvent): ProgressInput | undefined {
  const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : undefined;
  switch (event.type) {
    case "task.created":
      return { phase: "starting", text: "已收到委托，准备开始。" };
    case "agent.turn.started":
      return data?.turn === 0 ? { phase: "thinking", text: "正在处理当前任务。" } : undefined;
    case "agent.model.waiting":
      return { phase: "thinking", text: data?.reminder === true ? "我还在处理，已完成的步骤会保留。" : "我还在处理，请稍等。", waitingReason: "正在等待模型返回下一步。" };
    case "agent.model.recovery":
      return data?.category === "model_network"
        ? { phase: "thinking", text: "连接有点慢，我会接着做。", waitingReason: "正在恢复模型连接，已完成的步骤会保留。" }
        : { phase: "thinking", text: "处理有点久，我会继续一次。", waitingReason: "已完成的步骤会保留；只恢复模型请求，不会重放已执行或已审批操作。" };
    case "agent.proposal":
      return data?.kind === "observe"
        ? { phase: "observing", text: "正在查看当前页面。" }
        : data?.kind === "act" && data.action === "switch_app"
          ? data.backend === "cua"
            ? { phase: "executing", text: "准备查看电脑桌面。" }
            : data.backend === "edge"
              ? { phase: "executing", text: "准备回到浏览器。" }
              : { phase: "executing", text: "准备切换操作环境。" }
          : undefined;
    case "agent.observation.note": {
      const text = typeof data?.text === "string" ? data.text.trim() : "";
      return text ? { phase: "observing", text, observationNote: true } : undefined;
    }
    case "execution.observed":
      return data?.status === "failed" || data?.status === "blocked" || data?.status === "uncertain"
        ? { phase: "blocked", text: "查看遇到阻碍，等待补充或恢复。", waitingReason: "页面信息暂时不足或读取未完成。" }
        : undefined;
    case "review.finished":
      return data?.kind === "approval"
        ? { phase: "waiting_user", text: "当前操作需要你的确认。", waitingReason: "关键操作必须由你决定是否继续。" }
        : data?.kind === "stop"
          ? data.awaitsUser === true
            ? { phase: "blocked", text: reviewBlockedProgressText(data), waitingReason: "请改口说明新的目标或暂停；不会自动重试。" }
            : { phase: "observing", text: "正在重新查看当前页面。" }
          : undefined;
    case "approval.requested":
      return { phase: "waiting_user", text: "等待你确认当前操作。", waitingReason: "确认单已准备好，未收到决定前不会派发。" };
    case "task.waiting_for_user":
      return { phase: "waiting_user", text: "正在等待你的补充。", waitingReason: "下一步需要你的回答。" };
    case "execution.finished":
      return data?.status === "executed"
        ? undefined
        : { phase: "blocked", text: "操作没有完成，正在保留当前状态。", waitingReason: "执行器尚未确认可以继续。" };
    case "verification.pending":
      return { phase: "waiting_verification", text: "操作已发出，正在核实结果；不会自动重发。", waitingReason: "业务结果尚未得到独立查证。" };
    case "verification.finished":
      return data?.status === "confirmed" && asRecord(data.result)?.businessVerified === true
        ? { phase: "verifying", text: "结果已核实。" }
        : data?.status === "confirmed"
          ? undefined
          : { phase: "waiting_verification", text: "结果还没有核实，任务未完成。", waitingReason: "等待独立核对，不会重复操作。" };
    case "verification.recheck.updated":
      return { phase: "waiting_verification", text: "正在核实上一项操作的结果。", waitingReason: "只读查证仍在进行，不会自动重发。" };
    case "verification.read.blocked":
      return { phase: "waiting_verification", text: "上一项操作还在核实；当前只允许查看，不能修改或再次提交。", waitingReason: "可以继续只读查看，结果仍未核实，不会自动重发。" };
    case "task.finish.rejected":
      return data?.verificationWait === true
        ? { phase: "waiting_verification", text: "结果还没有核实，任务未完成。", waitingReason: "等待独立核对，不会重复操作。" }
        : undefined;
    case "agent.failed":
      return data?.category === "model_timeout"
        ? { phase: "error", text: "这次处理有点久，任务还没完成。", waitingReason: "模型没有返回可用结果；已保留当前进展。" }
        : data?.category === "model_network"
          ? { phase: "error", text: "连接没有恢复，任务已停下。", waitingReason: "已保留当前进展，可以修改要求后继续。" }
        : { phase: "error", text: "这次处理没有完成，任务已停下。", waitingReason: "可以修改要求或查看已保留的进展。" };
    case "agent.budget.exhausted":
      return { phase: "blocked", text: "处理次数已用尽，任务未完成，已保留已有进展。", waitingReason: "没有新的可验证进展，未自动重复尝试。" };
    case "execution.stop.unconfirmed":
      return { phase: "paused", text: "暂停尚未由电脑确认，暂不允许提交。", waitingReason: "执行器未确认已阻止后续输入。" };
    default:
      return undefined;
  }
}

function reviewBlockedProgressText(data: Record<string, unknown> | undefined): string {
  const effect = data?.effect;
  const scopeMaxEffect = data?.scopeMaxEffect;
  if (data?.reasonClass === "out_of_scope" && effect === "commit" && scopeMaxEffect === "draft") return "当前只允许编辑草稿，下一步超出授权，未执行。";
  if (data?.reasonClass === "out_of_scope" && effect === "draft" && scopeMaxEffect === "read") return "当前只允许查看，下一步需要编辑权限，未执行。";
  if (data?.reasonClass === "out_of_scope" && effect === "commit" && scopeMaxEffect === "read") return "当前只允许查看，下一步超出授权，未执行。";
  return "当前动作未执行。";
}

function classifyReviewReason(reason: string | undefined): "out_of_scope" | undefined {
  return reason?.trim() === "The current task scope does not permit this operation effect."
    ? "out_of_scope"
    : undefined;
}

function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function operationIdForExecution(
  proposal: Extract<AgentProposal, { kind: "act" }>,
  execution: unknown,
): string | undefined {
  // The operation bound by Host/Task is the proposal step id.  A concrete
  // desktop driver may return its own receipt id (for example a native
  // request id); that id is evidence only and must not replace the durable
  // business operation or make verification see two different ids.
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  if (first && typeof first === "object" && typeof (first as Record<string, unknown>).operationId === "string") {
    const operationId = (first as Record<string, unknown>).operationId as string;
    if (operationId.trim()) return operationId.trim();
  }
  const executionRecord = execution && typeof execution === "object" ? execution as Record<string, unknown> : {};
  const receipt = executionRecord.receipt;
  if (receipt && typeof receipt === "object") {
    const receiptRecord = receipt as Record<string, unknown>;
    const receipts = receiptRecord.receipts;
    if (Array.isArray(receipts)) {
      for (let index = receipts.length - 1; index >= 0; index -= 1) {
        const operationId = receipts[index] && typeof receipts[index] === "object"
          ? (receipts[index] as Record<string, unknown>).operationId
          : undefined;
        if (typeof operationId === "string" && operationId.trim()) return operationId.trim();
      }
    }
    if (typeof receiptRecord.operationId === "string" && receiptRecord.operationId.trim()) return receiptRecord.operationId.trim();
  }
  return undefined;
}

function proposalHasCommit(proposal: Extract<AgentProposal, { kind: "act" }>): boolean {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  return Array.isArray(action.steps) && action.steps.some((step) => {
    if (!step || typeof step !== "object") return false;
    const effect = (step as Record<string, unknown>).effect;
    return effect === "commit" || effect === "unknown";
  });
}

function isBackendSwitchAction(proposal: Extract<AgentProposal, { kind: "act" }>): boolean {
  const action = proposal.action as { readonly steps?: readonly unknown[] };
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  const name = first && typeof first === "object" && !Array.isArray(first) ? (first as Record<string, unknown>).action : undefined;
  // Desktop drivers expose the native foreground transition as `switch`;
  // the Host backend router uses `switch_app`. Both are hard environment
  // boundaries and invalidate the old proposal tail.
  return name === "switch" || name === "switch_app";
}

function readFact(result: { observation?: unknown; receipt?: unknown; status: string; reason?: string }, taskId?: string): unknown {
  const observation = result.observation;
  if (!observation || typeof observation !== "object") {
    return {
      ...(taskId === undefined ? {} : { taskId }),
      source: "browser-visible-page",
      status: result.status,
      ...(safeReadText(result.reason) === undefined ? {} : { reason: safeReadText(result.reason) }),
    };
  }
  const record = observation as Record<string, unknown>;
  return {
    ...(taskId === undefined ? {} : { taskId }),
    source: "browser-visible-page",
    status: result.status,
    observationId: typeof record.observationId === "string" ? record.observationId : undefined,
    pageId: typeof record.pageId === "string" ? record.pageId : undefined,
    url: safeReadUrl(record.url),
    title: safeReadText(record.title, 300),
    complete: record.complete === true,
    text: safeReadText(record.text, 12_000),
    fields: observationFields(record.elements),
    ...(safeReadText(result.reason) === undefined ? {} : { reason: safeReadText(result.reason) }),
  };
}

function observationFields(value: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields: Record<string, unknown> = {};
  for (const item of value.slice(0, 160)) {
    if (!item || typeof item !== "object") continue;
    const element = item as Record<string, unknown>;
    const index = typeof element.index === "number" ? element.index : undefined;
    const descriptor = [element.type, element.role, element.name, element.fieldName, element.id].filter((part): part is string => typeof part === "string").join(" ");
    const fieldValue = safeReadText(element.value, 2_000);
    if (index === undefined || element.visible !== true || fieldValue === undefined || sensitiveReadDescriptor(descriptor)) continue;
    fields[`control:${index}`] = {
      value: fieldValue,
      ...(typeof element.role === "string" ? { role: element.role } : {}),
      ...(safeReadText(element.name, 300) === undefined ? {} : { name: safeReadText(element.name, 300) }),
    };
  }
  return Object.keys(fields).length ? fields : undefined;
}

function safeReadUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return `${parsed.protocol}${parsed.pathname}`.slice(0, 2_000);
    const pathname = parsed.pathname.split("/").map((part) => sensitiveReadDescriptor(part) ? "[redacted]" : part).join("/") || "/";
    return `${parsed.origin}${pathname}`.slice(0, 2_000);
  } catch {
    return undefined;
  }
}

function safeReadText(value: unknown, limit = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/gu, " ").trim();
  if (!normalized) return undefined;
  const redacted = normalized
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [redacted]")
    .replace(/\b(password|passcode|secret|token|api[_-]?key|authorization|cookie|session(?:id)?|csrf)[\s:=]+[^\s,;]+/giu, "$1=[redacted]")
    .replace(/\b(?:eyJ[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b/gu, "[redacted]");
  return redacted.slice(0, limit);
}

function sensitiveReadDescriptor(value: string): boolean {
  return /^(?:hidden|password|secret|token|cookie|authorization|api[_-]?key|csrf|session(?:id)?|private[_-]?key)$/iu.test(value.trim())
    || /(?:^|[\s_.:-])(?:password|passcode|secret|token|cookie|authorization|api[_-]?key|csrf|session(?:id)?|private[_-]?key)(?:$|[\s_.:-])/iu.test(value);
}

function postActionObservation(result: { receipt?: unknown }): Record<string, unknown> | undefined {
  const receipt = result.receipt;
  if (!receipt || typeof receipt !== "object") return undefined;
  const receipts = (receipt as { receipts?: unknown }).receipts;
  if (!Array.isArray(receipts)) return undefined;
  const last = receipts.at(-1);
  if (!last || typeof last !== "object") return undefined;
  const browser = (last as { browser?: unknown }).browser;
  if (!browser || typeof browser !== "object") return undefined;
  const after = (browser as { after?: unknown }).after;
  return after && typeof after === "object" && Array.isArray((after as { elements?: unknown }).elements) ? after as Record<string, unknown> : undefined;
}
