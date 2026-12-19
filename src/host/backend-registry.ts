import type {
  HostBackendFactory,
  HostBackendFactoryContext,
  HostBackendRegistry,
  HostBackendSession,
} from "./backend-contracts.js";
import { createEdgeBackendFactory, createRemoteCdpBackendFactory } from "./edge-backend.js";
import { createGrantBoundNativeBackendFactory, type NativeProductionBinding } from "./native-production.js";

/**
 * Small explicit registry owned by Host.  It has no dynamic discovery and no
 * fallback: an id is either registered by the caller or rejected before a
 * driver/session can be created.
 */
export class ExplicitHostBackendRegistry implements HostBackendRegistry {
  private readonly factories = new Map<string, HostBackendFactory>();

  public constructor(factories: readonly HostBackendFactory[] = []) {
    for (const factory of factories) this.register(factory);
  }

  public register(factory: HostBackendFactory): void {
    if (!isFactory(factory)) throw new Error("HOST_BACKEND_FACTORY_INVALID");
    const id = normalizeBackendId(factory.id);
    if (id === undefined) throw new Error("HOST_BACKEND_FACTORY_INVALID");
    if (this.factories.has(id)) throw new Error(`HOST_BACKEND_DUPLICATE:${id}`);
    this.factories.set(id, factory);
  }

  public resolve(id: string | undefined): HostBackendFactory {
    const normalized = normalizeBackendId(id);
    if (normalized === undefined) throw new Error("HOST_BACKEND_REQUIRED");
    const factory = this.factories.get(normalized);
    if (factory === undefined) throw new Error(`HOST_BACKEND_UNKNOWN:${normalized}`);
    return factory;
  }

  public list(): readonly HostBackendFactory[] {
    return [...this.factories.values()];
  }

  public async create(id: string | undefined, context: HostBackendFactoryContext): Promise<HostBackendSession> {
    const factory = this.resolve(id);
    const session = await factory.create(context);
    validateSession(factory.id, session);
    return session;
  }
}

export function createHostBackendRegistry(factories: readonly HostBackendFactory[] = []): ExplicitHostBackendRegistry {
  return new ExplicitHostBackendRegistry(factories);
}

export interface DefaultBackendRegistryOptions {
  readonly extraFactories?: readonly HostBackendFactory[];
  /** Native is registered only when a live user-grant resolver is supplied. */
  readonly native?: NativeProductionBinding;
  /** Desktop factories are opt-in so an absent optional driver cannot change the Edge baseline. */
  readonly desktopFactories?: readonly HostBackendFactory[];
}

/** Production registry: only explicitly implemented, safely bound adapters are built in. */
export function createDefaultHostBackendRegistry(input: readonly HostBackendFactory[] | DefaultBackendRegistryOptions = []): ExplicitHostBackendRegistry {
  const options: DefaultBackendRegistryOptions = Array.isArray(input)
    ? { extraFactories: input as readonly HostBackendFactory[] }
    : input as DefaultBackendRegistryOptions;
  const native = options.native === undefined ? [] : [createGrantBoundNativeBackendFactory(options.native)];
  return new ExplicitHostBackendRegistry([
    createEdgeBackendFactory(),
    createRemoteCdpBackendFactory(),
    ...native,
    ...(options.desktopFactories ?? []),
    ...(options.extraFactories ?? []),
  ]);
}

export function normalizeBackendId(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized.length === 0 ? undefined : normalized;
}

function isFactory(value: HostBackendFactory): boolean {
  return typeof value === "object" && value !== null && typeof value.create === "function" && typeof value.id === "string" && typeof value.descriptor === "object" && value.descriptor !== null;
}

function validateSession(factoryId: string, session: HostBackendSession): void {
  if (!session || typeof session !== "object") throw new Error(`HOST_BACKEND_SESSION_INVALID:${factoryId}`);
  const descriptor = session.descriptor;
    if (!descriptor || !descriptor.id || !descriptor.environmentId || !descriptor.version || !descriptor.kind) {
    throw new Error(`HOST_BACKEND_SESSION_IDENTITY_INVALID:${factoryId}`);
  }
  if (!session.capabilities || typeof session.capabilities !== "object") throw new Error(`HOST_BACKEND_SESSION_CAPABILITIES_INVALID:${factoryId}`);
  if (!session.agentBrowser || typeof session.agentBrowser.observeForAgent !== "function" || typeof session.agentBrowser.capabilities !== "function") {
    throw new Error(`HOST_BACKEND_SESSION_AGENT_SURFACE_INVALID:${factoryId}`);
  }
  if (!session.execution || typeof session.execution.execute !== "function" || typeof session.execution.close !== "function") {
    throw new Error(`HOST_BACKEND_SESSION_EXECUTION_INVALID:${factoryId}`);
  }
  if (!session.review || typeof session.review.evaluate !== "function") throw new Error(`HOST_BACKEND_SESSION_REVIEW_INVALID:${factoryId}`);
  if (!session.verifier || typeof session.verifier.verify !== "function") throw new Error(`HOST_BACKEND_SESSION_VERIFIER_INVALID:${factoryId}`);
  if (typeof session.close !== "function") throw new Error(`HOST_BACKEND_SESSION_CLOSE_INVALID:${factoryId}`);
}
