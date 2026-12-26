import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import type { ActStepProposal, GuiBackendCapabilities, JsonObject, JsonValue } from "../../provider/contracts.js";
import type {
  DesktopActionResult,
  DesktopDriver,
  DesktopExecuteRequest,
  DesktopInspection,
  DesktopInspectRequest,
  DesktopObservation,
  DesktopObserveRequest,
  DesktopSafetyContract,
  DesktopStopResult,
  DesktopVerification,
  DesktopVerifyRequest,
} from "../contracts.js";
import type { ObservedField, SurfaceEvidence } from "../../review/contracts.js";
import { openCuaDaemon, type CuaDaemonHandle } from "./daemon.js";
import { readForegroundWindow } from "./foreground.js";
import { finiteNumber, isRecord, parseStructuredJson, positiveInteger, resultErrorMessage, stringValue } from "./sdk.js";
import type {
  CuaAction,
  CuaActionReceipt,
  CuaAuthorizer,
  CuaCapabilities,
  CuaDesktopOptions,
  CuaObservation,
  CuaPoint,
  CuaSdkToolResult,
  CuaWindowRecord,
  CuaWindowTarget,
} from "./types.js";

const DEFAULT_MAX_ELEMENTS = 128;
const DEFAULT_MAX_DEPTH = 16;
const MAX_QUERY_LENGTH = 256;
const MAX_TEXT_LENGTH = 16_384;
const MAX_KEY_LENGTH = 32;
const MAX_SCROLL_AMOUNT = 50;
const MAX_COORDINATE = 16_000;
const GEOMETRY_TOLERANCE_PX = 8;
const DEFAULT_MAX_IMAGE_DIMENSION = 1_600;
const DESKTOP_TARGET: CuaWindowTarget = Object.freeze({ pid: 1, windowId: 1, displayName: "Primary desktop", kind: "desktop", displayId: "primary" });

export const CUA_BACKEND_ID = "lightspeaker-cua";
export const CUA_BACKEND_VERSION = "native-cua";
const SUPPORTED_CUA_DRIVER_VERSIONS = new Set(["0.78.0", "0.76.2"]);

/**
 * Lightspeaker's Windows CUA implementation.  All native handles stay in this
 * object.  The public DesktopDriver contract receives only a bounded,
 * privacy-reviewed observation and an opaque target identity.
 */
export class CuaDesktopDriver implements DesktopDriver {
  public readonly environmentId: string;
  public readonly safety: DesktopSafetyContract;

  private readonly options: CuaDesktopOptions;
  private readonly desktopMode: boolean;
  private readonly targetIdentity: string;
  private readonly observations = new Map<string, CuaObservation>();
  private readonly coordinateInspectionCache = new Map<string, { readonly checkedAt: number; readonly current: boolean }>();
  private readonly desktopCoordinateObservations = new Map<string, CuaObservation>();
  private readonly desktopPreviousObservations = new Map<string, CuaObservation>();
  private readonly windowRefs = new Map<string, CuaWindowTarget>();
  /**
   * Keep the kind of work admitted for each task.  A screenshot/inspection is
   * safe to cancel once its signal is aborted; a desktop action is different:
   * it may already have crossed the native input boundary and must remain an
   * outcome-unknown stop until the caller verifies it.
   */
  private readonly active = new Map<string, Set<ActiveOperation>>();
  private readonly authorizer: CuaAuthorizer;
  private readonly maxElements: number;
  private readonly maxDepth: number;
  private readonly maxImageDimension: number | undefined;
  private handle: CuaDaemonHandle | undefined;
  private opening: Promise<CuaDaemonHandle> | undefined;
  private operationTail: Promise<void> = Promise.resolve();
  private latestObservation: CuaObservation | undefined;
  private currentTarget: CuaWindowTarget;
  private closed = false;
  private sequence = 0;
  private foregroundPrimed = false;
  private pendingDesktopPreviousObservation: CuaObservation | undefined;

  public constructor(options: CuaDesktopOptions) {
    validateOptions(options);
    this.options = options;
    this.environmentId = options.environmentId?.trim() || `cua-${randomUUID()}`;
    this.desktopMode = options.desktopMode === true;
    this.currentTarget = cloneTarget(this.desktopMode ? DESKTOP_TARGET : options.target!);
    this.targetIdentity = targetDigest(this.environmentId, this.currentTarget);
    this.authorizer = options.authorize ?? (() => true);
    this.maxElements = boundedInteger(options.maxElements, 1, 256, DEFAULT_MAX_ELEMENTS);
    this.maxDepth = boundedInteger(options.maxDepth, 1, 32, DEFAULT_MAX_DEPTH);
    this.maxImageDimension = options.maxImageDimension === undefined
      ? undefined
      : boundedInteger(options.maxImageDimension, 640, 4_096, DEFAULT_MAX_IMAGE_DIMENSION);
    this.safety = {
      targeting: this.desktopMode ? "authorized-desktop" : "explicit-single-target",
      isolation: "authorized-host-target",
      coordinateMode: this.desktopMode ? "screen" : "window",
      coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
      preDispatchCheck: true,
      postDispatchVerification: true,
      keyPolicy: "capability-declared",
      forbiddenOperations: ["file", "shell", "command", "script"],
    };
  }

  public capabilities(): CuaCapabilities {
    // Full-desktop observations are intentionally visual-only.  Native
    // element tokens are advertised only for the exact-window mode where the
    // observation contract actually returns a bounded UIA element snapshot.
    const elementActionProperties = this.desktopMode ? {} : {
      elementIndex: { type: "integer", minimum: 0 },
      elementToken: { type: "string", maxLength: 512 },
      snapshotId: { type: "string", maxLength: 128 },
      uiTreeRevision: { type: "integer", minimum: 0 },
    } satisfies JsonObject;
    return {
      backendId: CUA_BACKEND_ID,
      version: CUA_BACKEND_VERSION,
      observe: {
        description: this.desktopMode ? "Capture the authorized primary Windows display through the native CUA driver." : "Capture one explicitly Host-selected visible Windows window through the native CUA driver.",
        scopes: this.desktopMode ? ["focused", "workspace"] : ["focused", "window"],
        supportsText: this.desktopMode ? false : true,
        supportsStructured: true,
        supportsScreenshot: true,
        screenshotDescription: this.desktopMode ? "A screenshot of the authorized primary display remains in Host memory." : "A screenshot is captured only for the selected window and remains in Host memory.",
      },
      actions: ([
        {
          name: "click",
          description: this.desktopMode ? "Click one current screenshot point on the authorized primary display. Supports left, right, middle, single, double, and triple clicks." : "Click an observed window point or element token. Supports left, right, middle, single, double, and triple clicks.",
          effects: ["read", "draft", "commit", "unknown"],
          target: this.desktopMode ? "coordinates" : "either",
          coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            // Coordinates are carried by the generic target for visual
            // actions; x/y remain accepted for native callers but are not
            // needlessly duplicated in the model proposal.
            required: [],
            properties: {
              x: { type: "number" }, y: { type: "number" },
              button: { type: "string", enum: ["left", "right", "middle"] },
              count: { type: "integer", minimum: 1, maximum: 3 },
              ...elementActionProperties,
            },
          },
        },
        {
          name: "type",
          description: this.desktopMode ? "Type literal text at an explicitly supplied screen point on the authorized primary display; line breaks remain text." : "Type literal text into the selected window; line breaks remain text and are not converted into an action script.",
          effects: ["draft", "commit", "unknown"],
          target: "either",
          coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
          inputSchema: { type: "object", additionalProperties: false, required: ["text"], properties: { text: { type: "string", maxLength: MAX_TEXT_LENGTH }, x: { type: "number" }, y: { type: "number" }, focus: { type: "string", enum: ["point", "current"] }, delayMs: { type: "integer", minimum: 0, maximum: 10_000 }, literal: { type: "boolean" } } },
        },
        {
          name: "press",
          description: this.desktopMode ? "Press one validated key with optional modifiers in the current foreground application." : "Press one validated key with optional modifiers in the selected window.",
          effects: ["read", "draft", "commit", "unknown"],
          target: "either",
          coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
          inputSchema: { type: "object", additionalProperties: false, required: ["key"], properties: { key: { type: "string", maxLength: MAX_KEY_LENGTH }, modifiers: { type: "array", items: { type: "string", maxLength: MAX_KEY_LENGTH } } } },
        },
        {
          name: "scroll",
          description: this.desktopMode ? "Scroll the current foreground surface by bounded line or page ticks at an optional screen point." : "Scroll the selected window by bounded line or page ticks.",
          effects: ["read", "unknown"],
          target: "coordinates",
          coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
          inputSchema: { type: "object", additionalProperties: false, required: ["direction"], properties: { x: { type: "number" }, y: { type: "number" }, direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "integer", minimum: 1, maximum: MAX_SCROLL_AMOUNT }, by: { type: "string", enum: ["line", "page"] } } },
        },
        {
          name: "hover",
          description: this.desktopMode ? "Move the pointer to one screen point without clicking." : "Move the pointer to one point in the selected window without clicking.",
          effects: ["read"],
          target: "coordinates",
          coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
          inputSchema: { type: "object", additionalProperties: false, required: ["x", "y"], properties: { x: { type: "number" }, y: { type: "number" } } },
        },
        {
          name: "drag",
          description: this.desktopMode ? "Press-drag-release between two screen points on the authorized primary display." : "Press-drag-release between two points in the selected window.",
          effects: ["read", "draft", "commit", "unknown"],
          target: "dual",
          coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels",
          inputSchema: { type: "object", additionalProperties: false, required: ["fromX", "fromY", "toX", "toY"], properties: { fromX: { type: "number" }, fromY: { type: "number" }, toX: { type: "number" }, toY: { type: "number" }, durationMs: { type: "integer", minimum: 0, maximum: 10_000 }, steps: { type: "integer", minimum: 1, maximum: 200 } } },
        },
        {
          name: "focus",
          description: "Bring the already-selected exact window to the foreground; it never discovers or selects another window.",
          effects: ["read"],
          target: "reference",
          inputSchema: { type: "object", additionalProperties: false, properties: {} },
        },
        {
          name: "switch",
          description: this.desktopMode ? "Switch the current desktop foreground application with Alt+Tab; use previous for Shift+Alt+Tab. A fresh desktop frame follows the switch." : "Activate one Host-issued opaque window reference from the explicit window picker.",
          effects: ["read", "unknown"],
          target: this.desktopMode ? "none" : "reference",
          inputSchema: this.desktopMode
            ? { type: "object", additionalProperties: false, properties: { direction: { type: "string", enum: ["next", "previous"] } } }
            : { type: "object", additionalProperties: false, required: ["windowRef"], properties: { windowRef: { type: "string", minLength: 1 } } },
        },
      ] as GuiBackendCapabilities["actions"]).filter((action) => !this.desktopMode || action.name !== "focus"),
    };
  }

  /** Explicit lifecycle convenience for Host and acceptance probes. */
  public async open(signal?: AbortSignal): Promise<{ readonly environmentId: string; readonly session: string; readonly target: CuaWindowTarget; readonly capabilities: CuaCapabilities }> {
    await this.enqueue(async () => {
      await this.ensureOpen(signal);
      await this.ensureForegroundForOpen(signal);
      await this.assertTargetLive(signal);
    });
    const handle = this.requireHandle();
    return { environmentId: this.environmentId, session: handle.session, target: cloneTarget(this.currentTarget), capabilities: this.capabilities() };
  }

  /** Return an opaque picker list. It contains no screenshots or UI tree. */
  public async listWindowRefs(signal?: AbortSignal): Promise<readonly { readonly windowRef: string; readonly displayName?: string; readonly title?: string; readonly appName?: string; readonly isOnScreen?: boolean; readonly minimized?: boolean }[]> {
    return this.enqueue(async () => {
      await this.ensureOpen(signal);
      const records = await this.listWindowsRaw(signal);
      this.windowRefs.clear();
      return records.map((record) => {
        const windowRef = `cua-window:${randomUUID()}`;
        this.windowRefs.set(windowRef, cloneTarget(record));
        return {
          windowRef,
          ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
          ...(record.title === undefined ? {} : { title: record.title }),
          ...(record.appName === undefined ? {} : { appName: record.appName }),
          ...(record.isOnScreen === undefined ? {} : { isOnScreen: record.isOnScreen }),
          ...(record.minimized === undefined ? {} : { minimized: record.minimized }),
        };
      });
    });
  }

  public async observe(input: DesktopObserveRequest, signal: AbortSignal): Promise<DesktopObservation> {
    return this.runTask(input.task.taskId, "read", signal, (operationSignal) => this.enqueue(async () => {
      this.assertNotClosed();
      await this.ensureOpen(operationSignal);
      await this.ensureForegroundForOpen(operationSignal);
      if (input.scope === "workspace" && !this.desktopMode) throw new CuaError("CUA_WORKSPACE_SCOPE_UNSUPPORTED", "CUA captures one selected window only");
      await this.authorize({ operation: "observe", target: this.currentTarget }, operationSignal);
      await this.assertTargetLive(operationSignal);
      const observation = await this.captureObservation(input, operationSignal);
      return toDesktopObservation(observation);
    }));
  }

  public async inspect(input: DesktopInspectRequest, signal: AbortSignal): Promise<DesktopInspection> {
    return this.runTask(input.task.taskId, "read", signal, (operationSignal) => this.enqueue(async () => {
      this.assertNotClosed();
      await this.ensureOpen(operationSignal);
      if (input.observation.environmentId !== this.environmentId || !samePublicTarget(input.observation.target, this.environmentId, this.currentTarget)) {
        return { observationId: input.observation.observationId, live: false, reason: "CUA_OBSERVATION_TARGET_MISMATCH" };
      }
      const cached = this.observations.get(input.observation.observationId);
      if (cached === undefined || this.latestObservation?.observationId !== input.observation.observationId) {
        return { observationId: input.observation.observationId, live: false, reason: "CUA_OBSERVATION_STALE" };
      }
      try {
        if (this.desktopMode && input.step.action === "focus") return { observationId: input.observation.observationId, live: false, reason: "CUA_DESKTOP_WINDOW_ACTION_UNSUPPORTED" };
        if (this.desktopMode && stepHasElementIdentity(input.step)) return { observationId: input.observation.observationId, live: false, reason: "CUA_DESKTOP_ELEMENT_REFERENCE_UNSUPPORTED" };
        await this.authorize({ operation: "observe", target: this.currentTarget }, operationSignal);
        if (input.step.action === "focus" && !this.desktopMode) await this.assertSpecificTargetLive(this.currentTarget, operationSignal, false);
        else await this.ensureInspectionForeground(operationSignal);
        if (this.desktopMode && !(await this.desktopForegroundStillBound(cached, operationSignal))) {
          return { observationId: input.observation.observationId, live: false, reason: "CUA_CURRENT_FOREGROUND_UNVERIFIED" };
        }
        if (this.desktopMode && input.step.action === "type" && input.step.target.reference === "current-focus" && !(await this.desktopForegroundStillBound(this.desktopCoordinateObservations.get(cached.observationId) ?? cached, operationSignal))) {
          return { observationId: input.observation.observationId, live: false, reason: "CUA_CURRENT_FOCUS_UNVERIFIED" };
        }
        const coordinatePoints = coordinatePointsForStep(input.step);
        if (coordinatePoints.length > 0 && !stepHasElementIdentity(input.step)) {
          if (this.options.allowCoordinateInput !== true) return { observationId: input.observation.observationId, live: false, reason: "CUA_COORDINATE_AUTHORIZATION_REQUIRED" };
          if (cached.screenshot === undefined) return { observationId: input.observation.observationId, live: false, reason: "CUA_COORDINATE_SCREENSHOT_REQUIRED" };
          // A successful full-desktop action can change every pixel in the
          // next frame (scrolling is the obvious case). The Host has already
          // returned that new observation to the model, so do not compare it
          // with the action-before frame or take a second complete screenshot
          // merely to re-prove ordinary visual input. Reusing the old
          // observation without a post-action observe remains stale.
          const coordinateKey = coordinateInspectionKey(cached.observationId, coordinatePoints);
          const coordinateCurrent = this.desktopMode
            ? await this.currentDesktopCoordinateBinding(cached, operationSignal)
            : await this.captureWindowCoordinateInspection(cached, coordinatePoints, input.forceFresh, operationSignal);
          this.coordinateInspectionCache.set(coordinateKey, { checkedAt: Date.now(), current: coordinateCurrent });
          if (!coordinateCurrent) return { observationId: input.observation.observationId, live: false, reason: "CUA_COORDINATE_OBSERVATION_STALE" };
        }
      } catch (error) {
        return { observationId: input.observation.observationId, live: false, reason: errorMessage(error) };
      }
      return {
        observationId: input.observation.observationId,
        live: true,
        evidence: buildInspectionEvidence(this.environmentId, cached, input.step),
      };
    }));
  }

  public async execute(input: DesktopExecuteRequest, signal: AbortSignal): Promise<DesktopActionResult> {
    return this.runTask(input.task.taskId, "action", signal, (operationSignal) => this.enqueue(async () => {
      this.assertNotClosed();
      await this.ensureOpen(operationSignal);
      const operationId = randomUUID();
      if (!input.inspection.live || input.inspection.observationId !== input.observation.observationId) {
        return notDispatched(operationId, input.observation.observationId, "CUA_INSPECTION_NOT_LIVE", input.step.action);
      }
      if (input.observation.environmentId !== this.environmentId || !samePublicTarget(input.observation.target, this.environmentId, this.currentTarget)) {
        return notDispatched(operationId, input.observation.observationId, "CUA_OBSERVATION_TARGET_MISMATCH", input.step.action);
      }
      const action = this.actionFromStep(input.step);
      if (this.desktopMode && stepHasElementIdentity(input.step)) return notDispatched(operationId, input.observation.observationId, "CUA_DESKTOP_ELEMENT_REFERENCE_UNSUPPORTED", input.step.action);
      if (action === undefined) return notDispatched(operationId, input.observation.observationId, "CUA_ACTION_UNSUPPORTED", input.step.action);
      if (this.desktopMode && action.kind === "focus") return notDispatched(operationId, input.observation.observationId, "CUA_DESKTOP_WINDOW_ACTION_UNSUPPORTED", action.kind);
      if (isCoordinateOnlyAction(action) && this.options.allowCoordinateInput !== true) return notDispatched(operationId, input.observation.observationId, "CUA_COORDINATE_AUTHORIZATION_REQUIRED", input.step.action);
      if (!coordinatesWithinObservation(action, input.observation.viewport)) return notDispatched(operationId, input.observation.observationId, "CUA_COORDINATE_INVALID", input.step.action);
      if (action.kind === "switch") {
        const result = this.desktopMode
          ? await this.executeDesktopSwitch(operationId, input.observation.observationId, "direction" in action ? action.direction : "next", operationSignal)
          : "target" in action
            ? await this.executeSwitch(operationId, input.observation.observationId, action.target, input.task.taskId, operationSignal)
            : notDispatched(operationId, input.observation.observationId, "CUA_WINDOW_SWITCH_TARGET_REQUIRED", input.step.action);
        return { ...result, before: input.observation };
      }
      try {
        await this.authorize({ operation: action.kind === "focus" ? "focus" : "act", action, target: this.currentTarget }, operationSignal);
        if (action.kind === "focus" && !this.desktopMode) await this.assertSpecificTargetLive(this.currentTarget, operationSignal, false);
        else await this.assertTargetLive(operationSignal);
        if (this.desktopMode) {
          const boundObservation = this.observations.get(input.observation.observationId);
          if (boundObservation === undefined || !(await this.desktopForegroundStillBound(boundObservation, operationSignal))) {
            return notDispatched(operationId, input.observation.observationId, "CUA_CURRENT_FOREGROUND_UNVERIFIED", action.kind);
          }
        }
      } catch (error) {
        return notDispatched(operationId, input.observation.observationId, errorCode(error), action.kind);
      }
      const result = await this.dispatch(operationId, input.observation.observationId, action, operationSignal);
      if (this.desktopMode && action.kind === "type" && (result.status === "performed" || result.status === "possibly-dispatched")) {
        // A native type_text call can have crossed the input boundary while
        // the target application is still painting the edited field. Keep the
        // real receipt, but give the next model observation a short settle
        // window. Cancellation after dispatch must not rewrite that receipt.
        try {
          await delay(3000, { signal: operationSignal });
        } catch (error) {
          if (!operationSignal.aborted) throw error;
        }
      }
      // A dispatched desktop action may change the foreground or layout even
      // when the native receipt is successful. Do not reuse the old coordinate
      // frame for a later action; the next inspect will take one fresh frame.
      if (this.desktopMode && desktopActionInvalidatesCoordinateFrame(action, input.step.effect)) {
        const internalBefore = this.observations.get(input.observation.observationId);
        if (result.status !== "not-dispatched" && internalBefore !== undefined) this.pendingDesktopPreviousObservation = internalBefore;
        this.desktopCoordinateObservations.clear();
        this.coordinateInspectionCache.clear();
      }
      return { ...result, before: input.observation };
    }));
  }

  public async verify(input: DesktopVerifyRequest, signal: AbortSignal): Promise<DesktopVerification> {
    return this.runTask(input.task.taskId, "read", signal, (operationSignal) => this.enqueue(async () => {
      this.assertNotClosed();
      if (input.execution.status !== "performed") return { status: "unconfirmed", reason: "CUA_ACTION_NOT_PERFORMED", missing: ["driver dispatch"] };
      await this.ensureOpen(operationSignal);
      const previousObservation = this.latestObservation;
      let verificationObservation: CuaObservation | undefined;
      try {
        await this.authorize({ operation: "observe", target: this.currentTarget }, operationSignal);
        await this.assertTargetLive(operationSignal);
        const expected = expectedReadback(input.step);
        const observation = await this.captureObservation({
          task: input.task,
          scope: this.desktopMode ? "workspace" : "window",
          includeScreenshot: expected !== undefined && input.step.action === "type",
          ...(expected === undefined ? {} : { query: expected }),
        }, operationSignal);
        verificationObservation = observation;
        const desktopObservation = toDesktopObservation(observation);
        if (expected === undefined) {
          return { status: "partial", observation: desktopObservation, result: { kind: "cua-post-observation", exactTarget: true, complete: observation.complete }, reason: "CUA_EXPLICIT_READBACK_REQUIRED", missing: ["explicit expected visible consequence"] };
        }
        const targetChanged = input.execution.before !== undefined && targetAreaChanged(input.execution.before, observation, input.step);
        if (input.execution.before === undefined || !visibleConsequenceChanged(input.execution.before, observation, input.step, expected)) {
          return { status: "partial", observation: desktopObservation, result: { kind: "cua-post-observation", exactTarget: true, targetChanged: Boolean(targetChanged) } as JsonObject, reason: "CUA_EXPECTED_READBACK_NOT_NEW_AT_TARGET", missing: ["new expected visible value at the action target"] };
        }
        return {
          status: "confirmed",
          observation: desktopObservation,
          result: { kind: "cua-post-observation", exactTarget: true, complete: observation.complete },
          evidence: buildInspectionEvidence(this.environmentId, observation, input.step),
        };
      } catch (error) {
        return { status: "unconfirmed", reason: errorMessage(error), missing: [this.desktopMode ? "fresh authorized-desktop observation" : "fresh exact-window observation"] };
      } finally {
        // Verifier observation is independent readback, not a new facade
        // binding. Restore the action-bound observation so the next Host
        // review step does not become stale merely because verification read
        // the window once more.
        if (verificationObservation !== undefined) this.observations.delete(verificationObservation.observationId);
        if (previousObservation !== undefined && this.observations.has(previousObservation.observationId)) this.latestObservation = previousObservation;
      }
    }));
  }

  public async stop(taskId: string, _controlGeneration: number): Promise<DesktopStopResult> {
    const operations = this.active.get(taskId);
    if (operations === undefined || operations.size === 0) return { confirmed: true };
    const hasAction = [...operations].some((operation) => operation.kind === "action");
    for (const operation of operations) operation.controller.abort(new Error("CUA task stopped"));
    if (!hasAction) return { confirmed: true, reason: "CUA read operation cancelled before it could update the task" };
    return { confirmed: false, reason: "CUA stop requested; an in-flight or pre-dispatch desktop action is not yet confirmed stopped" };
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const operations of this.active.values()) for (const operation of operations) operation.controller.abort(new Error("CUA driver closed"));
    this.active.clear();
    this.coordinateInspectionCache.clear();
    this.desktopCoordinateObservations.clear();
    this.desktopPreviousObservations.clear();
    this.pendingDesktopPreviousObservation = undefined;
    await this.enqueue(async () => {
      const handle = this.handle;
      this.handle = undefined;
      if (handle !== undefined) await handle.close();
    });
  }

  private async ensureOpen(signal?: AbortSignal): Promise<CuaDaemonHandle> {
    this.assertNotClosed();
    if (this.handle !== undefined) return this.handle;
    if (this.opening !== undefined) return this.opening;
    this.opening = openCuaDaemon(this.options, signal).then(async (handle) => {
      try {
        const metadata = await handle.driver.metadata({ signal });
        if (this.options.driverFactory === undefined && metadata.driverVersion !== undefined && !SUPPORTED_CUA_DRIVER_VERSIONS.has(String(metadata.driverVersion))) throw new CuaError("CUA_SDK_VERSION_MISMATCH", "CUA driver version is not one of the Host-approved native CUA versions");
        this.handle = handle;
        return handle;
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    }).finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private async captureObservation(input: Pick<DesktopObserveRequest, "scope" | "query" | "includeScreenshot" | "postAction"> & { readonly task: { readonly taskId: string } }, signal: AbortSignal): Promise<CuaObservation> {
    const handle = this.requireHandle();
    const includeScreenshot = this.desktopMode || input.includeScreenshot === true;
    const query = typeof input.query === "string" && input.query.trim().length > 0 ? input.query.slice(0, MAX_QUERY_LENGTH) : undefined;
    const result = this.desktopMode
      ? await this.callTool("get_desktop_state", {
        session: handle.session,
        ...(this.maxImageDimension === undefined ? {} : { max_image_dimension: this.maxImageDimension }),
      }, signal)
      : await this.callTool("get_window_state", {
        session: handle.session,
        pid: this.currentTarget.pid,
        window_id: this.currentTarget.windowId,
        include_screenshot: includeScreenshot,
        max_elements: this.maxElements,
        max_depth: this.maxDepth,
        ...(this.maxImageDimension === undefined ? {} : { max_image_dimension: this.maxImageDimension }),
        ...(query === undefined ? {} : { query }),
      }, signal);
    // Some native SDK versions return a pending screenshot even after the
    // AbortSignal has fired. Do not let that late read replace the shared
    // latest observation after a paused task has already handed the desktop to
    // another task.
    signal.throwIfAborted();
    if (result.isError === true) throw new CuaError(result.errorCode ?? "CUA_OBSERVE_FAILED", resultErrorMessage(result));
    if (result.degraded === true) throw new CuaError("CUA_OBSERVE_DEGRADED", result.text ?? "CUA observation was degraded");
    const structured = parseStructuredJson(result);
    if (structured !== undefined) validateReportedIdentity(structured, this.currentTarget);
    const reportedForegroundWindow = this.desktopMode && structured !== undefined
      ? positiveInteger(structured.foreground_window_id ?? structured.foregroundWindowId)
      : undefined;
    const desktopForegroundWindow = this.desktopMode && this.options.driverFactory === undefined
      ? reportedForegroundWindow ?? await readForegroundWindow(signal).catch(() => undefined) ?? null
      : undefined;
    const screenshot = includeScreenshot ? extractScreenshot(result, structured) : undefined;
    const dimensions = screenshot === undefined ? undefined : pngDimensions(screenshot.dataBase64);
    const bounds = readBounds(structured);
    const width = dimensions?.width ?? bounds?.width ?? 1;
    const height = dimensions?.height ?? bounds?.height ?? 1;
    if (!validDimension(width) || !validDimension(height)) throw new CuaError("CUA_VIEWPORT_INVALID", "CUA did not return a valid window viewport");
    const observationId = `${this.environmentId}:o${++this.sequence}`;
    // Full-desktop CUA is intentionally screenshot + coordinate + key/mouse
    // only. Some native drivers may include incidental element data in their
    // desktop-state envelope; never project that UIA/control payload into the
    // model-visible observation. Exact-window compatibility may still expose
    // its bounded UIA snapshot.
    const elements = this.desktopMode ? [] : projectElements(structured, this.maxElements);
    const desktopRevision = this.desktopMode && structured !== undefined
      ? stringValue(structured.desktop_revision ?? structured.desktopRevision ?? structured.screen_revision ?? structured.screenRevision)
        ?? integerValue(structured.desktop_revision ?? structured.desktopRevision ?? structured.screen_revision ?? structured.screenRevision)
      : undefined;
    const observation: CuaObservation = {
      observationId,
      environmentId: this.environmentId,
      target: cloneTarget(this.currentTarget),
      capturedAt: new Date().toISOString(),
      viewport: { width, height, coordinateSpace: this.desktopMode ? "screen-pixels" : "window-local-screenshot-pixels" },
      complete: structured?.complete !== false && structured?.truncated !== true && structured?.degraded !== true,
      summary: this.desktopMode
        ? `CUA authorized desktop observation (screenshot${desktopForegroundWindow === undefined ? "" : ", foreground bound"})`
        : `CUA exact-window observation (${elements.length} bounded controls${includeScreenshot ? ", screenshot" : ""})`,
      fields: {
        ...(this.desktopMode
          ? { desktop: { displayId: this.options.displayId ?? "primary", width, height, ...(desktopForegroundWindow === undefined ? {} : { foregroundWindowId: desktopForegroundWindow }) } }
          : { window: { bounds: bounds === undefined ? {} : { width: bounds.width, height: bounds.height } } }),
        ...(desktopRevision === undefined ? {} : { desktopRevision }),
        ...(this.desktopMode ? {} : (stringValue(structured?.snapshot_id ?? structured?.snapshotId) === undefined ? {} : { snapshotId: stringValue(structured?.snapshot_id ?? structured?.snapshotId)! })),
        ...(this.desktopMode ? {} : (integerValue(structured?.ui_tree_revision ?? structured?.uiTreeRevision) === undefined ? {} : { uiTreeRevision: integerValue(structured?.ui_tree_revision ?? structured?.uiTreeRevision)! })),
        ...(this.desktopMode ? {} : (typeof structured?.tree_markdown === "string" ? { treeMarkdown: structured.tree_markdown.slice(0, 16_384) } : {})),
        ...(this.desktopMode ? {} : { elements }),
      },
      ...(screenshot === undefined ? {} : { screenshot: { ...screenshot, ...(dimensions === undefined ? {} : dimensions) } }),
    };
    this.observations.set(observationId, observation);
    this.latestObservation = observation;
    const previousDesktopObservation = input.postAction === true ? this.pendingDesktopPreviousObservation : undefined;
    this.pendingDesktopPreviousObservation = undefined;
    this.desktopCoordinateObservations.clear();
    this.desktopPreviousObservations.clear();
    if (previousDesktopObservation !== undefined) this.desktopPreviousObservations.set(observationId, previousDesktopObservation);
    this.trimObservations();
    return observation;
  }

  private async dispatch(operationId: string, observationId: string, action: Exclude<CuaAction, { kind: "switch" }>, signal: AbortSignal): Promise<DesktopActionResult> {
    try {
      if (isCoordinateTypeAction(action)) {
        // Native type_text consumes the foreground caret and may ignore an
        // optional point. Land on the already-authorized observed point first
        // so coordinate-only typing cannot silently fall back to an old caret.
        await this.assertTargetLive(signal);
        const point = action.point;
        if (point === undefined) throw new CuaError("CUA_POINT_FOCUS_REQUIRED", "CUA coordinate type focus requires an observed point");
        const focusResult = await this.callTool("click", actionArguments({ kind: "click", point, button: "left", count: 1 }, this.requireHandle().session, this.currentTarget, this.options.windowDeliveryMode ?? "foreground"), signal);
        if (focusResult.isError === true) throw new CuaError(focusResult.errorCode ?? "CUA_POINT_FOCUS_FAILED", resultErrorMessage(focusResult));
        if (this.desktopMode) await delay(100, { signal });
        await this.assertTargetLive(signal);
      }
      let result = await this.callTool(actionToolName(action), actionArguments(action, this.requireHandle().session, this.currentTarget, this.options.windowDeliveryMode ?? "foreground"), signal);
      if (shouldFallbackToPhysicalType(action, result)) {
        // CUA explicitly reports that no keyboard input was sent when the
        // element focus rung is unavailable. Revalidate the exact foreground
        // target, land on the same observed physical point once, then retry
        // literal input without the stale UIA identity. This click is not a
        // desktop-wide fallback: the point and target were checked above and
        // the native driver explicitly confirmed that no text was sent.
        await this.assertTargetLive(signal);
        const point = action.kind === "type" ? action.point : undefined;
        if (point === undefined) throw new CuaError("CUA_POINT_FOCUS_REQUIRED", "CUA physical type fallback requires the observed point");
        const focusResult = await this.callTool("click", actionArguments({ kind: "click", point, button: "left", count: 1 }, this.requireHandle().session, this.currentTarget, this.options.windowDeliveryMode ?? "foreground"), signal);
        if (focusResult.isError === true) throw new CuaError(focusResult.errorCode ?? "CUA_POINT_FOCUS_FAILED", resultErrorMessage(focusResult));
        await this.assertTargetLive(signal);
        const physicalAction = { ...action, elementIndex: undefined, elementToken: undefined, snapshotId: undefined, uiTreeRevision: undefined };
        result = await this.callTool("type_text", actionArguments(physicalAction, this.requireHandle().session, this.currentTarget, this.options.windowDeliveryMode ?? "foreground"), signal);
      }
      const receipt = receiptFromResult(result, operationId, action, this.currentTarget, this.desktopMode);
      return {
        status: receipt.status,
        operationId,
        observationId,
        receipt: receipt as unknown as JsonObject,
        ...(receipt.status === "performed" ? {} : { reason: receipt.message ?? "CUA action outcome is not confirmed" }),
      };
    } catch (error) {
      const dispatched = signal.aborted ? "possibly-dispatched" : "possibly-dispatched";
      const receipt: CuaActionReceipt = { status: dispatched, operationId, action: action.kind, target: cloneTarget(this.currentTarget), driverCode: errorCode(error), message: errorMessage(error) };
      return { status: dispatched, operationId, observationId, receipt: receipt as unknown as JsonObject, reason: receipt.message };
    }
  }

  private async executeSwitch(operationId: string, observationId: string, target: CuaWindowTarget, taskId: string, signal: AbortSignal): Promise<DesktopActionResult> {
    const selected = cloneTarget(target);
    try {
      await this.authorize({ operation: "switch", target: selected }, signal);
      await this.assertSpecificTargetLive(selected, signal, false);
      const result = await this.callTool("bring_to_front", { session: this.requireHandle().session, pid: selected.pid, window_id: selected.windowId }, signal);
      if (result.isError === true) {
        const receipt: CuaActionReceipt = { status: classifyError(result.errorCode), operationId, action: "switch", target: selected, driverCode: result.errorCode, message: resultErrorMessage(result) };
        return { status: receipt.status, operationId, observationId, receipt: receipt as unknown as JsonObject, reason: receipt.message };
      }
      this.currentTarget = selected;
      this.foregroundPrimed = true;
      await this.assertSpecificTargetLive(selected, signal, true);
      this.latestObservation = undefined;
      this.observations.clear();
      const receipt: CuaActionReceipt = { status: "performed", operationId, action: "switch", target: selected, message: "CUA activated the explicitly selected window" };
      return { status: "performed", operationId, observationId, receipt: receipt as unknown as JsonObject };
    } catch (error) {
      const receipt: CuaActionReceipt = { status: "not-dispatched", operationId, action: "switch", target: selected, driverCode: errorCode(error), message: errorMessage(error) };
      return { status: "not-dispatched", operationId, observationId, receipt: receipt as unknown as JsonObject, reason: receipt.message };
    } finally {
      void taskId;
    }
  }

  private async executeDesktopSwitch(operationId: string, observationId: string, direction: "next" | "previous", signal: AbortSignal): Promise<DesktopActionResult> {
    const action: CuaAction = { kind: "switch", direction };
    try {
      await this.authorize({ operation: "switch", action, target: this.currentTarget }, signal);
      await this.assertTargetLive(signal);
      const result = await this.callTool("hotkey", actionArguments({ kind: "press", key: "tab", modifiers: direction === "previous" ? ["alt", "shift"] : ["alt"] }, this.requireHandle().session, this.currentTarget, "foreground"), signal);
      if (result.isError === true) {
        const receipt: CuaActionReceipt = { status: classifyError(result.errorCode), operationId, action: "switch", target: cloneTarget(this.currentTarget), driverCode: result.errorCode, message: resultErrorMessage(result) };
        return { status: receipt.status, operationId, observationId, receipt: receipt as unknown as JsonObject, reason: receipt.message };
      }
      const receipt: CuaActionReceipt = { status: "performed", operationId, action: "switch", target: cloneTarget(this.currentTarget), message: `CUA switched foreground application (${direction})` };
      const previous = this.observations.get(observationId);
      const after = await this.captureObservation({ task: { taskId: "desktop-switch" }, scope: "workspace", includeScreenshot: true }, signal);
      if (previous !== undefined) this.desktopPreviousObservations.set(after.observationId, previous);
      return { status: "performed", operationId, observationId, receipt: receipt as unknown as JsonObject, after: toDesktopObservation(after) };
    } catch (error) {
      const receipt: CuaActionReceipt = { status: signal.aborted ? "possibly-dispatched" : "not-dispatched", operationId, action: "switch", target: cloneTarget(this.currentTarget), driverCode: errorCode(error), message: errorMessage(error) };
      return { status: receipt.status, operationId, observationId, receipt: receipt as unknown as JsonObject, reason: receipt.message };
    }
  }

  private actionFromStep(step: ActStepProposal): CuaAction | undefined {
    const args = step.arguments;
    switch (step.action) {
      case "click": {
        const explicitPoint = pointFromStep(step);
        const button = stringValue(args.button);
        const count = integerValue(args.count);
        if (button !== undefined && button !== "left" && button !== "right" && button !== "middle") return undefined;
        if (count !== undefined && (count < 1 || count > 3)) return undefined;
        const identity = this.elementIdentityForStep(step);
        if (identity.requested && identity.element === undefined && explicitPoint === undefined && step.target.reference !== undefined && step.target.reference !== "current-focus") return undefined;
        const elementIndex = identity.elementIndex;
        const elementToken = identity.elementToken;
        const point = explicitPoint ?? elementCenter(identity.element) ?? (elementIndex === undefined && elementToken === undefined ? undefined : { x: 0, y: 0 });
        if (point === undefined) return undefined;
        const snapshotId = stringValue(args.snapshotId) ?? stringValue(identity.element?.snapshotId);
        const uiTreeRevision = integerValue(args.uiTreeRevision) ?? integerValue(this.latestObservation?.fields.uiTreeRevision);
        return { kind: "click", point, ...(button === undefined ? {} : { button }), ...(count === undefined ? {} : { count: count as 1 | 2 | 3 }), ...(elementIndex === undefined ? {} : { elementIndex }), ...(elementToken === undefined ? {} : { elementToken }), ...(snapshotId === undefined ? {} : { snapshotId }), ...(uiTreeRevision === undefined ? {} : { uiTreeRevision }) };
      }
      case "type": {
        const text = stringValue(args.text);
        if (text === undefined || text.length > MAX_TEXT_LENGTH) return undefined;
        const explicitPoint = pointFromStep(step);
        const identity = this.elementIdentityForStep(step);
        if (identity.requested && identity.element === undefined && explicitPoint === undefined && step.target.reference !== undefined && step.target.reference !== "current-focus") return undefined;
        const point = explicitPoint ?? elementCenter(identity.element);
        const requestedFocus = stringValue(args.focus ?? args.focusMode)?.toLocaleLowerCase();
        const focusMode = requestedFocus === undefined
          ? (point === undefined && step.target.reference === "current-focus" ? "current" : point === undefined ? undefined : "point")
          : requestedFocus === "current" || requestedFocus === "point" ? requestedFocus : undefined;
        if (focusMode === undefined && requestedFocus !== undefined || focusMode === undefined && !identity.requested) return undefined;
        if (focusMode === "current" && point !== undefined) return undefined;
        if (focusMode === "point" && point === undefined) return undefined;
        const elementIndex = identity.elementIndex;
        const elementToken = identity.elementToken;
        const snapshotId = stringValue(args.snapshotId) ?? stringValue(identity.element?.snapshotId);
        const uiTreeRevision = integerValue(args.uiTreeRevision) ?? integerValue(this.latestObservation?.fields.uiTreeRevision);
        const delayMs = integerValue(args.delayMs);
        const literal = typeof args.literal === "boolean" ? args.literal : undefined;
        return { kind: "type", text, ...(point === undefined ? {} : { point }), ...(focusMode === undefined ? {} : { focusMode }), ...(elementIndex === undefined ? {} : { elementIndex }), ...(elementToken === undefined ? {} : { elementToken }), ...(snapshotId === undefined ? {} : { snapshotId }), ...(uiTreeRevision === undefined ? {} : { uiTreeRevision }), ...(delayMs === undefined ? {} : { delayMs }), ...(literal === undefined ? {} : { literal }) };
      }
      case "press": {
        const key = stringValue(args.key);
        const modifiers = args.modifiers;
        if (key === undefined || !isAllowedKeyCombo(key, modifiers, this.desktopMode)) return undefined;
        const identity = this.elementIdentityForStep(step);
        const explicitPoint = pointFromStep(step);
        if (identity.requested && identity.element === undefined && explicitPoint === undefined && step.target.reference !== undefined && step.target.reference !== "current-focus") return undefined;
        const point = explicitPoint ?? elementCenter(identity.element);
        const elementIndex = identity.elementIndex;
        const elementToken = identity.elementToken;
        const snapshotId = stringValue(args.snapshotId) ?? stringValue(identity.element?.snapshotId);
        const uiTreeRevision = integerValue(args.uiTreeRevision) ?? integerValue(this.latestObservation?.fields.uiTreeRevision);
        return { kind: "press", key, ...(Array.isArray(modifiers) ? { modifiers } : {}), ...(point === undefined ? {} : { point }), ...(elementIndex === undefined ? {} : { elementIndex }), ...(elementToken === undefined ? {} : { elementToken }), ...(snapshotId === undefined ? {} : { snapshotId }), ...(uiTreeRevision === undefined ? {} : { uiTreeRevision }) };
      }
      case "scroll": {
        const direction = stringValue(args.direction);
        const point = pointFromStep(step);
        const amount = integerValue(args.amount) ?? 3;
        const by = stringValue(args.by);
        if ((direction !== "up" && direction !== "down" && direction !== "left" && direction !== "right") || amount < 1 || amount > MAX_SCROLL_AMOUNT || (by !== undefined && by !== "line" && by !== "page")) return undefined;
        return { kind: "scroll", ...(point === undefined ? {} : { point }), direction, amount, ...(by === undefined ? {} : { by }) };
      }
      case "hover": {
        const point = pointFromStep(step);
        return point === undefined ? undefined : { kind: "hover", point };
      }
      case "drag": {
        const from = pointFromPairStep(args, step.target.from?.coordinates, "fromX", "fromY");
        const to = pointFromPairStep(args, step.target.to?.coordinates, "toX", "toY");
        if (from === undefined || to === undefined) return undefined;
        const durationMs = integerValue(args.durationMs);
        const steps = integerValue(args.steps);
        if (durationMs !== undefined && (durationMs < 0 || durationMs > 10_000) || steps !== undefined && (steps < 1 || steps > 200)) return undefined;
        return { kind: "drag", from, to, ...(durationMs === undefined ? {} : { durationMs }), ...(steps === undefined ? {} : { steps }) };
      }
      case "focus": return { kind: "focus" };
      case "switch": {
        if (this.desktopMode) {
          const direction = stringValue(args.direction)?.toLocaleLowerCase();
          return { kind: "switch", direction: direction === "previous" ? "previous" : "next" };
        }
        const ref = stringValue(args.windowRef) ?? step.target.reference;
        if (ref === undefined) return undefined;
        const target = this.windowRefs.get(ref);
        return target === undefined ? undefined : { kind: "switch", target };
      }
      default: return undefined;
    }
  }

  private elementIdentityForStep(step: ActStepProposal): {
    readonly requested: boolean;
    readonly element?: Record<string, unknown>;
    readonly elementIndex?: number;
    readonly elementToken?: string;
  } {
    const hasArgumentIdentity = integerValue(step.arguments.elementIndex) !== undefined || stringValue(step.arguments.elementToken) !== undefined;
    const hasReferenceIdentity = typeof step.target.reference === "string" && step.target.reference !== "current-focus";
    const requested = hasArgumentIdentity || hasReferenceIdentity;
    if (!requested) return { requested: false };
    const element = this.latestObservation === undefined ? undefined : elementForStep(this.latestObservation, step);
    const elementIndex = integerValue(step.arguments.elementIndex) ?? integerValue(element?.elementIndex);
    const elementToken = stringValue(step.arguments.elementToken) ?? stringValue(element?.elementToken);
    return {
      requested: true,
      ...(element === undefined ? {} : { element }),
      ...(elementIndex === undefined ? {} : { elementIndex }),
      ...(elementToken === undefined ? {} : { elementToken }),
    };
  }

  private async assertTargetLive(signal?: AbortSignal): Promise<void> {
    if (this.desktopMode) {
      this.requireHandle();
      return;
    }
    return this.assertSpecificTargetLive(this.currentTarget, signal, (this.options.windowDeliveryMode ?? "foreground") === "foreground");
  }

  private async ensureForegroundForOpen(signal?: AbortSignal): Promise<void> {
    if (this.desktopMode) return;
    if (this.foregroundPrimed || (this.options.windowDeliveryMode ?? "foreground") !== "foreground") return;
    await this.assertSpecificTargetLive(this.currentTarget, signal, false);
    const handle = this.requireHandle();
    const result = await this.callTool("bring_to_front", { session: handle.session, pid: this.currentTarget.pid, window_id: this.currentTarget.windowId }, signal);
    if (result.isError === true) throw new CuaError(result.errorCode ?? "CUA_TARGET_FOCUS_FAILED", resultErrorMessage(result));
    await this.assertForegroundWithRetry(signal);
    this.foregroundPrimed = true;
  }

  /** Review may be delayed by a model turn; refocus only this exact approved target before fresh inspection. */
  private async ensureInspectionForeground(signal?: AbortSignal): Promise<void> {
    if (this.desktopMode) {
      await this.assertTargetLive(signal);
      return;
    }
    // Inspection must not steal focus after the user or another authorized
    // component moved away. A fresh explicit focus/switch step is required
    // before any later action can be inspected or dispatched.
    await this.assertTargetLive(signal);
  }

  private async assertForegroundWithRetry(signal?: AbortSignal): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await this.assertTargetLive(signal);
        return;
      } catch (error) {
        lastError = error;
        if (!(error instanceof CuaError) || error.code !== "CUA_TARGET_NOT_FOREGROUND" || attempt === 7) throw error;
        await delay(50, signal === undefined ? undefined : { signal });
      }
    }
    throw lastError instanceof Error ? lastError : new CuaError("CUA_TARGET_NOT_FOREGROUND", "CUA target is not foreground");
  }

  private async currentDesktopCoordinateBinding(cached: CuaObservation, signal: AbortSignal): Promise<boolean> {
    if (this.pendingDesktopPreviousObservation?.observationId === cached.observationId) return false;
    if (!await this.desktopForegroundStillBound(cached, signal)) return false;
    return cached.viewport !== undefined
      && cached.viewport.width > 0
      && cached.viewport.height > 0;
  }

  private async captureWindowCoordinateInspection(cached: CuaObservation, points: readonly CuaPoint[], forceFresh: boolean | undefined, signal: AbortSignal): Promise<boolean> {
    const existingWindowFrame = this.desktopCoordinateObservations.get(cached.observationId);
    const previousWindowFrame = this.desktopPreviousObservations.get(cached.observationId);
    if (existingWindowFrame !== undefined) {
      if (previousWindowFrame !== undefined && coordinateBindingChanged(previousWindowFrame, cached, points)) return false;
      return !coordinateBindingChanged(cached, existingWindowFrame, points);
    }
    const coordinateKey = coordinateInspectionKey(cached.observationId, points);
    const cachedCheck = forceFresh ? undefined : this.coordinateInspectionCache.get(coordinateKey);
    if (cachedCheck !== undefined && Date.now() - cachedCheck.checkedAt <= 10_000) return cachedCheck.current;
    const fresh = await this.captureObservation({ task: { taskId: "coordinate-inspection" }, scope: "window", includeScreenshot: true }, signal);
    try {
      return (previousWindowFrame === undefined || !coordinateBindingChanged(previousWindowFrame, cached, points))
        && !coordinateBindingChanged(cached, fresh, points);
    } finally {
      this.latestObservation = cached;
      this.observations.delete(fresh.observationId);
    }
  }

  private async desktopForegroundStillBound(frame: CuaObservation, signal: AbortSignal): Promise<boolean> {
    if (!this.desktopMode || this.options.driverFactory !== undefined) return true;
    const expected = desktopForegroundOf(frame);
    if (expected === undefined || expected === null) return false;
    try {
      return (await readForegroundWindow(signal)) === expected;
    } catch {
      return false;
    }
  }

  private async assertSpecificTargetLive(target: CuaWindowTarget, signal: AbortSignal | undefined, requireForeground: boolean): Promise<void> {
    const handle = this.requireHandle();
    // Use the window-manager inventory for the pre-dispatch identity check.
    // A bounded get_window_state here would replace CUA's element-token cache
    // and make an otherwise fresh observed token stale before dispatch.
    const result = await this.callTool("list_windows", { session: handle.session, ...(requireForeground ? {} : { pid: target.pid }), on_screen_only: false }, signal);
    if (result.isError === true) throw new CuaError(result.errorCode ?? "CUA_TARGET_NOT_LIVE", resultErrorMessage(result));
    const structured = parseStructuredJson(result);
    const windows = structured?.windows;
    const windowRecords = Array.isArray(windows) ? windows.filter(isRecord) : [];
    const exact = windowRecords.find((candidate) => positiveInteger(candidate.pid) === target.pid && positiveInteger(candidate.window_id ?? candidate.windowId) === target.windowId);
    if (exact === undefined) throw new CuaError("CUA_TARGET_NOT_LIVE", "CUA target window is no longer present");
    if (exact.is_on_screen === false || exact.minimized === true) throw new CuaError("CUA_TARGET_NOT_VISIBLE", "CUA target is no longer visible");
    if (requireForeground && this.options.driverFactory === undefined) {
      const foregroundWindow = await readForegroundWindow(signal);
      if (foregroundWindow !== target.windowId) throw new CuaError("CUA_TARGET_NOT_FOREGROUND", "CUA target is no longer the approved foreground window");
    }
    const bounds = readBounds(exact);
    const previous = this.latestObservation;
    if (bounds !== undefined && previous !== undefined && sameTarget(previous.target, target) && (Math.abs(bounds.width - previous.viewport.width) > GEOMETRY_TOLERANCE_PX || Math.abs(bounds.height - previous.viewport.height) > GEOMETRY_TOLERANCE_PX)) {
      throw new CuaError("CUA_TARGET_GEOMETRY_CHANGED", "CUA target geometry changed since the last observation");
    }
  }

  private async listWindowsRaw(signal?: AbortSignal): Promise<readonly CuaWindowRecord[]> {
    const result = await this.callTool("list_windows", { session: this.requireHandle().session, on_screen_only: false }, signal);
    if (result.isError === true) throw new CuaError(result.errorCode ?? "CUA_WINDOW_LIST_FAILED", resultErrorMessage(result));
    const structured = parseStructuredJson(result);
    const values = structured?.windows;
    if (!Array.isArray(values)) return [];
    return values.flatMap((value): CuaWindowRecord[] => {
      if (!isRecord(value)) return [];
      const pid = positiveInteger(value.pid);
      const windowId = positiveInteger(value.window_id ?? value.windowId);
      if (pid === undefined || windowId === undefined) return [];
      const bounds = readBounds(value);
      return [{ pid, windowId, ...(stringValue(value.title) === undefined ? {} : { title: stringValue(value.title) }), ...(stringValue(value.app_name ?? value.appName) === undefined ? {} : { appName: stringValue(value.app_name ?? value.appName) }), isOnScreen: value.is_on_screen === true, minimized: value.minimized === true, ...(bounds === undefined ? {} : { bounds }) }];
    });
  }

  private async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CuaSdkToolResult> {
    signal?.throwIfAborted();
    return this.requireHandle().driver.callTool(name, JSON.stringify(args), signal === undefined ? undefined : { signal });
  }

  private requireHandle(): CuaDaemonHandle {
    if (this.handle === undefined) throw new CuaError("CUA_SESSION_NOT_OPEN", "CUA session is not open");
    return this.handle;
  }

  private async authorize(context: Parameters<CuaAuthorizer>[0], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!await this.authorizer(context, signal)) throw new CuaError("CUA_AUTHORIZATION_DENIED", "Host authorization did not permit this CUA operation");
  }

  private trimObservations(): void {
    while (this.observations.size > 8) {
      const first = this.observations.keys().next().value as string | undefined;
      if (first === undefined) return;
      this.observations.delete(first);
    }
  }

  private assertNotClosed(): void {
    if (this.closed) throw new CuaError("CUA_DRIVER_CLOSED", "CUA driver is closed");
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationTail.then(operation, operation);
    this.operationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private runTask<T>(taskId: string, kind: ActiveOperation["kind"], parent: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const abort = (): void => controller.abort(parent.reason);
    if (parent.aborted) abort(); else parent.addEventListener("abort", abort, { once: true });
    const active: ActiveOperation = { controller, kind };
    const operations = this.active.get(taskId) ?? new Set<ActiveOperation>();
    operations.add(active);
    this.active.set(taskId, operations);
    return operation(controller.signal).finally(() => {
      parent.removeEventListener("abort", abort);
      operations.delete(active);
      if (operations.size === 0) this.active.delete(taskId);
    });
  }
}

type ActiveOperation = {
  readonly controller: AbortController;
  readonly kind: "read" | "action";
};

export const CuaDriverComputer = CuaDesktopDriver;

export class CuaError extends Error {
  public constructor(public readonly code: string, message = code) {
    super(message);
    this.name = "CuaError";
  }
}

function validateOptions(options: CuaDesktopOptions): void {
  if (!options || typeof options !== "object") throw new Error("CUA_OPTIONS_REQUIRED");
  if (typeof options.driverExecutablePath !== "string" || options.driverExecutablePath.trim() === "") throw new Error("CUA_DRIVER_EXECUTABLE_REQUIRED");
  if (typeof options.sdkEntryPath !== "string" || options.sdkEntryPath.trim() === "") throw new Error("CUA_SDK_ENTRY_REQUIRED");
  if (options.desktopMode !== true) {
    if (options.target === undefined) throw new Error("CUA_EXPLICIT_WINDOW_TARGET_REQUIRED");
    validateTarget(options.target);
  }
}

function validateTarget(target: CuaWindowTarget): void {
  if (!target || !Number.isSafeInteger(target.pid) || target.pid <= 0 || !Number.isSafeInteger(target.windowId) || target.windowId <= 0) throw new Error("CUA_EXPLICIT_WINDOW_TARGET_REQUIRED");
}

function cloneTarget(target: CuaWindowTarget): CuaWindowTarget {
  return { pid: target.pid, windowId: target.windowId, ...(target.displayName === undefined ? {} : { displayName: target.displayName }), ...(target.kind === undefined ? {} : { kind: target.kind }), ...(target.displayId === undefined ? {} : { displayId: target.displayId }) };
}

function sameTarget(left: CuaWindowTarget, right: CuaWindowTarget): boolean {
  return left.pid === right.pid && left.windowId === right.windowId;
}

function samePublicTarget(publicTarget: DesktopObservation["target"], environmentId: string, target: CuaWindowTarget): boolean {
  return publicTarget.identity === targetDigest(environmentId, target);
}

function targetDigest(environmentId: string, target: CuaWindowTarget): string {
  return `target:${createHash("sha256").update(`${environmentId}:${target.kind ?? "window"}:${target.displayId ?? ""}:${target.pid}:${target.windowId}`).digest("hex").slice(0, 24)}`;
}

function boundedInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  return value === undefined ? fallback : Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

function pointFromStep(step: ActStepProposal): CuaPoint | undefined {
  const fromArguments = pointFromArguments(step.arguments);
  const fromTarget = step.target.coordinates === undefined ? undefined : point(step.target.coordinates[0], step.target.coordinates[1]);
  if (fromArguments !== undefined && fromTarget !== undefined && !samePoint(fromArguments, fromTarget)) return undefined;
  return fromArguments ?? fromTarget;
}

function pointFromArguments(args: JsonObject): CuaPoint | undefined {
  const x = finiteNumber(args.x);
  const y = finiteNumber(args.y);
  return x === undefined || y === undefined ? undefined : point(x, y);
}

function pointFromPair(args: JsonObject, xName: string, yName: string): CuaPoint | undefined {
  const x = finiteNumber(args[xName]);
  const y = finiteNumber(args[yName]);
  return x === undefined || y === undefined ? undefined : point(x, y);
}

function pointFromPairStep(args: JsonObject, targetCoordinates: readonly [number, number] | undefined, xName: string, yName: string): CuaPoint | undefined {
  const fromArguments = pointFromPair(args, xName, yName);
  const fromTarget = targetCoordinates === undefined ? undefined : point(targetCoordinates[0], targetCoordinates[1]);
  if (fromArguments !== undefined && fromTarget !== undefined && !samePoint(fromArguments, fromTarget)) return undefined;
  return fromArguments ?? fromTarget;
}

function point(x: number, y: number): CuaPoint | undefined {
  return x >= 0 && y >= 0 && x <= MAX_COORDINATE && y <= MAX_COORDINATE ? { x, y } : undefined;
}

function samePoint(left: CuaPoint, right: CuaPoint): boolean {
  return left.x === right.x && left.y === right.y;
}

function coordinatePointsForStep(step: ActStepProposal): readonly CuaPoint[] {
  if (step.action === "drag") {
    const from = pointFromPairStep(step.arguments, step.target.from?.coordinates, "fromX", "fromY");
    const to = pointFromPairStep(step.arguments, step.target.to?.coordinates, "toX", "toY");
    return from === undefined || to === undefined ? [] : [from, to];
  }
  const point = pointFromStep(step);
  return point === undefined ? [] : [point];
}

function coordinateInspectionKey(observationId: string, points: readonly CuaPoint[]): string {
  return `${observationId}:${points.map((point) => `${point.x},${point.y}`).join(";")}`;
}

function stepHasElementIdentity(step: ActStepProposal): boolean {
  return integerValue(step.arguments.elementIndex) !== undefined
    || stringValue(step.arguments.elementToken) !== undefined
    || typeof step.target.reference === "string" && step.target.reference !== "current-focus";
}

function isCoordinateOnlyAction(action: CuaAction): boolean {
  switch (action.kind) {
    case "click": return action.elementToken === undefined && action.elementIndex === undefined;
    case "type": return action.focusMode !== "current" && action.point !== undefined && action.elementToken === undefined && action.elementIndex === undefined;
    case "press": return action.point !== undefined && action.elementToken === undefined && action.elementIndex === undefined;
    case "scroll": return action.point !== undefined;
    case "hover": return true;
    case "drag": return true;
    default: return false;
  }
}

function desktopActionInvalidatesCoordinateFrame(action: CuaAction, effect: ActStepProposal["effect"]): boolean {
  // Pointer movement, scrolling, key presses, and explicit side effects can
  // change the visible foreground surface. A plain draft text write keeps the
  // same focused field binding, so it does not force another full screenshot.
  return action.kind === "click"
    || action.kind === "press"
    || action.kind === "scroll"
    || action.kind === "drag"
    || effect === "commit"
    || effect === "unknown";
}

interface ObservationViewportLike {
  readonly width: number;
  readonly height: number;
}

interface ObservationLike {
  readonly fields: JsonObject;
  readonly viewport?: ObservationViewportLike;
  readonly screenshot?: { readonly dataBase64: string; readonly width?: number; readonly height?: number; readonly mediaType?: string };
}

function coordinateBindingChanged(before: ObservationLike, after: ObservationLike, points: readonly CuaPoint[]): boolean {
  if (before.viewport === undefined || after.viewport === undefined || before.viewport.width !== after.viewport.width || before.viewport.height !== after.viewport.height) return true;
  const beforeRevision = desktopRevisionOf(before);
  const afterRevision = desktopRevisionOf(after);
  if (beforeRevision !== undefined && afterRevision !== undefined && beforeRevision !== afterRevision) return true;
  for (const point of points) {
    if (point.x < 0 || point.y < 0 || point.x >= after.viewport.width || point.y >= after.viewport.height) return true;
    const pixelDifference = screenshotNeighborhoodDifference(before.screenshot, after.screenshot, point);
    if (pixelDifference !== undefined) {
      // A blinking caret or a one-pixel focus marker is not a new overlay.
      // Require a material local change before invalidating a coordinate
      // binding; larger overlays still fail closed.
      if (pixelDifference > 4) return true;
      continue;
    }
    // If the native driver cannot provide a decodable PNG neighborhood, a
    // changed screenshot is still evidence that the old coordinate frame may
    // be stale. Failing closed here is safer than dispatching into an
    // unverified overlay or newly focused application.
    if (before.screenshot?.dataBase64 !== undefined && after.screenshot?.dataBase64 !== undefined
      && before.screenshot.dataBase64 !== after.screenshot.dataBase64) return true;
    if (localElementsFingerprint(before, point) !== localElementsFingerprint(after, point)) return true;
  }
  return false;
}

function desktopRevisionOf(observation: ObservationLike): string | number | undefined {
  const value = observation.fields.desktopRevision;
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

function desktopForegroundOf(observation: ObservationLike): number | null | undefined {
  const desktop = observation.fields.desktop;
  if (!isRecord(desktop)) return undefined;
  const value = desktop.foregroundWindowId;
  return value === null ? null : positiveInteger(value);
}

function visibleConsequenceChanged(before: ObservationLike, after: ObservationLike, step: ActStepProposal, expected: string): boolean {
  if (observationContains(before, expected) || !observationContains(after, expected)) return false;
  const points = coordinatePointsForStep(step);
  if (points.length > 0) {
    return points.some((point) => {
      const pixelDifference = screenshotNeighborhoodDifference(before.screenshot, after.screenshot, point);
      if (pixelDifference !== undefined) return pixelDifference > 0.5;
      return localElementsFingerprint(before, point) !== localElementsFingerprint(after, point)
        && localElementsContain(after, point, expected);
    });
  }
  return localElementsContainAny(after, expected) && localElementsFingerprint(before, undefined) !== localElementsFingerprint(after, undefined);
}

function targetAreaChanged(before: ObservationLike, after: ObservationLike, step: ActStepProposal): boolean {
  const points = coordinatePointsForStep(step);
  if (points.length === 0) return localElementsFingerprint(before, undefined) !== localElementsFingerprint(after, undefined);
  return points.some((point) => {
    const pixelDifference = screenshotNeighborhoodDifference(before.screenshot, after.screenshot, point);
    if (pixelDifference !== undefined) return pixelDifference > 0.5;
    return localElementsFingerprint(before, point) !== localElementsFingerprint(after, point);
  });
}

function localElementsContain(observation: ObservationLike, point: CuaPoint, expected: string): boolean {
  const values = elementsAtPoint(observation, point);
  return values.some((value) => typeof value.value === "string" && value.value.includes(expected));
}

function localElementsContainAny(observation: ObservationLike, expected: string): boolean {
  const values = elementsFromObservation(observation);
  return values.some((value) => typeof value.value === "string" && value.value.includes(expected));
}

function localElementsFingerprint(observation: ObservationLike, point: CuaPoint | undefined): string {
  const values = point === undefined ? elementsFromObservation(observation) : elementsAtPoint(observation, point);
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function elementsFromObservation(observation: ObservationLike): readonly Record<string, unknown>[] {
  const elements = observation.fields.elements;
  return Array.isArray(elements) ? elements.filter(isRecord) : [];
}

function elementsAtPoint(observation: ObservationLike, point: CuaPoint): readonly Record<string, unknown>[] {
  return elementsFromObservation(observation).filter((value) => {
    const frame = isRecord(value.frame) ? value.frame : undefined;
    if (frame === undefined) return false;
    const left = finiteNumber(frame.x);
    const top = finiteNumber(frame.y);
    const width = finiteNumber(frame.width ?? frame.w);
    const height = finiteNumber(frame.height ?? frame.h);
    return left !== undefined && top !== undefined && width !== undefined && height !== undefined
      && point.x >= left && point.y >= top && point.x < left + width && point.y < top + height;
  });
}

function screenshotNeighborhoodDifference(before: ObservationLike["screenshot"], after: ObservationLike["screenshot"], point: CuaPoint): number | undefined {
  const beforeProfile = screenshotNeighborhoodProfile(before, point);
  const afterProfile = screenshotNeighborhoodProfile(after, point);
  if (beforeProfile === undefined || afterProfile === undefined || beforeProfile.length !== afterProfile.length) return undefined;
  if (beforeProfile.length === 0) return 0;
  let difference = 0;
  for (let index = 0; index < beforeProfile.length; index += 1) difference += Math.abs(beforeProfile[index]! - afterProfile[index]!);
  return difference / beforeProfile.length;
}

function screenshotNeighborhoodProfile(screenshot: ObservationLike["screenshot"], point: CuaPoint): readonly number[] | undefined {
  if (screenshot === undefined || screenshot.mediaType !== undefined && screenshot.mediaType !== "image/png") return undefined;
  let bytes: Buffer;
  try { bytes = Buffer.from(screenshot.dataBase64, "base64"); } catch { return undefined; }
  if (bytes.length < 33 || bytes.toString("ascii", 1, 4) !== "PNG") return undefined;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) return undefined;
    if (type === "IHDR" && length >= 13) {
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === "IDAT") idat.push(bytes.subarray(dataStart, dataEnd));
    offset = dataEnd + 4;
    if (type === "IEND") break;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (width <= 0 || height <= 0 || bitDepth !== 8 || channels === 0 || interlace !== 0 || point.x >= width || point.y >= height || idat.length === 0) return undefined;
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(idat)); } catch { return undefined; }
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return undefined;
  const radius = 12;
  const blockSize = 4;
  const samples = new Map<string, { readonly sums: number[]; count: number }>();
  let previous = Buffer.alloc(stride);
  let rawOffset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[rawOffset++]!;
    const source = raw.subarray(rawOffset, rawOffset + stride);
    rawOffset += stride;
    const current = Buffer.alloc(stride);
    for (let index = 0; index < stride; index += 1) {
      const left = index >= channels ? current[index - channels]! : 0;
      const up = previous[index]!;
      const upperLeft = index >= channels ? previous[index - channels]! : 0;
      const value = source[index]!;
      current[index] = filter === 0 ? value
        : filter === 1 ? (value + left) & 0xff
          : filter === 2 ? (value + up) & 0xff
            : filter === 3 ? (value + Math.floor((left + up) / 2)) & 0xff
              : filter === 4 ? (value + paeth(left, up, upperLeft)) & 0xff
                : value;
    }
    if (Math.abs(y - point.y) <= radius) {
      const startX = Math.max(0, point.x - radius);
      const endX = Math.min(width - 1, point.x + radius);
      for (let x = startX; x <= endX; x += 1) {
        const key = `${Math.floor((x - (point.x - radius)) / blockSize)}:${Math.floor((y - (point.y - radius)) / blockSize)}`;
        const sample = samples.get(key) ?? { sums: Array.from({ length: channels }, () => 0), count: 0 };
        const pixelOffset = x * channels;
        for (let channel = 0; channel < channels; channel += 1) sample.sums[channel] = sample.sums[channel]! + current[pixelOffset + channel]!;
        sample.count += 1;
        samples.set(key, sample);
      }
    }
    previous = current;
  }
  return [...samples.entries()].sort(([left], [right]) => left.localeCompare(right)).flatMap(([, sample]) => sample.sums.map((sum) => Math.floor(sum / sample.count)));
}

function paeth(left: number, up: number, upperLeft: number): number {
  const estimate = left + up - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const upperLeftDistance = Math.abs(estimate - upperLeft);
  return leftDistance <= upDistance && leftDistance <= upperLeftDistance ? left : upDistance <= upperLeftDistance ? up : upperLeft;
}

function coordinatesWithinObservation(action: CuaAction, viewport: DesktopObservation["viewport"] | undefined): boolean {
  if (viewport === undefined) return true;
  const valid = (candidate: CuaPoint | undefined): boolean => candidate === undefined || (candidate.x >= 0 && candidate.y >= 0 && candidate.x < viewport.width && candidate.y < viewport.height);
  switch (action.kind) {
    case "click":
    case "type":
    case "press":
    case "scroll":
    case "hover": return valid(action.point);
    case "drag": return valid(action.from) && valid(action.to);
    default: return true;
  }
}

function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

const ALLOWED_PRESS_KEYS = new Set([
  "return", "enter", "tab", "escape", "esc", "space", "backspace", "delete", "home", "end",
  "pageup", "pagedown", "insert", "up", "down", "left", "right", "capslock", "numlock",
]);
const ALLOWED_MODIFIERS = new Set(["ctrl", "control", "shift", "alt", "menu"]);

function isAllowedKeyCombo(key: string, rawModifiers: JsonValue | undefined, allowDesktopSwitcher = false): boolean {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) return false;
  const normalizedKey = key.toLowerCase();
  if (!(/^[a-z0-9]$/u.test(normalizedKey) || ALLOWED_PRESS_KEYS.has(normalizedKey) || /^f(?:[1-9]|1[0-2])$/u.test(normalizedKey))) return false;
  if (rawModifiers === undefined) return true;
  if (!Array.isArray(rawModifiers) || rawModifiers.length > 2) return false;
  const modifiers = rawModifiers.map((value) => typeof value === "string" ? value.toLowerCase() : "");
  if (modifiers.some((value) => !ALLOWED_MODIFIERS.has(value)) || new Set(modifiers).size !== modifiers.length) return false;
  const hasAlt = modifiers.includes("alt") || modifiers.includes("menu");
  const hasCtrl = modifiers.includes("ctrl") || modifiers.includes("control");
  const hasShift = modifiers.includes("shift");
  if (hasAlt && (normalizedKey === "f4" || normalizedKey === "escape" || normalizedKey === "esc" || normalizedKey === "tab" && !allowDesktopSwitcher)) return false;
  if (hasCtrl && hasAlt && normalizedKey === "delete") return false;
  if (hasCtrl && hasShift && normalizedKey === "escape") return false;
  return true;
}

function actionToolName(action: Exclude<CuaAction, { kind: "switch" }>): string {
  switch (action.kind) {
    case "click": return "click";
    case "type": return "type_text";
    case "press": return action.modifiers === undefined || action.modifiers.length === 0 ? "press_key" : "hotkey";
    case "scroll": return "scroll";
    case "hover": return "move_mouse";
    case "drag": return "drag";
    case "focus": return "bring_to_front";
  }
}

function isCoordinateTypeAction(action: Exclude<CuaAction, { kind: "switch" }>): action is Extract<CuaAction, { kind: "type" }> & { readonly point: CuaPoint } {
  return action.kind === "type"
    && action.focusMode !== "current"
    && action.point !== undefined
    && action.elementToken === undefined
    && action.elementIndex === undefined;
}

function actionArguments(action: Exclude<CuaAction, { kind: "switch" }>, session: string, target: CuaWindowTarget, deliveryMode: "background" | "foreground"): Record<string, unknown> {
  const base = target.kind === "desktop"
    ? { session, target: { kind: "desktop", display_id: target.displayId ?? "primary" }, delivery_mode: "foreground" }
    : { session, target: { kind: "window", pid: target.pid, window_id: target.windowId }, delivery_mode: deliveryMode };
  switch (action.kind) {
    case "click": return { ...base, ...(action.elementToken === undefined ? (action.elementIndex === undefined ? { x: action.point.x, y: action.point.y } : { element_index: action.elementIndex }) : { element_token: action.elementToken }), ...(action.button === undefined ? {} : { button: action.button }), ...(action.count === undefined ? {} : { count: action.count }), ...(action.snapshotId === undefined ? {} : { snapshot_id: action.snapshotId }), ...(action.uiTreeRevision === undefined ? {} : { ui_tree_revision: action.uiTreeRevision }) };
    case "type": return { ...base, text: action.text, ...(action.elementToken === undefined ? (action.elementIndex === undefined ? (action.point === undefined ? {} : { x: action.point.x, y: action.point.y }) : { element_index: action.elementIndex }) : { element_token: action.elementToken }), ...(action.snapshotId === undefined ? {} : { snapshot_id: action.snapshotId }), ...(action.uiTreeRevision === undefined ? {} : { ui_tree_revision: action.uiTreeRevision }), ...(action.delayMs === undefined ? {} : { delay_ms: action.delayMs }), ...(action.literal === undefined ? {} : { literal: action.literal }) };
    case "press": return action.modifiers === undefined || action.modifiers.length === 0
      ? { ...base, key: action.key, ...(action.elementToken === undefined ? (action.elementIndex === undefined ? (action.point === undefined ? {} : { x: action.point.x, y: action.point.y }) : { element_index: action.elementIndex }) : { element_token: action.elementToken }), ...(action.snapshotId === undefined ? {} : { snapshot_id: action.snapshotId }), ...(action.uiTreeRevision === undefined ? {} : { ui_tree_revision: action.uiTreeRevision }) }
      : { ...base, keys: [ ...action.modifiers, action.key ], ...(action.elementToken === undefined ? (action.elementIndex === undefined ? (action.point === undefined ? {} : { x: action.point.x, y: action.point.y }) : { element_index: action.elementIndex }) : { element_token: action.elementToken }), ...(action.snapshotId === undefined ? {} : { snapshot_id: action.snapshotId }), ...(action.uiTreeRevision === undefined ? {} : { ui_tree_revision: action.uiTreeRevision }) };
    case "scroll": return { ...base, ...(action.point === undefined ? {} : { x: action.point.x, y: action.point.y }), direction: action.direction, amount: action.amount ?? 3, by: action.by ?? "line" };
    case "hover": return { ...base, x: action.point.x, y: action.point.y };
    case "drag": return { ...base, from_x: action.from.x, from_y: action.from.y, to_x: action.to.x, to_y: action.to.y, ...(action.durationMs === undefined ? {} : { duration_ms: action.durationMs }), ...(action.steps === undefined ? {} : { steps: action.steps }) };
    case "focus": return { session, pid: target.pid, window_id: target.windowId };
  }
}

function receiptFromResult(result: CuaSdkToolResult, operationId: string, action: Exclude<CuaAction, { kind: "switch" }>, target: CuaWindowTarget, desktopMode: boolean): CuaActionReceipt {
  return {
    status: classifyNativeResult(result, desktopMode),
    operationId,
    action: action.kind,
    target: cloneTarget(target),
    ...(result.errorCode === undefined ? {} : { driverCode: result.errorCode }),
    ...(result.isError === true ? { message: resultErrorMessage(result) } : { message: "CUA native driver accepted the action" }),
  };
}

function shouldFallbackToPhysicalType(action: Exclude<CuaAction, { kind: "switch" }>, result: CuaSdkToolResult): boolean {
  return action.kind === "type"
    && action.point !== undefined
    && (action.elementToken !== undefined || action.elementIndex !== undefined)
    && result.isError === true
    && /(?:no keyboard input was sent|stale_element_token|foreground_unavailable)/iu.test(resultErrorMessage(result));
}

function classifyError(code: string | undefined): CuaActionReceipt["status"] {
  if (code === undefined) return "failed";
  return /(?:TARGET|WINDOW|PERMISSION|AUTH|FOCUS|BACKGROUND_UNAVAILABLE|INVALID|STALE|SESSION)/iu.test(code) ? "not-dispatched" : "failed";
}

function classifyNativeResult(result: CuaSdkToolResult, desktopMode: boolean): CuaActionReceipt["status"] {
  if (result.isError !== true) return "performed";

  // CUA 0.76 exposes a structured ActionResult on ToolResult.  Prefer its
  // delivery/effect evidence over error text: a failed envelope can still
  // mean that input crossed the native boundary, while an explicit refusal
  // proves that it did not.  This keeps the full-desktop path honest without
  // binding behavior to one driver's English diagnostic.
  const action = nativeActionRecord(result);
  if (action !== undefined) {
    const effect = actionEffectName(action.effect);
    if (effect === "refused") return "not-dispatched";
    const delivery = isRecord(action.delivery) ? action.delivery : undefined;
    const deliveredCount = delivery === undefined ? undefined : finiteNumber(delivery.delivered_count ?? delivery.deliveredCount);
    if (deliveredCount !== undefined) return deliveredCount > 0 ? "possibly-dispatched" : "not-dispatched";
    if (effect === "partial" || effect === "unverifiable" || effect === "suspected_noop") return "possibly-dispatched";
  }

  // A desktop-targeted call has already crossed the SDK boundary, but the
  // SDK did not provide a structured refusal/completion result.  Preserve the
  // uncertainty and let Host return a fresh frame; never relabel it as a
  // successful action and never replay it automatically.
  if (desktopMode) return "possibly-dispatched";
  return classifyError(result.errorCode);
}

function nativeActionRecord(result: CuaSdkToolResult): Record<string, unknown> | undefined {
  if (isRecord(result.action)) return result.action;
  const structured = parseStructuredJson(result);
  if (structured === undefined) return undefined;
  if (isRecord(structured.action)) return structured.action;
  return "effect" in structured || "route" in structured || "delivery" in structured ? structured : undefined;
}

function actionEffectName(value: unknown): string | undefined {
  if (typeof value === "string") return value.toLocaleLowerCase().replace(/[ -]/gu, "_");
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
  return ["confirmed", "partial", "unverifiable", "suspected_noop", "refused"][value];
}

function notDispatched(operationId: string, observationId: string, reason: string, actionName: string): DesktopActionResult {
  const receipt: JsonObject = { status: "not-dispatched", operationId, action: actionName, reason };
  return { status: "not-dispatched", operationId, observationId, receipt, reason };
}

function readBounds(value: Record<string, unknown> | undefined): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined {
  if (value === undefined) return undefined;
  const candidate = isRecord(value.bounds) ? value.bounds : value;
  const width = finiteNumber(candidate.width ?? candidate.w);
  const height = finiteNumber(candidate.height ?? candidate.h);
  const x = finiteNumber(candidate.x) ?? 0;
  const y = finiteNumber(candidate.y) ?? 0;
  return width === undefined || height === undefined || !validDimension(width) || !validDimension(height) ? undefined : { x, y, width, height };
}

function validDimension(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= 32_768;
}

function validateReportedIdentity(value: Record<string, unknown>, target: CuaWindowTarget): void {
  for (const [key, expected] of [["pid", target.pid], ["window_id", target.windowId], ["windowId", target.windowId]] as const) {
    const reported = positiveInteger(value[key]);
    if (reported !== undefined && reported !== expected) throw new CuaError("CUA_TARGET_IDENTITY_CHANGED", `CUA returned a different ${key}`);
  }
}

function extractScreenshot(result: CuaSdkToolResult, structured: Record<string, unknown> | undefined): { readonly mediaType: "image/png" | "image/jpeg"; readonly dataBase64: string } | undefined {
  const image = result.images?.find((candidate) => candidate.mimeType === "image/png" || candidate.mimeType === "image/jpeg");
  if (image !== undefined && image.dataBase64.length > 0) return { mediaType: image.mimeType as "image/png" | "image/jpeg", dataBase64: image.dataBase64 };
  const value = structured?.screenshot_base64 ?? structured?.screenshotBase64;
  return typeof value === "string" && value.length > 0 ? { mediaType: "image/png", dataBase64: value } : undefined;
}

function pngDimensions(base64: string): { readonly width: number; readonly height: number } | undefined {
  try {
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length < 24 || bytes.toString("ascii", 1, 4) !== "PNG" || bytes.toString("ascii", 12, 16) !== "IHDR") return undefined;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  } catch {
    return undefined;
  }
}

function projectElements(structured: Record<string, unknown> | undefined, max: number): readonly JsonValue[] {
  const values = structured?.elements;
  if (!Array.isArray(values)) return [];
  return values.slice(0, max).flatMap((value): JsonValue[] => {
    if (!isRecord(value)) return [];
    const role = stringValue(value.role);
    const label = stringValue(value.label ?? value.name);
    const elementToken = stringValue(value.element_token ?? value.elementToken);
    const snapshotId = stringValue(value.snapshot_id ?? value.snapshotId);
    const elementIndex = integerValue(value.element_index ?? value.elementIndex);
    const enabled = typeof value.enabled === "boolean" ? value.enabled : undefined;
    const selected = typeof value.selected === "boolean" ? value.selected : undefined;
    const effect = normalizeEffect(value.effect ?? value.observed_effect ?? value.observedEffect);
    const submitBoundary = normalizeBoundary(value.submit_boundary ?? value.submitBoundary);
    const automaticPersistence = normalizeBoundary(value.automatic_persistence ?? value.automaticPersistence);
    const frame = isRecord(value.frame) ? value.frame : undefined;
    const boundedFrame = frame === undefined ? undefined : {
      x: finiteNumber(frame.x) ?? 0,
      y: finiteNumber(frame.y) ?? 0,
      width: finiteNumber(frame.width ?? frame.w) ?? 0,
      height: finiteNumber(frame.height ?? frame.h) ?? 0,
    };
    const item: Record<string, JsonValue> = {
      ...(elementIndex === undefined ? {} : { elementIndex }),
      ...(elementToken === undefined ? {} : { elementToken: elementToken.slice(0, 512) }),
      ...(snapshotId === undefined ? {} : { snapshotId: snapshotId.slice(0, 128) }),
      ...(role === undefined ? {} : { role }),
      ...(label === undefined ? {} : { label: label.slice(0, 256) }),
      ...(typeof value.value === "string" ? { value: value.value.slice(0, 512) } : {}),
      ...(enabled === undefined ? {} : { enabled }),
      ...(selected === undefined ? {} : { selected }),
      ...(effect === undefined ? {} : { effect }),
      ...(submitBoundary === undefined ? {} : { submitBoundary }),
      ...(automaticPersistence === undefined ? {} : { automaticPersistence }),
      ...(boundedFrame === undefined ? {} : { frame: boundedFrame }),
    };
    return Object.keys(item).length === 0 ? [] : [item];
  });
}

function normalizeEffect(value: unknown): "read" | "draft" | "commit" | "unknown" | undefined {
  return value === "read" || value === "draft" || value === "commit" || value === "unknown" ? value : undefined;
}

function normalizeBoundary(value: unknown): "absent" | "possible" | "confirmed" | "unknown" | undefined {
  return value === "absent" || value === "possible" || value === "confirmed" || value === "unknown" ? value : undefined;
}

function toDesktopObservation(observation: CuaObservation): DesktopObservation {
  const desktop = observation.target.kind === "desktop";
  return {
    observationId: observation.observationId,
    environmentId: observation.environmentId,
    target: { kind: desktop ? "windows-cua-desktop" : "windows-cua-window", ...(observation.target.displayName === undefined ? {} : { displayName: observation.target.displayName }), identity: targetDigest(observation.environmentId, observation.target), proof: "stable-record" },
    mode: observation.screenshot === undefined ? "structured" : "hybrid",
    scope: desktop ? "workspace" : "window",
    summary: observation.summary,
    fields: observation.fields,
    complete: observation.complete,
    capturedAt: observation.capturedAt,
    viewport: observation.viewport,
    ...(observation.screenshot === undefined ? {} : { screenshot: observation.screenshot }),
  };
}

function buildInspectionEvidence(environmentId: string, observation: CuaObservation, step?: ActStepProposal): SurfaceEvidence {
  const action = step?.action;
  const riskDeclared = step?.effect === "commit" || step?.effect === "unknown";
  const nativeElement = step === undefined ? undefined : elementForStep(observation, step);
  const nativeEffect = nativeElement === undefined ? undefined : normalizeEffect(nativeElement.effect ?? nativeElement.observedEffect);
  const nativeBoundary = nativeElement === undefined ? undefined : normalizeBoundary(nativeElement.submitBoundary);
  const nativePersistence = nativeElement === undefined ? undefined : normalizeBoundary(nativeElement.automaticPersistence);
  const knownActionEffect = mergeDeclaredCuaEffect(step, knownCuaActionEffect(step, riskDeclared));
  const fallbackEffect = riskDeclared ? "unknown" : step?.action === "press" ? "unknown" : step?.effect === "draft" ? "draft" : "read";
  const observedEffect = nativeEffect
    ?? (nativeBoundary === "confirmed" ? "commit" : nativeBoundary === "possible" || nativeBoundary === "unknown" ? "unknown" : knownActionEffect ?? fallbackEffect);
  const controlKind = observedEffect === "commit" ? "submit" : observedEffect === "draft" ? "draft" : observedEffect === "read" ? "read" : "none";
  const boundary = nativeBoundary ?? (nativeEffect === "commit" ? "confirmed" : knownActionEffect === undefined ? (riskDeclared ? "unknown" : "absent") : "absent");
  const automaticPersistence = nativePersistence ?? boundary;
  const desktop = observation.target.kind === "desktop";
  const userConfirmable = desktop && observation.screenshot !== undefined && step?.effect === "commit" && isScreenUserConfirmableAction(step);
  const safeWindowLabel = observation.target.displayName?.trim() || (desktop ? "授权桌面" : "授权前台窗口");
  const fields: ObservedField[] = [{
    key: desktop ? "cua.desktop" : "cua.window",
    label: desktop ? "授权桌面" : "授权窗口",
    value: safeWindowLabel,
    publicValue: safeWindowLabel,
    visibility: "public",
    source: "accessibility",
    stable: true,
  }];
  if (userConfirmable && step !== undefined) {
    fields.push({
      key: "cua.confirmation.action",
      label: "本次操作",
      value: screenActionDescription(step),
      publicValue: screenActionDescription(step),
      visibility: "public",
      source: "accessibility",
      stable: true,
    }, {
      key: "cua.confirmation.note",
      label: "核对说明",
      value: "模型请求执行提交或写入操作；具体对象和后果尚未核实，请本人对照电脑画面确认",
      publicValue: "模型请求执行提交或写入操作；具体对象和后果尚未核实，请本人对照电脑画面确认",
      visibility: "public",
      source: "user",
      stable: true,
    });
  }
  const visibleElements = observation.fields.elements;
  if (Array.isArray(visibleElements)) {
    for (const [index, value] of visibleElements.entries()) {
      if (!isRecord(value)) continue;
      const label = stringValue(value.label ?? value.name);
      const role = stringValue(value.role);
      if (label === undefined && role === undefined) continue;
      // A control caption alone is not a business value. Keep it out of the
      // confirmation fields unless the native observation supplied a real
      // value; otherwise Review would treat the absent value as a redacted
      // required confirmation field and block every generic commit marker.
      if (typeof value.value !== "string") continue;
      fields.push({
        key: `cua.control.${index}`,
        label: label ?? role ?? `控件 ${index + 1}`,
        ...(typeof value.value === "string" ? { value: value.value.slice(0, 512), publicValueRedacted: true } : {}),
        visibility: "private",
        source: "accessibility",
        stable: false,
      });
    }
  }
  return {
    kind: "generic",
    evidenceId: `${environmentId}:e:${observation.observationId}`,
    capturedAt: observation.capturedAt,
    surface: { sessionId: environmentId, generation: observation.observationId, origin: desktop ? "windows-cua-desktop" : "windows-cua" },
    target: { kind: desktop ? "windows-cua-desktop" : "windows-cua-window", ...(observation.target.displayName === undefined ? {} : { displayName: observation.target.displayName }), identity: targetDigest(environmentId, observation.target), proof: "form-instance" },
    fields,
    control: { kind: controlKind, enabled: true, located: true, activation: action === "type" ? "keypress" : action === "drag" ? "other" : "click" },
    facts: { observed: observedEffect, submitBoundary: boundary, automaticPersistence, consequences: [] },
    completeness: { required: [], missing: [], uncertain: [] },
    source: { kind: "accessibility", direct: true, authoritative: observedEffect !== "unknown" },
    ...(userConfirmable ? { userConfirmable: true, userConfirmationBinding: screenConfirmationBinding(observation) } : {}),
  };
}

function isScreenUserConfirmableAction(step: ActStepProposal): boolean {
  if (step.action === "click") return pointFromStep(step) !== undefined;
  if (step.action !== "press") return false;
  return pointFromStep(step) !== undefined || step.target.reference === "current-focus";
}

function screenActionDescription(step: ActStepProposal): string {
  const point = pointFromStep(step);
  const pointText = point === undefined ? "当前焦点" : `屏幕坐标 (${point.x}, ${point.y})`;
  if (step.action === "click") {
    const button = stringValue(step.arguments.button)?.toLocaleLowerCase() ?? "left";
    return `${pointText}${button === "left" ? "点击" : `${button}键点击`}`;
  }
  const key = stringValue(step.arguments.key) ?? "按键";
  const modifiers = Array.isArray(step.arguments.modifiers) ? step.arguments.modifiers.filter((value): value is string => typeof value === "string") : [];
  return `${pointText}按下${modifiers.length === 0 ? "" : `${modifiers.join("+")}+`}${key}`;
}

export function screenConfirmationBinding(observation: CuaObservation): string {
  // A human screen confirmation binds the one coordinate/key action to the
  // current viewport and trusted foreground owner. Pixels outside that owner
  // can change while the phone card is waiting (caret, clock, notifications,
  // or another desktop region); those changes must not silently revoke the
  // already approved action. The final CUA pre-dispatch guard still checks the
  // live foreground window and coordinate frame, while DesktopReview keeps
  // task revision/generation and exact step fingerprints.
  const foregroundWindowId = desktopForegroundOf(observation) ?? "unknown";
  return createHash("sha256").update(`viewport:${observation.viewport.width}x${observation.viewport.height}:foreground:${foregroundWindowId}`).digest("hex");
}

function elementForStep(observation: CuaObservation, step: ActStepProposal): Record<string, unknown> | undefined {
  const values = observation.fields.elements;
  if (!Array.isArray(values)) return undefined;
  const token = stringValue(step.arguments.elementToken);
  const index = integerValue(step.arguments.elementIndex);
  if (token !== undefined) {
    const match = values.find((value) => isRecord(value) && value.elementToken === token);
    return isRecord(match) ? match : undefined;
  }
  if (index !== undefined) {
    const match = values.find((value) => isRecord(value) && value.elementIndex === index);
    return isRecord(match) ? match : undefined;
  }
  const reference = stringValue(step.target.reference);
  if (reference !== undefined && reference !== "current-focus") {
    const match = values.find((value) => isRecord(value) && value.elementToken === reference);
    return isRecord(match) ? match : undefined;
  }
  const point = pointFromStep(step);
  if (point === undefined) return undefined;
  const match = values.find((value) => {
    if (!isRecord(value) || !isRecord(value.frame)) return false;
    const frame = value.frame;
    const left = finiteNumber(frame.x) ?? 0;
    const top = finiteNumber(frame.y) ?? 0;
    const width = finiteNumber(frame.width ?? frame.w) ?? 0;
    const height = finiteNumber(frame.height ?? frame.h) ?? 0;
    return point.x >= left && point.y >= top && point.x < left + width && point.y < top + height;
  });
  return isRecord(match) ? match : undefined;
}

function elementCenter(element: Record<string, unknown> | undefined): CuaPoint | undefined {
  if (element === undefined || !isRecord(element.frame)) return undefined;
  const x = finiteNumber(element.frame.x);
  const y = finiteNumber(element.frame.y);
  const width = finiteNumber(element.frame.width ?? element.frame.w);
  const height = finiteNumber(element.frame.height ?? element.frame.h);
  return x === undefined || y === undefined || width === undefined || height === undefined
    ? undefined
    : point(x + width / 2, y + height / 2);
}

function knownCuaActionEffect(step: ActStepProposal | undefined, riskDeclared: boolean): "read" | "draft" | undefined {
  if (step === undefined) return undefined;
  switch (step.action) {
    case "switch":
    case "hover":
    case "scroll":
    case "focus": return "read";
    case "type":
    case "drag": return "draft";
    case "click": return riskDeclared ? undefined : "read";
    case "press": {
      const key = stringValue(step.arguments.key)?.toLocaleLowerCase();
      const modifiers = Array.isArray(step.arguments.modifiers) ? step.arguments.modifiers.filter((value): value is string => typeof value === "string").map((value) => value.toLocaleLowerCase()) : [];
      const chord = [...modifiers, ...(key === undefined ? [] : [key])].join("+");
      if (["tab", "enter", "return", "escape", "esc", "left", "right", "up", "down", "home", "end", "pageup", "pagedown", "alt+tab", "alt+shift+tab", "ctrl+c", "ctrl+f", "ctrl+g", "ctrl+home", "ctrl+end", "ctrl+pageup", "ctrl+pagedown"].includes(chord)) return "read";
      if (["ctrl+a", "ctrl+v", "ctrl+x", "ctrl+z", "ctrl+y", "ctrl+b", "ctrl+i", "ctrl+u"].includes(chord)) return "draft";
      return undefined;
    }
    default: return undefined;
  }
}

function mergeDeclaredCuaEffect(step: ActStepProposal | undefined, inferred: "read" | "draft" | undefined): "read" | "draft" | undefined {
  if (step === undefined) return inferred;
  if (step.effect === "commit" || step.effect === "unknown") return undefined;
  if (step.effect === "draft" && inferred === "read") return "draft";
  return inferred;
}

function expectedReadback(step: ActStepProposal): string | undefined {
  for (const key of ["expectedText", "expectText", "expectedValue", "expectValue", "readback"]) {
    const value = step.arguments[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  // A literal type action carries its own expected visible consequence. An
  // extra model-authored expectedText is optional; the verifier still reads
  // back the actual post-action window independently.
  if (step.action === "type") {
    const text = step.arguments.text;
    if (typeof text === "string" && text.length > 0) return text;
  }
  return undefined;
}

function observationContains(observation: ObservationLike, expected: string): boolean {
  const values: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (isRecord(value)) for (const item of Object.values(value)) walk(item);
  };
  walk(observation.fields);
  return values.some((value) => value.includes(expected));
}

function errorCode(error: unknown): string {
  if (error instanceof CuaError) return error.code;
  return error instanceof Error && typeof (error as { code?: unknown }).code === "string" ? (error as unknown as { code: string }).code : "CUA_TRANSPORT_ERROR";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
