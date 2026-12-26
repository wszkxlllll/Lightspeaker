import { existsSync } from "node:fs";
import type { HostBackendFactory } from "./backend-contracts.js";
import type { HostConfig } from "./config.js";
import { createDesktopBackendFactory } from "./desktop-backend.js";
import {
  CUA_BACKEND_ID,
  CUA_BACKEND_VERSION,
  CuaDesktopDriver,
  type CuaDesktopOptions,
} from "../desktop/cua/index.js";
import {
  E2bDesktopDriverImpl,
} from "../desktop/e2b/facade.js";
import { E2B_DESKTOP_BACKEND_ID, E2B_DESKTOP_BACKEND_VERSION, type E2bCoordinateClickAuthorizer, type E2bDesktopDriverOptions } from "../desktop/e2b/contracts.js";
import { createE2bDesktopDriver } from "../desktop/e2b/sdk.js";

/**
 * Build the production Windows CUA factory after the operator has selected an
 * exact window and supplied a matching SDK/daemon.  No window discovery or
 * fallback to Edge happens in this factory.
 */
export function createCuaBackendFactory(options: CuaDesktopOptions): HostBackendFactory {
  if (typeof options.authorize !== "function") throw new Error("CUA_AUTHORIZER_REQUIRED");
  // Host production never dispatches through a background window.  Keep this
  // invariant here as well as at the configured call site so an embedder
  // cannot accidentally weaken the selected-window authorization contract.
  const productionOptions: CuaDesktopOptions = {
    ...options,
    // Full 2560x1600 CUA frames can exceed 5 MB and make the next model
    // request time out. CUA maps coordinates from this bounded frame back to
    // the physical desktop, so the cap changes transport size, not targeting.
    maxImageDimension: options.maxImageDimension ?? 1_600,
    windowDeliveryMode: "foreground",
  };
  return createDesktopBackendFactory({
    id: "cua",
    descriptor: { id: CUA_BACKEND_ID, version: CUA_BACKEND_VERSION, kind: "native" },
    expectedIsolation: "authorized-host-target",
    createDriver: async () => new CuaDesktopDriver(productionOptions),
  });
}

/** Build the E2B factory around an already configured, optional SDK adapter. */
export function createE2bBackendFactory(options: E2bDesktopDriverOptions): HostBackendFactory {
  return createDesktopBackendFactory({
    id: "e2b",
    descriptor: { id: E2B_DESKTOP_BACKEND_ID, version: E2B_DESKTOP_BACKEND_VERSION, kind: "cloud" },
    expectedIsolation: "per-run-sandbox",
    createDriver: async () => new E2bDesktopDriverImpl(options),
  });
}

/** Resolve only explicitly configured built-in desktop backends. */
export function createConfiguredDesktopFactories(config: HostConfig): readonly HostBackendFactory[] {
  const factories: HostBackendFactory[] = [];
  if (config.backend === "cua" || (config.cuaDesktopMode === true && config.cuaDriverPath !== undefined && config.cuaSdkEntryPath !== undefined)) {
    // A configured CUA backend remains independently registered even when
    // E2B is also configured.  The selected default backend is validated by
    // Host composition; it must not suppress another explicitly available
    // task-start backend.
    if (config.cuaDriverPath && config.cuaSdkEntryPath) {
      if (!existsSync(config.cuaDriverPath)) throw new Error(`CUA_DRIVER_NOT_FOUND:${config.cuaDriverPath}`);
      if (!existsSync(config.cuaSdkEntryPath)) throw new Error(`CUA_SDK_ENTRY_NOT_FOUND:${config.cuaSdkEntryPath}`);
      const desktopMode = config.cuaDesktopMode !== false;
      const target = desktopMode ? undefined : config.cuaTargetPid === undefined || config.cuaTargetWindowId === undefined
        ? undefined
        : { pid: config.cuaTargetPid, windowId: config.cuaTargetWindowId, ...(config.cuaTargetDisplayName === undefined ? {} : { displayName: config.cuaTargetDisplayName }) };
      if (desktopMode || target !== undefined) {
        factories.push(createCuaBackendFactory({
          driverExecutablePath: config.cuaDriverPath,
          sdkEntryPath: config.cuaSdkEntryPath,
          ...(target === undefined ? {} : { target }),
          desktopMode,
          allowCoordinateInput: desktopMode ? true : config.cuaAllowCoordinateInput === true,
          // Production Windows CUA is an explicitly authorized foreground
          // target.  Do not leave delivery mode implicit: a matching driver
          // must never dispatch input as background activity.
          windowDeliveryMode: "foreground",
          authorize: (context) => desktopMode ? context.target.kind === "desktop" : context.target.pid === target!.pid && context.target.windowId === target!.windowId,
        }));
      }
    }
  }
  if (config.backend === "e2b" || config.e2bApiKey !== undefined) {
    if (config.e2bApiKey) {
      const computerOptions = {
        apiKey: config.e2bApiKey,
        ...(config.e2bTemplate === undefined ? {} : { template: config.e2bTemplate }),
        ...(config.e2bSandboxTimeoutMs === undefined ? {} : { timeoutMs: config.e2bSandboxTimeoutMs }),
        ...(config.e2bOperationTimeoutMs === undefined ? {} : { operationTimeoutMs: config.e2bOperationTimeoutMs }),
        ...(config.e2bResolution === undefined ? {} : { resolution: config.e2bResolution }),
      };
      factories.push(createDesktopBackendFactory({
        id: "e2b",
        descriptor: { id: E2B_DESKTOP_BACKEND_ID, version: E2B_DESKTOP_BACKEND_VERSION, kind: "cloud" },
        expectedIsolation: "per-run-sandbox",
        createDriver: async () => createE2bDesktopDriver({
          computerOptions,
          ...(config.e2bInitialApplication === undefined ? {} : { initialApplication: config.e2bInitialApplication }),
          ...(config.e2bModulePath === undefined ? {} : { computerCloudModule: config.e2bModulePath }),
          ...(config.e2bAllowCoordinateInput === true ? { authorizeCoordinateClick: e2bCoordinateClickAuthorizer } : {}),
        }),
      }));
    }
  }
  return factories;
}

/**
 * Explicit opt-in grant for the configured E2B session. The driver binds the
 * point to the latest screenshot; this callback only admits that bounded
 * coordinate input after the operator enabled the Host flag. Review remains
 * responsible for deriving the read/draft/commit effect.
 */
const e2bCoordinateClickAuthorizer: E2bCoordinateClickAuthorizer = ({ observation, point }) => {
  if (observation.screenshot === undefined) return "deny";
  const viewport = observation.viewport;
  if (viewport === undefined) return "deny";
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0 || point.x >= viewport.width || point.y >= viewport.height) return "deny";
  // This is admission, not a safety downgrade: Review still classifies the
  // requested effect and the facade hard-refuses commit/unknown clicks.
  return "allow";
};
