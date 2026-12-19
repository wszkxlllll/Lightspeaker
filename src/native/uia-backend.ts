import { randomUUID } from "node:crypto";
import { stableDigest } from "../shared/ids.js";
import type { GuiBackendCapabilities } from "../provider/contracts.js";
import {
  decodeNativeControlReference,
  type NativeControlReference,
  type NativeUiaAuthorizationContext,
  type NativeUiaAuthorize,
  type NativeUiaBackend,
  type NativeUiaBackendFactory,
  type NativeUiaBackendFactoryContext,
  type NativeUiaBackendOptions,
  type NativeUiaElement,
  type NativeUiaInspection,
  type NativeUiaObservation,
  type NativeUiaObserveOptions,
  type NativeUiaOperationRaw,
  type NativeUiaOperationResult,
  type NativeUiaScope,
  type NativeUiaWorker,
  type NativeUiaWorkerRequest,
  type NativeUiaWorkerResponse,
  type NativeWindowTarget,
  nativeElementFingerprint,
} from "./contracts.js";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_ELEMENTS = 96;
const DEFAULT_MAX_QUERY_LENGTH = 256;
const MAX_OFFSET = 4_096;
const MAX_QUERY_RESULTS = 128;
const MAX_TEXT_LENGTH = 16_000;
const MAX_VALUE_LENGTH = 4_096;
const MAX_RUNTIME_ID_LENGTH = 1_024;
const MAX_HWND = (1n << 64n) - 1n;

/** Error code is intentionally stable and safe to show in a blocked receipt. */
export class NativeUiaError extends Error {
  public constructor(public readonly code: string, message = code, options?: ErrorOptions) {
    super(message, options);
    this.name = "NativeUiaError";
  }
}

interface ObservationBinding {
  readonly observation: NativeUiaObservation;
  readonly version?: string;
}

/**
 * Real Windows UIA backend. It owns one explicitly selected application
 * window and delegates only bounded UIA requests to a worker. There is no
 * desktop/window inventory method on this class by design.
 */
export class NativeUiaBackendImpl implements NativeUiaBackend {
  public readonly environmentId: string;
  public readonly target: NativeWindowTarget;

  private readonly worker: NativeUiaWorker;
  private readonly authorize: NativeUiaAuthorize;
  private readonly timeoutMs: number;
  private readonly maxElements: number;
  private readonly maxQueryLength: number;
  private readonly observations = new Map<string, ObservationBinding>();
  private closed = false;
  private closePromise: Promise<void> | undefined;

  public constructor(options: NativeUiaBackendOptions) {
    this.target = normalizeTarget(options.target);
    this.environmentId = options.environmentId?.trim() || `native-uia-${randomUUID()}`;
    this.worker = options.worker;
    if (typeof options.authorize !== "function") throw new NativeUiaError("NATIVE_UIA_AUTHORIZER_REQUIRED", "native UIA requires a live authorization check");
    this.authorize = options.authorize;
    this.timeoutMs = boundedInteger(options.timeoutMs, 100, 30_000, DEFAULT_TIMEOUT_MS);
    this.maxElements = boundedInteger(options.maxElements, 1, MAX_QUERY_RESULTS, DEFAULT_MAX_ELEMENTS);
    this.maxQueryLength = boundedInteger(options.maxQueryLength, 1, DEFAULT_MAX_QUERY_LENGTH, DEFAULT_MAX_QUERY_LENGTH);
  }

  public capabilities(): GuiBackendCapabilities {
    return {
      backendId: "lightspeaker-native-uia",
      version: "v1",
      observe: {
        scopes: ["focused", "page"],
        supportsText: true,
        supportsStructured: true,
        supportsScreenshot: false,
        screenshotDescription: "Native UIA does not capture screenshots; use the separately authorized browser backend for images.",
      },
      actions: [
        {
          name: "scroll",
          description: "Scroll one currently observed native UIA container by a bounded increment or bring one observed element into view. This is read-only and never sends pointer or keyboard input.",
          effects: ["read"],
          target: "reference",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              deltaX: { type: "number", minimum: -20_000, maximum: 20_000 },
              deltaY: { type: "number", minimum: -20_000, maximum: 20_000 },
              intoView: { type: "boolean" },
            },
          },
        },
        {
          name: "selectText",
          description: "Read the current native text selection, or select one exact observed substring through UIA TextPattern and read it back. This does not type, click, submit, save, or write application data.",
          effects: ["read"],
          target: "reference",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { text: { type: "string", maxLength: 512 } },
          },
        },
      ],
    };
  }

  public async observe(options: NativeUiaObserveOptions = {}, signal?: AbortSignal): Promise<NativeUiaObservation> {
    this.assertOpen();
    const scope = normalizeScope(options.scope);
    const query = normalizeQuery(options.query, this.maxQueryLength);
    const offset = normalizeOffset(options.offset);
    const limit = boundedInteger(options.limit, 1, this.maxElements, this.maxElements);
    const authorization = await this.checkAuthorization({ operation: "observe", target: this.target }, signal);
    const request: NativeUiaWorkerRequest = {
      operation: "observe",
      target: this.target,
      scope,
      offset,
      limit,
      ...(query === undefined ? {} : { query }),
    };
    const response = await this.requestWorker(request, signal, "observe");
    if (!response.ok) throw workerError(response.errorCode, response.message);
    if (response.result.operation !== "observe") throw new NativeUiaError("NATIVE_UIA_PROTOCOL", "worker returned a non-observation response");
    const observation = normalizeObservation(response.result, this.target, this.environmentId, authorization.version, {
      scope,
      query,
      offset,
      limit,
      maxElements: this.maxElements,
    });
    this.observations.set(observation.observationId, { observation, ...(authorization.version === undefined ? {} : { version: authorization.version }) });
    this.trimObservationCache();
    return observation;
  }

  public async inspect(observationId: string, runtimeId: string, signal?: AbortSignal): Promise<NativeUiaInspection> {
    this.assertOpen();
    const binding = this.bindingFor(observationId);
    const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
    const element = binding.observation.elements.find(candidate => candidate.runtimeId === normalizedRuntimeId);
    if (element === undefined) {
      return {
        observationId,
        target: this.target,
        element: emptyElement(normalizedRuntimeId),
        fingerprint: "",
        live: false,
      };
    }
    await this.checkAuthorization({ operation: "observe", target: this.target, observationId, runtimeId: normalizedRuntimeId }, signal);
    // A fresh bounded observe with the same runtime id is the live proof. It
    // does not search the desktop and keeps the original query/page bound.
    const fresh = await this.observe({
      scope: binding.observation.scope,
      ...(binding.observation.query === undefined ? {} : { query: binding.observation.query }),
      offset: binding.observation.resultOffset,
      limit: binding.observation.resultLimit,
    }, signal);
    const current = fresh.elements.find(candidate => candidate.runtimeId === normalizedRuntimeId);
    return {
      observationId: fresh.observationId,
      target: this.target,
      element: current ?? element,
      fingerprint: current === undefined ? "" : elementFingerprint(current),
      live: current !== undefined,
    };
  }

  public async scroll(input: { readonly observationId?: string; readonly runtimeId?: string; readonly fingerprint?: string; readonly deltaX?: number; readonly deltaY?: number; readonly intoView?: boolean }, signal?: AbortSignal): Promise<NativeUiaOperationResult> {
    this.assertOpen();
    const observation = input.observationId === undefined ? undefined : this.bindingFor(input.observationId).observation;
    const runtimeId = input.runtimeId === undefined ? undefined : normalizeRuntimeId(input.runtimeId);
    if (input.intoView === true && runtimeId === undefined) return blockedResult("scroll", "scroll into view requires an observed native control reference", this.target, observation);
    const fingerprintFailure = await this.checkFingerprint(observation, runtimeId, input.fingerprint, signal);
    if (fingerprintFailure !== undefined) return blockedResult("scroll", fingerprintFailure, this.target, observation);
    const deltaX = boundedDelta(input.deltaX);
    const deltaY = boundedDelta(input.deltaY);
    if (deltaX === undefined || deltaY === undefined || (deltaX === 0 && deltaY === 0 && input.intoView !== true)) {
      return blockedResult("scroll", "scroll requires a finite non-zero bounded delta or intoView=true", this.target, observation);
    }
    const authorization = await this.checkAuthorization({ operation: "scroll", target: this.target, ...(input.observationId === undefined ? {} : { observationId: input.observationId }), ...(runtimeId === undefined ? {} : { runtimeId }) }, signal);
    const expected = expectedElement(observation, runtimeId);
    const request: NativeUiaWorkerRequest = {
      operation: "scroll",
      target: this.target,
      deltaX,
      deltaY,
      ...(runtimeId === undefined ? {} : { runtimeId }),
      ...(input.intoView === true ? { intoView: true } : {}),
      ...(expected === undefined ? {} : { expected }),
    };
    let response: NativeUiaWorkerResponse;
    try {
      response = await this.requestWorker(request, signal, "scroll");
    } catch (error) {
      return possibleResult("scroll", errorMessage(error), this.target, observation, authorization.version);
    }
    if (!response.ok) return possibleResult("scroll", response.message ?? response.errorCode, this.target, observation, authorization.version);
    if (response.result.operation !== "scroll") return blockedResult("scroll", "worker returned a non-scroll response", this.target, observation);
    if (!response.result.delivered) return blockedResult("scroll", "native UIA refused the scroll", this.target, observation, authorization.version);
    const before = response.result.before === undefined ? observation : this.normalizeOperationObservation(response.result.before, authorization.version);
    const after = response.result.after === undefined ? undefined : this.normalizeOperationObservation(response.result.after, authorization.version);
    return {
      status: "performed",
      operation: "scroll",
      target: this.target,
      ...(before === undefined ? {} : { observationId: before.observationId, before }),
      ...(after === undefined ? {} : { after }),
      ...(authorization.version === undefined ? {} : { authorizationVersion: authorization.version }),
    };
  }

  public async selectText(input: { readonly observationId: string; readonly runtimeId: string; readonly fingerprint?: string; readonly text?: string }, signal?: AbortSignal): Promise<NativeUiaOperationResult> {
    this.assertOpen();
    const observation = this.bindingFor(input.observationId).observation;
    const runtimeId = normalizeRuntimeId(input.runtimeId);
    const element = observation.elements.find(candidate => candidate.runtimeId === runtimeId);
    if (element === undefined || !element.actions.includes("selectText")) return blockedResult("selectText", "the observed native control does not expose a TextPattern selection", this.target, observation);
    const fingerprintFailure = await this.checkFingerprint(observation, runtimeId, input.fingerprint, signal);
    if (fingerprintFailure !== undefined) return blockedResult("selectText", fingerprintFailure, this.target, observation);
    const text = normalizeSelectionText(input.text);
    const authorization = await this.checkAuthorization({ operation: "selectText", target: this.target, observationId: input.observationId, runtimeId }, signal);
    const expected = expectedElement(observation, runtimeId);
    const request: NativeUiaWorkerRequest = {
      operation: "selectText",
      target: this.target,
      runtimeId,
      ...(text === undefined ? {} : { text }),
      ...(expected === undefined ? {} : { expected }),
    };
    let response: NativeUiaWorkerResponse;
    try {
      response = await this.requestWorker(request, signal, "selectText");
    } catch (error) {
      return possibleResult("selectText", errorMessage(error), this.target, observation, authorization.version);
    }
    if (!response.ok) return possibleResult("selectText", response.message ?? response.errorCode, this.target, observation, authorization.version);
    if (response.result.operation !== "selectText") return blockedResult("selectText", "worker returned a non-select response", this.target, observation);
    if (!response.result.delivered) return blockedResult("selectText", "native UIA refused text selection", this.target, observation, authorization.version);
    const after = response.result.after === undefined ? undefined : this.normalizeOperationObservation(response.result.after, authorization.version);
    return {
      status: "performed",
      operation: "selectText",
      target: this.target,
      observationId: observation.observationId,
      ...(after === undefined ? {} : { after }),
      ...(isSafeSelection(after, runtimeId) && response.result.selectedText !== undefined ? { selectedText: redactText(response.result.selectedText) } : {}),
      ...(authorization.version === undefined ? {} : { authorizationVersion: authorization.version }),
    };
  }

  public async close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closed = true;
    this.closePromise = Promise.resolve(this.worker.close?.()).then(() => undefined);
    return this.closePromise;
  }

  private async checkAuthorization(context: NativeUiaAuthorizationContext, signal?: AbortSignal): Promise<{ readonly version?: string }> {
    signal?.throwIfAborted();
    const result = await withTimeout(Promise.resolve(this.authorize(context, { ...(signal === undefined ? {} : { signal }) })), signal, this.timeoutMs, "NATIVE_UIA_AUTH_TIMEOUT");
    if (!result.allowed) throw new NativeUiaError("NATIVE_UIA_NOT_AUTHORIZED", result.reason ?? "native application authorization is not active");
    return result.version === undefined ? {} : { version: result.version };
  }

  private async checkFingerprint(observation: NativeUiaObservation | undefined, runtimeId: string | undefined, expected: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
    if (expected === undefined || runtimeId === undefined || observation === undefined) return undefined;
    const original = observation.elements.find(candidate => candidate.runtimeId === runtimeId);
    if (original === undefined) return "native UIA target reference is no longer present";
    if (nativeElementFingerprint(original) !== expected) return "native UIA target fingerprint does not match the observation";
    const live = await this.inspect(observation.observationId, runtimeId, signal);
    if (!live.live) return "native UIA target disappeared before dispatch";
    if (live.fingerprint !== expected) return "native UIA target changed after observation; re-observe before dispatch";
    return undefined;
  }

  private async requestWorker(request: NativeUiaWorkerRequest, signal: AbortSignal | undefined, operation: string): Promise<NativeUiaWorkerResponse> {
    signal?.throwIfAborted();
    const response = await withTimeout(this.worker.request(request, { ...(signal === undefined ? {} : { signal }), timeoutMs: this.timeoutMs }), signal, this.timeoutMs + 250, `NATIVE_UIA_${operation.toUpperCase()}_TIMEOUT`);
    if (!response || typeof response !== "object" || typeof response.ok !== "boolean") throw new NativeUiaError("NATIVE_UIA_PROTOCOL", "native UIA worker returned invalid JSON");
    if (response.ok) {
      const result = response.result;
      if (!result || typeof result !== "object" || typeof (result as { operation?: unknown }).operation !== "string") throw new NativeUiaError("NATIVE_UIA_PROTOCOL", "native UIA worker omitted the operation result");
      const returnedTarget = (result as { target?: unknown }).target;
      if (!sameTarget(returnedTarget, this.target)) throw new NativeUiaError("NATIVE_UIA_TARGET_CHANGED", "native UIA worker returned a different window identity");
    }
    return response;
  }

  private normalizeOperationObservation(raw: NonNullable<NativeUiaOperationRaw["before"]>, version?: string): NativeUiaObservation {
    const operation = raw.operation === "observe" ? raw : { ...raw, operation: "observe" as const };
    return normalizeObservation(operation, this.target, this.environmentId, version, {
      scope: operation.scope,
      query: operation.query,
      offset: operation.offset,
      limit: operation.limit,
      maxElements: this.maxElements,
    });
  }

  private bindingFor(observationId: string): ObservationBinding {
    if (typeof observationId !== "string" || observationId.length === 0) throw new NativeUiaError("NATIVE_UIA_OBSERVATION_UNKNOWN", "native UIA observation is missing");
    const binding = this.observations.get(observationId);
    if (binding === undefined) throw new NativeUiaError("NATIVE_UIA_OBSERVATION_UNKNOWN", "native UIA observation is expired or belongs to another task");
    return binding;
  }

  private trimObservationCache(): void {
    while (this.observations.size > 32) {
      const oldest = this.observations.keys().next().value;
      if (typeof oldest !== "string") break;
      this.observations.delete(oldest);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new NativeUiaError("NATIVE_UIA_CLOSED", "native UIA backend is closed");
  }
}

/** Factory protocol intentionally requires the caller to supply one exact target. */
export function createNativeUiaBackendFactory(options: Omit<NativeUiaBackendOptions, "target"> & { readonly authorize?: NativeUiaAuthorize }): NativeUiaBackendFactory {
  if (typeof options.authorize !== "function") throw new NativeUiaError("NATIVE_UIA_AUTHORIZER_REQUIRED", "native UIA factory requires a live authorization checker");
  return {
    backendId: "lightspeaker-native-uia",
    async open(context: NativeUiaBackendFactoryContext): Promise<NativeUiaBackend> {
      context.signal?.throwIfAborted();
      return new NativeUiaBackendImpl({ ...options, target: context.target });
    },
  };
}

/** Short aliases make the factory usable by a generic backend hub. */
export const createNativeBackendFactory = createNativeUiaBackendFactory;
export const NativeUiaBackendSession = NativeUiaBackendImpl;

function normalizeTarget(target: NativeWindowTarget): NativeWindowTarget {
  if (!target || typeof target !== "object") throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target is required");
  const applicationId = typeof target.applicationId === "string" ? target.applicationId.trim() : "";
  if (applicationId.length === 0 || applicationId.length > 256) throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target application id is invalid");
  if (!Number.isSafeInteger(target.pid) || target.pid < 1) throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target pid is invalid");
  const hwnd = normalizeHandle(target.hwnd);
  if (hwnd === 0n || hwnd > MAX_HWND) throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target hwnd is invalid");
  const displayName = typeof target.displayName === "string" && target.displayName.trim().length > 0
    ? target.displayName.trim().slice(0, 256)
    : undefined;
  return { applicationId, pid: target.pid, hwnd: hwnd.toString(10), ...(displayName === undefined ? {} : { displayName }) };
}

function sameTarget(value: unknown, expected: NativeWindowTarget): boolean {
  if (!value || typeof value !== "object") return false;
  const candidate = value as { applicationId?: unknown; pid?: unknown; hwnd?: unknown };
  try {
    return candidate.pid === expected.pid && normalizeHandle(candidate.hwnd) === BigInt(expected.hwnd)
      && (candidate.applicationId === undefined || candidate.applicationId === expected.applicationId);
  } catch {
    return false;
  }
}

function normalizeHandle(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value !== "string") throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target hwnd must be a decimal handle");
  const text = value.trim();
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/iu.test(text)) throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target hwnd must be a decimal handle");
  try { return BigInt(text); } catch { throw new NativeUiaError("NATIVE_UIA_TARGET_INVALID", "native target hwnd is not an integer"); }
}

function normalizeScope(scope: NativeUiaScope | undefined): NativeUiaScope {
  if (scope === undefined || scope === "window") return "window";
  if (scope === "focused") return scope;
  throw new NativeUiaError("NATIVE_UIA_SCOPE_INVALID", "native UIA scope must be focused or window");
}

function normalizeQuery(query: string | undefined, maxLength: number): string | undefined {
  if (query === undefined) return undefined;
  if (typeof query !== "string") throw new NativeUiaError("NATIVE_UIA_QUERY_INVALID", "native UIA query must be text");
  const normalized = query.trim();
  if (normalized.length === 0) return undefined;
  if (normalized.length > maxLength) throw new NativeUiaError("NATIVE_UIA_QUERY_INVALID", "native UIA query is too long");
  return normalized;
}

function normalizeOffset(offset: number | undefined): number {
  const value = offset ?? 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_OFFSET) throw new NativeUiaError("NATIVE_UIA_OFFSET_INVALID", "native UIA query offset is outside its bound");
  return value;
}

function boundedInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new NativeUiaError("NATIVE_UIA_LIMIT_INVALID", "native UIA limit is outside its bound");
  return value;
}

function boundedDelta(value: number | undefined): number | undefined {
  if (value === undefined) return 0;
  if (!Number.isFinite(value) || Math.abs(value) > 20_000) return undefined;
  return Math.trunc(value);
}

function normalizeRuntimeId(runtimeId: string): string {
  if (typeof runtimeId !== "string") throw new NativeUiaError("NATIVE_UIA_REFERENCE_INVALID", "native UIA runtime id is required");
  const value = runtimeId.trim();
  if (value.length === 0 || value.length > MAX_RUNTIME_ID_LENGTH || !/^[0-9A-Za-z._:-]+$/u.test(value)) throw new NativeUiaError("NATIVE_UIA_REFERENCE_INVALID", "native UIA runtime id is invalid");
  return value;
}

function normalizeSelectionText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  if (typeof text !== "string" || text.length === 0 || text.length > 512) throw new NativeUiaError("NATIVE_UIA_SELECTION_INVALID", "native text selection is outside its bound");
  return text;
}

function normalizeObservation(
  raw: { readonly operation: "observe"; readonly target: { readonly pid: number; readonly hwnd: string }; readonly title?: string; readonly text?: string; readonly textLength?: number; readonly textComplete?: boolean; readonly elements: readonly NativeUiaElement[]; readonly complete: boolean; readonly scope: NativeUiaScope; readonly query?: string; readonly offset: number; readonly limit: number; readonly totalCandidateCount: number; readonly matchingCandidateCount: number; readonly hasMore: boolean; readonly focusedRuntimeId?: string; readonly scroll?: { readonly horizontalPercent?: number; readonly verticalPercent?: number } },
  target: NativeWindowTarget,
  environmentId: string,
  authorizationVersion: string | undefined,
  options: { readonly scope: NativeUiaScope; readonly query?: string; readonly offset: number; readonly limit: number; readonly maxElements: number },
): NativeUiaObservation {
  if (!sameTarget(raw.target, target)) throw new NativeUiaError("NATIVE_UIA_TARGET_CHANGED", "native UIA observation belongs to another window");
  const elements = Array.isArray(raw.elements) ? raw.elements.slice(0, options.maxElements).map(normalizeElement) : [];
  // Rebuild the public text only from already-sanitized elements. A worker
  // supplied aggregate string is never trusted to bypass password/value
  // redaction when a control changed between reads.
  const text = redactText(elements.map(element => element.name ?? element.value ?? element.selectedText ?? "").filter(Boolean).join("\n"));
  const rawTextLength = safeInteger(raw.textLength);
  const rawOffset = safeInteger(raw.offset);
  const rawLimit = safeInteger(raw.limit);
  const resultTextLength = rawTextLength !== undefined && rawTextLength >= text.length ? rawTextLength : text.length;
  const resultOffset = rawOffset !== undefined && rawOffset >= 0 ? rawOffset : options.offset;
  const resultLimit = rawLimit !== undefined && rawLimit > 0 ? Math.min(rawLimit, options.limit) : options.limit;
  const totalCandidateCount = safeCount(raw.totalCandidateCount, elements.length);
  const matchingCandidateCount = safeCount(raw.matchingCandidateCount, elements.length);
  const hasMore = raw.hasMore === true || raw.complete !== true && elements.length >= resultLimit;
  const rawTitle = typeof raw.title === "string" ? redactText(raw.title).slice(0, 256) : target.displayName ?? target.applicationId;
  const title = sensitiveName(rawTitle) ? "[redacted native window]" : rawTitle;
  const fingerprint = stableDigest({
    target: { applicationId: target.applicationId, pid: target.pid, hwnd: target.hwnd },
    title,
    text,
    elements: elements.map(element => ({ runtimeId: element.runtimeId, role: element.role, name: element.name, value: element.value, selectedText: element.selectedText, enabled: element.enabled, offscreen: element.offscreen, rect: element.rect })),
    scope: options.scope,
    query: options.query,
    offset: resultOffset,
  });
  const observationId = `${environmentId}:${randomUUID()}`;
  return {
    observationId,
    environmentId,
    target,
    title,
    text,
    textLength: resultTextLength,
    textComplete: raw.textComplete !== false,
    elements,
    complete: raw.complete === true,
    capturedAt: new Date().toISOString(),
    scope: options.scope,
    ...(options.query === undefined ? {} : { query: options.query }),
    resultOffset,
    resultLimit,
    totalCandidateCount,
    matchingCandidateCount,
    returnedCandidateCount: elements.length,
    hasMore,
    ...(typeof raw.focusedRuntimeId === "string" ? { focusedRuntimeId: raw.focusedRuntimeId.slice(0, MAX_RUNTIME_ID_LENGTH) } : {}),
    ...(raw.scroll === undefined ? {} : { scroll: normalizeScroll(raw.scroll) }),
    ...(authorizationVersion === undefined ? {} : { authorizationVersion }),
    fingerprint,
  };
}

function normalizeElement(value: NativeUiaElement): NativeUiaElement {
  if (!value || typeof value !== "object") throw new NativeUiaError("NATIVE_UIA_PROTOCOL", "native UIA element is invalid");
  const runtimeId = normalizeRuntimeId(value.runtimeId);
  const role = typeof value.role === "string" && value.role.trim() ? value.role.trim().slice(0, 128) : "Unknown";
  const sensitive = value.sensitive === true || sensitiveName(value.name);
  const name = boundedText(value.name, 512);
  const rawAutomationId = boundedText(value.automationId, 256);
  const fieldSensitive = sensitive || sensitiveName(rawAutomationId);
  const automationId = fieldSensitive ? undefined : rawAutomationId;
  const safeValue = fieldSensitive ? undefined : boundedText(value.value, MAX_VALUE_LENGTH);
  const safeSelection = fieldSensitive ? undefined : boundedText(value.selectedText, 2_048);
  const actions = Array.isArray(value.actions)
    ? value.actions.filter((action): action is "read" | "scroll" | "selectText" => action === "read" || action === "scroll" || action === "selectText")
    : ["read" as const];
  const safeActions = fieldSensitive ? actions.filter(action => action !== "selectText") : actions;
  return {
    runtimeId,
    ...(typeof value.parentRuntimeId === "string" ? { parentRuntimeId: value.parentRuntimeId.slice(0, MAX_RUNTIME_ID_LENGTH) } : {}),
    role,
    ...(name === undefined ? {} : { name }),
    ...(automationId === undefined ? {} : { automationId }),
    ...(safeValue === undefined ? {} : { value: safeValue }),
    ...(safeSelection === undefined ? {} : { selectedText: safeSelection }),
    enabled: value.enabled !== false,
    offscreen: value.offscreen === true,
    focused: value.focused === true,
    ...(fieldSensitive ? { sensitive: true } : {}),
    ...(value.rect === undefined ? {} : { rect: normalizeRect(value.rect) }),
    actions: [...new Set(safeActions)],
    ...(value.scroll === undefined ? {} : { scroll: normalizeScroll(value.scroll) }),
  };
}

function emptyElement(runtimeId: string): NativeUiaElement {
  return { runtimeId, role: "Unknown", enabled: false, offscreen: true, focused: false, actions: ["read"] };
}

function normalizeRect(value: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y) || !Number.isFinite(value.width) || !Number.isFinite(value.height) || value.width < 0 || value.height < 0) throw new NativeUiaError("NATIVE_UIA_PROTOCOL", "native UIA rectangle is invalid");
  return { x: Math.trunc(value.x), y: Math.trunc(value.y), width: Math.trunc(value.width), height: Math.trunc(value.height) };
}

function normalizeScroll(value: { readonly horizontalPercent?: number; readonly verticalPercent?: number }): { readonly horizontalPercent?: number; readonly verticalPercent?: number } {
  const horizontalPercent = finitePercent(value.horizontalPercent);
  const verticalPercent = finitePercent(value.verticalPercent);
  return { ...(horizontalPercent === undefined ? {} : { horizontalPercent }), ...(verticalPercent === undefined ? {} : { verticalPercent }) };
}

function finitePercent(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(-1, Math.min(100, value));
}

function boundedText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").trim();
  return normalized.length === 0 ? undefined : normalized.slice(0, max);
}

function redactText(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").slice(0, MAX_TEXT_LENGTH);
}

function sensitiveName(value: string | undefined): boolean {
  return typeof value === "string" && /(?:password|passwd|passcode|secret|token|credential|authorization|cookie|session(?:id)?|csrf|api[_ -]?key|\u5bc6\u7801|\u53e3\u4ee4|\u4ee4\u724c|\u5bc6\u94a5)/iu.test(value);
}

function elementFingerprint(element: NativeUiaElement): string {
  return nativeElementFingerprint(element);
}

function isSafeSelection(observation: NativeUiaObservation | undefined, runtimeId: string | undefined): boolean {
  if (observation === undefined || runtimeId === undefined) return false;
  const element = observation.elements.find(candidate => candidate.runtimeId === runtimeId);
  return element !== undefined && element.sensitive !== true && !sensitiveName(element.name);
}

function expectedElement(observation: NativeUiaObservation | undefined, runtimeId: string | undefined): { readonly role: string; readonly name?: string; readonly value?: string; readonly enabled: boolean; readonly offscreen: boolean } | undefined {
  if (observation === undefined || runtimeId === undefined) return undefined;
  const element = observation.elements.find(candidate => candidate.runtimeId === runtimeId);
  if (element === undefined) return undefined;
  return {
    role: element.role,
    ...(element.name === undefined ? {} : { name: element.name }),
    ...(element.value === undefined ? {} : { value: element.value }),
    enabled: element.enabled,
    offscreen: element.offscreen,
  };
}

function safeCount(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_OFFSET + MAX_QUERY_RESULTS) : fallback;
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function workerError(code: string, message?: string): NativeUiaError {
  const normalizedCode = code || "NATIVE_UIA_WORKER_ERROR";
  return new NativeUiaError(normalizedCode, message ?? normalizedCode);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function blockedResult(operation: "scroll" | "selectText", reason: string, target: NativeWindowTarget, observation?: NativeUiaObservation, authorizationVersion?: string): NativeUiaOperationResult {
  return {
    status: "blocked",
    operation,
    target,
    ...(observation === undefined ? {} : { observationId: observation.observationId, before: observation }),
    reason,
    ...(authorizationVersion === undefined ? {} : { authorizationVersion }),
  };
}

function possibleResult(operation: "scroll" | "selectText", reason: string, target: NativeWindowTarget, observation?: NativeUiaObservation, authorizationVersion?: string): NativeUiaOperationResult {
  return {
    status: "possibly-dispatched",
    operation,
    target,
    ...(observation === undefined ? {} : { observationId: observation.observationId, before: observation }),
    reason,
    ...(authorizationVersion === undefined ? {} : { authorizationVersion }),
  };
}

async function withTimeout<T>(promise: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, code: string): Promise<T> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new NativeUiaError("NATIVE_UIA_ABORTED");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal?.reason instanceof Error ? signal.reason : new NativeUiaError("NATIVE_UIA_ABORTED"));
    signal?.addEventListener("abort", abort, { once: true });
  });
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NativeUiaError(code, code)), timeoutMs);
  });
  try {
    return await Promise.race([promise, aborted, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort !== undefined) signal?.removeEventListener("abort", abort);
  }
}
