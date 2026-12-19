import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CdpClient, CdpEvent } from "../cdp.js";
import { BrowserPage } from "../page.js";
import { SerialExecutor, type ExecutionBackend } from "../../execution/serial-executor.js";
import {
  adjacentHistoryEntry,
  assertApprovedNavigationUrl,
  assertSafeHistoryEntry,
  normalizeNavigationRequest,
  parseNavigationHistory,
} from "../navigation.js";

const approved = new Set(["https://example.test"]);

test("navigation requests are one typed read-only contract", () => {
  assert.deepEqual(normalizeNavigationRequest("https://example.test/next"), { mode: "open", url: "https://example.test/next", source: "startup" });
  assert.deepEqual(normalizeNavigationRequest({ mode: "open", url: "https://example.test/next", source: "explicit" }), { mode: "open", url: "https://example.test/next", source: "explicit" });
  assert.deepEqual(normalizeNavigationRequest({ mode: "reload" }), { mode: "reload" });
  assert.throws(() => normalizeNavigationRequest({ mode: "back", url: "https://example.test/ignored" }), /does not accept a URL/u);
  assert.equal(assertApprovedNavigationUrl("https://example.test/a#b", approved).origin, "https://example.test");
  assert.throws(() => assertApprovedNavigationUrl("https://other.test/a", approved), /not authorized/u);
  assert.throws(() => assertApprovedNavigationUrl("https://user:secret@example.test/a", approved), /credentials/u);
});

test("history chooses only the adjacent approved GET entry", () => {
  const history = parseNavigationHistory({
    currentIndex: 1,
    entries: [
      { id: 10, url: "https://example.test/first" },
      { id: 11, url: "https://example.test/second" },
      { id: 12, url: "https://example.test/third" },
    ],
  });
  assert.equal(adjacentHistoryEntry("back", history).id, 10);
  assert.equal(adjacentHistoryEntry("forward", history).id, 12);
  assert.equal(assertSafeHistoryEntry(history.entries[0]!, approved, "get").pathname, "/first");
  assert.throws(() => assertSafeHistoryEntry(history.entries[0]!, approved, "post"), /GET/u);
  assert.throws(() => assertSafeHistoryEntry({ id: 20, url: "https://other.test/private" }, approved, "get"), /not authorized/u);
});

test("BrowserPage invalidates SPA generations and performs open/back/forward/reload", async () => {
  const fake = new FakeCdp("https://example.test/first");
  const page = new BrowserPage({ environmentId: "navigation", pageId: "page-navigation", approvedOrigins: [...approved], cdp: fake as unknown as CdpClient, initialUrl: fake.url });
  const first = await page.navigate({ mode: "open", url: "https://example.test/first", source: "explicit" });
  const second = await page.navigate({ mode: "open", url: "https://example.test/second", source: "explicit" });
  assert.notEqual(first.observationId, second.observationId);
  fake.history = {
    currentIndex: 1,
    entries: [
      { id: 10, url: "https://example.test/first" },
      { id: 11, url: "https://example.test/second" },
    ],
  };
  const back = await page.navigate({ mode: "back" });
  assert.equal(back.url, "https://example.test/first");
  fake.history.currentIndex = 0;
  const forward = await page.navigate({ mode: "forward" });
  assert.equal(forward.url, "https://example.test/second");
  const reloaded = await page.navigate({ mode: "reload" });
  assert.equal(reloaded.url, "https://example.test/second");
  const generationBefore = page.generation;
  fake.emit({ method: "Page.navigatedWithinDocument", params: { frameId: "main", url: "https://example.test/second#section" } });
  assert.equal(page.generation, generationBefore + 1);
  page.close();
});

test("open navigation requires Host provenance and observed links stay same-origin", async () => {
  const fake = new FakeCdp("https://example.test/current");
  const page = new BrowserPage({ environmentId: "provenance", pageId: "page-provenance", approvedOrigins: [...approved], cdp: fake as unknown as CdpClient, initialUrl: fake.url });
  await assert.rejects(() => page.navigate({ mode: "open", url: "https://example.test/arbitrary" }), (error: unknown) => (error as { code?: string }).code === "NAVIGATION_PROVENANCE_REQUIRED");
  await assert.rejects(() => page.navigate({ mode: "open", url: "https://example.test/start", source: "startup" }), (error: unknown) => (error as { code?: string }).code === "NAVIGATION_STARTUP_URL_MISMATCH");
  const target = { locator: { kind: "page" as const }, expectedPageId: "page-provenance", expectedObservationId: "page-provenance:0:1" };
  await assert.rejects(() => page.navigate({ mode: "open", url: "https://other.test/private", source: "observed", target }), (error: unknown) => (error as { code?: string }).code === "BROWSER_SOURCE_NOT_AUTHORIZED");
  page.close();
});

test("BrowserPage blocks unsafe history, unauthorized redirects, and dialog resubmission", async () => {
  const unsafe = new FakeCdp("https://example.test/current");
  const page = new BrowserPage({ environmentId: "unsafe", pageId: "page-unsafe", approvedOrigins: [...approved], cdp: unsafe as unknown as CdpClient, initialUrl: unsafe.url });
  unsafe.history = { currentIndex: 1, entries: [{ id: 1, url: "https://example.test/post" }, { id: 2, url: "https://example.test/current" }] };
  await assert.rejects(() => page.navigate({ mode: "back" }), (error: unknown) => (error as { code?: string }).code === "BROWSER_HISTORY_METHOD_UNSAFE");
  unsafe.redirectTo = "https://other.test/blocked";
  await assert.rejects(() => page.navigate({ mode: "open", url: "https://example.test/allowed", source: "explicit" }), (error: unknown) => (error as { code?: string }).code === "BROWSER_SOURCE_NOT_AUTHORIZED");
  assert.equal(unsafe.commands.includes("Page.stopLoading"), true);
  unsafe.redirectTo = undefined;
  unsafe.url = "https://example.test/current";
  await page.navigate({ mode: "open", url: "https://example.test/current", source: "explicit" });
  unsafe.openDialogOnReload = true;
  await assert.rejects(() => page.navigate({ mode: "reload" }), (error: unknown) => (error as { code?: string }).code === "BROWSER_MODAL_BLOCKED");
  page.close();
});

test("navigation goes through the serial final gate and keeps the before observation", async () => {
  const before = browserObservation("https://example.test/current", "page-gate:0:1", "page-gate");
  const after = browserObservation("https://example.test/previous", "page-gate:1:1", "page-gate");
  let gateCalls = 0;
  const backend = {
    environmentId: "navigation-gate",
    pageId: "page-gate",
    observe: async () => before,
    navigate: async (request: { readonly mode: string }) => { assert.equal(request.mode, "back"); return after; },
  } as unknown as ExecutionBackend;
  const executor = new SerialExecutor(backend, {
    onFinalGate: ({ inspection }) => { gateCalls += 1; assert.equal(inspection.url, before.url); return { allowed: true }; },
  });
  const result = await executor.dispatchBatch([{
    kind: "navigate",
    target: { locator: { kind: "page" }, expectedPageId: "page-gate", expectedObservationId: before.observationId },
    request: { mode: "back" },
    effect: "read",
    operationId: "navigation-gate-operation",
  }], { taskId: "navigation-gate-task", revision: 0, controlGeneration: 0, authorized: true, sessionId: "navigation-gate-task" });
  assert.equal(result.status, "completed");
  assert.equal(gateCalls, 1);
  assert.equal(result.receipts[0]?.browser?.before.url, before.url);
  assert.equal(result.receipts[0]?.browser?.after?.url, after.url);
  executor.clearLaneForTests();
});

class FakeCdp {
  public url: string;
  public history = { currentIndex: 0, entries: [{ id: 1, url: "https://example.test/current" }] };
  public redirectTo: string | undefined;
  public openDialogOnReload = false;
  public readonly commands: string[] = [];
  private listener: ((event: CdpEvent) => void) | undefined;

  public constructor(url: string) { this.url = url; }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  public emit(event: CdpEvent): void { this.listener?.(event); }

  public async command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.commands.push(method);
    if (method === "Page.navigate") {
      this.url = this.redirectTo ?? String(params.url);
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
    } else if (method === "Page.navigateToHistoryEntry") {
      const entry = this.history.entries.find((candidate) => candidate.id === params.entryId);
      if (entry) {
        this.url = entry.url;
        this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
      }
    } else if (method === "Page.reload") {
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
      if (this.openDialogOnReload) this.emit({ method: "Page.javascriptDialogOpening", params: { type: "confirm", message: "Confirm Form Resubmission" } });
    }
    if (method === "Page.getNavigationHistory") return this.history;
    return {};
  }

  public async evaluate<T>(expression: string): Promise<T> {
    if (expression === "location.href") return this.url as T;
    if (expression.includes("if (!Number.isInteger(window.__lightspeakerDomMutationVersion))")) return 0 as T;
    return rawObservation(this.url) as T;
  }

  public close(): void { this.listener = undefined; }
}

function rawObservation(url: string) {
  return {
    url,
    origin: new URL(url).origin,
    title: "Navigation test",
    text: "",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [],
    forms: [],
    complete: true,
    pageFingerprint: url,
  };
}

function browserObservation(url: string, observationId: string, pageId: string) {
  return { ...rawObservation(url), observationId, pageId, capturedAt: new Date().toISOString() };
}
