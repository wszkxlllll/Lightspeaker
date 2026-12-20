import type { GuiBackendCapabilities, JsonObject } from "../../provider/contracts.js";

/** The native identity is private to the CUA adapter and Host. */
export interface CuaWindowTarget {
  readonly pid: number;
  readonly windowId: number;
  readonly displayName?: string;
  readonly kind?: "window" | "desktop";
  readonly displayId?: string;
}

export interface CuaWindowRecord extends CuaWindowTarget {
  readonly title?: string;
  readonly appName?: string;
  readonly isOnScreen?: boolean;
  readonly minimized?: boolean;
  readonly bounds?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface CuaPoint {
  readonly x: number;
  readonly y: number;
}

export type CuaAction =
  | { readonly kind: "click"; readonly point: CuaPoint; readonly button?: "left" | "right" | "middle"; readonly count?: 1 | 2 | 3; readonly elementIndex?: number; readonly elementToken?: string; readonly snapshotId?: string; readonly uiTreeRevision?: number }
  | { readonly kind: "type"; readonly text: string; readonly point?: CuaPoint; readonly focusMode?: "point" | "current"; readonly elementIndex?: number; readonly elementToken?: string; readonly snapshotId?: string; readonly uiTreeRevision?: number; readonly delayMs?: number; readonly literal?: boolean }
  | { readonly kind: "press"; readonly key: string; readonly modifiers?: readonly string[]; readonly point?: CuaPoint; readonly elementIndex?: number; readonly elementToken?: string; readonly snapshotId?: string; readonly uiTreeRevision?: number }
  | { readonly kind: "scroll"; readonly point?: CuaPoint; readonly direction: "up" | "down" | "left" | "right"; readonly amount?: number; readonly by?: "line" | "page" }
  | { readonly kind: "hover"; readonly point: CuaPoint }
  | { readonly kind: "drag"; readonly from: CuaPoint; readonly to: CuaPoint; readonly durationMs?: number; readonly steps?: number }
  | { readonly kind: "focus" }
  | { readonly kind: "switch"; readonly target: CuaWindowTarget }
  | { readonly kind: "switch"; readonly direction: "next" | "previous" };

export interface CuaScreenshot {
  readonly mediaType: "image/png" | "image/jpeg";
  readonly dataBase64: string;
  readonly width?: number;
  readonly height?: number;
}

export interface CuaViewport {
  readonly width: number;
  readonly height: number;
  readonly coordinateSpace: "window-local-screenshot-pixels" | "screen-pixels";
  readonly deviceScaleFactor?: number;
}

/** A privacy-bounded CUA observation. Raw driver results never leave this adapter. */
export interface CuaObservation {
  readonly observationId: string;
  readonly environmentId: string;
  readonly target: CuaWindowTarget;
  readonly capturedAt: string;
  readonly viewport: CuaViewport;
  readonly complete: boolean;
  readonly summary: string;
  readonly fields: JsonObject;
  readonly screenshot?: CuaScreenshot;
  readonly rawStructured?: JsonObject;
}

export interface CuaActionReceipt {
  readonly status: "performed" | "not-dispatched" | "possibly-dispatched" | "failed";
  readonly operationId: string;
  readonly action: CuaAction["kind"];
  readonly driverCode?: string;
  readonly message?: string;
  readonly target: CuaWindowTarget;
}

export interface CuaCapabilities extends GuiBackendCapabilities {
  readonly backendId: "lightspeaker-cua";
  readonly version: "native-cua";
}

export interface CuaSdkToolImage {
  readonly mimeType: string;
  readonly dataBase64: string;
}

export interface CuaSdkToolResult {
  readonly text?: string;
  readonly images?: readonly CuaSdkToolImage[];
  readonly structuredJson?: string;
  readonly rawJson?: string;
  readonly isError?: boolean;
  readonly errorCode?: string;
  readonly degraded?: boolean;
  readonly action?: unknown;
  readonly verification?: unknown;
}

export interface CuaSdkDriver {
  callTool(name: string, argumentsJson: string, options?: { readonly signal?: AbortSignal }): Promise<CuaSdkToolResult>;
  metadata(options?: { readonly signal?: AbortSignal }): Promise<Record<string, unknown>>;
  startSession(input: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
  endSession(input: unknown, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
  shutdown(options?: { readonly signal?: AbortSignal }): Promise<void>;
  uniffiDestroy?(): void;
}

export interface CuaSdkModule {
  readonly CuaDriver: {
    readonly connect: (socketPath: string) => CuaSdkDriver;
    readonly create?: (options: unknown) => CuaSdkDriver;
  };
  readonly StartSessionInput?: { readonly new: (value: Record<string, unknown>) => unknown; readonly create?: (value: Record<string, unknown>) => unknown };
  readonly EndSessionInput?: { readonly new: (value: Record<string, unknown>) => unknown; readonly create?: (value: Record<string, unknown>) => unknown };
}

export type CuaSdkLoader = (entryPath: string) => Promise<CuaSdkModule>;
export type CuaDriverFactory = (socketPath: string, sdk: CuaSdkModule) => CuaSdkDriver;

export interface CuaAuthorizationContext {
  readonly operation: "observe" | "act" | "focus" | "switch";
  readonly action?: CuaAction;
  readonly target: CuaWindowTarget;
}

export type CuaAuthorizer = (context: CuaAuthorizationContext, signal?: AbortSignal) => boolean | Promise<boolean>;

export interface CuaDesktopOptions {
  /** Absolute path supplied by Host packaging; the adapter never guesses it. */
  readonly driverExecutablePath: string;
  /** Absolute path to a Host-selected @trycua/cua-driver entrypoint matching the daemon binary. */
  readonly sdkEntryPath: string;
  /** Host-selected exact window. No desktop-wide fallback is permitted. */
  readonly target?: CuaWindowTarget;
  readonly desktopMode?: boolean;
  readonly displayId?: string;
  readonly environmentId?: string;
  readonly sessionLabel?: string;
  readonly socketPath?: string;
  readonly windowDeliveryMode?: "background" | "foreground";
  /** One-session user authorization for coordinate-only input when no UIA element identity is available. */
  readonly allowCoordinateInput?: boolean;
  readonly daemonStartTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly maxElements?: number;
  readonly maxDepth?: number;
  /** Optional long-edge cap for screenshots returned to the model. Coordinates from the scaled frame remain mapped by CUA. */
  readonly maxImageDimension?: number;
  readonly authorize?: CuaAuthorizer;
  readonly sdkLoader?: CuaSdkLoader;
  readonly driverFactory?: CuaDriverFactory;
}

export interface CuaSessionInfo {
  readonly environmentId: string;
  readonly session: string;
  readonly target: CuaWindowTarget;
  readonly capabilities: CuaCapabilities;
}
