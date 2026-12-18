import { OpenAiResponsesProvider } from "../provider/openai-responses.js";
import { createExecutionPort } from "../execution/port.js";
import { createTaskPort } from "../task/index.js";
import { createHostAgentPort } from "../agent/host-port.js";
import { UnconfiguredAgentPort } from "./agent-port.js";
import { HostBrowserFacade } from "./browser-port.js";
import type { HostConfig } from "./config.js";
import type { HostServices } from "./contracts.js";
import { BrowserReviewPort } from "./review-port.js";
import { GenericVerifierPort } from "./verify-port.js";
import { captureMailboxBaseline, createIsolatedMailboxResultReader, type IsolatedMailboxConfig, type MailboxExpectation } from "../verify/isolated-mailbox.js";
import type { ExpectedResult, VerificationValue } from "../verify/contracts.js";

/** Formal Host composition for the current independent module set. */
export async function createDefaultHostServices(config: HostConfig): Promise<HostServices> {
  const execution = await createExecutionPort({ config: { browserUrl: config.browserUrl, browserOrigins: config.approvedOrigins, browserMode: config.browserMode, openBrowser: config.openBrowser, allowSensitiveFields: config.allowSensitiveFields === true } });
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
    const mailbox = createMailboxBridge(config);
    const safetyHooks = {
      captureEvidence: async (input: { task: any; step: any }) => browser.evidenceFor(input.step, input.task),
      authorize: async (input: { task: any; step: any; permit: unknown; evidence: unknown }) => {
        const authorized = await review.authorize(input);
        if (authorized.authorized) await mailbox?.stage(input.task, input.step, input.evidence);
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
function createMailboxConfig(config: HostConfig): IsolatedMailboxConfig | undefined {
  const configured = config.mailbox;
  const password = configured?.password ?? process.env.LIGHTSPEAKER_MAIL_PASSWORD ?? process.env.MAIL_LAB_PASSWORD;
  const portValue = configured?.port ?? process.env.LIGHTSPEAKER_MAIL_IMAP_PORT ?? process.env.MAIL_LAB_IMAP_PORT;
  if (!password || !portValue) return undefined;
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return { host: configured?.host ?? "127.0.0.1", port, password, ...(configured?.username ? { username: configured.username } : {}), ...(configured?.mailbox ? { mailbox: configured.mailbox } : {}), ...(configured?.accounts ? { accounts: configured.accounts.map((address) => ({ address })) } : {}), channel: configured?.channel ?? "greenmail", rejectUnauthorized: false };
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

interface MailboxBridge {
  readonly reader: ReturnType<typeof createIsolatedMailboxResultReader>;
  stage(task: any, step: any, evidence: unknown): Promise<void>;
}

function createMailboxBridge(config: HostConfig): MailboxBridge | undefined {
  const mailboxConfig = createMailboxConfig(config);
  if (mailboxConfig === undefined) return undefined;
  const expectations = new Map<string, MailboxExpectation>();
  const reader = createIsolatedMailboxResultReader(mailboxConfig, async (input) => {
    const operationId = operationIdFromProposal(input.proposal);
    return operationId === undefined ? undefined : expectations.get(`${taskIdFromView(input.task)}\u0000${operationId}`);
  });
  return {
    reader,
    async stage(task, step, evidence) {
      const expected = expectedMailboxResult(task, step, evidence);
      if (expected === undefined) return;
      const recipients = expected.fields.find((field) => field.key === "recipients")?.value;
      if (!Array.isArray(recipients) || recipients.length === 0) return;
      const forbidden = (mailboxConfig.accounts ?? [])
        .map((account) => account.address.trim().toLowerCase())
        .filter((address) => !recipients.some((value) => typeof value === "string" && value.trim().toLowerCase() === address));
      const baseline = await captureMailboxBaseline(mailboxConfig, [...recipients.filter((value): value is string => typeof value === "string"), ...forbidden]);
      const operationId = operationIdFromStep(step);
      const taskId = taskIdFromView(task);
      if (operationId === undefined || taskId === undefined) return;
      expectations.set(`${taskId}\u0000${operationId}`, {
        taskId,
        expected,
        baselineUids: baseline,
        expectedRecipients: recipients.filter((value): value is string => typeof value === "string"),
        ...(forbidden.length === 0 ? {} : { forbiddenRecipients: forbidden }),
      });
    },
  };
}

function expectedMailboxResult(task: unknown, step: unknown, evidence: unknown): ExpectedResult | undefined {
  const record = evidence && typeof evidence === "object" ? evidence as { fields?: unknown } : {};
  if (!Array.isArray(record.fields)) return undefined;
  const fields = record.fields.filter((value): value is { key?: unknown; label?: unknown; value?: unknown } => Boolean(value && typeof value === "object"));
  const valueFor = (aliases: readonly string[]): VerificationValue | undefined => {
    const field = fields.find((candidate) => aliases.some((alias) => fieldMatches(candidate, alias)));
    return toVerificationValue(field?.value);
  };
  const recipients = addressValues(valueFor(["recipients", "recipient", "to"]));
  const subject = stringValue(valueFor(["subject", "title"]));
  const body = stringValue(valueFor(["body", "message", "content"]));
  if (recipients.length === 0 || subject === undefined || body === undefined) return undefined;
  const operationId = operationIdFromStep(step);
  const taskId = taskIdFromView(task);
  if (operationId === undefined || taskId === undefined) return undefined;
  const from = stringValue(valueFor(["from", "sender", "account"]));
  const expectedFields: ExpectedResult["fields"] = [
    { key: "recipients", label: "recipients", value: recipients, comparison: "set", required: true, publicValue: recipients.join(", ") },
    { key: "subject", label: "subject", value: subject, comparison: "equal", required: true, publicValue: subject },
    { key: "body", label: "body", value: body, comparison: "equal", required: true, publicValue: body.slice(0, 300) },
    ...(from === undefined ? [] : [{ key: "from", label: "from", value: from, comparison: "equal" as const, required: true, publicValue: from }]),
  ];
  return {
    operationId,
    action: "send",
    target: {
      kind: "mailbox",
      identity: `inbox:${[...recipients].sort().join(",")}`,
      account: recipients[0],
      proof: "account-record",
      publicName: "selected isolated mailbox",
    },
    fields: expectedFields,
  };
}

function fieldMatches(field: { key?: unknown; label?: unknown }, alias: string): boolean {
  const text = `${typeof field.key === "string" ? field.key : ""} ${typeof field.label === "string" ? field.label : ""}`
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/gu, " ")
    .trim();
  const wanted = alias.toLocaleLowerCase();
  return text.split(/\s+/u).includes(wanted) || text.includes(` ${wanted} `) || text.startsWith(`${wanted} `) || text.endsWith(` ${wanted}`);
}

function addressValues(value: VerificationValue | undefined): readonly string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return [...new Set(values.filter((item): item is string => typeof item === "string").flatMap((item) => item.split(/[,;]\s*/u)).map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function stringValue(value: VerificationValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function toVerificationValue(value: unknown): VerificationValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const values = value.map(toVerificationValue);
    return values.every((item): item is VerificationValue => item !== undefined) ? values : undefined;
  }
  return undefined;
}

function operationIdFromProposal(proposal: unknown): string | undefined {
  const value = proposal && typeof proposal === "object" ? proposal as { action?: unknown } : {};
  const action = value.action && typeof value.action === "object" ? value.action as { steps?: unknown } : {};
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  return operationIdFromStep(first);
}

function operationIdFromStep(step: unknown): string | undefined {
  if (!step || typeof step !== "object") return undefined;
  const value = step as { operationId?: unknown; id?: unknown };
  if (typeof value.operationId === "string" && value.operationId.trim()) return value.operationId;
  return typeof value.id === "string" && value.id.trim() ? value.id : undefined;
}

function taskIdFromView(task: unknown): string | undefined {
  if (!task || typeof task !== "object") return undefined;
  const taskId = (task as { taskId?: unknown }).taskId;
  return typeof taskId === "string" && taskId.trim() ? taskId : undefined;
}

function decorateTaskPort(base: any): any {
  const requests = new Map<string, string>();
  return {
    async create(input: { text: string; pairingId?: string }) {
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
