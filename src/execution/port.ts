import { createBrowserSession, type BrowserBackendKind, type BrowserSessionStartOptions } from "../browser/session-factory.js";
import type { BrowserSession, BrowserWindowHandoffResult } from "../browser/session.js";
import { browserActionSignalKind, decodeBrowserControlReference, isCommitEffect, type BrowserEffect, type BrowserInspection, type BrowserKeyModifier, type BrowserLocator, type BrowserNavigationMode, type BrowserObserveOptions, type BrowserTarget } from "../browser/types.js";
import { SerialExecutor, type ClickButton, type ClickCount, type ExecutionAction, type ExecutionApproval, type ExecutionIntent, type ExecutionReceipt, type InputTextMode, type SelectOption } from "./serial-executor.js";

export interface ExecutionTaskView {
  readonly taskId: string;
  readonly status: string;
  readonly revision: number;
  readonly controlGeneration: number;
  readonly userRequest?: string;
}

export interface ExecutionStep {
  readonly id: string;
  readonly operationId?: string;
  readonly action: string;
  readonly arguments: Record<string, unknown>;
  readonly effect: BrowserEffect;
  readonly target: ExecutionTarget;
}

export interface ExecutionTarget {
  readonly reference?: string;
  readonly coordinates?: readonly number[];
  readonly from?: ExecutionTarget;
  readonly to?: ExecutionTarget;
}

export interface ExecutionProposal {
  readonly kind: "act";
  readonly taskId: string;
  readonly revision: number;
  readonly generation: number;
  readonly action: unknown;
}

export interface BrowserExecutionContext {
  readonly task: ExecutionTaskView;
  readonly proposal: ExecutionProposal;
  readonly permit?: unknown;
  readonly signal: AbortSignal;
}

export interface ExecutionResult {
  readonly status: "not_started" | "executed" | "uncertain" | "failed" | "blocked";
  readonly observation?: unknown;
  readonly receipt?: unknown;
  readonly reason?: string;
}

/** Read-only request accepted by the browser loop before an act proposal exists. */
export interface BrowserReadRequest {
  readonly query?: string;
  readonly scope?: "focused" | "page";
  readonly offset?: number;
  readonly maxElements?: number;
  readonly includeScreenshot?: boolean;
}

export interface ExecutionPort {
  readonly needsReconnect?: boolean;
  observe?(input: { readonly task: ExecutionTaskView; readonly proposal: { readonly kind: "observe"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly request?: unknown }; readonly signal: AbortSignal }): Promise<ExecutionResult>;
  prepareRead?(input: { readonly taskId: string; readonly revision: number; readonly controlGeneration: number; readonly request?: BrowserReadRequest; readonly signal: AbortSignal }): Promise<ExecutionResult>;
  execute(context: BrowserExecutionContext): Promise<ExecutionResult>;
  stop(taskId: string, generation: number): Promise<{ readonly confirmed: boolean; readonly reason?: string }>;
  resume?(generation: number): void;
  health(): Promise<Record<string, unknown>>;
  /** Optional managed-visible-Edge handoff; remote/headless sessions omit it. */
  prepareForDesktopSwitch?(signal?: AbortSignal): Promise<BrowserWindowHandoffResult>;
  restoreAfterDesktopSwitch?(signal?: AbortSignal): Promise<BrowserWindowHandoffResult>;
  cancelForDesktopSwitch?(): Promise<void>;
  close(): Promise<void>;
}

interface BrowserConfig {
  readonly browserUrl?: string;
  readonly browserOrigins?: readonly string[];
  readonly browserExecutablePath?: string;
  readonly browserProfileRoot?: string;
  readonly allowSensitiveFields?: boolean;
  /** Defaults to the existing self-managed Edge path. */
  readonly browserBackend?: BrowserBackendKind;
  /** Browser-level websocket supplied by a trusted loopback CDP tunnel. */
  readonly browserCdpEndpoint?: string;
  /** Explicit managed-Edge opt-in for dynamic public HTTP(S) pages. */
  readonly publicWeb?: boolean;
}

interface FactoryContext {
  readonly config?: BrowserConfig & { readonly browserMode?: "headless" | "visible"; readonly openBrowser?: boolean };
  readonly executionHooks?: BrowserExecutionHooks;
}

/** Injectable only so offline execution tests can model startup races without Edge. */
export type BrowserSessionStarter = (options: BrowserSessionStartOptions, signal: AbortSignal) => Promise<BrowserSession>;

export interface BrowserExecutionHooks {
  /** Re-fetch the current form/control evidence immediately before dispatch. */
  readonly captureEvidence?: (input: { readonly task: ExecutionTaskView; readonly step: ExecutionStep; readonly signal: AbortSignal }) => Promise<unknown>;
  /** Review's final permit binding check. It must not perform browser input. */
  readonly authorize?: (input: { readonly task: ExecutionTaskView; readonly step: ExecutionStep; readonly permit: unknown; readonly evidence: unknown; readonly signal: AbortSignal }) => Promise<{ readonly authorized: boolean; readonly reason?: string }>;
  /** Durable registration must complete before any protected driver call. */
  readonly registerIntent?: (intent: ExecutionIntent) => Promise<{ readonly accepted: boolean; readonly reason?: string }>;
  readonly recordReceipt?: (receipt: ExecutionReceipt) => Promise<void>;
}

/**
 * Host adapter for the browser/executor boundary. It intentionally refuses to
 * start a page until the operator supplies a URL and an explicit origin list,
 * except for the separately enabled public-web mode. That mode still requires
 * BrowserPage's public URL/DNS checks before any request reaches CDP.
 */
export async function createExecutionPort(context: FactoryContext = {}): Promise<ExecutionPort> {
  return new BrowserExecutionPort(context.config ?? {}, context.executionHooks);
}

export class BrowserExecutionPort implements ExecutionPort {
  public get needsReconnect(): boolean {
    return !this.closed && this.config.browserBackend !== "remote-cdp" && this.session?.needsReconnect === true;
  }
  private session: BrowserSession | undefined;
  private executor: SerialExecutor | undefined;
  private sessionStart: Promise<BrowserSession | undefined> | undefined;
  private sessionStartController: AbortController | undefined;
  private closePromise: Promise<void> | undefined;
  private started = false;
  private closed = false;
  private readonly taskGenerations = new Map<string, number>();
  private readonly observationContexts = new Map<string, { readonly taskId: string; readonly revision: number; readonly controlGeneration: number }>();
  private readonly steps = new Map<string, { readonly task: ExecutionTaskView; readonly step: ExecutionStep; readonly permit?: unknown }>();
  private hooks: BrowserExecutionHooks;

  public constructor(
    private readonly config: BrowserConfig & { readonly browserMode?: "headless" | "visible"; readonly openBrowser?: boolean },
    hooks: BrowserExecutionHooks = {},
    private readonly startBrowser: BrowserSessionStarter = (options, signal) => createBrowserSession(options, signal),
  ) {
    this.hooks = hooks;
  }

  public setSafetyHooks(hooks: BrowserExecutionHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  public async observe(input: { task: ExecutionTaskView; proposal: { readonly kind: "observe"; readonly taskId: string; readonly revision: number; readonly generation: number; readonly request?: unknown }; signal: AbortSignal }): Promise<ExecutionResult> {
    if (this.closed) return { status: "blocked", reason: "execution port is closed" };
    this.taskGenerations.set(input.task.taskId, input.task.controlGeneration);
    const session = await this.ensureSession(input.signal);
    if (session === undefined) return { status: "blocked", reason: "browser authorization requires an explicit browserUrl and browserOrigins" };
    try {
      const request = input.proposal.request && typeof input.proposal.request === "object" ? input.proposal.request as { readonly includeScreenshot?: unknown; readonly query?: unknown; readonly scope?: unknown; readonly offset?: unknown; readonly maxElements?: unknown } : {};
      const scope: BrowserObserveOptions["scope"] = request.scope === "focused" ? "focused" : "page";
      if (request.offset !== undefined && !(typeof request.offset === "number" && Number.isSafeInteger(request.offset) && request.offset >= 0)) return { status: "blocked", reason: "observe offset must be a non-negative integer" };
      const offset = typeof request.offset === "number" && Number.isSafeInteger(request.offset) && request.offset >= 0 ? request.offset : undefined;
      const maxElements = typeof request.maxElements === "number" && Number.isFinite(request.maxElements) ? Math.floor(request.maxElements) : undefined;
      const options: BrowserObserveOptions = { scope, ...(typeof request.query === "string" ? { query: request.query } : {}), ...(offset === undefined ? {} : { offset }), ...(maxElements === undefined ? {} : { maxElements }) };
      const observation = await session.page.observeWithOptions(options, input.signal);
      this.rememberObservation(input.task, observation.observationId);
      let screenshot: Uint8Array | undefined;
      let screenshotUnavailable: { readonly status: "unavailable"; readonly reason: "sensitive-content"; readonly recoverable: true } | undefined;
      if (request.includeScreenshot === true) {
        try {
          screenshot = await session.page.screenshot(input.signal);
        } catch (error) {
          // A policy refusal is recoverable because the structured observation
          // was already captured. Never return that observation for a stale,
          // cancelled, revoked, or unrelated page/session.
          if (!isSensitiveScreenshotError(error) || !this.canReturnObservation(input, session, observation)) throw error;
          screenshotUnavailable = { status: "unavailable", reason: "sensitive-content", recoverable: true };
        }
      }
      const modelObservation = screenshot === undefined ? observation : { ...observation, screenshot: { mediaType: "image/png", dataBase64: Buffer.from(screenshot).toString("base64") } };
      const observationWithScreenshotStatus = screenshotUnavailable === undefined
        ? modelObservation
        : { ...modelObservation, screenshotUnavailable };
      return {
        status: "executed",
        observation: observationWithScreenshotStatus,
        receipt: {
          kind: "browser-observation",
          observationId: observation.observationId,
          pageId: observation.pageId,
          scope,
          ...(typeof request.query === "string" ? { query: request.query } : {}),
          ...(offset === undefined ? {} : { offset }),
          ...(screenshot === undefined ? {} : { screenshot: true }),
          ...(screenshotUnavailable === undefined ? {} : { screenshotUnavailable: screenshotUnavailable.reason }),
        },
      };
    } catch (error) {
      return { status: "failed", reason: safeError(error) };
    }
  }

  /**
   * Prepares a compact, read-only browser observation. This path never calls
   * click/input/press and is safe to run before a model candidate exists.
   */
  public async prepareRead(input: { readonly taskId: string; readonly revision: number; readonly controlGeneration: number; readonly request?: BrowserReadRequest; readonly signal: AbortSignal }): Promise<ExecutionResult> {
    return this.observe({ task: { taskId: input.taskId, status: "running", revision: input.revision, controlGeneration: input.controlGeneration }, proposal: { kind: "observe", taskId: input.taskId, revision: input.revision, generation: input.controlGeneration, request: input.request }, signal: input.signal });
  }

  /**
   * Host review's read-only coordinate hit-test. It does not dispatch input;
   * BrowserPage.inspect performs the live elementFromPoint/ownership check.
   * Kept as an optional structural surface so existing Host ExecutionPort
   * embedders remain source-compatible.
   */
  public async inspectTarget(target: BrowserTarget, signal: AbortSignal = new AbortController().signal): Promise<import("../browser/types.js").BrowserInspection> {
    if (this.closed) throw new Error("execution port is closed");
    const session = await this.ensureSession(signal);
    if (session === undefined) throw new Error("browser authorization requires an explicit browserUrl and browserOrigins");
    return session.page.inspect(target, signal);
  }

  public async execute(context: BrowserExecutionContext): Promise<ExecutionResult> {
    if (this.closed) return { status: "blocked", reason: "execution port is closed" };
    this.taskGenerations.set(context.task.taskId, context.task.controlGeneration);
    const proposal = context.proposal as unknown as { readonly action?: unknown };
    const steps = extractSteps(proposal.action);
    if (steps.length === 0) return { status: "blocked", reason: "no executable GUI steps were proposed" };
    for (const step of steps) {
      for (const target of stepTargets(step)) {
        const ownershipFailure = this.observationOwnershipFailure(target, context.task);
        if (ownershipFailure !== undefined) return { status: "blocked", reason: ownershipFailure };
      }
    }
    const session = await this.ensureSession(context.signal);
    if (session === undefined || this.executor === undefined) return { status: "blocked", reason: "browser authorization requires an explicit browserUrl and browserOrigins" };
    if (context.task.controlGeneration > this.executor.taskControlGeneration(context.task.taskId)) this.executor.alignTaskControlGeneration(context.task.taskId, context.task.controlGeneration);
    if (this.executor.taskPaused(context.task.taskId) && !["paused", "cancelled", "canceled", "failed"].includes(context.task.status.toLowerCase())) {
      // A Host stop advances the executor lane generation immediately. A
      // clarification answer may only advance the durable Task revision, so
      // the Task view's controlGeneration can legitimately lag the live lane.
      // Resume the current executor generation; stale user generations remain
      // rejected by the control/Task path before execution reaches here.
      this.executor.resumeTask(context.task.taskId, this.executor.taskControlGeneration(context.task.taskId));
    }
    // The durable Task generation does not advance for a clarification answer,
    // while stopping the previous model turn necessarily advances the local
    // execution lane. Dispatch must use that live lane generation or the
    // executor will reject the resumed action as stale even after resumeTask.
    const liveGeneration = this.executor.taskControlGeneration(context.task.taskId);
    const executionTask = liveGeneration === context.task.controlGeneration
      ? context.task
      : { ...context.task, controlGeneration: liveGeneration };
    const executionContext = liveGeneration === context.task.controlGeneration
      ? context
      : { ...context, task: executionTask, proposal: { ...context.proposal, generation: liveGeneration } };
    const actions: ExecutionAction[] = [];
    for (const step of steps) {
      const action = toExecutionAction(step, executionContext, context.permit, this.config.publicWeb === true);
      if (action === undefined) return { status: "blocked", reason: `unsupported or incomplete browser action: ${step.action}` };
      actions.push(action);
      this.steps.set(action.operationId, { task: executionTask, step, ...(context.permit === undefined ? {} : { permit: context.permit }) });
    }
    const result = await this.executor.dispatchBatch(actions, {
      taskId: context.task.taskId,
      revision: context.task.revision,
      controlGeneration: liveGeneration,
      // The per-step final gate enforces approval for commit/unknown actions;
      // keeping the batch context open lets preceding ordinary draft steps
      // complete before the first protected step asks for confirmation.
      authorized: true,
      sessionId: context.task.taskId,
    });
    const last = result.receipts.at(-1);
    if (result.status === "paused") return { status: "blocked", receipt: result, reason: "execution paused before the remaining steps" };
    if (result.status === "stopped") return { status: "blocked", receipt: result, reason: "the page changed after an earlier step; remaining steps were not dispatched" };
    if (last?.status === "possibly-dispatched") return { status: "uncertain", receipt: result, reason: last.reason ?? "browser dispatch may have occurred" };
    if (last === undefined || last.status !== "performed") return { status: "blocked", receipt: result, reason: last?.reason ?? "browser action was blocked" };
    return { status: "executed", receipt: result };
  }

  /** Host-owned navigation helper; URL authorization is still enforced by BrowserPage. */
  public async navigate(url: string, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) throw new Error("execution port is closed");
    const session = await this.ensureSession(signal ?? new AbortController().signal);
    if (session === undefined) throw new Error("browser authorization requires an explicit browserUrl and browserOrigins");
    return session.navigate(url, signal);
  }

  public async stop(taskId: string, generation: number): Promise<{ confirmed: boolean; reason?: string }> {
    if (this.executor === undefined) return { confirmed: true };
    const current = this.taskGenerations.get(taskId);
    const liveGeneration = this.executor.taskControlGeneration(taskId);
    // A clarification can keep the durable Task generation unchanged while a
    // prior Host stop has already advanced this local lane. In that narrow
    // case the caller's durable generation is still authoritative; pause the
    // live lane instead of treating the answer as a stale stop.
    if (current === undefined && liveGeneration !== generation) return { confirmed: false, reason: "stale stop generation" };
    if (current !== undefined && current !== generation && liveGeneration !== generation) return { confirmed: false, reason: "stale stop generation" };
    const pause = this.executor.pauseTask(taskId, liveGeneration, "Host stop command");
    if (!pause.accepted) return { confirmed: false, reason: "stale stop generation" };
    // SerialExecutor closes new input and advances its live lane generation
    // before it can know whether a native browser call has crossed the input
    // boundary. Keep the durable generation unchanged while dispatching is in
    // flight: a follow-up pause/cancel must be able to retry this stop with the
    // same user-visible generation instead of becoming a stale control. The
    // action remains outcome-unknown; this does not turn it into a safe
    // not-dispatched receipt or replay it.
    if (pause.inFlightStatus === "dispatching") {
      // A read-only browser operation (notably navigation) has no business
      // write to reconcile. Abort closes future input, and the serial lane
      // will drain the native call without allowing a later model action to
      // interleave. Confirm the user stop now; commit/draft/unknown actions
      // retain the outcome-unknown boundary below.
      if (pause.inFlightEffect === "read") {
        this.taskGenerations.set(taskId, generation + 1);
        return { confirmed: true, reason: "read-only browser operation was stopped; no later input is admitted" };
      }
      if (current === undefined) this.taskGenerations.set(taskId, generation);
      return { confirmed: false, reason: "new dispatch is closed, but the in-flight browser action may already have been sent; verify before retry" };
    }
    this.taskGenerations.set(taskId, generation + 1);
    return { confirmed: true, ...(pause.inFlightOperationId === undefined ? {} : { reason: `paused ${pause.inFlightOperationId}` }) };
  }

  public async health(): Promise<Record<string, unknown>> {
    if (this.closed) return { available: false, closed: true };
    if (this.session === undefined) return { available: false, started: false, authorizationRequired: true };
    const status = await this.session.observe().then((observation) => ({ pageId: observation.pageId, url: observation.url, observationId: observation.observationId })).catch((error: unknown) => ({ error: safeError(error) }));
    return { available: true, started: this.started, visible: this.session.visible, ...status };
  }

  public async prepareForDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    // Do not cold-start an Edge window merely because the route is leaving it;
    // an unobserved lazy session has no user-visible window to minimize.
    const session = this.session;
    if (session === undefined || session.visible !== true || session.prepareForDesktopSwitch === undefined) return { action: "unchanged", changed: false, reason: "browser session is not a visible managed Edge window" };
    return session.prepareForDesktopSwitch(signal);
  }

  public async restoreAfterDesktopSwitch(signal?: AbortSignal): Promise<BrowserWindowHandoffResult> {
    // CUA -> Edge may happen before Edge has observed a page. Cold-start the
    // configured visible session before restoring/activating its owned window.
    const session = this.session ?? await this.ensureSession(signal ?? new AbortController().signal);
    if (session === undefined || session.visible !== true || session.restoreAfterDesktopSwitch === undefined) return { action: "unchanged", changed: false, reason: "browser session is not a visible managed Edge window" };
    return session.restoreAfterDesktopSwitch(signal);
  }

  public async cancelForDesktopSwitch(): Promise<void> {
    const session = this.session;
    if (session === undefined || session.visible !== true || session.cancelForDesktopSwitch === undefined) return;
    await session.cancelForDesktopSwitch();
  }

  public async close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async ensureSession(signal: AbortSignal): Promise<BrowserSession | undefined> {
    signal.throwIfAborted();
    if (this.session !== undefined) return waitForSignal(Promise.resolve(this.session), signal);
    if (this.closed) return undefined;
    const url = this.config.browserUrl ?? process.env.LIGHTSPEAKER_BROWSER_URL ?? (this.config.publicWeb === true ? "about:blank" : undefined);
    const envOrigins = process.env.LIGHTSPEAKER_BROWSER_ORIGINS?.split(",").map((item) => item.trim()).filter(Boolean);
    const origins = this.config.browserOrigins ?? envOrigins ?? (url === undefined ? undefined : [new URL(url).origin]);
    if (url === undefined || (url === "about:blank" && this.config.publicWeb !== true) || (this.config.publicWeb !== true && (origins === undefined || origins.length === 0))) return undefined;
    const starting = this.sessionStart ?? this.beginSession(url, origins ?? []);
    return waitForSignal(starting, signal);
  }

  private beginSession(url: string, origins: readonly string[]): Promise<BrowserSession | undefined> {
    const controller = new AbortController();
    this.sessionStartController = controller;
    const starting = this.startSession(url, origins, controller.signal);
    this.sessionStart = starting;
    void starting.catch(() => undefined).finally(() => {
      if (this.sessionStart === starting) {
        this.sessionStart = undefined;
        this.sessionStartController = undefined;
      }
    });
    return starting;
  }

  private async startSession(url: string, origins: readonly string[], signal: AbortSignal): Promise<BrowserSession | undefined> {
    let session: BrowserSession | undefined;
    try {
      const backend = configuredBrowserBackend(this.config.browserBackend ?? process.env.LIGHTSPEAKER_BROWSER_BACKEND);
      const cdpEndpoint = this.config.browserCdpEndpoint ?? process.env.LIGHTSPEAKER_BROWSER_CDP_ENDPOINT;
      const startOptions: BrowserSessionStartOptions = {
        url,
        approvedOrigins: origins,
        executablePath: this.config.browserExecutablePath ?? process.env.LIGHTSPEAKER_EDGE_PATH,
        profileRoot: this.config.browserProfileRoot,
        allowSensitiveFields: this.config.allowSensitiveFields === true,
        publicWeb: this.config.publicWeb === true,
        visible: this.config.browserMode === "visible",
        ...(backend === undefined ? {} : { backend }),
        ...(cdpEndpoint === undefined ? {} : { cdpEndpoint }),
      };
      session = await this.startBrowser(startOptions, signal);
      // close() can win while the browser launcher is handing the session back.
      // Do not publish a session after the lease has been closed.
      if (this.closed) {
        await session.close();
        return undefined;
      }
      const executor = new SerialExecutor(session.page, {
        onFinalGate: (input) => this.finalGate(input.action, input.context, input.inspection, input.signal),
        onIntent: async (intent) => {
          if (isCommitEffect(intent.effect) && this.hooks.registerIntent === undefined) throw new Error("protected action has no persistent intent registration hook");
          const result = await this.hooks.registerIntent?.(intent);
          if (result !== undefined && !result.accepted) throw new Error(result.reason ?? "persistent write intent was rejected");
        },
        onReceipt: async (receipt) => { await this.hooks.recordReceipt?.(receipt); },
      });
      this.session = session;
      this.executor = executor;
      this.started = true;
      return session;
    } catch (error) {
      if (session !== undefined && this.session !== session) await session.close().catch(() => undefined);
      throw error;
    }
  }

  private async closeInternal(): Promise<void> {
    this.closed = true;
    this.sessionStartController?.abort(new Error("execution port is closed"));
    this.executor?.shutdown();
    const starting = this.sessionStart;
    if (starting !== undefined) await starting.catch(() => undefined);
    const session = this.session;
    this.session = undefined;
    this.executor = undefined;
    this.observationContexts.clear();
    await session?.close();
  }

  private rememberObservation(task: ExecutionTaskView, observationId: string): void {
    this.observationContexts.set(observationId, { taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration });
  }

  private canReturnObservation(input: { readonly task: ExecutionTaskView; readonly signal: AbortSignal }, session: BrowserSession, observation: { readonly observationId: string; readonly pageId: string }): boolean {
    if (this.closed || input.signal.aborted || this.session !== session || session.pageId !== observation.pageId) return false;
    if (this.taskGenerations.get(input.task.taskId) !== input.task.controlGeneration) return false;
    const parts = observation.observationId.split(":");
    const generation = parts.length >= 2 ? Number(parts[1]) : NaN;
    return Number.isSafeInteger(generation) && session.page.generation === generation;
  }

  private observationOwnershipFailure(target: ExecutionStep["target"], task: ExecutionTaskView): string | undefined {
    const reference = typeof target.reference === "string" ? decodeBrowserControlReference(target.reference.trim()) : undefined;
    if (reference === undefined) return undefined;
    const context = this.observationContexts.get(reference.observationId);
    if (context === undefined) return "browser target observation is unknown or expired";
    if (context.taskId !== task.taskId) return "browser target observation belongs to another task";
    if (context.revision !== task.revision) return "browser target observation belongs to an older task revision";
    if (context.controlGeneration !== task.controlGeneration) return "browser target observation belongs to an older control generation";
    return undefined;
  }

  private async finalGate(action: ExecutionAction, context: import("./serial-executor.js").ExecutionContext, inspection: BrowserInspection, signal: AbortSignal): Promise<{ readonly allowed: boolean; readonly reason?: string }> {
    const selected = this.steps.get(action.operationId);
    if (selected === undefined) return { allowed: false, reason: "missing final step binding" };
    const needsLiveEvidence = action.effect === "commit" || action.effect === "unknown"
      || this.hooks.captureEvidence !== undefined && inspectionNeedsLiveEvidence(action, inspection);
    if (!needsLiveEvidence) return { allowed: true };
    const evidence = await this.hooks.captureEvidence?.({ task: selected.task, step: selected.step, signal });
    if (evidence === undefined) return { allowed: false, reason: "protected action has no final live evidence" };
    if (action.effect === "commit" || action.effect === "unknown") {
      if (context.authorized !== true || action.approval === undefined || this.hooks.authorize === undefined || evidence === undefined) return { allowed: false, reason: "protected action lacks a current review authorization" };
      return this.hooks.authorize({ task: selected.task, step: selected.step, permit: selected.permit, evidence, signal }).then((result) => result.authorized ? { allowed: true } : { allowed: false, reason: result.reason ?? "review authorization rejected the live evidence" });
    }
    if (evidenceRequiresProtection(evidence)) return { allowed: false, reason: "live evidence upgraded the ordinary action to a protected boundary" };
    return { allowed: true };
  }
}

function inspectionNeedsLiveEvidence(action: ExecutionAction, inspection: BrowserInspection): boolean {
  if (action.kind === "drag") return true;
  const element = inspection.element;
  if (element.type === "submit" || (element.actionSignals ?? []).some((signal) => browserActionSignalKind(signal) === "effect")) return true;
  if ((element.autoSaveSignals?.length ?? 0) > 0) return true;
  return (element.actionSignals ?? []).some((signal) => /^(?:formaction|download|data-content-button)=/iu.test(signal));
}

function evidenceRequiresProtection(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  const record = value as { readonly facts?: unknown; readonly control?: unknown };
  const facts = record.facts && typeof record.facts === "object" && !Array.isArray(record.facts) ? record.facts as { readonly observed?: unknown; readonly submitBoundary?: unknown; readonly automaticPersistence?: unknown; readonly consequences?: unknown } : undefined;
  const control = record.control && typeof record.control === "object" && !Array.isArray(record.control) ? record.control as { readonly kind?: unknown; readonly enabled?: unknown; readonly located?: unknown } : undefined;
  if (control === undefined || control.enabled !== true || control.located !== true) return true;
  if (facts === undefined) return true;
  if (facts.observed === "commit" || facts.observed === "unknown") return true;
  if (facts.submitBoundary !== "absent" || facts.automaticPersistence !== "absent") return true;
  if (control.kind === "submit" || control.kind === "commit") return true;
  return Array.isArray(facts.consequences) && facts.consequences.length > 0;
}

function extractSteps(action: unknown): readonly ExecutionStep[] {
  if (!action || typeof action !== "object") return [];
  const value = action as { readonly steps?: unknown };
  if (!Array.isArray(value.steps)) return [];
  return value.steps.filter((step): step is ExecutionStep => isStep(step));
}

function isStep(value: unknown): value is ExecutionStep {
  if (!value || typeof value !== "object") return false;
  const step = value as Partial<ExecutionStep>;
  return typeof step.id === "string" && typeof step.action === "string" && !!step.arguments && typeof step.arguments === "object" && typeof step.effect === "string" && !!step.target && typeof step.target === "object";
}

function stepTargets(step: ExecutionStep): readonly ExecutionTarget[] {
  if (step.action !== "drag") return [step.target];
  const from = step.target.from ?? targetArgument(step.arguments.from);
  const to = step.target.to ?? targetArgument(step.arguments.to);
  return from !== undefined && to !== undefined ? [from, to] : [step.target];
}

function toExecutionAction(step: ExecutionStep, context: BrowserExecutionContext, permit: unknown, publicWeb = false): ExecutionAction | undefined {
  const operationId = step.operationId?.trim() || `${context.task.taskId}:${step.id}`;
  const approval = toApproval(permit, context);
  // An explicit operation id is the durable business-operation key. A model
  // step id is only a compatibility fallback and must not make a re-planned
  // action look like a new write when the Host already assigned an id.
  const operationKey = step.operationId?.trim() || `${context.task.taskId}:${step.id}`;
  const args = step.arguments;
  const base = { effect: step.effect as BrowserEffect, operationId, operationKey, ...(approval === undefined ? {} : { approval }) };
  if (step.action === "click") {
    if (!onlyKeys(args, ["button", "clickCount"])) return undefined;
    const target = toBrowserTarget(step.target);
    if (target === undefined) return undefined;
    const button = args.button === undefined ? undefined : clickButton(args.button);
    const clickCount = args.clickCount === undefined ? undefined : positiveInteger(args.clickCount);
    if (args.button !== undefined && button === undefined || args.clickCount !== undefined && clickCount === undefined) return undefined;
    return { kind: "click", ...base, target, ...(button === undefined ? {} : { button }), ...(clickCount === undefined ? {} : { clickCount }) };
  }
  if (step.action === "type" || step.action === "inputText" || step.action === "input_text") {
    const text = stringArgument(step.arguments, "text");
    const target = toBrowserTarget(step.target);
    if (!onlyKeys(args, ["text", "mode"]) || target === undefined || text === undefined) return undefined;
    const mode = args.mode === undefined ? undefined : inputTextMode(args.mode);
    if (args.mode !== undefined && mode === undefined) return undefined;
    return { kind: "inputText", ...base, target, text, ...(mode === undefined ? {} : { mode }) };
  }
  if (step.action === "press" || step.action === "key") {
    const key = stringArgument(step.arguments, "key");
    const target = toBrowserTarget(step.target);
    if (!onlyKeys(args, ["key", "modifiers"]) || target === undefined || key === undefined) return undefined;
    const modifiers = modifiersArgument(args.modifiers);
    if (args.modifiers !== undefined && modifiers === undefined) return undefined;
    const parsed = modifiers === undefined ? splitCompositeKey(key) : { key, modifiers };
    const knownModifiers = normalizeModifiers(parsed.modifiers);
    if (knownModifiers === undefined) return undefined;
    return { kind: "press", ...base, target, key: parsed.key, ...(knownModifiers.length ? { modifiers: knownModifiers } : {}) };
  }
  if (step.action === "scroll") {
    const intoView = booleanArgument(args, "intoView");
    if (!onlyKeys(args, ["deltaX", "deltaY", "intoView"]) || args.intoView !== undefined && intoView === undefined) return undefined;
    const deltaX = numberArgument(args, "deltaX") ?? 0;
    const deltaY = numberArgument(args, "deltaY") ?? 0;
    if ((args.deltaX !== undefined && !Number.isFinite(deltaX)) || (args.deltaY !== undefined && !Number.isFinite(deltaY))) return undefined;
    const viewport = step.target.reference?.trim() === "page:viewport";
    if (intoView !== undefined && (viewport || step.target.coordinates !== undefined)) return undefined;
    if (viewport && step.target.coordinates !== undefined) return undefined;
    if (!viewport && toBrowserTarget(step.target) === undefined) return undefined;
    if (deltaX === 0 && deltaY === 0 && intoView !== true) return undefined;
    return { kind: "scroll", ...base, target: viewport ? viewportTarget() : toBrowserTarget(step.target)!, deltaX, deltaY, ...(viewport ? { viewport: true } : {}), ...(intoView === undefined ? {} : { intoView }) };
  }
  if (step.action === "hover" || step.action === "focus") {
    if (!onlyKeys(args, [])) return undefined;
    const target = toBrowserTarget(step.target);
    if (target === undefined) return undefined;
    return { kind: step.action, ...base, target };
  }
  if (step.action === "select") {
    if (!onlyKeys(args, ["option", "label", "value"])) return undefined;
    const target = toBrowserTarget(step.target);
    const option = selectOption(args);
    if (target === undefined || option === undefined) return undefined;
    return { kind: "select", ...base, target, option };
  }
  if (step.action === "drag") {
    if (!onlyKeys(args, ["from", "to"])) return undefined;
    if (step.target.from !== undefined && args.from !== undefined || step.target.to !== undefined && args.to !== undefined) return undefined;
    const fromTarget = step.target.from ?? targetArgument(args.from);
    const toTarget = step.target.to ?? targetArgument(args.to);
    if (fromTarget === undefined || toTarget === undefined) return undefined;
    const from = toBrowserTarget(fromTarget);
    const to = toBrowserTarget(toTarget);
    if (from === undefined || to === undefined) return undefined;
    return { kind: "drag", ...base, from, to };
  }
  if (step.action === "navigate") {
    if (!onlyKeys(args, ["mode", "url"])) return undefined;
    const mode = navigationMode(args.mode);
    const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
    if (mode === undefined || mode === "open" && url === undefined || mode !== "open" && url !== undefined) return undefined;
    const target = toBrowserTarget(step.target);
    if (target === undefined) return undefined;
    if (mode === "open") {
      const explicit = explicitUserNavigationUrl(context.task.userRequest, url!);
      if (explicit !== undefined) return { kind: "navigate", ...base, target, request: { mode, url: explicit, source: "explicit" } };
      // In public-web mode a model may choose a safe public HTTP(S) starting
      // page (for example an ordinary search page) after a blank cold start,
      // or supply a freshly observed result/link. BrowserPage performs the
      // URL/DNS preflight; the action parser never grants scripts or writes.
      if (!publicWeb) return undefined;
      return { kind: "navigate", ...base, target, request: { mode, url, source: "public" } };
    }
    return { kind: "navigate", ...base, target, request: { mode } };
  }
  return undefined;
}

function toLocator(target: ExecutionStep["target"]): BrowserLocator | undefined {
  if (target.coordinates !== undefined && target.coordinates.length === 2 && target.coordinates.every((value) => typeof value === "number" && Number.isFinite(value))) return { kind: "point", x: target.coordinates[0], y: target.coordinates[1] };
  const reference = target.reference?.trim();
  if (!reference) return undefined;
  if (reference === "page:viewport") return { kind: "page" };
  const controlReference = decodeBrowserControlReference(reference);
  if (controlReference !== undefined) return { kind: "control", observationId: controlReference.observationId, index: controlReference.index, fingerprint: controlReference.fingerprint };
  if (reference.startsWith("css:")) return { kind: "css", selector: reference.slice(4) };
  if (reference.startsWith("role:")) {
    const [role, ...nameParts] = reference.slice(5).split("|");
    if (role.trim() && nameParts.length) return { kind: "role", role: role.trim(), name: nameParts.join("|").trim(), exactName: true };
    if (role.trim()) return { kind: "role", role: role.trim() };
  }
  if (/^[#.\[]/u.test(reference)) return { kind: "css", selector: reference };
  return undefined;
}

function toBrowserTarget(target: ExecutionStep["target"]): BrowserTarget | undefined {
  const locator = toLocator(target);
  if (locator === undefined) return undefined;
  const reference = target.reference?.trim();
  const controlReference = reference === undefined ? undefined : decodeBrowserControlReference(reference);
  return {
    locator,
    ...(controlReference === undefined ? {} : {
      fingerprint: controlReference.fingerprint,
      expectedObservationId: controlReference.observationId,
      ...(controlReference.domMutationVersion === undefined ? {} : { expectedDomMutationVersion: controlReference.domMutationVersion }),
      ...(controlReference.focused ? { expectedFocused: true } : {}),
    }),
  };
}

function viewportTarget(): BrowserTarget {
  return { locator: { kind: "page" } };
}

function targetArgument(value: unknown): ExecutionTarget | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ExecutionTarget : undefined;
}

function onlyKeys(args: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(args).every((key) => allowed.has(key));
}

function numberArgument(args: Record<string, unknown>, key: string): number | undefined {
  return typeof args[key] === "number" && Number.isFinite(args[key]) ? args[key] as number : undefined;
}

function positiveInteger(value: unknown): ClickCount | undefined {
  return value === 1 || value === 2 ? value : undefined;
}

function booleanArgument(args: Record<string, unknown>, key: string): boolean | undefined {
  return args[key] === undefined ? undefined : typeof args[key] === "boolean" ? args[key] : undefined;
}

function clickButton(value: unknown): ClickButton | undefined {
  return value === "left" || value === "middle" || value === "right" ? value : undefined;
}

function inputTextMode(value: unknown): InputTextMode | undefined {
  return value === "replace" || value === "append" || value === "insert" ? value : undefined;
}

function navigationMode(value: unknown): BrowserNavigationMode | undefined {
  return value === "open" || value === "back" || value === "forward" || value === "reload" ? value : undefined;
}

/** Only a URL explicitly present in the durable user request may become open navigation. */
function explicitUserNavigationUrl(userRequest: string | undefined, proposed: string): string | undefined {
  if (typeof userRequest !== "string") return undefined;
  const matches = userRequest.match(/https?:\/\/[^\s<>"'`]+/giu) ?? [];
  if (matches.length !== 1) return undefined;
  const candidate = matches[0]!.replace(/[),.;!?\]}]+$/u, "");
  try {
    const requested = new URL(candidate);
    const proposedUrl = new URL(proposed);
    return requested.href === proposedUrl.href ? proposedUrl.href : undefined;
  } catch {
    return undefined;
  }
}

function modifiersArgument(value: unknown): readonly BrowserKeyModifier[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) return undefined;
  const modifiers = value.map((item) => item.trim());
  return modifiers.every(isKeyModifier) ? modifiers : undefined;
}

function isKeyModifier(value: string): value is BrowserKeyModifier {
  return value === "CTRL" || value === "ALT" || value === "SHIFT" || value === "META";
}

function normalizeModifiers(values: readonly string[]): readonly BrowserKeyModifier[] | undefined {
  const normalized: BrowserKeyModifier[] = [];
  for (const value of values) {
    if (!isKeyModifier(value)) return undefined;
    normalized.push(value);
  }
  return normalized;
}

function splitCompositeKey(value: string): { readonly key: string; readonly modifiers: readonly string[] } {
  const parts = value.split("+").map((item) => item.trim()).filter(Boolean);
  if (parts.length <= 1) return { key: value, modifiers: [] };
  return { key: parts.at(-1)!, modifiers: parts.slice(0, -1) };
}

function selectOption(args: Record<string, unknown>): SelectOption | undefined {
  if (args.option !== undefined) {
    if (Object.keys(args).some((key) => key !== "option") || !args.option || typeof args.option !== "object" || Array.isArray(args.option)) return undefined;
    const nested = args.option as Record<string, unknown>;
    if (!onlyKeys(nested, ["label", "value"])) return undefined;
    return selectOptionValue(nested);
  }
  return selectOptionValue(args);
}

function selectOptionValue(nested: Record<string, unknown>): SelectOption | undefined {
  const label = typeof nested.label === "string" && nested.label.length > 0 ? nested.label : undefined;
  const value = typeof nested.value === "string" && nested.value.length > 0 ? nested.value : undefined;
  return label === undefined && value === undefined || label !== undefined && value !== undefined ? undefined : { ...(label === undefined ? {} : { label }), ...(value === undefined ? {} : { value }) };
}

function stringArgument(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === "string" ? args[key] : undefined;
}

function toApproval(value: unknown, context: BrowserExecutionContext): ExecutionApproval | undefined {
  if (!value || typeof value !== "object") return undefined;
  const permit = value as { readonly approvalId?: unknown; readonly permitId?: unknown; readonly operationId?: unknown; readonly revision?: unknown };
  if (typeof permit.approvalId !== "string" && typeof permit.permitId !== "string") return undefined;
  return {
    approvalId: typeof permit.approvalId === "string" ? permit.approvalId : String(permit.permitId),
    ...(typeof permit.operationId === "string" && permit.operationId.trim() ? { operationId: permit.operationId.trim() } : {}),
    revision: context.task.revision,
    controlGeneration: context.task.controlGeneration,
  };
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function configuredBrowserBackend(value: unknown): BrowserBackendKind | undefined {
  if (value === undefined) return undefined;
  if (value === "managed-edge" || value === "remote-cdp") return value;
  throw new Error(`unsupported browser backend: ${String(value)}`);
}

function isSensitiveScreenshotError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { readonly code?: unknown }).code === "SENSITIVE_SCREENSHOT_BLOCKED";
}

function waitForSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("operation aborted"));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      cleanup();
      resolve(value);
    }, (error: unknown) => {
      cleanup();
      reject(error);
    });
  });
}

