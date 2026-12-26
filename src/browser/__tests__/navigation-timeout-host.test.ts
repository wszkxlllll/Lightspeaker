import { strict as assert } from "node:assert";
import { test } from "node:test";
import { BrowserExecutionPort } from "../../execution/port.js";
import { HostRuntime } from "../../host/runtime.js";
import { BrowserPage } from "../page.js";
import type { CdpClient, CdpEvent } from "../cdp.js";

const START_URL = "https://public.example.com/start";
const FAILED_URL = "https://public.example.com/host-timeout";

test("Host continues to a fresh model turn after a timed-out read-only navigation", async () => {
  const cdp = new HostTimeoutCdp(START_URL, FAILED_URL);
  let page: BrowserPage | undefined;
  const session = {
    page: undefined as unknown as BrowserPage,
    visible: false,
    environmentId: "host-timeout-environment",
    pageId: "host-timeout-page",
    async observe() { return this.page.observe(); },
    async navigate(url: unknown, signal?: AbortSignal) { return this.page!.navigate(url as never, signal); },
    async close() { this.page.close(); },
  };
  const startBrowser = async (options: any, _signal: AbortSignal) => {
    page = new BrowserPage({
      environmentId: "host-timeout-environment",
      pageId: "host-timeout-page",
      approvedOrigins: options.approvedOrigins,
      cdp: cdp as unknown as CdpClient,
      initialUrl: options.url,
      publicWeb: options.publicWeb === true,
      publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
    });
    session.page = page;
    await page.initialize();
    return session;
  };
  const execution = new BrowserExecutionPort({
    browserUrl: START_URL,
    browserOrigins: [],
    publicWeb: true,
    browserMode: "headless",
    openBrowser: false,
  }, {}, startBrowser);

  let current: any;
  const task = {
    async create(input: { text: string }) {
      current = { taskId: "task-host-timeout", status: "active", revision: 0, controlGeneration: 0, userRequest: input.text };
      return current;
    },
    async view() { return current; },
    async recordFact() {},
    async recordExecution() {},
    async recordReceipt() {},
    async finish(_taskId: string, result: any) {
      current = { ...current, status: "succeeded", lastResult: { outcome: result.status ?? "success", text: result.summary ?? "done", checkedAt: Date.now(), source: "host-timeout-test" } };
    },
    async close() {},
  };
  let modelCalls = 0;
  const agent = {
    async next(input: any) {
      modelCalls += 1;
      if (modelCalls === 1) {
        return {
          requestId: "host-timeout-first",
          proposal: {
            kind: "act",
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            action: { steps: [{ id: "failed-nav", action: "navigate", effect: "read", arguments: { mode: "open", url: FAILED_URL }, target: { reference: "page:viewport" } }] },
          },
        };
      }
      if (modelCalls === 2) {
        return {
          requestId: "host-timeout-fresh-observe",
          proposal: { kind: "observe", taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, request: { scope: "page" } },
        };
      }
      return {
        requestId: "host-timeout-finish",
        proposal: { kind: "finish", taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, result: { status: "success", summary: "continued after read-only navigation timeout" } },
      };
    },
    record() {},
    cancel() {},
    async close() {},
  };
  const runtime = new HostRuntime({
    task: task as any,
    agent: agent as any,
    review: { async evaluate() { return { kind: "allow", effect: "read" }; } },
    execution: execution as any,
    verifier: { async verify() { return { status: "confirmed" }; } },
    interaction: { async publish() {}, async close() {} },
  } as any, { maxTurns: 8, modelWaitFeedbackMs: 1 });

  try {
    await runtime.createTask({ text: `Read this public page: ${FAILED_URL}`, pairingId: "host-timeout" });
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      if (current?.status === "succeeded" && modelCalls >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(current?.status, "succeeded");
    assert.ok(modelCalls >= 3, `fresh Host model turn did not occur: ${modelCalls}`);
    assert.equal(cdp.navigateCount(FAILED_URL), 1);
    assert.equal(cdp.navigateCount("about:blank"), 1);
    assert.equal(cdp.chromeErrorSnapshotEvaluations, 0);
  } finally {
    await runtime.close();
  }
});

class HostTimeoutCdp {
  public url: string;
  public chromeErrorSnapshotEvaluations = 0;
  private readonly commands: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
  private listener: ((event: CdpEvent) => void) | undefined;

  public constructor(initialUrl: string, private readonly failedUrl: string) { this.url = initialUrl; }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  public navigateCount(url: string): number {
    return this.commands.filter((entry) => entry.method === "Page.navigate" && entry.params.url === url).length;
  }

  public async command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.commands.push({ method, params });
    if (method === "Page.navigate") {
      const requested = String(params.url);
      if (requested === this.failedUrl) return Promise.reject(new Error("CDP command timed out: Page.navigate"));
      this.url = requested;
      this.listener?.({ method: "Page.frameNavigated", params: { frame: { id: "main", url: requested } } });
    }
    return {};
  }

  public async evaluate<T>(expression: string): Promise<T> {
    if (expression === "location.href") return this.url as T;
    if (expression.includes("if (!Number.isInteger(window.__lightspeakerDomMutationVersion)")) return 0 as T;
    if (expression.includes("const bodyText")) {
      if (/^chrome-error:/iu.test(this.url)) this.chromeErrorSnapshotEvaluations += 1;
      const error = /^chrome-error:/iu.test(this.url);
      return {
        url: this.url,
        baseUrl: this.url,
        origin: error ? "chrome-error://" : new URL(this.url).origin,
        title: error ? "This site can’t be reached" : "Host timeout fixture",
        text: error ? "PRIVATE_ERROR_PAGE_SENTINEL" : "SAFE_HOST_TIMEOUT_READ",
        readyState: "complete",
        viewport: { width: 1280, height: 720, deviceScaleFactor: 1, zoom: 1 },
        scroll: { x: 0, y: 0 },
        domMutationVersion: 0,
        elements: [],
        forms: [],
        complete: true,
        pageFingerprint: this.url,
      } as T;
    }
    return {} as T;
  }

  public close(): void { this.listener = undefined; }
}
