import type { GuiBackendCapabilities } from "../provider/contracts.js";
import type { AgentHandoff, AgentObservation } from "../agent/contracts.js";
import type { CloudDocumentArtifact, ExecutionPort, HostStartBackend, ReviewPort, TaskPort, TaskView, VerifierPort } from "./contracts.js";
import type { HostConfig } from "./config.js";
import type { MailIntegration } from "../verify/mail-integration.js";
import type { ExperiencePort } from "./experience-port.js";
import type { NativeProductionBinding } from "./native-production.js";

/**
 * Host-side backend identity.  The id is a configuration identity, while the
 * environmentId identifies the concrete session that owns the driver.  They
 * are deliberately separate so a remote factory cannot silently masquerade
 * as the local Edge session.
 */
export interface HostBackendDescriptor {
  readonly id: string;
  readonly version: string;
  readonly kind: "browser" | "native" | "cloud";
  readonly environmentId: string;
}

/** The only browser-facing surface Agent may receive from a backend. */
export interface HostBackendAgentBrowser {
  capabilities(taskId?: string): GuiBackendCapabilities;
  /** Cache generation changes when a task switches environment. */
  cacheEpoch?(taskId?: string): string;
  observeForAgent(task: Pick<TaskView, "taskId" | "revision" | "controlGeneration" | "userRequest" | "facts" | "scope" | "continuation">, signal: AbortSignal): Promise<AgentObservation>;
  /** Return only backend-authorized, bounded public context for a route handoff. */
  handoffObservation?(observation: AgentObservation): AgentHandoff | undefined;
  /** Optional raw-observation binding used to reuse one backend observation. */
  rememberObservationForTaskId?(taskId: string, observation: unknown): void;
  /** Optional backend-owned projection; returns undefined for foreign evidence. */
  projectObservation?(observation: unknown, taskId?: string): AgentObservation | undefined;
}

/**
 * A single concrete backend session.  All three safety-sensitive ports and
 * the Agent observation projection must come from this object; callers must
 * not assemble an execution port from one backend with a review from another.
 */
export interface HostBackendSession {
  /** Replace the complete session, including Review and its old page bindings. */
  readonly needsReconnect?: boolean;
  readonly descriptor: HostBackendDescriptor;
  readonly capabilities: GuiBackendCapabilities;
  readonly agentBrowser: HostBackendAgentBrowser;
  readonly execution: ExecutionPort;
  readonly review: ReviewPort;
  readonly verifier: VerifierPort;
  /** Optional Host-only export; never exposed as an Agent action. */
  readonly cloudDocument?: {
    prepare(taskId: string, ownerId: string, signal: AbortSignal): Promise<void>;
    exportDocument(taskId: string, ownerId: string, signal: AbortSignal): Promise<CloudDocumentArtifact | undefined>;
  };
  close(): Promise<void>;
}

export interface HostLearningHooks {
  /** Backend-specific telemetry only; it is not the ExperiencePort/learner. */
  readonly onObservation?: (input: {
    readonly backend: HostBackendDescriptor;
    readonly taskId: string;
    readonly revision?: number;
    readonly controlGeneration?: number;
    readonly observation: unknown;
  }) => void | Promise<void>;
  /** Backend-specific telemetry only; terminal learning remains Runtime-owned. */
  readonly onReceipt?: (input: {
    readonly backend: HostBackendDescriptor;
    readonly taskId: string;
    readonly revision?: number;
    readonly controlGeneration?: number;
    readonly receipt: unknown;
  }) => void | Promise<void>;
}

export interface HostBackendFactoryContext {
  readonly config: HostConfig;
  readonly task: TaskPort;
  readonly mailbox?: MailIntegration;
  readonly learning?: HostLearningHooks;
}

export interface HostBackendFactory {
  readonly id: string;
  readonly descriptor: Omit<HostBackendDescriptor, "environmentId"> & { readonly environmentId?: string };
  create(context: HostBackendFactoryContext): Promise<HostBackendSession>;
}

/** Metadata exposed with the normal Host ports without changing Runtime's loop. */
export interface HostBackendBinding {
  readonly descriptor: HostBackendDescriptor;
  readonly capabilities: GuiBackendCapabilities;
  /** Explicit task-start choices visible to the phone, not an auto-fallback policy. */
  readonly availableStartBackends?: readonly HostStartBackend[];
  /** Read-only lookup of bytes exported by a completed task-owned cloud session. */
  readonly getCloudDocument?: (taskId: string) => CloudDocumentArtifact | undefined;
  close(): Promise<void>;
}

export interface HostServiceLoadOptions {
  readonly backendRegistry?: HostBackendRegistry;
  readonly learning?: HostLearningHooks;
  /** Optional long-term adapter; Host only passes it to HostServices. */
  readonly experience?: ExperiencePort;
  /** Explicit local grant binding for the native UIA backend. */
  readonly native?: NativeProductionBinding;
  /** Explicitly supplied desktop factories (for example Windows CUA or E2B). */
  readonly desktopFactories?: readonly HostBackendFactory[];
}

export interface HostBackendRegistry {
  register(factory: HostBackendFactory): void;
  resolve(id: string | undefined): HostBackendFactory;
  list(): readonly HostBackendFactory[];
  create(id: string | undefined, context: HostBackendFactoryContext): Promise<HostBackendSession>;
}
