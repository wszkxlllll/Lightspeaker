import type {
  NativeUiaAuthorizationContext,
  NativeUiaAuthorizationResult,
  NativeUiaAuthorize,
  NativeUiaWorker,
  NativeWindowTarget,
} from "../native/contracts.js";
import { createNativeHostBackendFactory } from "./native-backend.js";
import type { HostBackendFactory, HostBackendFactoryContext } from "./backend-contracts.js";

export interface NativeGrantSnapshot {
  readonly active: boolean;
  readonly target?: NativeWindowTarget;
  readonly version?: string;
}

/**
 * Host-owned, single-target native grant.  A grant is created only by an
 * explicit local picker/approval flow; this class never enumerates windows or
 * resolves an application name to a target.  `revoke()` takes effect on the
 * next authorization check and invalidates the previous grant version.
 */
export class NativeGrantResolver {
  private current: { readonly target: NativeWindowTarget; readonly version: string } | undefined;
  private generation = 0;

  public activate(target: NativeWindowTarget): string {
    const normalized = normalizeNativeTarget(target);
    const version = `native-grant:${++this.generation}`;
    this.current = { target: normalized, version };
    return version;
  }

  /** Alias matching the user-facing approval action name. */
  public grant(target: NativeWindowTarget): string {
    return this.activate(target);
  }

  public revoke(): void {
    this.generation += 1;
    this.current = undefined;
  }

  public snapshot(): NativeGrantSnapshot {
    const grant = this.current;
    return grant === undefined
      ? { active: false }
      : { active: true, target: cloneTarget(grant.target), version: grant.version };
  }

  public currentTarget(): NativeWindowTarget | undefined {
    return this.current === undefined ? undefined : cloneTarget(this.current.target);
  }

  public authorize(context: NativeUiaAuthorizationContext, options: { readonly signal?: AbortSignal } = {}): NativeUiaAuthorizationResult {
    options.signal?.throwIfAborted();
    const grant = this.current;
    if (grant === undefined) return { allowed: false, reason: "NATIVE_GRANT_INACTIVE" };
    if (!sameTarget(context.target, grant.target)) return { allowed: false, reason: "NATIVE_GRANT_TARGET_MISMATCH" };
    return { allowed: true, version: grant.version };
  }
}

export interface NativeProductionBinding {
  readonly grant: NativeGrantResolver;
  readonly workerFactory?: (target: NativeWindowTarget) => NativeUiaWorker;
  readonly timeoutMs?: number;
  readonly maxElements?: number;
}

/** Build the real native Host factory from a user-grant resolver. */
export function createGrantBoundNativeBackendFactory(binding: NativeProductionBinding): HostBackendFactory {
  const authorize: NativeUiaAuthorize = (context, options) => binding.grant.authorize(context, options);
  return createNativeHostBackendFactory({
    getAuthorizedTarget: (_context: HostBackendFactoryContext) => binding.grant.currentTarget(),
    authorize,
    ...(binding.workerFactory === undefined ? {} : { workerFactory: binding.workerFactory }),
    ...(binding.timeoutMs === undefined ? {} : { timeoutMs: binding.timeoutMs }),
    ...(binding.maxElements === undefined ? {} : { maxElements: binding.maxElements }),
  });
}

function normalizeNativeTarget(target: NativeWindowTarget): NativeWindowTarget {
  if (!target || typeof target !== "object") throw new Error("NATIVE_GRANT_TARGET_REQUIRED");
  const applicationId = cleanIdentity(target.applicationId);
  const displayName = target.displayName === undefined ? undefined : cleanIdentity(target.displayName);
  const hwnd = cleanIdentity(target.hwnd);
  if (applicationId === undefined || hwnd === undefined || !/^[0-9]+$/u.test(hwnd) || !Number.isSafeInteger(target.pid) || target.pid < 1) {
    throw new Error("NATIVE_GRANT_TARGET_INVALID");
  }
  return { applicationId, pid: target.pid, hwnd, ...(displayName === undefined ? {} : { displayName }) };
}

function cleanIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 && text.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(text) ? text : undefined;
}

function sameTarget(left: NativeWindowTarget, right: NativeWindowTarget): boolean {
  return left.applicationId === right.applicationId && left.pid === right.pid && left.hwnd === right.hwnd;
}

function cloneTarget(target: NativeWindowTarget): NativeWindowTarget {
  return { ...target };
}
