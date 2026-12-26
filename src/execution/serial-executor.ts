import { randomUUID } from "node:crypto";
import type { BrowserBackend, BrowserClickCount, BrowserEffect, BrowserInspection, BrowserKeyModifier, BrowserMouseButton, BrowserNavigationRequest, BrowserObservation, BrowserOperationResult, BrowserSelectOption, BrowserTarget, BrowserTextMode } from "../browser/types.js";
import { isCommitEffect } from "../browser/types.js";

export interface ExecutionApproval {
  readonly approvalId: string;
  /** When present, the permit may authorize only this business operation. */
  readonly operationId?: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly targetFingerprint?: string;
  readonly observationId?: string;
}

export type ClickButton = BrowserMouseButton;
export type ClickCount = BrowserClickCount;
export type InputTextMode = BrowserTextMode;
export type SelectOption = BrowserSelectOption;

/** The serial lane consumes the single BrowserBackend contract directly. */
export type ExecutionBackend = BrowserBackend;


export interface ExecutionContext {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly authorized?: boolean;
  readonly sessionId?: string;
}

export type ExecutionAction =
  | { readonly kind: "click"; readonly target: BrowserTarget; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly button?: ClickButton; readonly clickCount?: ClickCount; readonly approval?: ExecutionApproval }
  | { readonly kind: "inputText"; readonly target: BrowserTarget; readonly text: string; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly mode?: InputTextMode; readonly approval?: ExecutionApproval }
  | { readonly kind: "press"; readonly target: BrowserTarget; readonly key: string; readonly modifiers?: readonly BrowserKeyModifier[]; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "scroll"; readonly target: BrowserTarget; readonly deltaX: number; readonly deltaY: number; readonly viewport?: boolean; readonly intoView?: boolean; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "hover"; readonly target: BrowserTarget; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "focus"; readonly target: BrowserTarget; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "select"; readonly target: BrowserTarget; readonly option: SelectOption; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "drag"; readonly from: BrowserTarget; readonly to: BrowserTarget; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "navigate"; readonly target: BrowserTarget; readonly request: BrowserNavigationRequest; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval };

export interface ExecutionIntent {
  readonly intentId: string;
  readonly environmentId: string;
  readonly taskId: string;
  readonly sessionId?: string;
  readonly operationId: string;
  readonly operationKey?: string;
  readonly actionKind: ExecutionAction["kind"];
  readonly effect: BrowserEffect;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly approvalId?: string;
  readonly createdAt: string;
}

export type ExecutionReceiptStatus = "performed" | "blocked" | "not-dispatched" | "possibly-dispatched";

export interface ExecutionReceipt {
  readonly intentId?: string;
  readonly environmentId: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly actionKind: ExecutionAction["kind"];
  readonly status: ExecutionReceiptStatus;
  readonly dispatched: boolean;
  readonly reason?: string;
  readonly browser?: BrowserOperationResult;
  readonly inspection?: BrowserInspection;
  readonly createdAt: string;
}

export interface ExecutionBatchReceipt {
  readonly status: "completed" | "paused" | "blocked" | "stopped";
  readonly receipts: readonly ExecutionReceipt[];
  readonly stoppedAfter?: string;
}

export interface SerialExecutorHooks {
  readonly onIntent?: (intent: ExecutionIntent) => Promise<void> | void;
  readonly onReceipt?: (receipt: ExecutionReceipt) => Promise<{ readonly accepted?: boolean } | void> | { readonly accepted?: boolean } | void;
  /** Called after fresh backend inspection and before persistent intent registration. */
  readonly onFinalGate?: (input: {
    readonly action: ExecutionAction;
    readonly context: ExecutionContext;
    readonly inspection: BrowserInspection;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly allowed: boolean; readonly reason?: string }> | { readonly allowed: boolean; readonly reason?: string };
}

export interface PauseReceipt {
  readonly accepted: boolean;
  readonly controlGeneration: number;
  readonly inFlightOperationId?: string;
  readonly inFlightEffect?: BrowserEffect;
  readonly inFlightStatus: "none" | "checking" | "dispatching";
  /** New input is closed even when a driver action may already be in flight. */
  readonly newInputBlocked?: boolean;
}

export interface ResumeReceipt {
  readonly resumed: boolean;
  readonly controlGeneration: number;
}

type LaneEntry = {
  readonly operationId: string;
  readonly operationKey?: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly fingerprint: string;
  readonly promise: Promise<ExecutionReceipt>;
  readonly resolve: (receipt: ExecutionReceipt) => void;
};

type LaneState = {
  tail: Promise<unknown>;
  closed: boolean;
  readonly tasks: Map<string, TaskLane>;
  operations: Map<string, LaneEntry>;
  uncertainKeys: Set<string>;
  consumedApprovals: Set<string>;
};

type TaskLane = {
  paused: boolean;
  controlGeneration: number;
  abortController: AbortController;
  current?: { readonly operationId: string; readonly effect: BrowserEffect; status: "checking" | "dispatching" };
};

const lanes = new Map<string, LaneState>();

function laneFor(environmentId: string): LaneState {
  const current = lanes.get(environmentId);
  if (current !== undefined) return current;
  const created: LaneState = {
    tail: Promise.resolve(),
    closed: false,
    tasks: new Map(),
    operations: new Map(),
    uncertainKeys: new Set(),
    consumedApprovals: new Set(),
  };
  lanes.set(environmentId, created);
  return created;
}

const LEGACY_TASK_ID = "__serial-executor-legacy__";

function taskLaneFor(lane: LaneState, taskId: string, initialGeneration?: number): TaskLane {
  const current = lane.tasks.get(taskId);
  if (current !== undefined) return current;
  const created: TaskLane = {
    paused: false,
    controlGeneration: initialGeneration ?? 0,
    abortController: new AbortController(),
  };
  lane.tasks.set(taskId, created);
  return created;
}

function scopedKey(taskId: string, value: string): string {
  return `${taskId}\u0000${value}`;
}

function actionFingerprint(action: ExecutionAction): string {
  return JSON.stringify({
    kind: action.kind,
    effect: action.effect,
    ...(action.kind === "drag" ? { from: action.from, to: action.to } : { target: action.target }),
    ...(action.kind === "navigate" ? { request: action.request } : {}),
    ...(action.kind === "inputText" ? { text: action.text } : {}),
    ...(action.kind === "press" ? { key: action.key } : {}),
    ...(action.kind === "click" ? { button: action.button, clickCount: action.clickCount } : {}),
    ...(action.kind === "inputText" ? { mode: action.mode } : {}),
    ...(action.kind === "press" ? { modifiers: action.modifiers } : {}),
    ...(action.kind === "scroll" ? { deltaX: action.deltaX, deltaY: action.deltaY, viewport: action.viewport, intoView: action.intoView } : {}),
    ...(action.kind === "select" ? { option: action.option } : {}),
    approval: action.approval === undefined ? undefined : { approvalId: action.approval.approvalId, operationId: action.approval.operationId, revision: action.approval.revision, controlGeneration: action.approval.controlGeneration },
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function blockedReceipt(environmentId: string, context: ExecutionContext, action: ExecutionAction, reason: string, status: ExecutionReceiptStatus = "blocked"): ExecutionReceipt {
  return { environmentId, taskId: context.taskId, operationId: action.operationId, actionKind: action.kind, status, dispatched: status === "possibly-dispatched", reason, createdAt: new Date().toISOString() };
}

/**
 * One physical input lane per isolated browser environment. Review and Task may
 * run in parallel, but all browser input must pass through this object.
 */
export class SerialExecutor {
  public readonly environmentId: string;
  private readonly lane: LaneState;
  private readonly hooks: SerialExecutorHooks;

  public constructor(private readonly backend: ExecutionBackend, hooks: SerialExecutorHooks = {}) {
    this.environmentId = backend.environmentId;
    this.lane = laneFor(this.environmentId);
    this.hooks = hooks;
  }

  public get controlGeneration(): number { return taskLaneFor(this.lane, LEGACY_TASK_ID).controlGeneration; }
  public get paused(): boolean { return taskLaneFor(this.lane, LEGACY_TASK_ID).paused; }
  public taskControlGeneration(taskId: string): number { return taskLaneFor(this.lane, taskId).controlGeneration; }
  public taskPaused(taskId: string): boolean { return taskLaneFor(this.lane, taskId).paused; }

  /** Align a newly-created lane with durable Task state without reviving old work. */
  public alignControlGeneration(generation: number): boolean {
    return this.alignTaskControlGeneration(LEGACY_TASK_ID, generation);
  }

  public alignTaskControlGeneration(taskId: string, generation: number): boolean {
    const task = taskLaneFor(this.lane, taskId, generation);
    if (task.current !== undefined || generation < task.controlGeneration) return false;
    task.controlGeneration = generation;
    return true;
  }

  public pause(reason = "user pause"): PauseReceipt {
    return this.pauseTask(LEGACY_TASK_ID, taskLaneFor(this.lane, LEGACY_TASK_ID).controlGeneration, reason);
  }

  public pauseTask(taskId: string, expectedGeneration?: number, _reason = "user pause"): PauseReceipt {
    const task = taskLaneFor(this.lane, taskId, expectedGeneration);
    if (expectedGeneration !== undefined && expectedGeneration !== task.controlGeneration) {
      return {
        accepted: false,
        controlGeneration: task.controlGeneration,
        ...(task.current === undefined ? {} : { inFlightOperationId: task.current.operationId, inFlightEffect: task.current.effect }),
        inFlightStatus: task.current?.status ?? "none",
        newInputBlocked: false,
      };
    }
    // A retry of the same user stop must settle the already-paused lane, not
    // mint another local generation. The first pause has already aborted the
    // old signal and closed new input; repeated calls only re-check whether an
    // operation that may have crossed the driver boundary is still in flight.
    if (task.paused) {
      return {
        accepted: true,
        controlGeneration: task.controlGeneration,
        ...(task.current === undefined ? {} : { inFlightOperationId: task.current.operationId, inFlightEffect: task.current.effect }),
        inFlightStatus: task.current?.status ?? "none",
        newInputBlocked: true,
      };
    }
    task.paused = true;
    task.controlGeneration += 1;
    task.abortController.abort(new Error("execution paused"));
    task.abortController = new AbortController();
    return {
      accepted: true,
      controlGeneration: task.controlGeneration,
      ...(task.current === undefined ? {} : { inFlightOperationId: task.current.operationId, inFlightEffect: task.current.effect }),
      inFlightStatus: task.current?.status ?? "none",
      newInputBlocked: true,
    };
  }

  public resume(controlGeneration = taskLaneFor(this.lane, LEGACY_TASK_ID).controlGeneration): ResumeReceipt {
    return this.resumeTask(LEGACY_TASK_ID, controlGeneration);
  }

  public resumeTask(taskId: string, controlGeneration: number): ResumeReceipt {
    const task = taskLaneFor(this.lane, taskId, controlGeneration);
    if (controlGeneration !== task.controlGeneration) return { resumed: false, controlGeneration: task.controlGeneration };
    task.paused = false;
    return { resumed: true, controlGeneration: task.controlGeneration };
  }

  /** Invalidate the current task revision; it does not restore old approvals. */
  public invalidate(revision?: number): PauseReceipt {
    return this.pause(revision === undefined ? "task invalidated" : `task revision ${revision} invalidated`);
  }

  public async dispatch(action: ExecutionAction, context: ExecutionContext): Promise<ExecutionReceipt> {
    if (this.lane.closed) return blockedReceipt(this.environmentId, context, action, "execution environment lease is closed");
    const task = taskLaneFor(this.lane, context.taskId, context.controlGeneration);
    const operationKey = scopedKey(context.taskId, action.operationId);
    const existing = this.lane.operations.get(operationKey);
    const fingerprint = actionFingerprint(action);
    if (existing !== undefined) {
      if (existing.revision !== context.revision || existing.controlGeneration !== context.controlGeneration) {
        const receipt = blockedReceipt(this.environmentId, context, action, "operation belongs to an older task revision or control generation");
        try { await this.hooks.onReceipt?.(receipt); } catch { /* preserve the stale-operation fact */ }
        return receipt;
      }
      if (existing.fingerprint !== fingerprint) {
        const receipt = blockedReceipt(this.environmentId, context, action, "operationId already belongs to a different action");
        try { await this.hooks.onReceipt?.(receipt); } catch { /* preserve the rejection fact */ }
        return receipt;
      }
      return existing.promise;
    }
    if (action.operationKey !== undefined && this.lane.uncertainKeys.has(scopedKey(context.taskId, action.operationKey))) {
      const receipt = blockedReceipt(this.environmentId, context, action, "same business operation has an unverified earlier dispatch", "possibly-dispatched");
      try { await this.hooks.onReceipt?.(receipt); } catch { /* preserve the uncertainty fact */ }
      return receipt;
    }
    let resolveEntry!: (receipt: ExecutionReceipt) => void;
    const promise = new Promise<ExecutionReceipt>((resolve) => { resolveEntry = resolve; });
    const entry: LaneEntry = {
      operationId: action.operationId,
      operationKey: action.operationKey,
      revision: context.revision,
      controlGeneration: context.controlGeneration,
      fingerprint,
      promise,
      resolve: resolveEntry,
    };
    this.lane.operations.set(operationKey, entry);
    const run = this.lane.tail.catch(() => undefined).then(() => this.runOne(action, context, task));
    this.lane.tail = run.catch(() => undefined);
    void run.then(async (receipt) => {
      let finalReceipt = receipt;
      try {
        const recorded = await this.hooks.onReceipt?.(receipt);
        if (typeof recorded === "object" && recorded !== null && recorded.accepted === false) finalReceipt = { ...receipt, status: "possibly-dispatched", dispatched: true, reason: "driver result could not be durably recorded" };
      } catch {
        finalReceipt = { ...receipt, status: "possibly-dispatched", dispatched: true, reason: "driver result could not be durably recorded" };
      }
      entry.resolve(finalReceipt);
    }, async (error: unknown) => {
      const receipt = blockedReceipt(this.environmentId, context, action, errorText(error));
      try { await this.hooks.onReceipt?.(receipt); } catch { /* preserve the local failure result */ }
      entry.resolve(receipt);
    });
    return promise;
  }

  public async dispatchBatch(actions: readonly ExecutionAction[], context: ExecutionContext): Promise<ExecutionBatchReceipt> {
    const task = taskLaneFor(this.lane, context.taskId, context.controlGeneration);
    const receipts: ExecutionReceipt[] = [];
    for (const action of actions) {
      const receipt = await this.dispatch(action, context);
      receipts.push(receipt);
      if (receipt.status !== "performed") return { status: task.paused ? "paused" : "blocked", receipts, stoppedAfter: action.operationId };
      if (task.paused || context.controlGeneration !== task.controlGeneration) return { status: "paused", receipts, stoppedAfter: action.operationId };
      const beforeGeneration = receipt.inspection?.pageGeneration;
      const afterObservation = receipt.browser?.after;
      if (beforeGeneration !== undefined && afterObservation !== undefined) {
        const afterGeneration = observationGeneration(afterObservation.observationId);
        if (afterGeneration !== undefined && afterGeneration !== beforeGeneration) {
          if (actions.at(-1) !== action) return { status: "stopped", receipts, stoppedAfter: action.operationId };
          continue;
        }
        if (afterObservation.domMutationVersion !== undefined && receipt.inspection!.domMutationVersion !== undefined && afterObservation.domMutationVersion > receipt.inspection!.domMutationVersion && !inputMutationOnly(action, receipt)) {
          if (actions.at(-1) !== action) return { status: "stopped", receipts, stoppedAfter: action.operationId };
        }
      }
    }
    return { status: "completed", receipts };
  }

  /** A possibly-dispatched operation can only be cleared by a separate result check. */
  public resolveUncertain(operationId: string, operationKey?: string, taskId?: string): boolean {
    const resolvedTaskId = taskId ?? [...this.lane.operations.keys()].find((key) => key.endsWith(`\u0000${operationId}`))?.split("\u0000", 1)[0];
    if (resolvedTaskId === undefined) return false;
    const entry = this.lane.operations.get(scopedKey(resolvedTaskId, operationId));
    if (entry === undefined) return false;
    if (operationKey !== undefined) this.lane.uncertainKeys.delete(scopedKey(resolvedTaskId, operationKey));
    else if (entry.operationKey !== undefined) this.lane.uncertainKeys.delete(scopedKey(resolvedTaskId, entry.operationKey));
    return true;
  }

  public clearLaneForTests(): void {
    for (const [taskId, task] of this.lane.tasks) if (task.current !== undefined) this.pauseTask(taskId, task.controlGeneration, "test cleanup");
    lanes.delete(this.environmentId);
  }

  public shutdown(): void {
    if (this.lane.closed) return;
    for (const [taskId, task] of this.lane.tasks) if (!task.paused) this.pauseTask(taskId, task.controlGeneration, "execution shutdown");
    this.lane.closed = true;
  }

  private async runOne(action: ExecutionAction, context: ExecutionContext, task: TaskLane): Promise<ExecutionReceipt> {
    const signal = task.abortController.signal;
    task.current = { operationId: action.operationId, effect: action.effect, status: "checking" };
    let intentRegistered = false;
    let driverCallStarted = false;
    let navigationBefore: BrowserObservation | undefined;
    let finalInspectionForReceipt: BrowserInspection | undefined;
    try {
      const blocked = this.gate(action, context, task);
      if (blocked !== undefined) return blockedReceipt(this.environmentId, context, action, blocked);
      if (action.approval !== undefined && this.lane.consumedApprovals.has(scopedKey(context.taskId, action.approval.approvalId))) return blockedReceipt(this.environmentId, context, action, "approval has already been consumed");
      const inspectedTarget = action.kind === "drag" ? action.from : action.target;
      const inspection = action.kind === "navigate"
        ? (() => undefined)()
        : needsInspection(action) ? await this.inspectForAction(action, inspectedTarget, signal) : undefined;
      if (action.kind === "navigate") {
        navigationBefore = await this.backend.observe(signal);
        assertNavigationTarget(action.target, navigationBefore);
      }
      if (action.kind === "drag") await this.backend.inspect(action.to, signal);
      const finalInspection = action.kind === "navigate" ? navigationInspection(navigationBefore!) : inspection;
      finalInspectionForReceipt = finalInspection;
      if (finalInspection !== undefined) {
        const secondGate = this.gate(action, context, task);
        if (secondGate !== undefined) return blockedReceipt(this.environmentId, context, action, secondGate);
        if (action.approval?.targetFingerprint !== undefined && action.approval.targetFingerprint !== finalInspection.fingerprint) return blockedReceipt(this.environmentId, context, action, "approval target no longer matches the current page");
        if (action.approval?.observationId !== undefined && !sameObservationGeneration(action.approval.observationId, finalInspection.observationId)) return blockedReceipt(this.environmentId, context, action, "approval observation is stale");
        const finalGate = await this.hooks.onFinalGate?.({ action, context, inspection: finalInspection, signal });
        if (finalGate !== undefined && !finalGate.allowed) return blockedReceipt(this.environmentId, context, action, finalGate.reason ?? "final dispatch gate rejected the action");
      } else {
        const secondGate = this.gate(action, context, task);
        if (secondGate !== undefined) return blockedReceipt(this.environmentId, context, action, secondGate);
      }

      const intent: ExecutionIntent = {
        intentId: randomUUID(),
        environmentId: this.environmentId,
        taskId: context.taskId,
        ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        operationId: action.operationId,
        ...(action.operationKey === undefined ? {} : { operationKey: action.operationKey }),
        actionKind: action.kind,
        effect: action.effect,
        revision: context.revision,
        controlGeneration: context.controlGeneration,
        ...(action.approval === undefined ? {} : { approvalId: action.approval.approvalId }),
        createdAt: new Date().toISOString(),
      };
      await this.hooks.onIntent?.(intent);
      intentRegistered = isCommitEffect(action.effect) && this.hooks.onIntent !== undefined;
      if (action.approval !== undefined) this.lane.consumedApprovals.add(scopedKey(context.taskId, action.approval.approvalId));
      const thirdGate = this.gate(action, context, task);
      if (thirdGate !== undefined) return blockedReceipt(this.environmentId, context, action, thirdGate);
      task.current = { operationId: action.operationId, effect: action.effect, status: "dispatching" };
      let browser: BrowserOperationResult;
      if (action.kind === "click") {
        const hasVariant = action.button !== undefined || action.clickCount !== undefined;
        if (hasVariant && this.backend.clickWithOptions === undefined) return blockedReceipt(this.environmentId, context, action, "click variant requires backend clickWithOptions support");
        driverCallStarted = true;
        browser = hasVariant
          ? await this.backend.clickWithOptions!(action.target, { ...(action.button === undefined ? {} : { button: action.button }), ...(action.clickCount === undefined ? {} : { clickCount: action.clickCount }) }, signal)
          : await this.backend.click(action.target, signal);
      } else if (action.kind === "inputText") {
        if (action.mode !== undefined && this.backend.inputTextWithOptions === undefined) return blockedReceipt(this.environmentId, context, action, "text mode requires backend inputTextWithOptions support");
        driverCallStarted = true;
        browser = action.mode === undefined
          ? await this.backend.inputText(action.target, action.text, signal)
          : await this.backend.inputTextWithOptions!(action.target, action.text, { mode: action.mode }, signal);
      } else if (action.kind === "press") {
        if (action.modifiers !== undefined && action.modifiers.length > 0 && this.backend.pressWithOptions === undefined) return blockedReceipt(this.environmentId, context, action, "press modifiers require backend pressWithOptions support");
        driverCallStarted = true;
        browser = action.modifiers !== undefined && action.modifiers.length > 0
          ? await this.backend.pressWithOptions!(action.target, action.key, { modifiers: action.modifiers }, signal)
          : await this.backend.press(action.target, action.key, signal);
      } else if (action.kind === "scroll") {
        if (this.backend.scroll === undefined) return blockedReceipt(this.environmentId, context, action, "scroll requires backend scroll support");
        let scrolledIntoView: BrowserOperationResult | undefined;
        if (action.intoView === true) {
          if (this.backend.scrollIntoView === undefined) return blockedReceipt(this.environmentId, context, action, "scroll intoView requires backend scrollIntoView support");
          driverCallStarted = true;
          scrolledIntoView = await this.backend.scrollIntoView(action.target, signal);
          if (scrolledIntoView.status !== "performed") {
            if (scrolledIntoView.status === "possibly-dispatched" && action.operationKey !== undefined) this.lane.uncertainKeys.add(scopedKey(context.taskId, action.operationKey));
            return blockedReceipt(this.environmentId, context, action, scrolledIntoView.reason ?? "scroll target could not be brought into view", scrolledIntoView.status === "possibly-dispatched" ? "possibly-dispatched" : "blocked");
          }
        }
        if (action.deltaX === 0 && action.deltaY === 0 && scrolledIntoView !== undefined) {
          browser = scrolledIntoView;
        } else {
          driverCallStarted = true;
          browser = await this.backend.scroll(action.target, action.deltaX, action.deltaY, action.viewport === true, signal);
        }
      } else if (action.kind === "hover") {
        if (this.backend.hover === undefined) return blockedReceipt(this.environmentId, context, action, "hover requires backend hover support");
        driverCallStarted = true;
        browser = await this.backend.hover(action.target, signal);
      } else if (action.kind === "focus") {
        if (this.backend.focus === undefined) return blockedReceipt(this.environmentId, context, action, "focus requires backend focus support");
        driverCallStarted = true;
        browser = await this.backend.focus(action.target, signal);
      } else if (action.kind === "select") {
        if (this.backend.selectOption === undefined) return blockedReceipt(this.environmentId, context, action, "select requires backend selectOption support");
        driverCallStarted = true;
        browser = await this.backend.selectOption(action.target, action.option, signal);
      } else if (action.kind === "drag") {
        if (this.backend.drag === undefined) return blockedReceipt(this.environmentId, context, action, "drag requires backend drag support");
        driverCallStarted = true;
        browser = await this.backend.drag(action.from, action.to, signal);
      } else {
        if (this.backend.navigate === undefined) return blockedReceipt(this.environmentId, context, action, "navigate requires backend navigate support");
        driverCallStarted = true;
        // The action target was validated against the same live observation
        // immediately before dispatch. Carry it into the browser request so
        // public-web navigation can bind its provenance without asking the
        // model to duplicate a page reference in two places.
        const request = action.request.target === undefined ? { ...action.request, target: action.target } : action.request;
        const after = await this.backend.navigate(request, signal);
        const before = navigationBefore ?? after;
        browser = { status: "performed", pageId: after.pageId, observationId: before.observationId, pageGeneration: observationGeneration(before.observationId) ?? 0, before, after };
      }
      const status: ExecutionReceiptStatus = browser.status === "performed" ? "performed" : browser.status;
      if (status === "possibly-dispatched" && action.operationKey !== undefined) this.lane.uncertainKeys.add(scopedKey(context.taskId, action.operationKey));
      return { intentId: intent.intentId, environmentId: this.environmentId, taskId: context.taskId, operationId: action.operationId, actionKind: action.kind, status, dispatched: status !== "not-dispatched", browser, ...(finalInspectionForReceipt === undefined ? {} : { inspection: finalInspectionForReceipt }), ...(browser.reason === undefined ? {} : { reason: browser.reason }), createdAt: new Date().toISOString() };
    } catch (error) {
      const message = errorText(error);
      if (signal.aborted && task.paused && (task.current?.status === "dispatching" || intentRegistered || driverCallStarted)) return blockedReceipt(this.environmentId, context, action, "pause arrived after the intent boundary; result requires verification", "possibly-dispatched");
      if (signal.aborted && task.paused) return blockedReceipt(this.environmentId, context, action, "execution paused before dispatch", "not-dispatched");
      if (driverCallStarted) {
        if (action.operationKey !== undefined) this.lane.uncertainKeys.add(scopedKey(context.taskId, action.operationKey));
        return blockedReceipt(this.environmentId, context, action, `browser backend failed after the action boundary: ${message}`, "possibly-dispatched");
      }
      return blockedReceipt(this.environmentId, context, action, message, "not-dispatched");
    } finally {
      task.current = undefined;
    }
  }

  private gate(action: ExecutionAction, context: ExecutionContext, task: TaskLane): string | undefined {
    if (!action.operationId.trim()) return "operation id is required";
    if (!(action.effect === "read" || action.effect === "draft" || action.effect === "commit" || action.effect === "unknown")) return "action effect is invalid";
    if (this.lane.closed) return "execution environment lease is closed";
    if (task.paused) return "execution task lease is paused";
    if (context.authorized === false) return "current task authorization is not active";
    if (context.controlGeneration !== task.controlGeneration) return "execution control generation is stale";
    if (context.revision < 0 || !Number.isInteger(context.revision)) return "task revision is invalid";
    if (isCommitEffect(action.effect)) {
      if (action.approval === undefined) return "protected action has no current approval";
      if (action.approval.operationId !== undefined && action.approval.operationId !== action.operationId) return "approval belongs to another business operation";
      if (action.approval.revision !== context.revision) return "approval belongs to another task revision";
      if (action.approval.controlGeneration !== task.controlGeneration) return "approval belongs to an old control generation";
    }
    return undefined;
  }

  private async inspectForAction(action: ExecutionAction, target: BrowserTarget, signal: AbortSignal): Promise<BrowserInspection> {
    try {
      return await this.backend.inspect(target, signal);
    } catch (error) {
      // A scroll-into-view proposal may intentionally name one off-screen
      // control from the current observation. Some backends reject ordinary
      // inspection until that control is visible; use only the observation-
      // bound control locator as a read-only pre-dispatch proof in that case.
      if (action.kind !== "scroll" || action.intoView !== true || target.locator.kind !== "control") throw error;
      const fallback = await this.inspectUniqueControlReference(target, signal);
      if (fallback === undefined) throw error;
      return fallback;
    }
  }

  private async inspectUniqueControlReference(target: BrowserTarget, signal: AbortSignal): Promise<BrowserInspection | undefined> {
    if (target.locator.kind !== "control") return undefined;
    const observation = await this.backend.observe(signal);
    if (target.expectedPageId !== undefined && target.expectedPageId !== observation.pageId) return undefined;
    if (target.expectedObservationId !== undefined && !sameObservationGeneration(target.expectedObservationId, observation.observationId)) return undefined;
    if (target.expectedDomMutationVersion !== undefined && target.expectedDomMutationVersion !== observation.domMutationVersion) return undefined;
    if (target.expectedFocused === true || target.expectedValue !== undefined && target.expectedValue !== observation.elements[target.locator.index]?.value) return undefined;
    if (!sameObservationGeneration(target.locator.observationId, observation.observationId)) return undefined;
    const element = observation.elements[target.locator.index];
    if (element === undefined || element.fingerprint !== target.locator.fingerprint || target.fingerprint !== undefined && target.fingerprint !== element.fingerprint || !element.visible) return undefined;
    return {
      observationId: observation.observationId,
      pageId: observation.pageId,
      pageGeneration: observationGeneration(observation.observationId) ?? 0,
      domMutationVersion: observation.domMutationVersion,
      url: observation.url,
      fingerprint: element.fingerprint,
      element,
      focused: false,
      targetIsTopmost: !element.obstructed,
      pageComplete: observation.complete,
    };
  }
}

function inputMutationOnly(action: ExecutionAction, receipt: ExecutionReceipt): boolean {
  if (action.kind !== "inputText") return false;
  const before = receipt.browser?.before;
  const after = receipt.browser?.after;
  const targetFingerprint = receipt.inspection?.fingerprint;
  if (before === undefined || after === undefined || targetFingerprint === undefined) return false;
  if (before.elements.length !== after.elements.length || before.forms.length !== after.forms.length) return false;
  for (const afterElement of after.elements) {
    const beforeElement = before.elements.find((candidate) => candidate.index === afterElement.index);
    if (beforeElement === undefined || beforeElement.fingerprint !== afterElement.fingerprint) return false;
    if (afterElement.fingerprint === targetFingerprint) continue;
    if (beforeElement.value !== afterElement.value || beforeElement.checked !== afterElement.checked || beforeElement.selected !== afterElement.selected || beforeElement.visible !== afterElement.visible || beforeElement.obstructed !== afterElement.obstructed || JSON.stringify(beforeElement.rect) !== JSON.stringify(afterElement.rect)) return false;
  }
  return true;
}

function needsInspection(action: ExecutionAction): boolean {
  return !(action.kind === "scroll" && action.viewport === true) && action.kind !== "navigate";
}

function assertNavigationTarget(target: BrowserTarget, observation: BrowserObservation): void {
  if (target.locator.kind !== "page") throw new Error("NAVIGATION_TARGET_INVALID");
  if (target.expectedPageId !== undefined && target.expectedPageId !== observation.pageId) throw new Error("TARGET_STALE");
  if (target.expectedObservationId !== undefined && !sameObservationGeneration(target.expectedObservationId, observation.observationId)) throw new Error("TARGET_STALE");
  if (target.expectedDomMutationVersion !== undefined && target.expectedDomMutationVersion !== observation.domMutationVersion) throw new Error("TARGET_STALE");
}

function navigationInspection(observation: BrowserObservation): BrowserInspection {
  const element = observation.elements[0] ?? {
    index: -1,
    tag: "document",
    disabled: false,
    editable: false,
    rect: { x: 0, y: 0, width: observation.viewport.width, height: observation.viewport.height },
    visible: true,
    obstructed: false,
    fingerprint: observation.fingerprint,
  };
  return {
    observationId: observation.observationId,
    pageId: observation.pageId,
    pageGeneration: observationGeneration(observation.observationId) ?? 0,
    domMutationVersion: observation.domMutationVersion,
    url: observation.url,
    fingerprint: observation.fingerprint,
    element,
    focused: false,
    targetIsTopmost: true,
    pageComplete: observation.complete,
  };
}

function observationGeneration(observationId: string): number | undefined {
  const parts = observationId.split(":");
  if (parts.length < 2) return undefined;
  const generation = Number(parts[1]);
  return Number.isInteger(generation) ? generation : undefined;
}

function sameObservationGeneration(left: string, right: string): boolean {
  const leftParts = left.split(":");
  const rightParts = right.split(":");
  return leftParts.length >= 2 && rightParts.length >= 2 && leftParts[0] === rightParts[0] && leftParts[1] === rightParts[1];
}

export function resetExecutionLanesForTests(): void {
  lanes.clear();
}

