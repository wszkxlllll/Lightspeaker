import type { BrowserObservation } from "./types.js";
import type { BrowserPage } from "./page.js";

export interface BrowserWindowHandoffResult {
  readonly action: "minimized" | "restored" | "unchanged";
  readonly changed: boolean;
  /** True only after the trusted target accepted CDP activation and native state confirms it is foreground. */
  readonly activated?: boolean;
  /** Native state of the one Host-owned top-level window, when verified. */
  readonly visible?: boolean;
  readonly foreground?: boolean;
  readonly reason?: string;
}

/**
 * The browser session surface shared by every execution backend.
 *
 * A session owns one page lease.  Backends may differ in how that lease is
 * created, but the Execution port must not need to know whether the page came
 * from a local managed browser or a trusted CDP tunnel.
 */
export interface BrowserSession {
  readonly environmentId: string;
  readonly pageId: string;
  readonly page: BrowserPage;
  readonly visible: boolean;
  /** Only owned sessions can opt in to replacement at a read boundary. */
  readonly needsReconnect?: boolean;
  navigate(url: string, signal?: AbortSignal): Promise<BrowserObservation>;
  observe(signal?: AbortSignal): Promise<BrowserObservation>;
  /** Optional only for a self-owned, visible managed browser window. */
  prepareForDesktopSwitch?(signal?: AbortSignal): Promise<BrowserWindowHandoffResult>;
  restoreAfterDesktopSwitch?(signal?: AbortSignal): Promise<BrowserWindowHandoffResult>;
  /** Drop an in-progress handoff without changing the user's window state. */
  cancelForDesktopSwitch?(): Promise<void>;
  close(): Promise<void>;
}
