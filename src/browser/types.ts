export type BrowserEffect = "read" | "draft" | "commit" | "unknown";

export type BrowserLocator =
  | { readonly kind: "css"; readonly selector: string }
  | { readonly kind: "role"; readonly role: string; readonly name?: string; readonly exactName?: boolean }
  | { readonly kind: "point"; readonly x: number; readonly y: number };

export interface BrowserTarget {
  readonly locator: BrowserLocator;
  /** A stable identity captured by observe/inspect, not a DOM position. */
  readonly fingerprint?: string;
  /** Current value(s) that must still be present before a write. */
  readonly expectedValue?: string;
  readonly expectedPageId?: string;
  readonly expectedObservationId?: string;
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
  readonly value?: string;
  readonly checked?: boolean;
  readonly selected?: string;
  /** Observable page markers that may indicate persistence outside submit. */
  readonly autoSaveSignals?: readonly string[];
  readonly disabled: boolean;
  readonly editable: boolean;
  readonly rect: BrowserRect;
  readonly visible: boolean;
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

export interface BrowserObservation {
  readonly observationId: string;
  readonly pageId: string;
  readonly url: string;
  readonly origin: string;
  readonly title: string;
  /** Bounded readable body text from the authorized page. */
  readonly text?: string;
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
  readonly capturedBytes?: number;
}

export interface BrowserObserveOptions {
  readonly scope?: "focused" | "page";
  readonly query?: string;
  readonly maxElements?: number;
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
  screenshot(signal?: AbortSignal): Promise<Uint8Array>;
}

export function isCommitEffect(effect: BrowserEffect): boolean {
  return effect === "commit" || effect === "unknown";
}

