import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CdpClient, CdpEvent } from "../cdp.js";
import { BrowserPage } from "../page.js";
import { SerialExecutor, type ExecutionBackend } from "../../execution/serial-executor.js";
import {
  adjacentHistoryEntry,
  assertApprovedNavigationUrl,
  assertPublicWebUrl,
  assertSafeHistoryEntry,
  isSensitivePublicQueryKey,
  isPrivateOrLocalAddress,
  normalizeNavigationRequest,
  parseNavigationHistory,
  resolveAndAssertPublicWebUrl,
  resolvePublicWebAddress,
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

test("public-web policy accepts public DNS and rejects local, credentialed, non-web, and sensitive URLs", async () => {
  const resolver = async () => [{ address: "93.184.216.34", family: 4 as const }];
  await assert.doesNotReject(() => resolveAndAssertPublicWebUrl("https://www.example.com/search?design=1", resolver));
  assert.equal(isPrivateOrLocalAddress("::ffff:192.168.1.3"), true);
  assert.equal(isPrivateOrLocalAddress("fe80::1"), true);
  assert.throws(() => assertPublicWebUrl("http://127.0.0.1/"), /local|private/u);
  assert.throws(() => assertPublicWebUrl("https://user:secret@www.example.com/"), /credentials/u);
  assert.throws(() => assertPublicWebUrl("ftp://www.example.com/"), /HTTP\(S\)/u);
  assert.throws(() => assertPublicWebUrl("https://www.example.com/?token=secret"), /sensitive/u);
  assert.throws(() => assertPublicWebUrl("https://www.example.com/?code=oauth-code"), /sensitive/u);
  assert.throws(() => assertPublicWebUrl("https://www.example.com/?X-Amz-Signature=abc"), /sensitive/u);
  assert.throws(() => assertPublicWebUrl("https://www.example.com/?key=abc"), /sensitive/u);
  assert.throws(() => assertPublicWebUrl("https://www.example.com/?sign=abc"), /sensitive/u);
  assert.throws(() => assertPublicWebUrl("https://www.example.com/?ak=abc"), /sensitive/u);
  assert.equal(isSensitivePublicQueryKey("design"), false);
  assert.equal(isSensitivePublicQueryKey("sign"), true);
  assert.equal(isSensitivePublicQueryKey("ak"), true);
});

test("public-web DNS validates the complete answer, prefers IPv4, and keeps IPv6 fallbacks", async () => {
  const resolved = await resolvePublicWebAddress("https://dualstack.example.com/", async () => [
    { address: "2402:1f00:8001:320::80", family: 6 },
    { address: "93.184.216.34", family: 4 },
    { address: "93.184.216.35", family: 4 },
    { address: "2402:1f00:8001:320::90", family: 6 },
  ]);
  assert.equal(resolved.address, "93.184.216.34");
  assert.equal(resolved.family, 4);
  assert.deepEqual(resolved.addresses, [
    { address: "93.184.216.34", family: 4 },
    { address: "93.184.216.35", family: 4 },
    { address: "2402:1f00:8001:320::80", family: 6 },
    { address: "2402:1f00:8001:320::90", family: 6 },
  ]);
});

test("public-web DNS rejects any mixed private answer and transition-encoded local targets", async () => {
  await assert.rejects(
    () => resolvePublicWebAddress("https://mixed.example.com/", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "192.168.1.8", family: 4 },
    ]),
    (error: unknown) => (error as { code?: string }).code === "BROWSER_PUBLIC_DNS_PRIVATE",
  );
  assert.equal(isPrivateOrLocalAddress("64:ff9b::c000:0204"), true);
  assert.equal(isPrivateOrLocalAddress("2002:c000:0204::1"), true);
  assert.equal(isPrivateOrLocalAddress("198.51.99.1"), false);
  assert.equal(isPrivateOrLocalAddress("198.51.100.1"), true);
});

test("public-web DNS preserves an IPv6-only public answer", async () => {
  const resolved = await resolvePublicWebAddress("https://v6.example.com/", async () => [{ address: "2001:db8::80", family: 6 }]);
  assert.equal(resolved.address, "2001:db8::80");
  assert.equal(resolved.family, 6);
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

test("public-web BrowserPage allows a DNS-checked cross-site navigate and blocks a private redirect", async () => {
  const resolver = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const fake = new FakeCdp("https://public.example.com/start");
  const page = new BrowserPage({ environmentId: "public", pageId: "page-public", approvedOrigins: [], cdp: fake as unknown as CdpClient, initialUrl: fake.url, publicWeb: true, publicWebResolver: resolver });
  const first = await page.observe();
  const next = await page.navigate({ mode: "open", url: "https://other.example.com/search?design=1", source: "public", target: { locator: { kind: "page" }, expectedPageId: "page-public", expectedObservationId: first.observationId } });
  assert.equal(next.url, "https://other.example.com/search?design=1");
  fake.redirectTo = "http://10.0.0.8/private";
  await assert.rejects(() => page.navigate({ mode: "open", url: "https://public.example.com/redirect", source: "public", target: { locator: { kind: "page" }, expectedPageId: "page-public" } }), (error: unknown) => (error as { code?: string }).code === "BROWSER_SOURCE_NOT_AUTHORIZED");
  page.close();
});

test("public-web startup converts an Edge new-tab placeholder to isolated about:blank", async () => {
  const fake = new FakeCdp("edge://newtab/");
  const page = new BrowserPage({ environmentId: "public-startup", pageId: "page-public-startup", approvedOrigins: [], cdp: fake as unknown as CdpClient, initialUrl: "about:blank", publicWeb: true, publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }] });
  await page.initialize();
  const observation = await page.observe();
  assert.equal(observation.url, "about:blank");
  page.close();
});

test("public-web observation redacts sign and ak query values from page, links, and forms", async () => {
  const fake = new FakeCdp("https://public.example.com/page?sign=secret&ak=access-key&design=ok");
  fake.projectedElements = [{ index: 0, tag: "a", actionSignals: ["href=https://public.example.com/result?sign=secret&design=ok"], disabled: false, editable: false, rect: { x: 0, y: 0, width: 10, height: 10 }, visible: true, inViewport: true, obstructed: false, fingerprint: "link" }];
  fake.projectedForms = [{ index: 0, action: "https://public.example.com/submit?ak=secret&design=ok", method: "get", controls: [0] }];
  const page = new BrowserPage({ environmentId: "public-redaction", pageId: "page-public-redaction", approvedOrigins: [], cdp: fake as unknown as CdpClient, initialUrl: fake.url, publicWeb: true, publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }] });
  const observation = await page.observe();
  assert.equal(observation.url, "https://public.example.com/page?design=ok");
  assert.deepEqual(observation.elements[0]?.actionSignals, ["href=https://public.example.com/result?design=ok"]);
  assert.equal(observation.forms[0]?.action, "https://public.example.com/submit?design=ok");
  page.close();
});

test("public-web observed navigation keeps the exact fresh href internally when the projected query is redacted", async () => {
  const fake = new FakeCdp("https://public.example.com/search");
  const href = `https://www.baidu.com/link?url=${"x".repeat(700)}&mode=update`;
  fake.projectedElements = [{ index: 0, tag: "a", role: "link", actionSignals: [`href=${href}`], disabled: false, editable: false, rect: { x: 0, y: 0, width: 80, height: 20 }, visible: true, inViewport: true, obstructed: false, fingerprint: "link" }];
  const page = new BrowserPage({ environmentId: "public-href", pageId: "page-public-href", approvedOrigins: [], cdp: fake as unknown as CdpClient, initialUrl: fake.url, publicWeb: true, publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }] });
  const first = await page.observe();
  assert.equal(first.elements[0]?.navigationUrl, href);
  assert.equal(first.elements[0]?.actionSignals?.[0], "href=https://www.baidu.com/link?url=&mode=update");
  const next = await page.navigate({ mode: "open", url: href, source: "observed", target: { locator: { kind: "page" }, expectedPageId: "page-public-href", expectedObservationId: first.observationId } });
  assert.equal(next.url, "https://www.baidu.com/link?url=&mode=update");
  assert.equal(fake.url, href);
  page.close();
});

test("public-web relative href resolution follows the document base URI", async () => {
  const fake = new FakeCdp("https://public.example.com/page");
  fake.baseUrl = "https://other.example.com/docs/";
  fake.projectedElements = [{ index: 0, tag: "a", role: "link", actionSignals: ["href=guide?mode=update"], disabled: false, editable: false, rect: { x: 0, y: 0, width: 80, height: 20 }, visible: true, inViewport: true, obstructed: false, fingerprint: "base-link" }];
  const page = new BrowserPage({ environmentId: "public-base", pageId: "page-public-base", approvedOrigins: [], cdp: fake as unknown as CdpClient, initialUrl: fake.url, publicWeb: true, publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }] });
  const observation = await page.observe();
  assert.equal(observation.elements[0]?.navigationUrl, "https://other.example.com/docs/guide?mode=update");
  page.close();
});

test("public-web click follows the exact observed href instead of executing link JavaScript", async () => {
  const fake = new FakeCdp("https://public.example.com/search");
  const href = `https://www.baidu.com/link?url=${"x".repeat(700)}&mode=update`;
  fake.projectedElements = [{ index: 0, tag: "a", role: "link", actionSignals: [`href=${href}`, "onclick=custom"], disabled: false, editable: false, rect: { x: 0, y: 0, width: 80, height: 20 }, visible: true, inViewport: true, obstructed: false, fingerprint: "click-link" }];
  const page = new BrowserPage({ environmentId: "public-click", pageId: "page-public-click", approvedOrigins: [], cdp: fake as unknown as CdpClient, initialUrl: fake.url, publicWeb: true, publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }] });
  const observation = await page.observe();
  const result = await page.click({ locator: { kind: "control", observationId: observation.observationId, index: 0, fingerprint: "click-link" }, expectedPageId: "page-public-click", expectedObservationId: observation.observationId, fingerprint: "click-link" });
  assert.equal(result.status, "performed");
  assert.equal(fake.url, href);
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
  public baseUrl: string | undefined;
  public openDialogOnReload = false;
  public readonly commands: string[] = [];
  public projectedElements: readonly Record<string, unknown>[] = [];
  public projectedForms: readonly Record<string, unknown>[] = [];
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
    if (expression.includes("return { ...result, url: location.href")) {
      const element = this.projectedElements[0];
      return { url: this.url, domMutationVersion: 0, element, focused: false, targetIsTopmost: true, pageComplete: true } as T;
    }
    const raw = rawObservation(this.url);
    raw.baseUrl = this.baseUrl ?? this.url;
    raw.elements = this.projectedElements;
    raw.forms = this.projectedForms;
    return raw as T;
  }

  public close(): void { this.listener = undefined; }
}

function rawObservation(url: string) {
  return {
    url,
    baseUrl: url,
    origin: new URL(url).origin,
    title: "Navigation test",
    text: "",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion: 0,
    elements: [] as readonly Record<string, unknown>[],
    forms: [] as readonly Record<string, unknown>[],
    complete: true,
    pageFingerprint: url,
  };
}

function browserObservation(url: string, observationId: string, pageId: string) {
  return { ...rawObservation(url), observationId, pageId, capturedAt: new Date().toISOString() };
}
