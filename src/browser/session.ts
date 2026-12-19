import type { BrowserObservation } from "./types.js";
import type { BrowserPage } from "./page.js";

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
  navigate(url: string, signal?: AbortSignal): Promise<BrowserObservation>;
  observe(signal?: AbortSignal): Promise<BrowserObservation>;
  close(): Promise<void>;
}
