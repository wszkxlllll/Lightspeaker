import { OpenAiResponsesProvider, isOpenAiModel } from "../provider/openai-responses.js";
import { createHostAgentPort } from "../agent/host-port.js";
import type { AgentObservation } from "../agent/contracts.js";
import type { AgentPort, HostServices, TaskPort, TaskReferenceMaterial } from "./contracts.js";
import type { HostConfig } from "./config.js";
import { createMailIntegrationForConfig, createReadOnlyPreparation } from "./edge-backend.js";
import { createDefaultHostBackendRegistry, normalizeBackendId } from "./backend-registry.js";
import { createConfiguredDesktopFactories } from "./desktop-factories.js";
import type { HostBackendAgentBrowser, HostBackendRegistry, HostBackendSession, HostLearningHooks, HostServiceLoadOptions } from "./backend-contracts.js";
import { UnconfiguredAgentPort } from "./agent-port.js";
import { recoverOutstandingVerifications } from "./recovery.js";
import type { TaskScopeInput, PublicTaskContinuation } from "../task/types.js";
import { createTaskPort } from "../task/index.js";
import { HostBackendManager } from "./backend-manager.js";

/** Formal Host composition point. Runtime receives one selected backend session. */
export async function createDefaultHostServices(config: HostConfig, options: HostServiceLoadOptions = {}): Promise<HostServices> {
  const task = createTaskPortForHost(config);
  const configuredBackend = config.backend;
  const backendId = configuredBackend === undefined ? "edge" : normalizeBackendId(configuredBackend);
  if (backendId === undefined) {
    await task.close?.();
    throw new Error("HOST_BACKEND_REQUIRED");
  }
  if (options.backendRegistry === undefined && backendId === "native-uia" && options.native === undefined) {
    await task.close?.();
    throw new Error("HOST_NATIVE_UIA_GRANT_RESOLVER_REQUIRED");
  }
  const configuredDesktopFactories = options.desktopFactories ?? createConfiguredDesktopFactories(config);
  if (options.backendRegistry === undefined && (backendId === "cua" || backendId === "e2b") && !configuredDesktopFactories.some((factory) => factory.id.trim().toLowerCase() === backendId)) {
    await task.close?.();
    throw new Error(backendId === "cua" ? "HOST_CUA_CONFIGURATION_REQUIRED" : "HOST_E2B_CONFIGURATION_REQUIRED");
  }
  const registry = options.backendRegistry ?? createDefaultHostBackendRegistry({
    ...(options.native === undefined ? {} : { native: options.native }),
    desktopFactories: configuredDesktopFactories,
  });
  const mailbox = await createMailIntegrationForConfig(config);
  // `autoStartBackend` is the explicit readiness switch for the new task
  // router.  Edge/CUA sessions stay unopened until the first task chooses an
  // environment; configured single-backend and E2B modes keep their legacy
  // eager startup semantics.
  const lazyRoute = config.autoStartBackend === true && (backendId === "edge" || backendId === "cua");
  let session: HostBackendSession | undefined;
  try {
    if (!lazyRoute) {
      session = await registry.create(backendId, {
        config,
        task,
        ...(mailbox === undefined ? {} : { mailbox }),
        ...(options.learning === undefined ? {} : { learning: options.learning }),
      });
    }
    const manager = new HostBackendManager(registry, {
      config,
      task,
      ...(mailbox === undefined ? {} : { mailbox }),
      ...(options.learning === undefined ? {} : { learning: options.learning }),
    }, backendId, session, { lazy: lazyRoute });
    const agent = createAgent(config, manager, task);
    // Recovery is read-only reconciliation. It never creates a new dispatch
    // and does not hold the pause/stop path while a mailbox adapter waits.
    const recovered = await task.recover?.();
    const snapshot = recovered !== undefined && typeof recovered === "object" ? recovered : undefined;
    void recoverOutstandingVerifications({ snapshot, task, verifier: manager }).catch(() => undefined);
    return {
      task,
      agent,
      review: manager,
      execution: manager,
      verifier: manager,
      backend: {
        descriptor: manager.descriptor(),
        capabilities: manager.capabilities(),
        availableStartBackends: manager.availableStartBackends(),
        getCloudDocument: (taskId: string) => manager.getCloudDocument(taskId),
        close: () => manager.close(),
      },
      getCloudDocument: (taskId: string) => manager.getCloudDocument(taskId),
      ...(options.experience === undefined ? {} : { experience: options.experience }),
    };
  } catch (error) {
    await session?.close().catch(() => undefined);
    await task.close?.();
    throw error;
  }
}

/** Kept narrow so tests and embedders can supply the same registry explicitly. */
export async function loadDefaultHostServices(config: HostConfig, registry: HostBackendRegistry, learning?: HostLearningHooks): Promise<HostServices> {
  return createDefaultHostServices(config, { backendRegistry: registry, ...(learning === undefined ? {} : { learning }) });
}

function createTaskPortForHost(config: HostConfig): TaskPort {
  // `createTaskPort` keeps its durable reducer view private.  This is the one
  // typed adapter boundary that projects it to Host's public TaskView; no
  // untyped values are exposed to the backend or Agent.
  return decorateTaskPort(createTaskPort({ config }) as unknown as TaskPort);
}

function createAgent(config: HostConfig, manager: HostBackendManager, task: TaskPort): AgentPort {
  if (!config.apiKey) return new UnconfiguredAgentPort();
  if (!isOpenAiModel(config.model)) throw new Error(`Unsupported Host model: ${config.model}`);
  const cachedBrowser = createCachedAgentBrowser(manager);
  const provider = new OpenAiResponsesProvider({
    apiKey: config.apiKey,
    model: config.model,
    ...(config.baseUrl ? { endpoint: config.baseUrl } : {}),
    ...(config.modelUsageFile ? { usageFile: config.modelUsageFile } : {}),
    ...(process.env.LIGHTSPEAKER_MODEL_STREAM === "true" ? { streaming: true } : {}),
    readOnlyPreparation: createReadOnlyPreparation(manager, task),
  });
  const hostAgent = createHostAgentPort({
    provider,
    browser: cachedBrowser.browser,
    ...(config.agentTraceFile ? { config: { agentTraceFile: config.agentTraceFile } } : {}),
  });
  return new ObservationCachingAgentPort(hostAgent, cachedBrowser);
}

interface CachedAgentBrowser {
  readonly browser: HostBackendAgentBrowser;
  cache(taskId: string, observation: unknown): void;
  clear(taskId: string): void;
}

/** Explicit delegate instead of mutating HostAgentPort's runtime methods. */
class ObservationCachingAgentPort implements AgentPort {
  private readonly contexts = new Map<string, { revision: number; controlGeneration: number }>();

  public constructor(private readonly delegate: AgentPort, private readonly cache: CachedAgentBrowser) {}

  public next(input: Parameters<AgentPort["next"]>[0]): ReturnType<AgentPort["next"]> {
    const previous = this.contexts.get(input.task.taskId);
    if (previous !== undefined && (previous.revision !== input.task.revision || previous.controlGeneration !== input.task.controlGeneration)) this.cache.clear(input.task.taskId);
    this.contexts.set(input.task.taskId, { revision: input.task.revision, controlGeneration: input.task.controlGeneration });
    return this.delegate.next(input);
  }

  public cancel(taskId: string): void {
    this.cache.clear(taskId);
    this.contexts.delete(taskId);
    this.delegate.cancel(taskId);
  }

  public pause(taskId: string): void {
    this.cache.clear(taskId);
    this.delegate.pause?.(taskId);
    if (this.delegate.pause === undefined) this.delegate.cancel(taskId);
  }

  public revise(taskId: string): void {
    this.cache.clear(taskId);
    this.contexts.delete(taskId);
    this.delegate.revise?.(taskId);
    if (this.delegate.revise === undefined) this.delegate.cancel(taskId);
  }

  public forget(taskId: string): void {
    this.cache.clear(taskId);
    this.contexts.delete(taskId);
    this.delegate.forget?.(taskId);
    if (this.delegate.forget === undefined) this.delegate.cancel(taskId);
  }

  public resumeApproved(taskId: string): void {
    this.delegate.resumeApproved?.(taskId);
  }

  public record(taskId: string, output: unknown): void {
    // A task revision, control generation, or backend switch can make the
    // previous image unsafe to reuse.  Drop the one-shot prefetch before
    // inspecting the new result; a fresh result below replaces it explicitly.
    // This keeps a late/blocked step from leaking the old foreground image into
    // the next model turn.
    this.cache.clear(taskId);
    const observation = observationFromAgentOutput(output);
    if (observation !== undefined) this.cache.cache(taskId, observation);
    this.delegate.record?.(taskId, output);
  }

  public async close(): Promise<void> {
    this.contexts.clear();
    await this.delegate.close?.();
  }
}

function createCachedAgentBrowser(browser: HostBackendAgentBrowser): CachedAgentBrowser {
  const pending = new Map<string, { observation: AgentObservation; epoch: string | undefined }>();
  const cachedBrowser: HostBackendAgentBrowser = {
    capabilities: (taskId?: string) => browser.capabilities(taskId),
    async observeForAgent(task, signal) {
      const cached = pending.get(task.taskId);
      if (cached !== undefined && cached.epoch === browser.cacheEpoch?.(task.taskId)) {
        pending.delete(task.taskId);
        return cached.observation;
      }
      if (cached !== undefined) pending.delete(task.taskId);
      return browser.observeForAgent(task, signal);
    },
    ...(browser.cacheEpoch === undefined ? {} : { cacheEpoch: (taskId?: string) => browser.cacheEpoch!(taskId) }),
    ...(browser.rememberObservationForTaskId === undefined ? {} : {
      rememberObservationForTaskId: (taskId: string, observation: unknown) => browser.rememberObservationForTaskId?.(taskId, observation),
    }),
    ...(browser.projectObservation === undefined ? {} : {
      projectObservation: (observation: unknown, taskId?: string) => browser.projectObservation?.(observation, taskId),
    }),
    ...(browser.handoffObservation === undefined ? {} : {
      handoffObservation: (observation: AgentObservation) => browser.handoffObservation?.(observation),
    }),
  };
  return {
    browser: cachedBrowser,
    cache(taskId, observation) {
      browser.rememberObservationForTaskId?.(taskId, observation);
      const projected = browser.projectObservation?.(observation, taskId);
      if (projected !== undefined) pending.set(taskId, { observation: projected, epoch: browser.cacheEpoch?.(taskId) });
    },
    clear(taskId) {
      pending.delete(taskId);
    },
  };
}

function observationFromAgentOutput(output: unknown): unknown {
  if (!isRecord(output)) return undefined;
  if (output.kind === "observe") return isRecord(output.observation) ? output.observation : undefined;
  if (output.kind !== "act" || !isRecord(output.execution) || !isRecord(output.execution.receipt)) return undefined;
  if (isRecord(output.execution.observation)) return output.execution.observation;
  const receipts = output.execution.receipt.receipts;
  if (!Array.isArray(receipts)) return undefined;
  const last = receipts.at(-1);
  if (!isRecord(last) || !isRecord(last.browser) || !isRecord(last.browser.after)) return undefined;
  return last.browser.after;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Task state remains the durable source of the request. */
function decorateTaskPort(base: TaskPort): TaskPort {
  const requests = new Map<string, string>();
  const cloudDocuments = new Set<string>();
  const referenceMaterials = new Map<string, TaskReferenceMaterial>();
  return {
    async create(input: { text: string; pairingId?: string; scope?: TaskScopeInput; continuation?: PublicTaskContinuation; cloudDocument?: boolean; referenceMaterial?: TaskReferenceMaterial }) {
      const view = await base.create(input);
      requests.set(view.taskId, input.text);
      if (input.cloudDocument === true) cloudDocuments.add(view.taskId);
      if (input.referenceMaterial !== undefined) referenceMaterials.set(view.taskId, input.referenceMaterial);
      return { ...view, userRequest: input.text, facts: view.facts ?? [], ...(input.cloudDocument === true ? { cloudDocument: true } : {}), ...(input.referenceMaterial === undefined ? {} : { referenceMaterial: input.referenceMaterial }) };
    },
    async view(taskId: string) {
      const view = await base.view(taskId);
      return view === undefined
        ? undefined
        : { ...view, ...(requests.has(taskId) ? { userRequest: requests.get(taskId) } : {}), facts: view.facts ?? [], ...(cloudDocuments.has(taskId) ? { cloudDocument: true } : {}), ...(referenceMaterials.has(taskId) ? { referenceMaterial: referenceMaterials.get(taskId) } : {}) };
    },
    async command(command) {
      const result = await base.command(command);
      if (command.type === "revise" && typeof command.text === "string") requests.set(command.taskId, command.text);
      return result;
    },
    ...(base.revokeApproval === undefined ? {} : { revokeApproval: (input: Parameters<NonNullable<TaskPort["revokeApproval"]>>[0]) => base.revokeApproval!(input) }),
    ...(base.requestClarification === undefined ? {} : { requestClarification: (taskId: string, question: string) => base.requestClarification!(taskId, question) }),
    ...(base.answerClarification === undefined ? {} : { answerClarification: (input: Parameters<NonNullable<TaskPort["answerClarification"]>>[0]) => base.answerClarification!(input) }),
    ...(base.resume === undefined ? {} : { resume: (input: Parameters<NonNullable<TaskPort["resume"]>>[0]) => base.resume!(input) }),
    ...(base.requestApproval === undefined ? {} : { requestApproval: (taskId: string, approval: Parameters<NonNullable<TaskPort["requestApproval"]>>[1]) => base.requestApproval!(taskId, approval) }),
    ...(base.recordExecution === undefined ? {} : { recordExecution: (taskId: string, result: unknown) => base.recordExecution!(taskId, result) }),
    ...(base.recordIntent === undefined ? {} : { recordIntent: (taskId: string, intent: unknown) => base.recordIntent!(taskId, intent) }),
    ...(base.recordReceipt === undefined ? {} : { recordReceipt: (taskId: string, receipt: unknown) => base.recordReceipt!(taskId, receipt) }),
    ...(base.recordVerification === undefined ? {} : { recordVerification: (taskId: string, verification: unknown) => base.recordVerification!(taskId, verification) }),
    ...(base.recordFact === undefined ? {} : { recordFact: (taskId: string, fact: Parameters<NonNullable<TaskPort["recordFact"]>>[1]) => base.recordFact!(taskId, fact) }),
    ...(base.finish === undefined ? {} : { finish: (taskId: string, result: unknown) => base.finish!(taskId, result) }),
    ...(base.fail === undefined ? {} : { fail: (taskId: string, reason: string) => base.fail!(taskId, reason) }),
    ...(base.recover === undefined ? {} : { recover: () => base.recover!() }),
    ...(base.close === undefined ? {} : { close: () => base.close!() }),
  };
}
