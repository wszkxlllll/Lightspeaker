export type BrowserEffect = "read" | "draft" | "commit" | "unknown";

/**
 * Sanitized action-signal classes emitted by BrowserPage. The page adapter is
 * the single owner of the verb extraction; Host/Execution consume only this
 * stable class and never maintain a second danger-word list.
 */
export type BrowserActionSignalKind = "effect" | "navigation" | "custom" | "other";

export function browserActionSignalKind(signal: string): BrowserActionSignalKind {
  const separator = signal.indexOf("=");
  if (separator < 1) return "other";
  const value = signal.slice(separator + 1).toLowerCase();
  if (value.startsWith("effect:")) return "effect";
  if (value.startsWith("nav:")) return "navigation";
  if (value === "custom") return "custom";
  return "other";
}

/** Named single-key values shared by the Browser executor and Host model contract. */
export const BROWSER_NAMED_KEYS = [
  "ENTER", "RETURN", "TAB", "ESC", "ESCAPE", "BACKSPACE", "DELETE", "SPACE",
  "ARROWLEFT", "ARROWRIGHT", "ARROWUP", "ARROWDOWN", "HOME", "END", "PAGEUP", "PAGEDOWN",
] as const;

export type BrowserNamedKey = (typeof BROWSER_NAMED_KEYS)[number];

export type BrowserLocator =
  | { readonly kind: "css"; readonly selector: string }
  | { readonly kind: "role"; readonly role: string; readonly name?: string; readonly exactName?: boolean }
  | { readonly kind: "control"; readonly observationId: string; readonly index: number; readonly fingerprint: string }
  | { readonly kind: "point"; readonly x: number; readonly y: number }
  /** The document viewport, used only by the read-only scroll action. */
  | { readonly kind: "page" };

/** A short-lived reference projected from one live observation. */
export interface BrowserControlReference {
  readonly observationId: string;
  readonly index: number;
  readonly fingerprint: string;
  readonly domMutationVersion?: number;
  readonly visible: boolean;
  readonly obstructed: boolean;
  readonly focused: boolean;
}

const CONTROL_REFERENCE_PREFIX = "control-ref:";

export function encodeBrowserControlReference(reference: BrowserControlReference): string {
  return `${CONTROL_REFERENCE_PREFIX}${encodeURIComponent(JSON.stringify(reference))}`;
}

export function decodeBrowserControlReference(value: string): BrowserControlReference | undefined {
  if (!value.startsWith(CONTROL_REFERENCE_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(value.slice(CONTROL_REFERENCE_PREFIX.length))) as Partial<BrowserControlReference>;
    if (typeof parsed.observationId !== "string" || typeof parsed.index !== "number" || !Number.isInteger(parsed.index) || parsed.index < 0 || typeof parsed.fingerprint !== "string" || typeof parsed.visible !== "boolean" || typeof parsed.obstructed !== "boolean" || typeof parsed.focused !== "boolean") return undefined;
    return parsed as BrowserControlReference;
  } catch {
    return undefined;
  }
}

export interface BrowserTarget {
  readonly locator: BrowserLocator;
  /** A stable identity captured by observe/inspect, not a DOM position. */
  readonly fingerprint?: string;
  /** Current value(s) that must still be present before a write. */
  readonly expectedValue?: string;
  readonly expectedPageId?: string;
  readonly expectedObservationId?: string;
  /** Exact DOM mutation version captured with a temporary control reference. */
  readonly expectedDomMutationVersion?: number;
  /** Only asserted when the captured reference was focused. */
  readonly expectedFocused?: boolean;
}

/** Read-only navigation requested against the currently attached page. */
export type BrowserNavigationMode = "open" | "back" | "forward" | "reload";

export interface BrowserNavigationRequest {
  readonly mode: BrowserNavigationMode;
  /** Required for `open`; never accepted for history/reload. */
  readonly url?: string;
  /** Optional current-page reference, normally `page:viewport`, for stale checks. */
  readonly target?: BrowserTarget;
  /** Host-owned provenance; model text/tool arguments never grant this value. */
  readonly source?: "explicit" | "startup" | "observed" | "public";
}

export type BrowserMouseButton = "left" | "middle" | "right";
export type BrowserClickCount = 1 | 2;
export type BrowserTextMode = "replace" | "insert" | "append";
export type BrowserKeyModifier = "CTRL" | "ALT" | "SHIFT" | "META";
export type BrowserScrollAlignment = "start" | "center" | "end" | "nearest";

export interface BrowserClickOptions {
  readonly button?: BrowserMouseButton;
  readonly clickCount?: BrowserClickCount;
}

export interface BrowserTextOptions {
  readonly mode?: BrowserTextMode;
}

export interface BrowserPressOptions {
  readonly modifiers?: readonly BrowserKeyModifier[];
}

export interface BrowserSelectOption {
  readonly label?: string;
  readonly value?: string;
}

/** Read-only viewport/container scrolling; never carries arbitrary script. */
export interface BrowserScrollRequest {
  /** Omit for the document viewport. A target means scroll that object into view. */
  readonly target?: BrowserTarget;
  /** Optional live region rectangle for a bounded scroll container. */
  readonly region?: BrowserRect;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly intoView?: boolean;
  readonly block?: BrowserScrollAlignment;
  readonly inline?: BrowserScrollAlignment;
}

export interface BrowserDragOptions {
  readonly button?: BrowserMouseButton;
}

export interface BrowserRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface BrowserElementSnapshot {
  readonly index: number;
  readonly tag: string;
  readonly role?: string;
  readonly name?: string;
  readonly id?: string;
  readonly fieldName?: string;
  readonly type?: string;
  /** The field is sensitive; its value is intentionally absent from observations. */
  readonly sensitive?: boolean;
  readonly value?: string;
  readonly checked?: boolean;
  readonly selected?: string;
  /** Host-local, snapshot-bound proof of a local display relation. */
  readonly displayRelation?: boolean;
  /** Observable page markers that may indicate persistence outside submit. */
  readonly autoSaveSignals?: readonly string[];
  /** Sanitized DOM/application action markers (for example command=form submit). */
  readonly actionSignals?: readonly string[];
  /** Host-local exact HTTP(S) href captured from this observation. */
  readonly navigationUrl?: string;
  /** The observed link would otherwise open a new browsing context. */
  readonly opensNewContext?: boolean;
  readonly disabled: boolean;
  readonly editable: boolean;
  readonly rect: BrowserRect;
  readonly visible: boolean;
  /** CSS-visible is distinct from being inside the current viewport. */
  readonly inViewport?: boolean;
  readonly obstructed: boolean;
  readonly obstruction?: { readonly tag: string; readonly id?: string; readonly role?: string };
  readonly fingerprint: string;
}

export interface BrowserFormSnapshot {
  readonly index: number;
  readonly id?: string;
  readonly name?: string;
  readonly action: string;
  readonly method: string;
  readonly controls: readonly number[];
}

export interface BrowserQueryMetadata {
  readonly query: string;
  readonly terms: readonly string[];
  readonly matchedTerms: readonly string[];
  readonly unmatchedTerms: readonly string[];
  readonly resultOffset: number;
  readonly resultLimit: number;
  readonly totalCandidateCount: number;
  readonly matchingCandidateCount: number;
  readonly returnedCandidateCount: number;
  readonly omittedCandidateCount: number;
  readonly hasMore: boolean;
  /** False when the loaded page/body or candidate window was not exhausted. */
  readonly complete: boolean;
  readonly converged: boolean;
  readonly textComplete: boolean;
  readonly textLength: number;
  readonly projectedTextLength: number;
  readonly textNeighborhoodCount: number;
  readonly textMatchCount: number;
  readonly offscreenCandidateCount: number;
  readonly returnedOffscreenCount: number;
  readonly ambiguousNameGroups: number;
  readonly ambiguousNameCandidateCount: number;
}

export interface BrowserObservation {
  readonly observationId: string;
  readonly pageId: string;
  readonly url: string;
  readonly origin: string;
  readonly title: string;
  /** Bounded readable body text from the authorized page. */
  readonly text?: string;
  /** Length and completeness of the sanitized page-body capture before query projection. */
  readonly textLength?: number;
  readonly textComplete?: boolean;
  readonly readyState: string;
  readonly viewport: { readonly width: number; readonly height: number; readonly deviceScaleFactor: number; readonly zoom: number };
  readonly scroll: { readonly x: number; readonly y: number };
  /** Monotonic DOM structural mutation counter for one page generation. */
  readonly domMutationVersion?: number;
  readonly focused?: { readonly tag: string; readonly id?: string; readonly fieldName?: string; readonly value?: string };
  readonly modal?: { readonly type: string; readonly message?: string };
  readonly elements: readonly BrowserElementSnapshot[];
  readonly forms: readonly BrowserFormSnapshot[];
  readonly fingerprint: string;
  readonly complete: boolean;
  readonly capturedAt: string;
  readonly observationMode?: "focused" | "page";
  readonly query?: string;
  readonly queryMeta?: BrowserQueryMetadata;
  readonly capturedBytes?: number;
}

export interface BrowserObserveOptions {
  readonly scope?: "focused" | "page";
  readonly query?: string;
  readonly maxElements?: number;
  /** Zero-based page within ranked query results; ignored when no query is supplied. */
  readonly offset?: number;
}

export interface BrowserInspection {
  readonly observationId: string;
  readonly pageId: string;
  readonly pageGeneration: number;
  readonly domMutationVersion?: number;
  readonly url: string;
  readonly fingerprint: string;
  readonly element: BrowserElementSnapshot;
  readonly focused: boolean;
  readonly targetIsTopmost: boolean;
  readonly pageComplete: boolean;
}

export interface BrowserOperationResult {
  readonly status: "performed" | "not-dispatched" | "possibly-dispatched";
  readonly pageId: string;
  readonly observationId: string;
  readonly pageGeneration: number;
  readonly before: BrowserObservation;
  readonly after?: BrowserObservation;
  readonly actualValue?: string;
  readonly reason?: string;
}

export interface BrowserBackend {
  readonly environmentId: string;
  readonly pageId: string;
  observe(signal?: AbortSignal): Promise<BrowserObservation>;
  inspect(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserInspection>;
  click(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult>;
  inputText(target: BrowserTarget, text: string, signal?: AbortSignal): Promise<BrowserOperationResult>;
  press(target: BrowserTarget, key: string, signal?: AbortSignal): Promise<BrowserOperationResult>;
  /** Optional read-only navigation; existing backends remain source-compatible. */
  navigate?(request: BrowserNavigationRequest | string, signal?: AbortSignal): Promise<BrowserObservation>;
  /** Optional richer actions keep existing backend implementations source-compatible. */
  clickWithOptions?(target: BrowserTarget, options?: BrowserClickOptions, signal?: AbortSignal): Promise<BrowserOperationResult>;
  inputTextWithOptions?(target: BrowserTarget, text: string, options?: BrowserTextOptions, signal?: AbortSignal): Promise<BrowserOperationResult>;
  pressWithOptions?(target: BrowserTarget, key: string, options?: BrowserPressOptions, signal?: AbortSignal): Promise<BrowserOperationResult>;
  hover?(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult>;
  focus?(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult>;
  selectOption?(target: BrowserTarget, option: BrowserSelectOption, signal?: AbortSignal): Promise<BrowserOperationResult>;
  /** Rich browser action names consumed by the low-level Execution bridge. */
  clickVariant?(target: BrowserTarget, options?: BrowserClickOptions, signal?: AbortSignal): Promise<BrowserOperationResult>;
  inputTextMode?(target: BrowserTarget, text: string, mode: BrowserTextMode, signal?: AbortSignal): Promise<BrowserOperationResult>;
  pressCombo?(target: BrowserTarget, key: string, modifiers: readonly BrowserKeyModifier[], signal?: AbortSignal): Promise<BrowserOperationResult>;
  scroll?(target: BrowserTarget, deltaX: number, deltaY: number, viewport: boolean, signal?: AbortSignal): Promise<BrowserOperationResult>;
  scrollIntoView?(target: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult>;
  select?(target: BrowserTarget, option: BrowserSelectOption, signal?: AbortSignal): Promise<BrowserOperationResult>;
  drag?(source: BrowserTarget, destination: BrowserTarget, signal?: AbortSignal): Promise<BrowserOperationResult>;
  screenshot(signal?: AbortSignal): Promise<Uint8Array>;
}

export function isCommitEffect(effect: BrowserEffect): boolean {
  return effect === "commit" || effect === "unknown";
}

