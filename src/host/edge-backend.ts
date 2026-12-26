import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { createExecutionPort } from "../execution/port.js";
import type { BrowserExecutionHooks } from "../execution/port.js";
import { type ReadOnlyPreparationInput } from "../provider/openai-responses.js";
import type { JsonObject, JsonValue } from "../provider/contracts.js";
import type { ActStepProposal } from "../provider/contracts.js";
import type { BrowserObservation } from "../browser/types.js";
import type { AgentObservation } from "../agent/contracts.js";
import { createMailIntegration } from "../verify/mail-integration.js";
import type { MailIntegration } from "../verify/mail-integration.js";
import type {
  HostBackendFactory,
  HostBackendFactoryContext,
  HostBackendSession,
  HostLearningHooks,
} from "./backend-contracts.js";
import type { HostBackendAgentBrowser } from "./backend-contracts.js";
import type { ExecutionPort, TaskPort, TaskView } from "./contracts.js";
import { HostBrowserFacade } from "./browser-port.js";
import type { HostConfig } from "./config.js";
import { BrowserReviewPort } from "./review-port.js";
import { GenericVerifierPort } from "./verify-port.js";

/** Registry key for the formal desktop Edge/CDP backend. */
export const EDGE_BACKEND_ID = "edge";
export const EDGE_BACKEND_DESCRIPTOR_ID = "lightspeaker-managed-edge";
export const REMOTE_CDP_BACKEND_ID = "remote-cdp";
export const REMOTE_CDP_BACKEND_DESCRIPTOR_ID = "lightspeaker-remote-cdp";

export function createEdgeBackendFactory(): HostBackendFactory {
  return {
    id: EDGE_BACKEND_ID,
    descriptor: {
      id: EDGE_BACKEND_DESCRIPTOR_ID,
      version: "v2",
      kind: "browser",
    },
    create: createEdgeBackendSession,
  };
}

export async function createEdgeBackendSession(context: HostBackendFactoryContext): Promise<HostBackendSession> {
  return createBrowserBackendSession(context, "managed-edge", {
    id: EDGE_BACKEND_DESCRIPTOR_ID,
    version: "v2",
    kind: "browser",
  });
}

/**
 * Remote Chromium remains a Host backend, but it can only be selected with an
 * explicit browser-level loopback CDP websocket.  It never falls back to the
 * local Edge launcher when the endpoint is absent or invalid.
 */
export function createRemoteCdpBackendFactory(): HostBackendFactory {
  return {
    id: REMOTE_CDP_BACKEND_ID,
    descriptor: {
      id: REMOTE_CDP_BACKEND_DESCRIPTOR_ID,
      version: "v2",
      kind: "cloud",
    },
    async create(context) {
      const endpoint = context.config.browserCdpEndpoint ?? process.env.LIGHTSPEAKER_BROWSER_CDP_ENDPOINT;
      if (endpoint === undefined || endpoint.trim() === "") throw new Error("HOST_BACKEND_REMOTE_CDP_ENDPOINT_REQUIRED");
      return createBrowserBackendSession(context, "remote-cdp", {
        id: REMOTE_CDP_BACKEND_DESCRIPTOR_ID,
        version: "v2",
        kind: "cloud",
      });
    },
  };
}

async function createBrowserBackendSession(
  context: HostBackendFactoryContext,
  browserBackend: "managed-edge" | "remote-cdp",
  descriptorBase: { readonly id: string; readonly version: string; readonly kind: "browser" | "cloud" },
): Promise<HostBackendSession> {
  const mailbox = context.mailbox;
  const publicWeb = (context.config as HostConfig & { readonly publicWeb?: boolean }).publicWeb === true;
  const descriptor = {
    ...descriptorBase,
    environmentId: `${browserBackend}-session:${randomUUID()}`,
  };
  let browser: HostBrowserFacade | undefined;
  let review: BrowserReviewPort | undefined;
  const execution = await createExecutionPort({
    config: {
      browserUrl: context.config.browserUrl,
      browserOrigins: context.config.approvedOrigins,
      browserMode: context.config.browserMode,
      openBrowser: context.config.openBrowser,
      allowSensitiveFields: context.config.allowSensitiveFields === true,
      publicWeb,
      browserBackend,
      ...(context.config.browserCdpEndpoint === undefined ? {} : { browserCdpEndpoint: context.config.browserCdpEndpoint }),
      ...(context.config.browserProfileRoot === undefined ? {} : { browserProfileRoot: context.config.browserProfileRoot }),
    },
    executionHooks: createEdgeExecutionHooks({
      task: context.task,
      getBrowser: () => requireInitialized(browser, "EDGE_BROWSER_NOT_INITIALIZED"),
      getReview: () => requireInitialized(review, "EDGE_REVIEW_NOT_INITIALIZED"),
      mailbox,
      descriptor,
      learning: context.learning,
    }),
  });
  browser = new HostBrowserFacade(execution, {
    approvedOrigins: context.config.approvedOrigins,
    allowSensitiveFields: context.config.allowSensitiveFields === true,
    publicWeb,
    handoffEnabled: context.config.browserProfileRoot === undefined,
  });
  review = new BrowserReviewPort(browser, context.config);
  const verifier = new GenericVerifierPort(mailbox?.reader);
  const rawCapabilities = browser.capabilities();
  const capabilities = browserBackend === "managed-edge"
    ? rawCapabilities
    : { ...rawCapabilities, backendId: descriptor.id, version: descriptor.version };
  const agentBrowser = createEdgeAgentBrowser(browser, capabilities, descriptor, context.learning);
  let closed = false;
  return {
    get needsReconnect() { return browserBackend === "managed-edge" && execution.needsReconnect === true; },
    descriptor,
    capabilities,
    agentBrowser,
    execution,
    review,
    verifier,
    async close() {
      if (closed) return;
      closed = true;
      await execution.close();
    },
  };
}

interface EdgeExecutionHookContext {
  readonly task: TaskPort;
  readonly getBrowser: () => HostBrowserFacade;
  readonly getReview: () => BrowserReviewPort;
  readonly mailbox?: MailIntegration;
  readonly descriptor: HostBackendSession["descriptor"];
  readonly learning?: HostLearningHooks;
}

/** Typed hook construction lives with the Edge adapter, not default-services. */
function createEdgeExecutionHooks(context: EdgeExecutionHookContext): BrowserExecutionHooks {
  return {
    captureEvidence: async ({ task, step, signal }) => {
      const current = await currentTask(context.task, task.taskId, task.revision, task.controlGeneration);
      if (current === undefined) throw new Error("EDGE_STALE_TASK_BEFORE_EVIDENCE");
      return context.getBrowser().evidenceFor(step as unknown as ActStepProposal, current, signal);
    },
    authorize: async ({ task, step, permit, evidence }) => {
      const current = await currentTask(context.task, task.taskId, task.revision, task.controlGeneration);
      if (current === undefined) return { authorized: false, reason: "EDGE_STALE_TASK_BEFORE_AUTHORIZATION" };
      const prepared = context.mailbox === undefined
        ? { prepared: true }
        : await context.mailbox.prepare({ task: current, step, evidence });
      if (!prepared.prepared) return { authorized: false, reason: prepared.reason ?? "MAILBOX_BASELINE_UNAVAILABLE" };
      const review = context.getReview();
      if (review.authorize === undefined) {
        context.mailbox?.discard({ task: current, step, evidence });
        return { authorized: false, reason: "REVIEW_FINAL_AUTHORIZATION_UNAVAILABLE" };
      }
      // BrowserReviewPort.authorize owns mutable approval state and calls
      // syncTask through `this`; invoke it from the instance rather than as a
      // detached callback or the final gate turns every approved write into a
      // pre-intent blocked result.
      const result = await review.authorize({ task: current, step, permit, evidence });
      if (!result.authorized) context.mailbox?.discard({ task: current, step, evidence });
      return result;
    },
    registerIntent: async (intent) => {
      if (context.task.recordIntent === undefined) return { accepted: false, reason: "TASK_INTENT_RECORDING_UNAVAILABLE" };
      const result = await context.task.recordIntent(intent.taskId, intent);
      return result === undefined ? { accepted: true } : result;
    },
    recordReceipt: async (receipt) => {
      if (context.task.recordReceipt === undefined) return;
      await context.task.recordReceipt(receipt.taskId, receipt);
    },
  };
}

function createEdgeAgentBrowser(browser: HostBrowserFacade, capabilities: HostBackendSession["capabilities"], descriptor: HostBackendSession["descriptor"], learning?: HostLearningHooks): HostBackendAgentBrowser {
  return {
    capabilities: () => capabilities,
    rememberObservationForTaskId(taskId, observation) {
      if (isBrowserObservation(observation)) browser.rememberObservationForTaskId(taskId, observation);
    },
    projectObservation(observation): AgentObservation | undefined {
      return isBrowserObservation(observation) ? browser.projectObservation(observation) : undefined;
    },
    handoffObservation(observation) {
      return browser.handoffObservation(observation);
    },
    async observeForAgent(task, signal) {
      const observation = await browser.observeForAgent({ ...task, status: "running" }, signal);
      void Promise.resolve(learning?.onObservation?.({ backend: descriptor, taskId: task.taskId, revision: task.revision, controlGeneration: task.controlGeneration, observation })).catch(() => undefined);
      return observation;
    },
  };
}

function isBrowserObservation(value: unknown): value is BrowserObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<BrowserObservation>;
  return typeof record.observationId === "string" && typeof record.pageId === "string" && Array.isArray(record.elements) && Array.isArray(record.forms);
}

async function currentTask(task: TaskPort, taskId: string, revision: number, controlGeneration: number): Promise<TaskView | undefined> {
  const current = await task.view(taskId);
  if (current === undefined || current.revision !== revision || current.controlGeneration !== controlGeneration) return undefined;
  return current;
}

function requireInitialized<T>(value: T | undefined, reason: string): T {
  if (value === undefined) throw new Error(reason);
  return value;
}

export async function createMailIntegrationForConfig(config: HostConfig): Promise<MailIntegration | undefined> {
  const configured = config.mailbox;
  const password = configured?.password ?? process.env.LIGHTSPEAKER_MAIL_PASSWORD ?? process.env.MAIL_LAB_PASSWORD;
  const portValue = configured?.port ?? process.env.LIGHTSPEAKER_MAIL_IMAP_PORT ?? process.env.MAIL_LAB_IMAP_PORT;
  if (!password || !portValue) return undefined;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  const host = configured?.host ?? "127.0.0.1";
  const accounts = configured?.accounts?.map((address) => ({ address })) ?? [];
  const recoveryFile = resolve(join(config.dataDir, "mailbox-recovery.json"));
  return createMailIntegration({
    host,
    port,
    password,
    ...(configured?.username ? { username: configured.username } : {}),
    ...(configured?.mailbox ? { mailbox: configured.mailbox } : {}),
    ...(accounts.length === 0 ? {} : { accounts }),
    channel: configured?.channel ?? "greenmail",
    rejectUnauthorized: false,
    recoveryFile,
    recoveryKey: password,
  });
}

export function createReadOnlyPreparation(execution: ExecutionPort, task: TaskPort): {
  prepareRead(input: ReadOnlyPreparationInput): Promise<JsonValue | undefined>;
} {
  const cache = new Map<string, JsonValue>();
  return {
    async prepareRead(input) {
      if (!input.taskId || !Number.isSafeInteger(input.revision) || !Number.isSafeInteger(input.controlGeneration)) {
        return { status: "discarded", reason: "PREPARE_CONTEXT_MISSING" };
      }
      const revision = input.revision;
      const controlGeneration = input.controlGeneration;
      const steps = input.arguments.steps;
      if (!Array.isArray(steps) || steps.length === 0 || steps.some((step) => !isReadStep(step))) {
        return { status: "discarded", reason: "PREPARE_READ_ONLY_REQUIRED" };
      }
      const current = await task.view(input.taskId);
      if (current === undefined || current.revision !== revision || current.controlGeneration !== controlGeneration) {
        return { status: "discarded", reason: "PREPARE_STALE_TASK" };
      }
      const baselineId = baselineObservationId(input.baseline);
      const cacheKey = `${input.taskId}\u0000${revision}\u0000${controlGeneration}\u0000${baselineId ?? ""}\u0000${JSON.stringify(input.arguments)}`;
      const cached = cache.get(cacheKey);
      if (cached !== undefined) return cached;
      if (execution.prepareRead === undefined) return { status: "discarded", reason: "PREPARE_READ_UNAVAILABLE" };
      const result = await execution.prepareRead({ taskId: input.taskId, revision, controlGeneration, request: { scope: "page" }, signal: input.signal });
      if (result.status !== "executed") return { status: "discarded", reason: result.reason ?? "PREPARE_READ_FAILED" };
      const observation = objectRecord(result.observation);
      const observationId = stringValue(observation.observationId);
      const pageId = stringValue(observation.pageId);
      const baselineGeneration = observationGeneration(baselineId);
      const preparedGeneration = observationGeneration(observationId);
      if (baselineGeneration && preparedGeneration && baselineGeneration !== preparedGeneration) {
        return { status: "discarded", reason: "PREPARE_PAGE_GENERATION_CHANGED" };
      }
      const prepared: JsonValue = {
        status: "prepared",
        taskId: input.taskId,
        revision,
        controlGeneration,
        baselineObservationId: baselineId ?? null,
        observationId: observationId || null,
        pageId: pageId || null,
        url: stringValue(observation.url) || null,
        complete: observation.complete === true,
        textLength: typeof observation.text === "string" ? observation.text.length : 0,
      };
      cache.set(cacheKey, prepared);
      return prepared;
    },
  };
}

function isReadStep(value: JsonValue): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as JsonObject).effect === "read");
}

function baselineObservationId(value: JsonValue | undefined): string | undefined {
  return value && typeof value === "object" && !Array.isArray(value) && typeof (value as JsonObject).id === "string" ? String((value as JsonObject).id) : undefined;
}

function observationGeneration(value: string | undefined): string | undefined {
  return value?.split(":").slice(0, 2).join(":") || undefined;
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
