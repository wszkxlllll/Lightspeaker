import type { GuiBackendCapabilities, JsonObject } from "../provider/contracts.js";
import { stableDigest } from "../shared/ids.js";

/**
 * A native window identity is supplied by the Host after an explicit user
 * grant.  The backend never discovers windows or turns an application name
 * into a target.  HWND is kept as a decimal string because a Windows handle
 * is pointer-sized and must not pass through JSON as a JavaScript number.
 */
export interface NativeWindowTarget {
  readonly applicationId: string;
  readonly pid: number;
  readonly hwnd: string;
  readonly displayName?: string;
}

export type NativeUiaScope = "focused" | "window";
export type NativeUiaOperation = "observe" | "scroll" | "selectText";

export interface NativeUiaObserveRequest {
  readonly operation: "observe";
  readonly target: NativeWindowTarget;
  readonly scope: NativeUiaScope;
  readonly query?: string;
  readonly offset: number;
  readonly limit: number;
}

export interface NativeUiaScrollRequest {
  readonly operation: "scroll";
  readonly target: NativeWindowTarget;
  readonly runtimeId?: string;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly intoView?: boolean;
  /** Host-private final identity check; never model-supplied. */
  readonly expected?: NativeUiaExpectedElement;
}

export interface NativeUiaSelectTextRequest {
  readonly operation: "selectText";
  readonly target: NativeWindowTarget;
  readonly runtimeId: string;
  /** Omit to read the current native text selection without changing it. */
  readonly text?: string;
  /** Host-private final identity check; never model-supplied. */
  readonly expected?: NativeUiaExpectedElement;
}

export type NativeUiaWorkerRequest = NativeUiaObserveRequest | NativeUiaScrollRequest | NativeUiaSelectTextRequest;

export interface NativeUiaElement {
  /** UIA RuntimeId serialized as a bounded string, never a DOM selector. */
  readonly runtimeId: string;
  readonly parentRuntimeId?: string;
  readonly role: string;
  readonly name?: string;
  readonly automationId?: string;
  /** ValuePattern or a bounded TextPattern value. Password-like values are omitted. */
  readonly value?: string;
  readonly selectedText?: string;
  readonly enabled: boolean;
  readonly offscreen: boolean;
  readonly focused: boolean;
  readonly sensitive?: boolean;
  readonly rect?: NativeRect;
  readonly actions: readonly ("read" | "scroll" | "selectText")[];
  readonly scroll?: { readonly horizontalPercent?: number; readonly verticalPercent?: number };
}

export interface NativeUiaExpectedElement {
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly enabled: boolean;
  readonly offscreen: boolean;
}

/** Stable short-lived identity shared by Host references and backend guards. */
export function nativeElementFingerprint(element: Pick<NativeUiaElement, "runtimeId" | "role" | "name" | "value" | "selectedText" | "enabled" | "offscreen" | "rect">): string {
  return stableDigest({
    runtimeId: element.runtimeId,
    role: element.role,
    name: element.name,
    value: element.value,
    selectedText: element.selectedText,
    enabled: element.enabled,
    offscreen: element.offscreen,
    rect: element.rect,
  });
}

export interface NativeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeUiaObservationRaw {
  readonly operation: "observe";
  readonly target: { readonly applicationId?: string; readonly pid: number; readonly hwnd: string };
  readonly title?: string;
  readonly text?: string;
  readonly textLength?: number;
  readonly textComplete?: boolean;
  readonly elements: readonly NativeUiaElement[];
  readonly complete: boolean;
  readonly scope: NativeUiaScope;
  readonly query?: string;
  readonly offset: number;
  readonly limit: number;
  readonly totalCandidateCount: number;
  readonly matchingCandidateCount: number;
  readonly hasMore: boolean;
  readonly focusedRuntimeId?: string;
  readonly scroll?: { readonly horizontalPercent?: number; readonly verticalPercent?: number };
}

export interface NativeUiaOperationRaw {
  readonly operation: "scroll" | "selectText";
  readonly target: { readonly applicationId?: string; readonly pid: number; readonly hwnd: string };
  readonly runtimeId?: string;
  readonly before?: NativeUiaObservationRaw;
  readonly after?: NativeUiaObservationRaw;
  readonly selectedText?: string;
  readonly delivered: boolean;
}

export interface NativeUiaWorkerError {
  readonly ok: false;
  readonly errorCode: string;
  readonly message?: string;
}

export type NativeUiaWorkerResponse =
  | { readonly ok: true; readonly result: NativeUiaObservationRaw | NativeUiaOperationRaw }
  | NativeUiaWorkerError;

export interface NativeUiaWorkerRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * One request per worker process is intentional.  It bounds the lifetime of
 * UIA references and makes a timeout kill only our worker, never the target
 * application.  A fake implementation is used for offline contract tests.
 */
export interface NativeUiaWorker {
  request(request: NativeUiaWorkerRequest, options?: NativeUiaWorkerRequestOptions): Promise<NativeUiaWorkerResponse>;
  close?(): Promise<void> | void;
}

export interface NativeUiaAuthorizationContext {
  readonly operation: NativeUiaOperation;
  readonly target: NativeWindowTarget;
  readonly observationId?: string;
  readonly runtimeId?: string;
}

export interface NativeUiaAuthorizationResult {
  readonly allowed: boolean;
  readonly reason?: string;
  /** Host-owned grant generation. It is copied into each observation binding. */
  readonly version?: string;
}

export type NativeUiaAuthorize = (
  context: NativeUiaAuthorizationContext,
  options: { readonly signal?: AbortSignal },
) => Promise<NativeUiaAuthorizationResult> | NativeUiaAuthorizationResult;

export interface NativeUiaBackendOptions {
  readonly environmentId?: string;
  readonly target: NativeWindowTarget;
  readonly worker: NativeUiaWorker;
  /** Required by the product Host when grants can be revoked at runtime. */
  readonly authorize?: NativeUiaAuthorize;
  readonly timeoutMs?: number;
  readonly maxElements?: number;
  readonly maxQueryLength?: number;
}

export interface NativeUiaObserveOptions {
  readonly scope?: NativeUiaScope;
  readonly query?: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface NativeUiaObservation {
  readonly observationId: string;
  readonly environmentId: string;
  readonly target: NativeWindowTarget;
  readonly title: string;
  readonly text: string;
  readonly textLength: number;
  readonly textComplete: boolean;
  readonly elements: readonly NativeUiaElement[];
  readonly complete: boolean;
  readonly capturedAt: string;
  readonly scope: NativeUiaScope;
  readonly query?: string;
  readonly resultOffset: number;
  readonly resultLimit: number;
  readonly totalCandidateCount: number;
  readonly matchingCandidateCount: number;
  readonly returnedCandidateCount: number;
  readonly hasMore: boolean;
  readonly focusedRuntimeId?: string;
  readonly scroll?: { readonly horizontalPercent?: number; readonly verticalPercent?: number };
  /** Binds an observation to a live grant without exposing the grant token. */
  readonly authorizationVersion?: string;
  readonly fingerprint: string;
}

/** Short-lived Host/model reference. It contains no HWND or PID. */
export interface NativeControlReference {
  readonly observationId: string;
  readonly runtimeId: string;
  readonly fingerprint: string;
  readonly offscreen: boolean;
  readonly focused: boolean;
}

export function encodeNativeControlReference(reference: NativeControlReference): string {
  return `native-control-ref:${encodeURIComponent(JSON.stringify(reference))}`;
}

export function decodeNativeControlReference(value: string): NativeControlReference | undefined {
  if (!value.startsWith("native-control-ref:")) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(value.slice("native-control-ref:".length))) as Partial<NativeControlReference>;
    if (typeof parsed.observationId !== "string" || parsed.observationId.length === 0
      || typeof parsed.runtimeId !== "string" || parsed.runtimeId.length === 0
      || typeof parsed.fingerprint !== "string" || parsed.fingerprint.length === 0
      || typeof parsed.offscreen !== "boolean" || typeof parsed.focused !== "boolean") return undefined;
    return parsed as NativeControlReference;
  } catch {
    return undefined;
  }
}

export interface NativeUiaInspection {
  readonly observationId: string;
  readonly target: NativeWindowTarget;
  readonly element: NativeUiaElement;
  readonly fingerprint: string;
  readonly live: boolean;
}

export interface NativeUiaOperationResult {
  readonly status: "performed" | "blocked" | "possibly-dispatched";
  readonly operation: "scroll" | "selectText";
  readonly target: NativeWindowTarget;
  readonly observationId?: string;
  readonly before?: NativeUiaObservation;
  readonly after?: NativeUiaObservation;
  readonly selectedText?: string;
  readonly reason?: string;
  readonly authorizationVersion?: string;
}

export interface NativeUiaBackend {
  readonly environmentId: string;
  readonly target: NativeWindowTarget;
  capabilities(): GuiBackendCapabilities;
  observe(options?: NativeUiaObserveOptions, signal?: AbortSignal): Promise<NativeUiaObservation>;
  inspect(observationId: string, runtimeId: string, signal?: AbortSignal): Promise<NativeUiaInspection>;
  scroll(input: { readonly observationId?: string; readonly runtimeId?: string; readonly fingerprint?: string; readonly deltaX?: number; readonly deltaY?: number; readonly intoView?: boolean }, signal?: AbortSignal): Promise<NativeUiaOperationResult>;
  selectText(input: { readonly observationId: string; readonly runtimeId: string; readonly fingerprint?: string; readonly text?: string }, signal?: AbortSignal): Promise<NativeUiaOperationResult>;
  close(): Promise<void>;
}

export interface NativeUiaBackendFactoryContext {
  readonly target: NativeWindowTarget;
  readonly signal?: AbortSignal;
}

export interface NativeUiaBackendFactory {
  readonly backendId: "lightspeaker-native-uia";
  open(context: NativeUiaBackendFactoryContext): Promise<NativeUiaBackend>;
}

/** Structural helper for the host/backend hub without importing Host modules. */
export interface NativeUiaHostAdapter {
  capabilities(): GuiBackendCapabilities;
  observeForAgent(task: { readonly taskId: string; readonly revision: number; readonly controlGeneration: number }, signal: AbortSignal): Promise<{ readonly id: string; readonly summary: string; readonly complete: boolean; readonly fields?: JsonObject }>;
}
