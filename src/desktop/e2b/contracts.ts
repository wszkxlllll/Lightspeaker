import type { DesktopCoordinateMode, DesktopDriver, DesktopIsolation, DesktopObservation } from "../contracts.js";
import type { GuiBackendCapabilities } from "../../provider/contracts.js";
import type { E2bWriterArtifact, E2bWriterExportRequest, E2bWriterPrepareRequest } from "./writer.js";

/** Physical pixels are the only coordinates accepted by E2B Desktop. */
export interface E2bViewport {
  readonly width: number;
  readonly height: number;
  readonly coordinateSpace: "physical";
}

/**
 * Structural subset of the mature computer-cloud adapter. The Host injects
 * the real `@e2b/desktop` Sandbox adapter; tests use this seam so no E2B
 * allocation is made by the unit suite.
 */
export interface E2bComputerSession {
  readonly id: string;
  readonly backend?: string;
  readonly viewport: E2bViewport;
  readonly openedAt?: string;
}

export interface E2bComputerObservationCapture {
  readonly capturedAt?: string;
  readonly viewport: E2bViewport;
  readonly screenshot: {
    readonly mediaType: "image/png" | "image/jpeg";
    readonly data: Uint8Array;
  };
}

export type E2bComputerAction =
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "click"; readonly point: E2bPoint }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "double_click"; readonly point: E2bPoint }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "right_click"; readonly point: E2bPoint }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "middle_click"; readonly point: E2bPoint }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "hover"; readonly point: E2bPoint }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "type"; readonly text: string }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "keypress"; readonly keys: readonly string[] }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "scroll"; readonly point: E2bPoint; readonly direction: "up" | "down"; readonly ticks: number }
  | { readonly actionId: string; readonly basedOn: string; readonly kind: "drag"; readonly from: E2bPoint; readonly to: E2bPoint }
  | { readonly actionId: string; readonly kind: "wait"; readonly durationMs: number };

export interface E2bPoint {
  readonly x: number;
  readonly y: number;
}

export interface E2bComputerActionReceipt {
  readonly actionId: string;
  readonly status: "completed" | "partial" | "refused" | "failed" | "cancelled";
  readonly driverCode?: string;
  readonly message?: string;
}

export interface E2bComputerLike {
  open(options: { readonly viewport?: E2bViewport }, signal: AbortSignal): Promise<E2bComputerSession>;
  observe(session: E2bComputerSession, observationId: string, signal: AbortSignal): Promise<E2bComputerObservationCapture>;
  execute(
    session: E2bComputerSession,
    action: E2bComputerAction,
    signal: AbortSignal,
    options?: { readonly executionObservationId?: string },
  ): Promise<E2bComputerActionReceipt>;
  close(session: E2bComputerSession): Promise<void>;
  /** Reconcile an uncertain Sandbox.create when no session was published. */
  dispose?(): Promise<void>;
  /** Trusted Host-only application startup; never projected as a model action. */
  readonly host?: {
    launchApplication(session: E2bComputerSession, application: E2bAllowedApplication, signal: AbortSignal, uri?: string): Promise<void>;
    writeFile?(session: E2bComputerSession, path: string, data: Uint8Array | string, signal: AbortSignal): Promise<void>;
    readFile?(session: E2bComputerSession, path: string, signal: AbortSignal): Promise<Uint8Array>;
    /** Fixed-parameter export from the currently open Writer document. */
    exportWriterDocument?(session: E2bComputerSession, outputPath: string, signal: AbortSignal): Promise<void>;
    removeFile?(session: E2bComputerSession, path: string, signal: AbortSignal): Promise<void>;
  };
}

export type E2bAllowedApplication =
  | "google-chrome"
  | "firefox"
  | "libreoffice"
  | "libreoffice-writer"
  | "libreoffice-calc"
  | "libreoffice-impress";

export interface E2bDesktopDriverOptions {
  readonly computer: E2bComputerLike;
  /** Host-selected allowlisted application to initialize before first observe. */
  readonly initialApplication?: E2bAllowedApplication;
  readonly environmentId?: string;
  readonly now?: () => string;
  readonly observationIdFactory?: () => string;
  readonly maxScreenshotBytes?: number;
  /** Kept explicit so Host wiring can assert the expected driver contract. */
  readonly coordinateMode?: DesktopCoordinateMode;
  readonly isolation?: DesktopIsolation;
  /**
   * Host-only coordinate policy. The model cannot supply this callback or
   * influence its result. A click or drag endpoint remains unknown unless the
   * Host authorizer accepts the exact point on the current screenshot-bound
   * observation.
   */
  readonly authorizeCoordinateClick?: E2bCoordinateClickAuthorizer;
}

/** Coordinate admission is deliberately separate from the Review effect class. */
export type E2bCoordinateClickAdmission = "allow" | "deny";

export interface E2bCoordinateClickAuthorizationInput {
  readonly task: E2bTaskBinding;
  readonly observation: DesktopObservation;
  readonly point: E2bPoint;
  /** Drag endpoints are reported as left-button, single-click admission. */
  readonly button: "left" | "right" | "middle";
  readonly clickCount: 1 | 2;
}

/** A bounded Host decision about current-frame click/drag endpoint admission. */
export type E2bCoordinateClickAuthorizer = (
  input: E2bCoordinateClickAuthorizationInput,
) => E2bCoordinateClickAdmission | Promise<E2bCoordinateClickAdmission>;

/** Compatibility seam for the facade implementation while Host migrates to the
 * shared DesktopDriver contract.  These types are structural and do not expose
 * SDK credentials or sandbox handles beyond the Host-owned session object. */
export interface E2bTaskBinding {
  readonly taskId: string;
  readonly revision: number;
  readonly controlGeneration: number;
}

export interface E2bDesktopObservation {
  readonly id: string;
  readonly task: E2bTaskBinding;
  readonly capture: E2bComputerObservationCapture;
  readonly agent: import("../../agent/contracts.js").AgentObservation;
}

export interface E2bDesktopExecutionResult {
  readonly status: "executed" | "uncertain" | "failed" | "blocked";
  readonly receipt?: unknown;
  readonly reason?: string;
  readonly observation?: E2bDesktopObservation;
}

export interface E2bDesktopSession {
  readonly environmentId: string;
  readonly computerSession: E2bComputerSession;
  readonly capabilities: GuiBackendCapabilities;
  readonly openedAt: string;
}

export interface E2bDesktopFacadeOptions extends E2bDesktopDriverOptions {
  readonly actionIdFactory?: (stepId: string, index: number) => string;
}

export interface E2bDesktopFacade {
  readonly capabilities: GuiBackendCapabilities;
  open(signal: AbortSignal): Promise<E2bDesktopSession>;
  observe(session: E2bDesktopSession, task: E2bTaskBinding, signal: AbortSignal): Promise<E2bDesktopObservation>;
  execute(session: E2bDesktopSession, task: E2bTaskBinding, proposal: import("../../provider/contracts.js").ActProposal, signal: AbortSignal): Promise<E2bDesktopExecutionResult>;
  close(session: E2bDesktopSession): Promise<void>;
  dispose?(): Promise<void>;
  health(): Promise<Record<string, unknown>>;
}

export interface E2bDesktopSessionState {
  readonly computerSession: E2bComputerSession;
  readonly openedAt: string;
}

export interface E2bDesktopDriver extends DesktopDriver {
  readonly sessionState?: E2bDesktopSessionState;
  /** Host-only Writer lifecycle; these methods are never model capabilities. */
  prepareWriterDocument?(request: E2bWriterPrepareRequest, signal: AbortSignal): Promise<void>;
  exportWriterDocument?(request: E2bWriterExportRequest, signal: AbortSignal): Promise<E2bWriterArtifact>;
}

export const E2B_DESKTOP_BACKEND_ID = "lightspeaker-e2b-desktop";
export const E2B_DESKTOP_BACKEND_VERSION = "v1";

/** The SDK-backed action boundary. Shell, command, file, and app-launch calls are host-only. */
export const E2B_DESKTOP_ACTION_NOTES = Object.freeze({
  pointer: "move/hover, click, double-click, right-click, middle-click, and left-button drag are supported in physical screenshot pixels when the underlying E2B SDK exposes them; coordinate clicks require Host authorization from the current screenshot-bound target. The model-facing click capability is limited to read/draft; commit and unknown clicks are not directly dispatched. A screenshot-bound coordinate grant is not semantic proof that a visually similar control cannot submit, so the isolated desktop grant must not be advertised as reliable button identification.",
  keyboard: "type transfers literal UTF-8 text through the host-owned computer-cloud helper; the SDK receipt does not prove focus or complete visible text, so re-observe and compare the whole intended text before saving. press accepts at most four allowlisted keys and can send bounded read/navigation or draft-editing chords such as Alt+Tab, Ctrl+F, Ctrl+A, Ctrl+Z, and an explicitly read/draft Enter or Return. Ctrl+S, Ctrl+Enter, and other save/submit/confirm or unclassified chords remain unknown because screenshot-only Review cannot prove persistence, overwrite, or external consequence.",
  scroll: "scroll supports bounded up/down wheel ticks only; horizontal scroll is refused by the SDK-backed adapter.",
  windowSwitch: "there is no model-facing window inventory or shell action; window switching is limited to an allowlisted keypress chord and remains observation-dependent.",
  hostOnly: "sandbox creation, application launch, file transfer, streams, and cleanup remain host-only and are never capabilities offered to the model.",
} as const);
