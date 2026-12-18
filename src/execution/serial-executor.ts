import { randomUUID } from "node:crypto";
import type { BrowserBackend, BrowserEffect, BrowserInspection, BrowserOperationResult, BrowserTarget } from "../browser/types.js";
import { isCommitEffect } from "../browser/types.js";

export interface ExecutionApproval {
  readonly approvalId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly targetFingerprint?: string;
  readonly observationId?: string;
}

export interface ExecutionContext {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly authorized?: boolean;
  readonly sessionId?: string;
}

export type ExecutionAction =
  | { readonly kind: "click"; readonly target: BrowserTarget; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "inputText"; readonly target: BrowserTarget; readonly text: string; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval }
  | { readonly kind: "press"; readonly target: BrowserTarget; readonly key: string; readonly effect: BrowserEffect; readonly operationId: string; readonly operationKey?: string; readonly approval?: ExecutionApproval };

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
  readonly onReceipt?: (receipt: ExecutionReceipt) => Promise<void> | void;
}

export interface PauseReceipt {
  readonly accepted: true;
  readonly controlGeneration: number;
  readonly inFlightOperationId?: string;
  readonly inFlightStatus: "none" | "checking" | "dispatching";
}

export interface ResumeReceipt {
  readonly resumed: boolean;
  readonly controlGeneration: number;
}

type LaneEntry = {
  readonly operationId: string;
  readonly operationKey?: string;
  readonly fingerprint: string;
  readonly promise: Promise<ExecutionReceipt>;
  readonly resolve: (receipt: ExecutionReceipt) => void;
};

type LaneState = {
  tail: Promise<unknown>;
  paused: boolean;
  controlGeneration: number;
  abortController: AbortController;
  current?: { readonly operationId: string; status: "checking" | "dispatching" };
  operations: Map<string, LaneEntry>;
  uncertainKeys: Set<string>;
  consumedApprovals: Set<string>;
};

const lanes = new Map<string, LaneState>();

function laneFor(environmentId: string): LaneState {
  const current = lanes.get(environmentId);
  if (current !== undefined) return current;
  const created: LaneState = {
    tail: Promise.resolve(),
    paused: false,
    controlGeneration: 0,
    abortController: new AbortController(),
    operations: new Map(),
    uncertainKeys: new Set(),
    consumedApprovals: new Set(),
  };
  lanes.set(environmentId, created);
  return created;
}

function actionFingerprint(action: ExecutionAction): string {
  return JSON.stringify({
    kind: action.kind,
    effect: action.effect,
    target: action.target,
    ...(action.kind === "inputText" ? { text: action.text } : {}),
    ...(action.kind === "press" ? { key: action.key } : {}),
    approval: action.approval === undefined ? undefined : { approvalId: action.approval.approvalId, revision: action.approval.revision, controlGeneration: action.approval.controlGeneration },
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

  public constructor(private readonly backend: BrowserBackend, hooks: SerialExecutorHooks = {}) {
    this.environmentId = backend.environmentId;
    this.lane = laneFor(this.environmentId);
    this.hooks = hooks;
  }

  public get controlGeneration(): number { return this.lane.controlGeneration; }
  public get paused(): boolean { return this.lane.paused; }

  /** Align a newly-created lane with durable Task state without reviving old work. */
  public alignControlGeneration(generation: number): boolean {
    if (this.lane.current !== undefined || generation < this.lane.controlGeneration) return false;
    this.lane.controlGeneration = generation;
    return true;
  }

  public pause(_reason = "user pause"): PauseReceipt {
    this.lane.paused = true;
    this.lane.controlGeneration += 1;
    this.lane.abortController.abort(new Error("execution paused"));
    this.lane.abortController = new AbortController();
    return {
      accepted: true,
      controlGeneration: this.lane.controlGeneration,
      ...(this.lane.current === undefined ? {} : { inFlightOperationId: this.lane.current.operationId }),
      inFlightStatus: this.lane.current?.status ?? "none",
    };
  }

  public resume(controlGeneration = this.lane.controlGeneration): ResumeReceipt {
    if (controlGeneration !== this.lane.controlGeneration) return { resumed: false, controlGeneration: this.lane.controlGeneration };
    this.lane.paused = false;
    return { resumed: true, controlGeneration: this.lane.controlGeneration };
  }

  /** Invalidate the current task revision; it does not restore old approvals. */
  public invalidate(revision?: number): PauseReceipt {
    return this.pause(revision === undefined ? "task invalidated" : `task revision ${revision} invalidated`);
  }

  public async dispatch(action: ExecutionAction, context: ExecutionContext): Promise<ExecutionReceipt> {
    const existing = this.lane.operations.get(action.operationId);
    const fingerprint = actionFingerprint(action);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) {
        const receipt = blockedReceipt(this.environmentId, context, action, "operationId already belongs to a different action");
        await this.hooks.onReceipt?.(receipt);
        return receipt;
      }
      return existing.promise;
    }
    if (action.operationKey !== undefined && this.lane.uncertainKeys.has(action.operationKey)) {
      const receipt = blockedReceipt(this.environmentId, context, action, "same business operation has an unverified earlier dispatch", "possibly-dispatched");
      await this.hooks.onReceipt?.(receipt);
      return receipt;
    }
    let resolveEntry!: (receipt: ExecutionReceipt) => void;
    const promise = new Promise<ExecutionReceipt>((resolve) => { resolveEntry = resolve; });
    const entry: LaneEntry = { operationId: action.operationId, operationKey: action.operationKey, fingerprint, promise, resolve: resolveEntry };
    this.lane.operations.set(action.operationId, entry);
    const run = this.lane.tail.catch(() => undefined).then(() => this.runOne(action, context));
    this.lane.tail = run.catch(() => undefined);
    void run.then(async (receipt) => {
      entry.resolve(receipt);
      await this.hooks.onReceipt?.(receipt);
    }, async (error: unknown) => {
      const receipt = blockedReceipt(this.environmentId, context, action, errorText(error));
      entry.resolve(receipt);
      await this.hooks.onReceipt?.(receipt);
    });
    return promise;
  }

  public async dispatchBatch(actions: readonly ExecutionAction[], context: ExecutionContext): Promise<ExecutionBatchReceipt> {
    const receipts: ExecutionReceipt[] = [];
    for (const action of actions) {
      const receipt = await this.dispatch(action, context);
      receipts.push(receipt);
      if (receipt.status !== "performed") return { status: this.lane.paused ? "paused" : "blocked", receipts, stoppedAfter: action.operationId };
      if (this.lane.paused || context.controlGeneration !== this.lane.controlGeneration) return { status: "paused", receipts, stoppedAfter: action.operationId };
    }
    return { status: "completed", receipts };
  }

  /** A possibly-dispatched operation can only be cleared by a separate result check. */
  public resolveUncertain(operationId: string, operationKey?: string): boolean {
    const entry = this.lane.operations.get(operationId);
    if (entry === undefined) return false;
    if (operationKey !== undefined) this.lane.uncertainKeys.delete(operationKey);
    else if (entry.operationKey !== undefined) this.lane.uncertainKeys.delete(entry.operationKey);
    return true;
  }

  public clearLaneForTests(): void {
    if (this.lane.current !== undefined) this.pause("test cleanup");
    lanes.delete(this.environmentId);
  }

  private async runOne(action: ExecutionAction, context: ExecutionContext): Promise<ExecutionReceipt> {
    const signal = this.lane.abortController.signal;
    this.lane.current = { operationId: action.operationId, status: "checking" };
    try {
      const blocked = this.gate(action, context);
      if (blocked !== undefined) return blockedReceipt(this.environmentId, context, action, blocked);
      if (action.approval !== undefined && this.lane.consumedApprovals.has(action.approval.approvalId)) return blockedReceipt(this.environmentId, context, action, "approval has already been consumed");
      const inspection = await this.backend.inspect(action.target, signal);
      const secondGate = this.gate(action, context);
      if (secondGate !== undefined) return blockedReceipt(this.environmentId, context, action, secondGate);
      if (action.approval?.targetFingerprint !== undefined && action.approval.targetFingerprint !== inspection.fingerprint) return blockedReceipt(this.environmentId, context, action, "approval target no longer matches the current page");
      if (action.approval?.observationId !== undefined && !sameObservationGeneration(action.approval.observationId, inspection.observationId)) return blockedReceipt(this.environmentId, context, action, "approval observation is stale");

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
      if (action.approval !== undefined) this.lane.consumedApprovals.add(action.approval.approvalId);
      const thirdGate = this.gate(action, context);
      if (thirdGate !== undefined) return blockedReceipt(this.environmentId, context, action, thirdGate);
      this.lane.current = { operationId: action.operationId, status: "dispatching" };
      let browser: BrowserOperationResult;
      if (action.kind === "click") browser = await this.backend.click(action.target, signal);
      else if (action.kind === "inputText") browser = await this.backend.inputText(action.target, action.text, signal);
      else browser = await this.backend.press(action.target, action.key, signal);
      const status: ExecutionReceiptStatus = browser.status === "performed" ? "performed" : browser.status;
      if (status === "possibly-dispatched" && action.operationKey !== undefined) this.lane.uncertainKeys.add(action.operationKey);
      return { intentId: intent.intentId, environmentId: this.environmentId, taskId: context.taskId, operationId: action.operationId, actionKind: action.kind, status, dispatched: status !== "not-dispatched", browser, inspection, ...(browser.reason === undefined ? {} : { reason: browser.reason }), createdAt: new Date().toISOString() };
    } catch (error) {
      const message = errorText(error);
      if (signal.aborted && this.lane.paused) return blockedReceipt(this.environmentId, context, action, "execution paused before dispatch", "not-dispatched");
      return blockedReceipt(this.environmentId, context, action, message, "not-dispatched");
    } finally {
      this.lane.current = undefined;
    }
  }

  private gate(action: ExecutionAction, context: ExecutionContext): string | undefined {
    if (!action.operationId.trim()) return "operation id is required";
    if (!(action.effect === "read" || action.effect === "draft" || action.effect === "commit" || action.effect === "unknown")) return "action effect is invalid";
    if (this.lane.paused) return "execution lane is paused";
    if (context.authorized === false) return "current task authorization is not active";
    if (context.controlGeneration !== this.lane.controlGeneration) return "execution control generation is stale";
    if (context.revision < 0 || !Number.isInteger(context.revision)) return "task revision is invalid";
    if (isCommitEffect(action.effect)) {
      if (action.approval === undefined) return "protected action has no current approval";
      if (action.approval.revision !== context.revision) return "approval belongs to another task revision";
      if (action.approval.controlGeneration !== this.lane.controlGeneration) return "approval belongs to an old control generation";
    }
    return undefined;
  }
}

function sameObservationGeneration(left: string, right: string): boolean {
  const leftParts = left.split(":");
  const rightParts = right.split(":");
  return leftParts.length >= 2 && rightParts.length >= 2 && leftParts[0] === rightParts[0] && leftParts[1] === rightParts[1];
}

export function resetExecutionLanesForTests(): void {
  lanes.clear();
}

