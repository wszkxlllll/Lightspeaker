import { OpenAiResponsesProvider } from "../provider/openai-responses.js";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { createExecutionPort } from "../execution/port.js";
import { createTaskPort } from "../task/index.js";
import { createHostAgentPort } from "../agent/host-port.js";
import { UnconfiguredAgentPort } from "./agent-port.js";
import { HostBrowserFacade } from "./browser-port.js";
import type { HostConfig } from "./config.js";
import type { HostServices } from "./contracts.js";
import { BrowserReviewPort } from "./review-port.js";
import { GenericVerifierPort } from "./verify-port.js";
import { createMailIntegration, type MailIntegration } from "../verify/mail-integration.js";
import type { JsonValue } from "../provider/contracts.js";
import type { TaskScopeInput } from "../task/types.js";

/** Formal Host composition for the current independent module set. */
export async function createDefaultHostServices(config: HostConfig): Promise<HostServices> {
  const execution = await createExecutionPort({ config: { browserUrl: config.browserUrl, browserOrigins: config.approvedOrigins, browserMode: config.browserMode, openBrowser: config.openBrowser, allowSensitiveFields: config.allowSensitiveFields === true, ...(config.browserProfileRoot === undefined ? {} : { browserProfileRoot: config.browserProfileRoot }) } });
  const browser = new HostBrowserFacade(execution);
  try {
    const task = decorateTaskPort(createTaskPort({ config }));
    let agent: HostServices["agent"];
    if (!config.apiKey) agent = new UnconfiguredAgentPort();
    else {
      const provider = new OpenAiResponsesProvider({
        apiKey: config.apiKey,
        model: config.model as any,
        ...(config.baseUrl ? { endpoint: config.baseUrl } : {}),
        ...(config.modelUsageFile ? { usageFile: config.modelUsageFile } : {}),
        ...(process.env.LIGHTSPEAKER_MODEL_STREAM === "true" ? { streaming: true } : {}),
        readOnlyPreparation: createReadOnlyPreparation(execution, task),
      });
      const cachedBrowser = createCachedAgentBrowser(browser);
      const hostAgent = createHostAgentPort({ provider, browser: cachedBrowser.browser, config: config.agentTraceFile ? { agentTraceFile: config.agentTraceFile } : undefined });
      const record = hostAgent.record?.bind(hostAgent);
      hostAgent.record = (taskId, output) => {
        const observation = observationFromAgentOutput(output);
        if (observation !== undefined) cachedBrowser.cache(taskId, observation);
        record?.(taskId, output);
      };
      const cancel = hostAgent.cancel.bind(hostAgent);
      hostAgent.cancel = (taskId) => { cachedBrowser.clear(taskId); cancel(taskId); };
      agent = hostAgent;
    }
    const review = new BrowserReviewPort(browser, config);
    const setSafetyHooks = (execution as unknown as { setSafetyHooks?: (hooks: Record<string, unknown>) => void }).setSafetyHooks;
    const mailbox = createMailIntegrationForConfig(config);
    const safetyHooks = {
      captureEvidence: async (input: { task: any; step: any }) => browser.evidenceFor(input.step, input.task),
      authorize: async (input: { task: any; step: any; permit: unknown; evidence: unknown }) => {
        if (mailbox !== undefined) {
          const prepared = await mailbox.prepare({ task: input.task, step: input.step, evidence: input.evidence });
          if (!prepared.prepared) return { authorized: false, reason: prepared.reason ?? "MAILBOX_BASELINE_UNAVAILABLE" };
        }
        const authorized = await review.authorize(input);
        if (!authorized.authorized) mailbox?.discard({ task: input.task, step: input.step, evidence: input.evidence });
        return authorized;
      },
      registerIntent: async (intent: unknown) => {
        const result = await task.recordIntent?.((intent as { taskId: string }).taskId, intent);
        return result ?? { accepted: true };
      },
      recordReceipt: async (receipt: unknown) => {
        const taskId = (receipt as { taskId?: unknown }).taskId;
        if (typeof taskId === "string") await task.recordReceipt?.(taskId, receipt);
      },
    };
    setSafetyHooks?.call(execution, safetyHooks);
    return {
      task,
      agent,
      review,
      execution,
      verifier: new GenericVerifierPort(mailbox?.reader),
    };
  } catch (error) {
    await execution.close().catch(() => undefined);
    throw error;
  }
}

function createReadOnlyPreparation(execution: any, task: any) {
  const cache = new Map<string, JsonValue>();
  return {
    async prepareRead(input: { requestId: string; callId: string; taskId?: string; revision?: number; controlGeneration?: number; arguments: any; baseline?: any; signal: AbortSignal }): Promise<JsonValue | undefined> {
      if (!input.taskId || !Number.isSafeInteger(input.revision) || !Number.isSafeInteger(input.controlGeneration)) return { status: "discarded", reason: "PREPARE_CONTEXT_MISSING" };
      const revision = input.revision as number;
      const controlGeneration = input.controlGeneration as number;
      const steps = input.arguments && typeof input.arguments === "object" && Array.isArray(input.arguments.steps) ? input.arguments.steps : [];
      if (steps.length === 0 || steps.some((step: any) => !step || step.effect !== "read")) return { status: "discarded", reason: "PREPARE_READ_ONLY_REQUIRED" };
      const current = await task.view(input.taskId);
      if (!current || current.revision !== revision || current.controlGeneration !== controlGeneration) return { status: "discarded", reason: "PREPARE_STALE_TASK" };
      const baselineId = input.baseline && typeof input.baseline.id === "string" ? input.baseline.id : undefined;
      const cacheKey = `${input.taskId}\u0000${revision}\u0000${controlGeneration}\u0000${baselineId ?? ""}\u0000${JSON.stringify(input.arguments)}`;
      if (cache.has(cacheKey)) return cache.get(cacheKey);
      if (typeof execution.prepareRead !== "function") return { status: "discarded", reason: "PREPARE_READ_UNAVAILABLE" };
      const result = await execution.prepareRead({ taskId: input.taskId, revision, controlGeneration, request: { scope: "page" }, signal: input.signal });
      if (result.status !== "executed") return { status: "discarded", reason: result.reason ?? "PREPARE_READ_FAILED" };
      const observation = result.observation && typeof result.observation === "object" ? result.observation as Record<string, unknown> : {};
      const observationId = typeof observation.observationId === "string" ? observation.observationId : undefined;
      const pageId = typeof observation.pageId === "string" ? observation.pageId : undefined;
      const baselineGeneration = baselineId?.split(":").slice(0, 2).join(":");
      const preparedGeneration = observationId?.split(":").slice(0, 2).join(":");
      if (baselineGeneration && preparedGeneration && baselineGeneration !== preparedGeneration) return { status: "discarded", reason: "PREPARE_PAGE_GENERATION_CHANGED" };
      const prepared = {
        status: "prepared",
        taskId: input.taskId,
        revision,
        controlGeneration,
        baselineObservationId: baselineId ?? null,
        observationId: observationId ?? null,
        pageId: pageId ?? null,
        url: typeof observation.url === "string" ? observation.url : null,
        complete: observation.complete === true,
        textLength: typeof observation.text === "string" ? observation.text.length : 0,
      };
      cache.set(cacheKey, prepared);
      return prepared;
    },
  };
}

function createMailIntegrationForConfig(config: HostConfig): MailIntegration | undefined {
  const configured = config.mailbox;
  const password = configured?.password ?? process.env.LIGHTSPEAKER_MAIL_PASSWORD ?? process.env.MAIL_LAB_PASSWORD;
  const portValue = configured?.port ?? process.env.LIGHTSPEAKER_MAIL_IMAP_PORT ?? process.env.MAIL_LAB_IMAP_PORT;
  if (!password || !portValue) return undefined;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  const host = configured?.host ?? "127.0.0.1";
  const accounts = configured?.accounts?.map((address) => ({ address })) ?? [];
  // `dataDir` is the durable boundary of one isolated rehearsal: restarts of
  // that rehearsal retain the same encrypted ledger, while a new run with a
  // different data directory gets a different key even when a lab reuses its
  // mailbox password. The password is trusted local configuration only; it is
  // hashed into the in-memory key and is never logged, persisted, or exposed to
  // the model/client. The recovery ledger itself remains AES-GCM encrypted.
  const recoveryFile = resolve(join(config.dataDir, "mailbox-recovery.json"));
  const recoveryKey = createHash("sha256")
    .update("lightspeaker-mail-recovery-v2\u0000", "utf8")
    .update(recoveryFile, "utf8")
    .update("\u0000", "utf8")
    .update(host, "utf8")
    .update("\u0000", "utf8")
    .update(String(port), "utf8")
    .update("\u0000", "utf8")
    .update(accounts.map((account) => account.address.toLowerCase()).sort().join(","), "utf8")
    .update("\u0000", "utf8")
    .update(password, "utf8")
    .digest();
  return createMailIntegration({ host, port, password, ...(configured?.username ? { username: configured.username } : {}), ...(configured?.mailbox ? { mailbox: configured.mailbox } : {}), ...(accounts.length === 0 ? {} : { accounts }), channel: configured?.channel ?? "greenmail", rejectUnauthorized: false, recoveryFile, recoveryKey });
}

function createCachedAgentBrowser(browser: HostBrowserFacade): {
  readonly browser: { capabilities: () => ReturnType<HostBrowserFacade["capabilities"]>; observeForAgent: HostBrowserFacade["observeForAgent"] };
  cache(taskId: string, observation: unknown): void;
  clear(taskId: string): void;
} {
  const pending = new Map<string, Awaited<ReturnType<HostBrowserFacade["observeForAgent"]>>>();
  return {
    browser: {
      capabilities: () => browser.capabilities(),
      async observeForAgent(task, signal) {
        const cached = pending.get(task.taskId);
        if (cached !== undefined) {
          pending.delete(task.taskId);
          return cached;
        }
        return browser.observeForAgent(task, signal);
      },
    },
    cache(taskId, observation) {
      if (observation && typeof observation === "object" && Array.isArray((observation as { elements?: unknown }).elements)) {
        pending.set(taskId, browser.projectObservation(observation as any));
      }
    },
    clear(taskId) { pending.delete(taskId); },
  };
}

function observationFromAgentOutput(output: unknown): unknown {
  if (!output || typeof output !== "object") return undefined;
  const record = output as Record<string, unknown>;
  if (record.kind === "observe") {
    const observation = record.observation;
    return observation && typeof observation === "object" ? observation : undefined;
  }
  if (record.kind !== "act" || !record.execution || typeof record.execution !== "object") return undefined;
  const execution = record.execution as { receipt?: unknown };
  const receipt = execution.receipt;
  if (!receipt || typeof receipt !== "object" || !Array.isArray((receipt as { receipts?: unknown }).receipts)) return undefined;
  const last = (receipt as { receipts: readonly unknown[] }).receipts.at(-1);
  if (!last || typeof last !== "object") return undefined;
  const browser = (last as { browser?: unknown }).browser;
  if (!browser || typeof browser !== "object") return undefined;
  const after = (browser as { after?: unknown }).after;
  return after && typeof after === "object" ? after : undefined;
}

function decorateTaskPort(base: any): any {
  const requests = new Map<string, string>();
  return {
    async create(input: { text: string; pairingId?: string; scope?: TaskScopeInput }) {
      const view = await base.create(input);
      requests.set(view.taskId, input.text);
      return { ...view, userRequest: input.text, facts: view.facts ?? [] };
    },
    async view(taskId: string) {
      const view = await base.view(taskId);
      return view ? { ...view, ...(requests.has(taskId) ? { userRequest: requests.get(taskId) } : {}), facts: view.facts ?? [] } : undefined;
    },
    async command(command: { taskId: string; type?: string; text?: string }) {
      const result = await base.command(command);
      // Keep the Agent-facing request snapshot aligned with the durable
      // requirement after a phone/Host revision.  Without this, the task
      // revision advances while the model still receives the original text.
      if (command.type === "revise" && typeof command.text === "string") requests.set(command.taskId, command.text);
      return result;
    },
    resume: base.resume?.bind(base),
    requestClarification: base.requestClarification?.bind(base),
    requestApproval: base.requestApproval.bind(base),
    recordExecution: base.recordExecution.bind(base),
    recordIntent: base.recordIntent?.bind(base),
    recordReceipt: base.recordReceipt?.bind(base),
    recordVerification: base.recordVerification?.bind(base),
    recordFact: base.recordFact?.bind(base),
    finish: base.finish?.bind(base),
    recover: base.recover?.bind(base),
    fail: base.fail ? base.fail.bind(base) : async (taskId: string, reason: string) => {
      const view = await base.view(taskId);
      if (!view) return;
      await base.command({ type: "cancel", taskId, commandId: `host-fail-${Date.now()}`, pairingId: "host-control", text: reason });
    },
    close: base.close.bind(base),
  };
}
