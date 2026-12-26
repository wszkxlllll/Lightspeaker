import { randomUUID } from "node:crypto";
import { adaptSurfaceEvidence } from "../../review/adapters.js";
import type { ActStepProposal, GuiBackendCapabilities, JsonObject, TargetReference } from "../../provider/contracts.js";
import type {
  DesktopActionResult,
  DesktopDriver,
  DesktopExecuteRequest,
  DesktopInspection,
  DesktopObserveRequest,
  DesktopObservation,
  DesktopTaskIdentity,
  DesktopVerification,
  DesktopVerifyRequest,
} from "../contracts.js";
import {
  E2B_DESKTOP_ACTION_NOTES,
  E2B_DESKTOP_BACKEND_ID,
  E2B_DESKTOP_BACKEND_VERSION,
  type E2bComputerAction,
  type E2bComputerActionReceipt,
  type E2bComputerLike,
  type E2bComputerObservationCapture,
  type E2bDesktopDriver,
  type E2bDesktopDriverOptions,
  type E2bDesktopSessionState,
  type E2bAllowedApplication,
  type E2bCoordinateClickAuthorizer,
  type E2bCoordinateClickAdmission,
  type E2bPoint,
  type E2bViewport,
} from "./contracts.js";

import {
  E2bWriterDocumentError,
  inspectE2bDocx,
  makeE2bWriterArtifact,
  validateE2bWriterContent,
  validateE2bWriterRequest,
  validateTaskBinding,
  writerArtifactName,
  writerOutputPath,
  type E2bWriterArtifact,
  type E2bWriterExportRequest,
  type E2bWriterPrepareRequest,
} from "./writer.js";

export { E2B_DESKTOP_BACKEND_ID, E2B_DESKTOP_BACKEND_VERSION } from "./contracts.js";

const DEFAULT_MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 32 * 1024;
const MAX_SCROLL_TICKS = 40;
const MAX_WAIT_MS = 30_000;

const ALLOWED_KEYS = new Set([
  "alt", "alt_left", "alt_right", "backspace", "break", "caps_lock", "cmd", "command",
  "control", "control_left", "control_right", "ctrl", "del", "delete", "down", "end",
  "enter", "esc", "escape", "home", "insert", "left", "menu", "meta", "num_lock",
  "page_down", "page_up", "pause", "print", "right", "scroll_lock", "shift", "shift_left",
  "shift_right", "space", "super", "super_left", "super_right", "tab", "up", "win", "windows",
]);

/**
 * E2B Desktop implementation of the shared DesktopDriver contract.
 *
 * The concrete computer-cloud adapter is injected instead of imported here:
 * this keeps construction lazy, prevents a normal Host health check from
 * allocating a sandbox, and lets offline tests prove all safety boundaries.
 */
export class E2bDesktopDriverImpl implements E2bDesktopDriver {
  public readonly environmentId: string;
  public readonly safety = {
    targeting: "explicit-single-target" as const,
    isolation: "per-run-sandbox" as const,
    coordinateMode: "viewport" as const,
    coordinateSpace: "physical-screenshot-pixels",
    preDispatchCheck: true as const,
    postDispatchVerification: true as const,
    keyPolicy: "capability-declared" as const,
    // The empty list means no forbidden operation is exposed as a capability;
    // command/file/script helpers remain private to the injected adapter.
    forbiddenOperations: [] as const,
  };
  private readonly computer: E2bComputerLike;
  private readonly initialApplication: E2bAllowedApplication | undefined;
  private readonly now: () => string;
  private readonly observationIdFactory: () => string;
  private readonly maxScreenshotBytes: number;
  private readonly authorizeCoordinateClick: E2bCoordinateClickAuthorizer | undefined;
  private readonly observations = new Map<string, DesktopObservation>();
  private readonly dispatchedActionIds = new Set<string>();
  private readonly active = new Map<string, Set<AbortController>>();
  private session: E2bDesktopSessionState | undefined;
  private opening: Promise<E2bDesktopSessionState> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private writerBinding: { readonly taskId: string; readonly ownerId: string } | undefined;
  private writerArtifact: E2bWriterArtifact | undefined;

  public constructor(options: E2bDesktopDriverOptions) {
    if (!options || typeof options !== "object" || options.computer === undefined) throw new E2bDesktopError("E2B_COMPUTER_REQUIRED");
    this.computer = options.computer;
    this.initialApplication = options.initialApplication;
    this.environmentId = cleanIdentity(options.environmentId) ?? `e2b-desktop:${randomUUID()}`;
    this.now = options.now ?? (() => new Date().toISOString());
    this.observationIdFactory = options.observationIdFactory ?? (() => `e2b-observation:${randomUUID()}`);
    this.maxScreenshotBytes = boundedInteger(options.maxScreenshotBytes ?? DEFAULT_MAX_SCREENSHOT_BYTES, 1, DEFAULT_MAX_SCREENSHOT_BYTES, "E2B_SCREENSHOT_LIMIT_INVALID");
    this.authorizeCoordinateClick = options.authorizeCoordinateClick;
    if (options.coordinateMode !== undefined && options.coordinateMode !== "viewport") throw new E2bDesktopError("E2B_COORDINATE_MODE_UNSUPPORTED");
    if (options.isolation !== undefined && options.isolation !== "per-run-sandbox") throw new E2bDesktopError("E2B_ISOLATION_POLICY_MISMATCH");
  }

  public get sessionState(): E2bDesktopSessionState | undefined {
    return this.session === undefined ? undefined : { ...this.session, computerSession: { ...this.session.computerSession, viewport: { ...this.session.computerSession.viewport } } };
  }

  public capabilities(): GuiBackendCapabilities {
    return createCapabilities(this.authorizeCoordinateClick !== undefined);
  }

  /** Open is lazy: only the first explicit observe/act path allocates E2B. */
  public async observe(input: DesktopObserveRequest, signal: AbortSignal): Promise<DesktopObservation> {
    validateTask(input.task);
    const session = await this.ensureSession(signal);
    const observationId = this.observationIdFactory();
    if (!cleanIdentity(observationId)) throw new E2bDesktopError("E2B_OBSERVATION_ID_INVALID");
    const capture = await this.run(input.task.taskId, signal, (operationSignal) => this.computer.observe(session.computerSession, observationId, operationSignal));
    validateCapture(capture, session.computerSession.viewport, this.maxScreenshotBytes);
    const observation = toObservationEnvironment(input.task, observationId, capture, this.capabilities(), input.includeScreenshot !== false, this.environmentId);
    this.observations.set(input.task.taskId, observation);
    return observation;
  }

  public async inspect(input: { readonly task: DesktopTaskIdentity; readonly step: ActStepProposal; readonly observation: DesktopObservation }, signal: AbortSignal): Promise<DesktopInspection> {
    validateTask(input.task);
    if (input.observation.environmentId !== this.environmentId) return { observationId: input.observation.observationId, live: false, reason: "E2B_OBSERVATION_ENVIRONMENT_MISMATCH" };
    const current = this.observations.get(input.task.taskId);
    if (current === undefined || current.observationId !== input.observation.observationId) return { observationId: input.observation.observationId, live: false, reason: "E2B_OBSERVATION_NOT_CURRENT" };
    const session = this.session;
    if (session === undefined) return { observationId: input.observation.observationId, live: false, reason: "E2B_SESSION_NOT_OPEN" };
    const viewport = session.computerSession.viewport;
    const mapped = mapStep(input.step, input.observation.observationId, viewport);
    if (mapped === undefined) return { observationId: input.observation.observationId, live: false, reason: "E2B_ACTION_UNSUPPORTED_OR_INVALID" };
    // Re-capture with the same observation identity. DesktopHostFacade binds
    // inspection to the decision observation; a changed identity is treated
    // as stale rather than silently re-authorizing another frame.
    try {
      const capture = await this.run(input.task.taskId, signal, (operationSignal) => this.computer.observe(session.computerSession, input.observation.observationId, operationSignal));
      validateCapture(capture, viewport, this.maxScreenshotBytes);
      const fresh = toObservationEnvironment(input.task, input.observation.observationId, capture, this.capabilities(), input.observation.screenshot !== undefined, this.environmentId);
      this.observations.set(input.task.taskId, fresh);
      const coordinateAdmission = await this.coordinateClickAdmission(input.task, input.step, fresh, mapped);
      return { observationId: input.observation.observationId, live: true, evidence: evidenceFor(input.task, input.step, fresh, coordinateAdmission) };
    } catch (error) {
      return { observationId: input.observation.observationId, live: false, reason: `E2B_INSPECTION_FAILED:${errorMessage(error)}` };
    }
  }

  public async execute(input: DesktopExecuteRequest, signal: AbortSignal): Promise<DesktopActionResult> {
    validateTask(input.task);
    const current = this.observations.get(input.task.taskId);
    if (current === undefined || current.observationId !== input.observation.observationId) return notDispatched(input.observation.observationId, "E2B_OBSERVATION_NOT_CURRENT");
    if (!input.inspection.live || input.inspection.observationId !== input.observation.observationId) return notDispatched(input.observation.observationId, "E2B_INSPECTION_NOT_LIVE");
    const session = this.session;
    if (session === undefined) return notDispatched(input.observation.observationId, "E2B_SESSION_NOT_OPEN");
    const operationId = operationIdFor(input.task, input.step);
    const dispatchKey = scopedDispatchKey(input.task, operationId);
    const action = mapStep(input.step, input.observation.observationId, session.computerSession.viewport, dispatchKey);
    if (action === undefined) return notDispatched(input.observation.observationId, "E2B_ACTION_UNSUPPORTED_OR_INVALID");
    if (action.kind === "drag" && (input.step.effect === "commit" || input.step.effect === "unknown")) {
      return notDispatched(input.observation.observationId, "E2B_DRAG_REQUIRES_DRAFT_REVIEW");
    }
    if (this.authorizeCoordinateClick !== undefined && isCoordinateInputAction(action)) {
      // Coordinate policy is checked again immediately before dispatch. This
      // closes the ordinary coordinate-input bypass where Execution may call
      // a driver without a separate Review permit. Commit/unknown inputs never
      // become safe merely because a point policy exists.
      if (input.step.effect === "commit" || input.step.effect === "unknown") return notDispatched(input.observation.observationId, "E2B_COORDINATE_INPUT_REQUIRES_REVIEW");
      const latest = this.observations.get(input.task.taskId) ?? current;
      let clickAdmission: E2bCoordinateClickAdmission | undefined;
      try {
        clickAdmission = await this.coordinateClickAdmission(input.task, input.step, latest, action);
      } catch (error) {
        return notDispatched(input.observation.observationId, `E2B_COORDINATE_INPUT_POLICY_ERROR:${errorMessage(error)}`);
      }
      if (clickAdmission !== "allow") return notDispatched(input.observation.observationId, "E2B_COORDINATE_INPUT_NOT_AUTHORIZED");
    }
    if (this.dispatchedActionIds.has(dispatchKey)) return notDispatched(input.observation.observationId, "E2B_ACTION_ALREADY_DISPATCHED");
    this.dispatchedActionIds.add(dispatchKey);
    let receipt: E2bComputerActionReceipt;
    try {
      receipt = await this.run(input.task.taskId, signal, (operationSignal) => this.computer.execute(session.computerSession, action, operationSignal, { executionObservationId: input.observation.observationId }));
    } catch (error) {
      return {
        status: "possibly-dispatched",
        operationId,
        observationId: input.observation.observationId,
        before: input.observation,
        receipt: receiptFor(action, "partial", errorMessage(error)),
        reason: `E2B action outcome is unknown after the dispatch boundary: ${errorMessage(error)}`,
      };
    }
    const receiptJson = receiptFor(action, receipt.status, receipt.message ?? receipt.driverCode);
    // Once this method has crossed the dispatch boundary, cancellation does
    // not prove that the remote input was never delivered. Only an explicit
    // refusal is a definite non-dispatch; failed/partial/cancelled receipts
    // remain recoverable as possibly-dispatched and must not be replayed.
    const status = receipt.status === "completed" ? "performed" : receipt.status === "refused" ? "not-dispatched" : "possibly-dispatched";
    if (status === "not-dispatched") {
      return { status, operationId, observationId: input.observation.observationId, before: input.observation, receipt: receiptJson, ...(receipt.message === undefined ? {} : { reason: receipt.message }) };
    }
    let after: DesktopObservation | undefined;
    try {
      const afterId = this.observationIdFactory();
      const capture = await this.run(input.task.taskId, signal, (operationSignal) => this.computer.observe(session.computerSession, afterId, operationSignal));
      validateCapture(capture, session.computerSession.viewport, this.maxScreenshotBytes);
      after = toObservationEnvironment(input.task, afterId, capture, this.capabilities(), input.observation.screenshot !== undefined, this.environmentId);
      this.observations.set(input.task.taskId, after);
    } catch (error) {
      return {
        status: "possibly-dispatched",
        operationId,
        observationId: input.observation.observationId,
        before: input.observation,
        receipt: receiptJson,
        reason: `E2B post-action screenshot unavailable: ${errorMessage(error)}`,
      };
    }
    return { status, operationId, observationId: input.observation.observationId, before: input.observation, after, receipt: receiptJson, ...(status === "possibly-dispatched" ? { reason: receipt.message ?? "E2B action outcome is unknown" } : {}) };
  }

  public async verify(input: DesktopVerifyRequest, signal: AbortSignal): Promise<DesktopVerification> {
    const execution = input.execution;
    if (execution.status !== "performed" && execution.status !== "possibly-dispatched") return { status: "unconfirmed", result: { verified: false }, missing: [execution.reason ?? "E2B action was not dispatched"] };
    const session = this.session;
    if (session === undefined) return { status: "unconfirmed", result: { verified: false }, missing: ["E2B session is closed"] };
    try {
      // Keep the current observation identity bound to DesktopHostFacade. A
      // verification screenshot is fresh evidence, but it must not silently
      // advance the action binding and make the next model step stale.
      const observationId = input.execution.after?.observationId ?? input.execution.observationId;
      const capture = await this.run(input.task.taskId, signal, (operationSignal) => this.computer.observe(session.computerSession, observationId, operationSignal));
      validateCapture(capture, session.computerSession.viewport, this.maxScreenshotBytes);
      const observation = toObservationEnvironment(input.task, observationId, capture, this.capabilities(), true, this.environmentId);
      // A screenshot-only desktop can prove that a fresh frame was captured,
      // but cannot prove that a business operation succeeded. Keep this
      // distinction explicit for Verifier and Review.
      return {
        status: "partial",
        result: { verified: false, observationId, screenshotCaptured: true },
        observation,
        missing: ["E2B screenshot-only observation cannot independently establish the business result"],
      };
    } catch (error) {
      return { status: "unconfirmed", result: { verified: false }, missing: [`E2B verification screenshot failed: ${errorMessage(error)}`] };
    }
  }

  public async stop(taskId: string, controlGeneration: number): Promise<{ confirmed: boolean; reason?: string }> {
    const active = this.active.get(taskId);
    if (active === undefined || active.size === 0) return { confirmed: true, reason: `E2B desktop stop accepted for generation ${controlGeneration}` };
    for (const controller of active) controller.abort(new Error("E2B desktop execution stopped"));
    return { confirmed: false, reason: "E2B desktop stop requested, but an in-flight operation may already have been dispatched; verify before retry" };
  }

  public async close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closed = true;
    for (const set of this.active.values()) for (const controller of set) controller.abort(new Error("E2B desktop closed"));
    this.active.clear();
    this.closing = (async () => {
      if (this.opening !== undefined) await this.opening.catch(() => undefined);
      const session = this.session;
      if (session !== undefined) {
        await this.computer.close(session.computerSession);
        this.session = undefined;
      } else {
        await this.computer.dispose?.();
      }
      this.observations.clear();
      this.dispatchedActionIds.clear();
      this.writerBinding = undefined;
      this.writerArtifact = undefined;
    })();
    return this.closing;
  }

  public async health(): Promise<Record<string, unknown>> {
    return {
      available: !this.closed,
      started: this.session !== undefined,
      backendId: E2B_DESKTOP_BACKEND_ID,
      version: E2B_DESKTOP_BACKEND_VERSION,
      environmentId: this.environmentId,
      screenshotVerified: this.observations.size > 0,
    };
  }

  private async coordinateClickAdmission(task: DesktopTaskIdentity, _step: ActStepProposal, observation: DesktopObservation, action: E2bComputerAction): Promise<E2bCoordinateClickAdmission | undefined> {
    if (this.authorizeCoordinateClick === undefined || !isCoordinateInputAction(action)) return undefined;
    // A coordinate authorizer must work from the current screenshot-bound frame;
    // without that frame there is no local evidence for occlusion or target
    // validity and the input remains unknown.
    if (observation.screenshot === undefined) return "deny";
    const points = action.kind === "drag" ? [action.from, action.to] : [action.point];
    const button = action.kind === "click" || action.kind === "double_click" || action.kind === "drag" ? "left" : action.kind === "right_click" ? "right" : "middle";
    const clickCount = action.kind === "double_click" ? 2 : 1;
    for (const point of points) {
      const decision = await this.authorizeCoordinateClick({
        task: { ...task },
        observation,
        point: { ...point },
        button,
        clickCount,
      });
      if (decision !== "allow") return "deny";
    }
    return "allow";
  }

  /** Host-only trusted initialization hook; it is deliberately absent from capabilities(). */
  public async launchApplication(application: E2bAllowedApplication, signal: AbortSignal, uri?: string): Promise<void> {
    const session = this.session;
    if (session === undefined) throw new E2bDesktopError("E2B_SESSION_NOT_OPEN");
    const launcher = this.computer.host?.launchApplication;
    if (launcher === undefined) throw new E2bDesktopError("E2B_HOST_APPLICATION_LAUNCH_UNAVAILABLE");
    await launcher(session.computerSession, application, signal, uri);
  }

  /** Host-only bounded task-file write for an explicitly isolated run. */
  public async writeFile(path: string, data: Uint8Array | string, signal: AbortSignal): Promise<void> {
    const session = this.session;
    const writer = this.computer.host?.writeFile;
    if (session === undefined) throw new E2bDesktopError("E2B_SESSION_NOT_OPEN");
    if (writer === undefined) throw new E2bDesktopError("E2B_HOST_FILE_WRITE_UNAVAILABLE");
    await writer(session.computerSession, path, data, signal);
  }

  /** Host-only bounded task-file read for independent result verification. */
  public async readFile(path: string, signal: AbortSignal): Promise<Uint8Array> {
    const session = this.session;
    const reader = this.computer.host?.readFile;
    if (session === undefined) throw new E2bDesktopError("E2B_SESSION_NOT_OPEN");
    if (reader === undefined) throw new E2bDesktopError("E2B_HOST_FILE_READ_UNAVAILABLE");
    return reader(session.computerSession, path, signal);
  }

  /**
   * Host-only Writer setup for a task that explicitly requests a downloadable
   * document. The model still receives only the normal screenshot/actions.
   */
  public async prepareWriterDocument(request: E2bWriterPrepareRequest, signal: AbortSignal): Promise<void> {
    validateTaskBinding(request);
    if (this.writerBinding !== undefined && (this.writerBinding.taskId !== request.taskId || this.writerBinding.ownerId !== request.ownerId)) {
      throw new E2bWriterDocumentError("E2B_WRITER_TASK_CONFLICT");
    }
    const session = await this.ensureSession(signal);
    if (this.writerBinding === undefined) {
      const launcher = this.computer.host?.launchApplication;
      if (launcher === undefined) throw new E2bWriterDocumentError("E2B_WRITER_LAUNCH_UNAVAILABLE");
      if (this.initialApplication !== "libreoffice-writer") await launcher(session.computerSession, "libreoffice-writer", signal);
      this.writerBinding = { taskId: request.taskId, ownerId: request.ownerId };
    }
  }

  /**
   * Export the currently open Writer document through a fixed Host-only UNO
   * path, read the resulting bytes, validate the actual DOCX, then remove the
   * remote temporary output before returning the artifact to Host.
   */
  public async exportWriterDocument(request: E2bWriterExportRequest, signal: AbortSignal): Promise<E2bWriterArtifact> {
    validateE2bWriterRequest(request);
    signal.throwIfAborted();
    if (this.writerBinding === undefined || this.writerBinding.taskId !== request.taskId || this.writerBinding.ownerId !== request.ownerId) {
      throw new E2bWriterDocumentError("E2B_WRITER_TASK_NOT_PREPARED");
    }
    if (this.writerArtifact !== undefined) {
      validateE2bWriterContent({ titleText: this.writerArtifact.titleText, bodyText: this.writerArtifact.bodyText }, request);
      return cloneWriterArtifact(this.writerArtifact);
    }
    const session = this.session;
    const exporter = this.computer.host?.exportWriterDocument;
    const reader = this.computer.host?.readFile;
    const remover = this.computer.host?.removeFile;
    if (session === undefined) throw new E2bWriterDocumentError("E2B_SESSION_NOT_OPEN");
    if (exporter === undefined) throw new E2bWriterDocumentError("E2B_WRITER_EXPORT_UNAVAILABLE");
    if (reader === undefined) throw new E2bWriterDocumentError("E2B_HOST_FILE_READ_UNAVAILABLE");
    if (remover === undefined) throw new E2bWriterDocumentError("E2B_HOST_FILE_REMOVE_UNAVAILABLE");
    const nonce = randomUUID();
    const filename = writerArtifactName(request, nonce);
    const outputPath = writerOutputPath(filename);
    let artifact: E2bWriterArtifact | undefined;
    let failure: unknown;
    let cleanupFailure: unknown;
    try {
      await this.run(request.taskId, signal, (operationSignal) => exporter(session.computerSession, outputPath, operationSignal));
      signal.throwIfAborted();
      const bytes = await this.run(request.taskId, signal, (operationSignal) => reader(session.computerSession, outputPath, operationSignal));
      signal.throwIfAborted();
      const inspection = inspectE2bDocx(bytes);
      validateE2bWriterContent(inspection, request);
      artifact = makeE2bWriterArtifact(filename, bytes, inspection);
    } catch (error) {
      failure = error;
    }
    try {
      await remover(session.computerSession, outputPath, AbortSignal.timeout(10_000));
    } catch (error) {
      cleanupFailure = error;
    }
    if (failure !== undefined) throw failure;
    if (artifact === undefined) throw new E2bWriterDocumentError("E2B_WRITER_ARTIFACT_MISSING");
    signal.throwIfAborted();
    const delivered = cleanupFailure !== undefined && !isMissingWriterOutput(cleanupFailure)
      ? { ...artifact, cleanupWarning: "E2B_WRITER_REMOTE_TEMP_CLEANUP_DEFERRED" }
      : artifact;
    this.writerArtifact = delivered;
    return cloneWriterArtifact(delivered);
  }

  private async ensureSession(signal: AbortSignal): Promise<E2bDesktopSessionState> {
    if (this.closed) throw new E2bDesktopError("E2B_DRIVER_CLOSED");
    if (this.session !== undefined) return this.session;
    if (this.opening === undefined) {
      this.opening = this.computer.open({}, signal).then((computerSession) => {
        const state = { computerSession, openedAt: computerSession.openedAt ?? this.now() };
        this.session = state;
        if (this.initialApplication !== undefined) {
          const launcher = this.computer.host?.launchApplication;
          if (launcher === undefined) throw new E2bDesktopError("E2B_HOST_APPLICATION_LAUNCH_UNAVAILABLE");
          return launcher(computerSession, this.initialApplication, signal).then(() => state);
        }
        return state;
      }).catch(async (error) => {
        this.session = undefined;
        try { await this.computer.dispose?.(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "E2B open and cleanup failed"); }
        throw error;
      }).finally(() => { this.opening = undefined; });
    }
    // Application initialization above is Host-owned and happens once, before
    // the first model-visible screenshot. It never becomes a capability or
    // accepts a URI/file/command from the model.
    return waitForSignal(this.opening, signal);
  }

  private async run<T>(taskId: string, parent: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort(parent.reason);
    if (parent.aborted) abort(); else parent.addEventListener("abort", abort, { once: true });
    const set = this.active.get(taskId) ?? new Set<AbortController>();
    set.add(controller);
    this.active.set(taskId, set);
    try { return await operation(controller.signal); }
    finally {
      parent.removeEventListener("abort", abort);
      set.delete(controller);
      if (set.size === 0) this.active.delete(taskId);
    }
  }
}

export class E2bDesktopError extends Error {
  public constructor(public readonly code: string, message = code) {
    super(message);
    this.name = "E2bDesktopError";
  }
}

function createCapabilities(coordinateClickAuthorized: boolean): GuiBackendCapabilities {
  const pointSchema = { type: "object", additionalProperties: false, properties: { coordinates: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } } } satisfies JsonObject;
  const click = { name: "click", description: `${E2B_DESKTOP_ACTION_NOTES.pointer} Use button=left/right/middle; clickCount=1/2 (right/middle only support one click). E2B exposes only read/draft click effects; commit is not a model capability, and an unknown effect must be re-observed rather than dispatched.`, effects: ["read", "draft"], target: "coordinates", coordinateSpace: "physical-screenshot-pixels", inputSchema: { ...pointSchema, properties: { ...pointSchema.properties, button: { enum: ["left", "right", "middle"] }, clickCount: { type: "integer", minimum: 1, maximum: 2 } } } } satisfies GuiBackendCapabilities["actions"][number];
  return {
    backendId: E2B_DESKTOP_BACKEND_ID,
    version: E2B_DESKTOP_BACKEND_VERSION,
    observe: { scopes: ["workspace"], supportsText: false, supportsStructured: false, supportsScreenshot: true, screenshotDescription: "A fresh screenshot of the isolated E2B Desktop viewport in physical pixels; no shell, file tree, or hidden desktop state is exposed." },
    actions: [
      ...(coordinateClickAuthorized ? [click] : []),
      { name: "type", description: `${E2B_DESKTOP_ACTION_NOTES.keyboard} The text is not interpolated into a command. An unknown effect requires re-observation and is not directly dispatched.`, effects: ["draft", "unknown"], target: "none", inputSchema: { type: "object", additionalProperties: false, properties: { text: { type: "string", maxLength: MAX_TEXT_BYTES } }, required: ["text"] } },
      { name: "press", description: `${E2B_DESKTOP_ACTION_NOTES.keyboard} Key names are limited to the SDK allowlist and one to four distinct keys. E2B exposes read/draft shortcuts only; Enter/Return is available for an explicitly declared read navigation or draft newline. Ctrl+S, Ctrl+Enter, and other save/submit/confirm or unclassified chords remain unknown and are not directly dispatched by formal Review.`, effects: ["read", "draft"], target: "either", inputSchema: { type: "object", additionalProperties: false, properties: { keys: { type: "array", minItems: 1, maxItems: 4, items: { type: "string" } }, key: { type: "string" }, modifiers: { type: "array", maxItems: 3, items: { type: "string" } } } } },
      { name: "scroll", description: `${E2B_DESKTOP_ACTION_NOTES.scroll} The pointer is moved to the supplied physical coordinate before scrolling.`, effects: ["read"], target: "coordinates", coordinateSpace: "physical-screenshot-pixels", inputSchema: { ...pointSchema, properties: { ...pointSchema.properties, direction: { enum: ["up", "down"] }, ticks: { type: "integer", minimum: 1, maximum: MAX_SCROLL_TICKS } }, required: ["direction", "ticks"] } },
      { name: "hover", description: `${E2B_DESKTOP_ACTION_NOTES.pointer} Move the pointer to one current screenshot coordinate without clicking.`, effects: ["read"], target: "coordinates", coordinateSpace: "physical-screenshot-pixels", inputSchema: pointSchema },
      { name: "drag", description: `${E2B_DESKTOP_ACTION_NOTES.pointer} Drag uses the left button between two current screenshot coordinates. An unknown effect requires re-observation and is not directly dispatched.`, effects: ["draft", "unknown"], target: "dual", coordinateSpace: "physical-screenshot-pixels", inputSchema: { type: "object", additionalProperties: false, properties: {} } },
      { name: "switch", description: `${E2B_DESKTOP_ACTION_NOTES.windowSwitch} This action sends only Alt+Tab (or Shift+Alt+Tab for previous) and requires a fresh screenshot. An unknown effect requires re-observation and is not directly dispatched.`, effects: ["read", "unknown"], target: "none", inputSchema: { type: "object", additionalProperties: false, properties: { direction: { enum: ["next", "previous"] } } } },
    ],
  };
}

function toObservation(input: DesktopObserveRequest | DesktopTaskIdentity, id: string, capture: E2bComputerObservationCapture, capabilities: GuiBackendCapabilities, includeScreenshot: boolean): DesktopObservation {
  const width = capture.viewport.width;
  const height = capture.viewport.height;
  const bytes = capture.screenshot.data;
  const screenshot = includeScreenshot ? { mediaType: capture.screenshot.mediaType, dataBase64: Buffer.from(bytes).toString("base64"), width: pngDimension(bytes, 16) ?? width, height: pngDimension(bytes, 20) ?? height } : undefined;
  const fields: JsonObject = {
    "desktop:viewport": {
      backend: E2B_DESKTOP_BACKEND_ID,
      coordinateSpace: "physical-screenshot-pixels",
      width,
      height,
      screenshotOnly: true,
      screenshotBytes: bytes.byteLength,
      actions: capabilities.actions.map((action) => action.name),
      actionNotes: E2B_DESKTOP_ACTION_NOTES,
      ...(capture.capturedAt === undefined ? {} : { capturedAt: capture.capturedAt }),
    },
  };
  return {
    observationId: id,
    environmentId: "",
    target: { kind: "e2b-desktop", displayName: "isolated E2B Desktop", identity: "e2b-desktop", proof: "stable-record" },
    mode: "screenshot",
    scope: "workspace",
    summary: `E2B Desktop · isolated Linux desktop · viewport ${width}x${height} physical pixels · screenshot captured${capture.capturedAt === undefined ? "" : ` at ${capture.capturedAt}`}`,
    fields,
    complete: true,
    capturedAt: capture.capturedAt ?? new Date().toISOString(),
    viewport: { width, height, coordinateSpace: "physical-screenshot-pixels" },
    ...(screenshot === undefined ? {} : { screenshot }),
  };
}

// Replace the generic helper's placeholder environment with the driver-owned
// identity at the call sites. Keeping this tiny function pure makes screenshot
// projection easy to exercise without a cloud session.
function observationWithEnvironment(observation: DesktopObservation, environmentId: string): DesktopObservation {
  return { ...observation, environmentId, target: { ...observation.target, identity: environmentId } };
}

type E2bCoordinateClickAction =
  | Extract<E2bComputerAction, { readonly kind: "click" }>
  | Extract<E2bComputerAction, { readonly kind: "double_click" }>
  | Extract<E2bComputerAction, { readonly kind: "right_click" }>
  | Extract<E2bComputerAction, { readonly kind: "middle_click" }>;

type E2bCoordinateInputAction = E2bCoordinateClickAction | Extract<E2bComputerAction, { readonly kind: "drag" }>;

function isCoordinateClick(action: E2bComputerAction): action is E2bCoordinateClickAction {
  return action.kind === "click" || action.kind === "double_click" || action.kind === "right_click" || action.kind === "middle_click";
}

function isCoordinateInputAction(action: E2bComputerAction): action is E2bCoordinateInputAction {
  return isCoordinateClick(action) || action.kind === "drag";
}

function evidenceFor(task: DesktopTaskIdentity, step: ActStepProposal, observation: DesktopObservation, coordinateAdmission?: E2bCoordinateClickAdmission) {
  // Screenshot-only E2B has no business-field reader. It can nevertheless
  // classify bounded non-persistent desktop operations that the shared Host
  // contract can safely authorize. Clicks remain unknown because a screenshot
  // cannot establish whether a control submits or navigates. Keyboard actions
  // are admitted only for an explicit focus/navigation or ordinary draft
  // editing chord; save/submit-like and arbitrary keys remain unknown.
  const actionName = step.action.trim().toLocaleLowerCase();
  const effect = reviewableDesktopEffect(step, actionName, coordinateAdmission);
  const readOnly = effect === "read";
  const draft = effect === "draft";
  const knownEffect = effect !== "unknown";
  return adaptSurfaceEvidence({
    kind: "generic",
    capturedAt: observation.capturedAt,
    surface: { sessionId: observation.environmentId, generation: observation.observationId, origin: "e2b://desktop", revision: observation.observationId },
    target: { kind: "e2b-desktop", displayName: "isolated E2B Desktop", identity: observation.environmentId, proof: "stable-record" },
    fields: [],
    control: { kind: readOnly ? "read" : draft ? "draft" : "none", enabled: true, located: true, activation: actionName === "press" || actionName === "switch" ? "keypress" : actionName === "click" ? "click" : "other" },
    facts: { observed: readOnly ? "read" : draft ? "draft" : "unknown", submitBoundary: knownEffect ? "absent" : "unknown", automaticPersistence: knownEffect ? "absent" : "unknown", consequences: [] },
    source: { kind: "application", direct: true, authoritative: knownEffect },
  });
}

function reviewableDesktopEffect(step: ActStepProposal, actionName: string, coordinateAdmission?: E2bCoordinateClickAdmission): "read" | "draft" | "unknown" {
  if (actionName === "scroll" || actionName === "hover" || actionName === "switch") return mergeDeclaredE2bEffect(step, "read");
  if (actionName === "type") return mergeDeclaredE2bEffect(step, "draft");
  // Coordinate admission is not a risk classification. Once the Host has
  // admitted the current screenshot-bound point, Review may use only the
  // model's declared low-risk class (read/draft) as the request to evaluate;
  // commit/unknown remain unknown and are never silently downgraded.
  if (actionName === "click") return coordinateAdmission === "allow" && (step.effect === "read" || step.effect === "draft") ? mergeDeclaredE2bEffect(step, step.effect) : "unknown";
  if (actionName === "drag") return coordinateAdmission === "deny" || (step.effect !== "draft" && step.effect !== "read") ? "unknown" : mergeDeclaredE2bEffect(step, "draft");
  if (actionName !== "press") return "unknown";
  const keys = pressKeysForEvidence(step.arguments);
  if (keys === undefined) return "unknown";
  const chord = keys.join("+");
  if (keys.length === 1 && new Set(["tab", "enter", "return", "left", "right", "up", "down", "home", "end", "page_up", "page_down", "esc", "escape"]).has(keys[0]!)) return mergeDeclaredE2bEffect(step, "read");
  if (chord === "shift+tab" || chord === "alt+tab" || chord === "alt+shift+tab" || chord === "ctrl+f" || chord === "ctrl+g" || chord === "ctrl+home" || chord === "ctrl+end" || chord === "ctrl+page_up" || chord === "ctrl+page_down") return mergeDeclaredE2bEffect(step, "read");
  if (chord === "ctrl+a" || chord === "ctrl+v" || chord === "ctrl+x" || chord === "ctrl+z" || chord === "ctrl+y" || chord === "ctrl+b" || chord === "ctrl+i" || chord === "ctrl+u") return mergeDeclaredE2bEffect(step, "draft");
  return "unknown";
}

function mergeDeclaredE2bEffect(step: ActStepProposal, inferred: "read" | "draft"): "read" | "draft" | "unknown" {
  if (step.effect === "commit" || step.effect === "unknown") return "unknown";
  if (step.effect === "draft" && inferred === "read") return "draft";
  return inferred;
}

function pressKeysForEvidence(args: JsonObject): readonly string[] | undefined {
  const values = Array.isArray(args.keys)
    ? args.keys
    : typeof args.key === "string"
      ? [...(Array.isArray(args.modifiers) ? args.modifiers : []), args.key]
      : undefined;
  if (values === undefined || values.some((value) => typeof value !== "string")) return undefined;
  const normalized = values.map((value) => String(value).trim().toLocaleLowerCase().replace(/\s+/gu, "_"));
  if (normalized.some((value) => value.length === 0)) return undefined;
  const aliases = normalized.map((value) => value === "control" ? "ctrl" : value === "command" || value === "cmd" ? "meta" : value);
  return aliases.length > 0 && aliases.length <= 4 && new Set(aliases).size === aliases.length ? aliases : undefined;
}

function mapStep(step: ActStepProposal, basedOn: string, viewport: E2bViewport, actionIdOverride?: string): E2bComputerAction | undefined {
  if (!step || typeof step !== "object") return undefined;
  const actionName = typeof step.action === "string" ? step.action.trim().toLocaleLowerCase() : "";
  const args = objectRecord(step.arguments);
  const actionId = actionIdOverride ?? (typeof step.id === "string" && step.id.trim() ? step.id.trim() : `e2b-action:${randomUUID()}`);
  if (actionName === "click") {
    const point = targetPoint(step.target);
    const button = args.button === undefined ? "left" : stringValue(args.button)?.toLocaleLowerCase();
    const count = args.clickCount === undefined ? 1 : args.clickCount;
    if (point === undefined || !inside(point, viewport) || (button !== "left" && button !== "right" && button !== "middle") || (count !== 1 && count !== 2) || (button !== "left" && count !== 1)) return undefined;
    return button === "right"
      ? { actionId, basedOn, kind: "right_click", point: clampPoint(point, viewport) }
      : button === "middle"
        ? { actionId, basedOn, kind: "middle_click", point: clampPoint(point, viewport) }
        : count === 2
          ? { actionId, basedOn, kind: "double_click", point: clampPoint(point, viewport) }
          : { actionId, basedOn, kind: "click", point: clampPoint(point, viewport) };
  }
  if (actionName === "type") {
    const text = stringValue(args.text);
    return text === undefined || new TextEncoder().encode(text).byteLength > MAX_TEXT_BYTES ? undefined : { actionId, basedOn, kind: "type", text };
  }
  if (actionName === "press" || actionName === "switch") {
    const keys = actionName === "switch" ? (stringValue(args.direction)?.toLocaleLowerCase() === "previous" ? ["alt", "shift", "tab"] : ["alt", "tab"]) : keyArguments(args);
    return keys === undefined ? undefined : { actionId, basedOn, kind: "keypress", keys };
  }
  if (actionName === "scroll") {
    const point = targetPoint(step.target);
    const direction = stringValue(args.direction)?.toLocaleLowerCase();
    const ticks = args.ticks ?? args.amount ?? 1;
    if (point === undefined || !inside(point, viewport) || (direction !== "up" && direction !== "down") || !Number.isSafeInteger(ticks) || (ticks as number) < 1 || (ticks as number) > MAX_SCROLL_TICKS) return undefined;
    return { actionId, basedOn, kind: "scroll", point: clampPoint(point, viewport), direction, ticks: ticks as number };
  }
  if (actionName === "hover") {
    const point = targetPoint(step.target);
    if (point === undefined || !inside(point, viewport)) return undefined;
    return { actionId, basedOn, kind: "hover", point: clampPoint(point, viewport) };
  }
  if (actionName === "drag") {
    const from = targetPoint(step.target?.from) ?? targetPointUnknown(args.from);
    const to = targetPoint(step.target?.to) ?? targetPointUnknown(args.to);
    if (from === undefined || to === undefined || !inside(from, viewport) || !inside(to, viewport)) return undefined;
    return { actionId, basedOn, kind: "drag", from: clampPoint(from, viewport), to: clampPoint(to, viewport) };
  }
  return undefined;
}

function keyArguments(args: Record<string, unknown>): readonly string[] | undefined {
  let keys: string[];
  if (Array.isArray(args.keys)) {
    if (args.keys.some((value) => typeof value !== "string")) return undefined;
    keys = args.keys as string[];
  } else if (typeof args.key === "string") {
    const parts = args.key.split("+").map((value) => value.trim()).filter(Boolean);
    const modifiers = Array.isArray(args.modifiers) ? args.modifiers : [];
    if (modifiers.some((value) => typeof value !== "string")) return undefined;
    keys = [...parts.slice(0, -1), ...(modifiers as string[]), parts.at(-1) ?? args.key];
  } else return undefined;
  const normalized = keys.map(normalizeKey);
  if (normalized.some((key) => key === undefined)) return undefined;
  const result = normalized as string[];
  return result.length > 0 && result.length <= 4 && new Set(result).size === result.length ? result : undefined;
}

function normalizeKey(value: string): string | undefined {
  const normalized = value.trim().toLocaleLowerCase().replace(/\s+/gu, "_");
  if (normalized === "control") return "ctrl";
  if (normalized === "command" || normalized === "cmd") return "meta";
  if (ALLOWED_KEYS.has(normalized) || /^f(?:[1-9]|1[0-2])$/u.test(normalized) || /^[a-z0-9]$/u.test(normalized)) return normalized;
  return undefined;
}

function targetPoint(target: TargetReference | undefined): E2bPoint | undefined {
  const coordinates = target?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2 || coordinates.some((value) => typeof value !== "number" || !Number.isFinite(value))) return undefined;
  return { x: coordinates[0] as number, y: coordinates[1] as number };
}

function targetPointUnknown(value: unknown): E2bPoint | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? targetPoint(value as TargetReference) : undefined;
}

function toObservationEnvironment(input: DesktopObserveRequest | DesktopTaskIdentity, id: string, capture: E2bComputerObservationCapture, capabilities: GuiBackendCapabilities, includeScreenshot: boolean, environmentId: string): DesktopObservation {
  return observationWithEnvironment(toObservation(input, id, capture, capabilities, includeScreenshot), environmentId);
}

function validateCapture(capture: E2bComputerObservationCapture, expected: E2bViewport, maxBytes: number): void {
  if (!capture || typeof capture !== "object" || !capture.screenshot || !(capture.screenshot.data instanceof Uint8Array) || capture.screenshot.data.byteLength === 0 || capture.screenshot.data.byteLength > maxBytes) throw new E2bDesktopError("E2B_SCREENSHOT_INVALID");
  if (capture.viewport.width !== expected.width || capture.viewport.height !== expected.height || capture.viewport.coordinateSpace !== "physical") throw new E2bDesktopError("E2B_VIEWPORT_CHANGED");
}

function pngDimension(bytes: Uint8Array, offset: number): number | undefined {
  if (bytes.byteLength < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return undefined;
  try {
    const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset);
    return value > 0 ? value : undefined;
  } catch { return undefined; }
}

function validateTask(task: DesktopTaskIdentity): void {
  if (!task || !cleanIdentity(task.taskId) || !Number.isSafeInteger(task.revision) || task.revision < 0 || !Number.isSafeInteger(task.controlGeneration) || task.controlGeneration < 0) throw new E2bDesktopError("E2B_TASK_BINDING_INVALID");
}

function operationIdFor(task: DesktopTaskIdentity, step: ActStepProposal): string {
  const candidate = (step as ActStepProposal & { readonly operationId?: unknown }).operationId;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : `${task.taskId}:${step.id}`;
}

function scopedDispatchKey(task: DesktopTaskIdentity, operationId: string): string {
  return `${task.taskId}\u0000${task.revision}\u0000${task.controlGeneration}\u0000${operationId}`;
}

function receiptFor(action: E2bComputerAction, status: E2bComputerActionReceipt["status"] | "failed", message?: string): JsonObject {
  return { kind: "e2b-desktop-action", actionId: action.actionId, action: action.kind, status, dispatched: status === "completed" || status === "partial", ...(message === undefined ? {} : { message }) };
}

function notDispatched(observationId: string, reason: string): DesktopActionResult {
  return { status: "not-dispatched", observationId, receipt: { kind: "e2b-desktop-action", status: "not-dispatched", dispatched: false, reason }, reason };
}

function inside(point: E2bPoint, viewport: E2bViewport): boolean {
  return point.x >= 0 && point.y >= 0 && point.x < viewport.width && point.y < viewport.height;
}

function clampPoint(point: E2bPoint, viewport: E2bViewport): E2bPoint {
  return { x: Math.min(Math.round(point.x), viewport.width - 1), y: Math.min(Math.round(point.y), viewport.height - 1) };
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function cleanIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 && text.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(text) ? text : undefined;
}

function boundedInteger(value: number, min: number, max: number, code: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new E2bDesktopError(code);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingWriterOutput(error: unknown): boolean {
  return /(?:not found|no such file|does not exist|enoent|404)/iu.test(errorMessage(error));
}

function waitForSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("operation aborted"));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => { cleanup(); reject(signal.reason ?? new Error("operation aborted")); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

function cloneWriterArtifact(artifact: E2bWriterArtifact): E2bWriterArtifact {
  return { ...artifact, bytes: new Uint8Array(artifact.bytes) };
}
