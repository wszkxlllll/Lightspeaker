import { ManagedBrowserHost, type ManagedBrowserHostOptions } from "./managed-browser-host.js";
import { RemoteCdpBrowserHost } from "./remote-cdp-browser-host.js";
import type { BrowserSession } from "./session.js";

export type BrowserBackendKind = "managed-edge" | "remote-cdp";

/**
 * One factory contract for all browser environments.  Remote context/target
 * ids are deliberately absent: the selected adapter creates and owns them for
 * the lifetime of this session.
 */
export interface BrowserSessionStartOptions extends ManagedBrowserHostOptions {
  readonly backend?: BrowserBackendKind;
  /** Browser-level websocket from a trusted local CDP tunnel. */
  readonly cdpEndpoint?: string;
}

export async function createBrowserSession(options: BrowserSessionStartOptions, signal?: AbortSignal): Promise<BrowserSession> {
  const backend = options.backend ?? "managed-edge";
  if (backend === "managed-edge") return ManagedBrowserHost.start(options, signal);
  if (backend === "remote-cdp") {
    if (options.publicWeb === true) throw new Error("PUBLIC_WEB_REMOTE_CDP_UNSUPPORTED");
    if (options.cdpEndpoint === undefined || options.cdpEndpoint.trim() === "") throw new Error("remote-cdp backend requires an explicit cdpEndpoint");
    return RemoteCdpBrowserHost.start({
      endpoint: options.cdpEndpoint,
      url: options.url,
      approvedOrigins: options.approvedOrigins,
      visible: options.visible,
      commandTimeoutMs: options.commandTimeoutMs,
      startupTimeoutMs: options.startupTimeoutMs,
      environmentId: options.environmentId,
      allowSensitiveFields: options.allowSensitiveFields,
    }, signal);
  }
  throw new Error(`unsupported browser backend: ${String(backend)}`);
}
