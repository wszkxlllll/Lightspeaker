import type { AgentObservation } from "../agent/contracts.js";
import type { ActStepProposal, GuiBackendCapabilities, JsonObject, JsonValue } from "../provider/contracts.js";
import type { SurfaceEvidence } from "../review/contracts.js";

/**
 * The desktop layer is a driver contract, not an agent loop.  CUA and E2B
 * implement this contract and the Host adapter below presents the same
 * observe/act ports to Agent, Review, Execution and Verifier.
 */

export const DESKTOP_ACTION_NAMES = [
  "click",
  "type",
  "press",
  "scroll",
  "hover",
  "focus",
  "select",
  "drag",
  "switch",
] as const;

export type DesktopActionName = (typeof DESKTOP_ACTION_NAMES)[number];
export type DesktopObservationMode = "structured" | "screenshot" | "hybrid";
export type DesktopCoordinateMode = "screen" | "window" | "viewport";
export type DesktopIsolation = "authorized-host-target" | "per-run-sandbox";

/** Physical screenshot pixels and physical viewport pixels are one space. */
export function coordinateSpacesMatch(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  const normalize = (value: string): string => value.trim().toLocaleLowerCase().replace(/-screenshot-pixels$/u, "");
  return normalize(left) === normalize(right);
}

/**
 * Safety facts supplied by the concrete driver.  The Host refuses to create a
 * session when the facts do not meet the product boundary.  In particular,
 * the local driver must already have one explicit target selected and the
 * cloud driver must own an isolated sandbox for this run.
 */
export interface DesktopSafetyContract {
  readonly targeting: "explicit-single-target" | "authorized-desktop";
  readonly isolation: DesktopIsolation;
  readonly coordinateMode: DesktopCoordinateMode;
  readonly coordinateSpace?: string;
  readonly preDispatchCheck: true;
  readonly postDispatchVerification: true;
  /** The driver validates keys against the action capability it advertises. */
  readonly keyPolicy: "capability-declared";
  /** No desktop driver may expose file, shell or arbitrary command actions. */
  readonly forbiddenOperations: readonly ("file" | "shell" | "command" | "script")[];
}

/** A safe, model-visible identity. Native handles, PIDs and credentials stay in the driver. */
export interface DesktopTargetSnapshot {
  readonly kind: string;
  readonly displayName?: string;
  readonly identity: string;
  readonly proof: "stable-record" | "account-record" | "form-instance" | "unknown";
}

export interface DesktopViewport {
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor?: number;
  readonly coordinateSpace: string;
  readonly bounds?: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
}

/** Raw driver observation. `fields` is already privacy-reviewed for Agent. */
export interface DesktopObservation {
  readonly observationId: string;
  readonly environmentId: string;
  readonly target: DesktopTargetSnapshot;
  readonly mode: DesktopObservationMode;
  readonly scope: "focused" | "window" | "workspace";
  readonly summary: string;
  readonly fields: JsonObject;
  readonly complete: boolean;
  readonly capturedAt: string;
  readonly viewport?: DesktopViewport;
  readonly screenshot?: { readonly mediaType: string; readonly dataBase64: string; readonly width?: number; readonly height?: number };
}

export interface DesktopTaskIdentity {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
}

export interface DesktopObserveRequest {
  readonly task: DesktopTaskIdentity;
  readonly scope?: "focused" | "window" | "workspace";
  readonly query?: string;
  readonly offset?: number;
  readonly includeScreenshot?: boolean;
  readonly screenshotReason?: string;
  /** Host-internal marker for the post-action refresh; model observe calls never set it. */
  readonly postAction?: boolean;
}

export interface DesktopInspectRequest {
  readonly task: DesktopTaskIdentity;
  readonly step: ActStepProposal;
  readonly observation: DesktopObservation;
  /** Host final gate: bypass short coordinate cache and reacquire the live surface. */
  readonly forceFresh?: boolean;
}

/**
 * Review evidence is produced from a fresh, target-bound inspection.  A
 * driver must return `live=false` when the selected window/control changed;
 * callers must observe again instead of guessing or falling back to a global
 * coordinate/key event.
 */
export interface DesktopInspection {
  readonly observationId: string;
  readonly live: boolean;
  readonly evidence?: SurfaceEvidence;
  readonly reason?: string;
}

export interface DesktopExecuteRequest {
  readonly task: DesktopTaskIdentity;
  readonly step: ActStepProposal;
  readonly observation: DesktopObservation;
  readonly inspection: DesktopInspection;
  readonly permit?: unknown;
}

export type DesktopDispatchStatus = "performed" | "not-dispatched" | "possibly-dispatched" | "failed";

export interface DesktopActionResult {
  readonly status: DesktopDispatchStatus;
  readonly operationId?: string;
  readonly observationId: string;
  readonly receipt: JsonObject;
  readonly before?: DesktopObservation;
  readonly after?: DesktopObservation;
  readonly reason?: string;
}

export interface DesktopVerifyRequest {
  readonly task: DesktopTaskIdentity;
  readonly step: ActStepProposal;
  readonly execution: DesktopActionResult;
}

export interface DesktopVerification {
  readonly status: "confirmed" | "partial" | "unconfirmed";
  /** Actual post-action state or independent evidence; never a model claim. */
  readonly result?: JsonValue;
  readonly observation?: DesktopObservation;
  readonly evidence?: SurfaceEvidence;
  readonly missing?: readonly string[];
  readonly reason?: string;
}

export interface DesktopStopResult {
  readonly confirmed: boolean;
  readonly reason?: string;
}

/**
 * A concrete CUA/E2B implementation.  It owns all platform handles and
 * credentials.  It must never start a second planning/approval loop.
 */
export interface DesktopDriver {
  readonly environmentId: string;
  readonly safety: DesktopSafetyContract;
  capabilities(): GuiBackendCapabilities;
  observe(input: DesktopObserveRequest, signal: AbortSignal): Promise<DesktopObservation>;
  inspect(input: DesktopInspectRequest, signal: AbortSignal): Promise<DesktopInspection>;
  execute(input: DesktopExecuteRequest, signal: AbortSignal): Promise<DesktopActionResult>;
  verify(input: DesktopVerifyRequest, signal: AbortSignal): Promise<DesktopVerification>;
  stop(taskId: string, controlGeneration: number): Promise<DesktopStopResult>;
  close(): Promise<void>;
}

/** Model-safe projection helper used by the Host facade. */
export function projectDesktopObservation(observation: DesktopObservation): AgentObservation {
  return {
    id: observation.observationId,
    summary: observation.summary,
    complete: observation.complete,
    fields: observation.fields,
    ...(observation.screenshot === undefined ? {} : { image: observation.screenshot }),
  };
}

/** Validate a model target against the one observation currently bound to a task. */
export function validateDesktopTarget(
  step: ActStepProposal,
  mode: "reference" | "coordinates" | "either" | "dual" | "none",
  observation: DesktopObservation,
  coordinateMode: DesktopCoordinateMode,
  coordinateSpace?: string,
): string | undefined {
  const target = step.target;
  if (!target || typeof target !== "object") return "desktop action target is required";
  if (mode === "none") return undefined;
  if (mode === "dual") {
    if (!target.from || !target.to) return "desktop drag requires one observed source and destination";
    return validateSingleDesktopTarget(target.from, "either", "source", observation, coordinateMode, coordinateSpace)
      ?? validateSingleDesktopTarget(target.to, "either", "destination", observation, coordinateMode, coordinateSpace);
  }
  return validateSingleDesktopTarget(target, mode, "action", observation, coordinateMode, coordinateSpace);
}

function validateSingleDesktopTarget(
  target: { readonly reference?: unknown; readonly coordinates?: unknown },
  mode: "reference" | "coordinates" | "either",
  label: string,
  observation: DesktopObservation,
  coordinateMode: DesktopCoordinateMode,
  coordinateSpace?: string,
): string | undefined {
  const hasReference = typeof target.reference === "string" && target.reference.trim().length > 0;
  const hasCoordinates = Array.isArray(target.coordinates) && target.coordinates.length === 2 && target.coordinates.every((value) => typeof value === "number" && Number.isFinite(value));
  if (mode === "reference" && !hasReference) return `desktop ${label} requires an observed reference`;
  if (mode === "coordinates" && !hasCoordinates) return `desktop ${label} requires current coordinates`;
  if (mode === "either" && !hasReference && !hasCoordinates) return `desktop ${label} requires one observed reference or coordinates`;
  if (hasReference && hasCoordinates) return `desktop ${label} must use one target form, not both`;
  if (!hasCoordinates) return undefined;
  if (observation.viewport === undefined) return "desktop coordinates require a current viewport observation";
  if (coordinateSpace !== undefined && !coordinateSpacesMatch(observation.viewport.coordinateSpace, coordinateSpace)) return "desktop coordinates belong to a different coordinate space";
  const [x, y] = target.coordinates as unknown as readonly [number, number];
  const bounds = observation.viewport.bounds ?? (coordinateMode === "screen" ? undefined : { left: 0, top: 0, right: observation.viewport.width, bottom: observation.viewport.height });
  if (bounds !== undefined && (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom)) return "desktop coordinates fall outside the current observed viewport";
  return undefined;
}

/**
 * Reject a driver that could make the Host promise a capability it cannot
 * safely enforce.  This is deliberately independent of a concrete CUA or
 * E2B SDK so both drivers can be tested offline.
 */
export function validateDesktopDriverContract(driver: DesktopDriver, expectedIsolation?: DesktopIsolation): void {
  if (!driver || typeof driver !== "object") throw new Error("DESKTOP_DRIVER_INVALID");
  if (typeof driver.environmentId !== "string" || driver.environmentId.trim() === "") throw new Error("DESKTOP_ENVIRONMENT_ID_REQUIRED");
  if (!driver.safety || (driver.safety.targeting !== "explicit-single-target" && driver.safety.targeting !== "authorized-desktop")) throw new Error("DESKTOP_EXPLICIT_SINGLE_TARGET_REQUIRED");
  if (expectedIsolation !== undefined && driver.safety.isolation !== expectedIsolation) throw new Error("DESKTOP_ISOLATION_POLICY_MISMATCH");
  if (driver.safety.preDispatchCheck !== true || driver.safety.postDispatchVerification !== true) throw new Error("DESKTOP_VERIFICATION_POLICY_REQUIRED");
  if (driver.safety.keyPolicy !== "capability-declared") throw new Error("DESKTOP_KEY_POLICY_REQUIRED");
  if (!Array.isArray(driver.safety.forbiddenOperations)) throw new Error("DESKTOP_FORBIDDEN_OPERATION_POLICY_REQUIRED");
  if (typeof driver.capabilities !== "function" || typeof driver.observe !== "function" || typeof driver.inspect !== "function" || typeof driver.execute !== "function" || typeof driver.verify !== "function" || typeof driver.stop !== "function" || typeof driver.close !== "function") {
    throw new Error("DESKTOP_DRIVER_SURFACE_INVALID");
  }
  const capabilities = driver.capabilities();
  if (!capabilities || !capabilities.observe || !Array.isArray(capabilities.actions)) throw new Error("DESKTOP_CAPABILITIES_INVALID");
  const names = new Set<string>();
  for (const action of capabilities.actions) {
    if (!action || typeof action.name !== "string" || action.name.trim() === "") throw new Error("DESKTOP_ACTION_NAME_REQUIRED");
    if (names.has(action.name)) throw new Error(`DESKTOP_ACTION_DUPLICATE:${action.name}`);
    names.add(action.name);
    if ((DESKTOP_ACTION_NAMES as readonly string[]).includes(action.name) === false) throw new Error(`DESKTOP_ACTION_NOT_ALLOWED:${action.name}`);
    if (action.name === "press" && action.target === "none") throw new Error("DESKTOP_PRESS_TARGET_REQUIRED");
    if (["click", "press", "scroll", "hover", "focus", "select", "drag"].includes(action.name) && action.target === "none") throw new Error(`DESKTOP_ACTION_TARGET_REQUIRED:${action.name}`);
    if (["type", "switch"].includes(action.name) && action.target === "none" && driver.safety.isolation !== "per-run-sandbox" && driver.safety.targeting !== "authorized-desktop") throw new Error(`DESKTOP_ACTION_TARGET_REQUIRED:${action.name}`);
    if (action.target === "coordinates" && driver.safety.coordinateSpace === undefined) throw new Error(`DESKTOP_COORDINATE_SPACE_REQUIRED:${action.name}`);
    if (action.coordinateSpace !== undefined && driver.safety.coordinateSpace !== undefined && !coordinateSpacesMatch(action.coordinateSpace, driver.safety.coordinateSpace)) throw new Error(`DESKTOP_COORDINATE_SPACE_MISMATCH:${action.name}`);
    if (action.coordinateSpace !== undefined && action.coordinateSpace.trim() === "") throw new Error(`DESKTOP_COORDINATE_SPACE_INVALID:${action.name}`);
  }
  if (driver.safety.coordinateMode !== "screen" && driver.safety.coordinateMode !== "window" && driver.safety.coordinateMode !== "viewport") throw new Error("DESKTOP_COORDINATE_MODE_INVALID");
  if (driver.safety.coordinateSpace !== undefined && driver.safety.coordinateSpace.trim() === "") throw new Error("DESKTOP_COORDINATE_SPACE_INVALID");
}

export function isDesktopObservation(value: unknown): value is DesktopObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<DesktopObservation>;
  return typeof record.observationId === "string"
    && typeof record.environmentId === "string"
    && typeof record.summary === "string"
    && typeof record.complete === "boolean"
    && typeof record.fields === "object"
    && record.fields !== null
    && !Array.isArray(record.fields)
    && record.target !== undefined;
}
