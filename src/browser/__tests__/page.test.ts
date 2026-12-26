import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { CdpClient, CdpEvent } from "../cdp.js";
import { BROWSER_NAMED_KEYS } from "../types.js";
import { BrowserPage, browserKeyChordInfo, browserKeyInfo, isBrowserPageReady, isScreenshotSensitiveVisible } from "../page.js";

test("browser key table supports the named navigation keys exposed to the model", () => {
  assert.deepEqual(BROWSER_NAMED_KEYS.slice(-4), ["HOME", "END", "PAGEUP", "PAGEDOWN"]);
  assert.deepEqual(browserKeyInfo("Home"), { key: "Home", code: "Home", keyCode: 36 });
  assert.deepEqual(browserKeyInfo("End"), { key: "End", code: "End", keyCode: 35 });
  assert.deepEqual(browserKeyInfo("PageUp"), { key: "PageUp", code: "PageUp", keyCode: 33 });
  assert.deepEqual(browserKeyInfo("PageDown"), { key: "PageDown", code: "PageDown", keyCode: 34 });
});

test("browser key table keeps bare key validation and parses safe modifier combinations", () => {
  assert.deepEqual(browserKeyInfo("A"), { key: "a", code: "KeyA", keyCode: 65 });
  assert.deepEqual(browserKeyInfo("7"), { key: "7", code: "Digit7", keyCode: 55 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+End"), { info: { key: "End", code: "End", keyCode: 35 }, mask: 2 });
  assert.deepEqual(browserKeyChordInfo("Shift+Tab"), { info: { key: "Tab", code: "Tab", keyCode: 9 }, mask: 8 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+Shift+ArrowLeft"), { info: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }, mask: 10 });
  assert.deepEqual(browserKeyChordInfo("Home", ["CTRL"]), { info: { key: "Home", code: "Home", keyCode: 36 }, mask: 2 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+A"), { info: { key: "a", code: "KeyA", keyCode: 65 }, mask: 2 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+F"), { info: { key: "f", code: "KeyF", keyCode: 70 }, mask: 2 });
  assert.throws(() => browserKeyChordInfo("Alt+PageDown+Unknown"), /unsupported browser key modifier/u);
  assert.throws(() => browserKeyChordInfo("Ctrl+Enter"), /unsupported browser key chord/u);
  assert.throws(() => browserKeyChordInfo("Ctrl+S"), /unsupported browser key chord/u);
  assert.throws(() => browserKeyChordInfo("Alt+ArrowLeft"), /unsupported browser key chord/u);
  assert.throws(() => browserKeyInfo("Page Down"), /unsupported browser key/u);
});

test("screenshot safety uses viewport intersection instead of CSS visibility alone", () => {
  const viewport = { width: 800, height: 600 };
  const base = { sensitive: true, type: "text", visible: true, rect: { x: 10, y: 10, width: 100, height: 20 } } as const;
  assert.equal(isScreenshotSensitiveVisible({ ...base, inViewport: true }, viewport), true);
  assert.equal(isScreenshotSensitiveVisible({ ...base, inViewport: false, rect: { x: 10, y: 700, width: 100, height: 20 } }, viewport), false);
  assert.equal(isScreenshotSensitiveVisible({ ...base, rect: { x: -200, y: 10, width: 100, height: 20 } }, viewport), false);
  assert.equal(isScreenshotSensitiveVisible({ ...base, type: "password" }, viewport), false);
  assert.equal(isScreenshotSensitiveVisible({ ...base, visible: false }, viewport), false);
  // Older observations may omit inViewport; geometry remains the conservative fallback.
  assert.equal(isScreenshotSensitiveVisible({ ...base }, viewport), true);
});

test("page readiness uses DOM readyState while capture completeness remains independent", () => {
  assert.equal(isBrowserPageReady({ readyState: "interactive" }), true);
  assert.equal(isBrowserPageReady({ readyState: "complete" }), true);
  assert.equal(isBrowserPageReady({ readyState: "loading" }), false);
});

test("snapshot injection expression compiles before a real page evaluation", async () => {
  let compiled = false;
  const cdp = {
    onEvent: () => () => undefined,
    command: async () => ({}),
    evaluate: async <T>(expression: string): Promise<T> => {
      if (!compiled) {
        compiled = true;
        assert.doesNotThrow(() => new Function(`return (${expression});`));
      }
      return {
        url: "https://example.test/",
        origin: "https://example.test",
        title: "Test",
        text: "",
        readyState: "complete",
        viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
        scroll: { x: 0, y: 0 },
        domMutationVersion: 0,
        elements: [],
        forms: [],
        complete: true,
        pageFingerprint: "test",
      } as T;
    },
    close: () => undefined,
  } as unknown as CdpClient;
  const page = new BrowserPage({ environmentId: "snapshot-compile", pageId: "snapshot-compile", approvedOrigins: ["https://example.test"], cdp });
  const observation = await page.observe();
  assert.equal(compiled, true);
  assert.equal(observation.url, "https://example.test/");
  page.close();
});

test("public navigation network failure resets only the internal error tab and keeps the next read-only turn usable", async () => {
  const failedUrl = "https://public.example.com/unavailable";
  const fake = new RecoveryFakeCdp("https://public.example.com/start", failedUrl, "network-failure-before-error-frame");
  const page = new BrowserPage({
    environmentId: "public-recovery",
    pageId: "public-recovery",
    approvedOrigins: [],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: true,
    publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
  });
  const before = await page.observe();

  await assert.rejects(
    () => page.navigate({ mode: "open", url: failedUrl, source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId } }),
    (error: unknown) => {
      const record = error as { readonly code?: string; readonly message?: string };
      return record.code === "BROWSER_NAVIGATION_FAILED"
        && record.message?.includes("NET::ERR_CONNECTION_CLOSED") === true
        && record.message.includes("about:blank")
        && record.message.includes("no request was replayed");
    },
  );

  assert.equal(fake.navigateCount(failedUrl), 1);
  assert.equal(fake.navigateCount("about:blank"), 1);
  assert.equal(fake.chromeErrorSnapshotEvaluations, 0);
  const blank = await page.observe();
  assert.equal(blank.url, "about:blank");

  const next = await page.navigate({ mode: "open", url: "https://public.example.com/next", source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId } });
  assert.equal(next.url, "https://public.example.com/next");
  assert.equal(fake.navigateCount(failedUrl), 1);
  page.close();
});

test("a late error frame cannot replace a newer normal public page", async () => {
  const failedUrl = "https://public.example.com/late-failure";
  const fake = new RecoveryFakeCdp("https://public.example.com/start", failedUrl, "late-error-page");
  const page = new BrowserPage({
    environmentId: "public-recovery-late",
    pageId: "public-recovery-late",
    approvedOrigins: [],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: true,
    publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
  });
  const before = await page.observe();
  await assert.rejects(() => page.navigate({ mode: "open", url: failedUrl, source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId } }), /current authorized page was preserved/u);

  fake.url = "https://public.example.com/new-page";
  fake.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: fake.url } } });
  // This is a stale event from the failed request; it must not trigger a
  // blank reset after the newer page has already won.
  fake.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "chrome-error://chromewebdata/" } } });
  const observation = await page.observe();
  assert.equal(observation.url, fake.url);
  assert.equal(fake.navigateCount("about:blank"), 0);
  assert.equal(fake.chromeErrorSnapshotEvaluations, 0);
  page.close();
});

test("a timed-out public navigate quarantines a late chrome-error and keeps the next observe usable", async () => {
  const failedUrl = "https://public.example.com/timeout";
  const fake = new TimeoutRecoveryFakeCdp("https://public.example.com/start", failedUrl);
  const page = new BrowserPage({
    environmentId: "public-recovery-timeout",
    pageId: "public-recovery-timeout",
    approvedOrigins: [],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: true,
    publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
  });
  const before = await page.observe();

  await assert.rejects(
    () => page.navigate({ mode: "open", url: failedUrl, source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId } }),
    (error: unknown) => {
      const record = error as { readonly code?: string; readonly message?: string };
      return record.code === "BROWSER_NAVIGATION_FAILED"
        && record.message?.includes("NET::ERR_TIMED_OUT") === true
        && record.message.includes("local Page.navigate deadline")
        && record.message.includes("about:blank")
        && !record.message.includes("chrome-error");
    },
  );

  assert.equal(fake.navigateCount(failedUrl), 1);
  assert.equal(fake.navigateCount("about:blank"), 1);

  // Edge can deliver the error document after the command timeout and after
  // the first safe reset.  The old failed URL is never replayed; the late
  // frame is folded into the same token-scoped quarantine.
  fake.url = "chrome-error://chromewebdata/";
  fake.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: fake.url } } });
  const next = await page.observe();
  assert.equal(next.url, "about:blank");
  const repeated = await page.observe();
  assert.equal(repeated.url, "about:blank");
  assert.equal(fake.navigateCount(failedUrl), 1);
  assert.equal(fake.navigateCount("about:blank"), 2);
  assert.equal(fake.chromeErrorSnapshotEvaluations, 0);
  page.close();
});

test("a timed-out public navigate does not blank a newer legal page", async () => {
  const failedUrl = "https://public.example.com/timeout-newer";
  const newerUrl = "https://public.example.com/newer";
  const fake = new TimeoutRecoveryFakeCdp("https://public.example.com/start", failedUrl);
  const page = new BrowserPage({
    environmentId: "public-recovery-timeout-newer",
    pageId: "public-recovery-timeout-newer",
    approvedOrigins: [],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: true,
    publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
  });
  const before = await page.observe();
  await assert.rejects(() => page.navigate({ mode: "open", url: failedUrl, source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId } }), /NET::ERR_TIMED_OUT/u);

  fake.url = newerUrl;
  fake.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: newerUrl } } });
  const observation = await page.observe();
  assert.equal(observation.url, newerUrl);
  assert.equal(fake.navigateCount("about:blank"), 1);
  page.close();
});

test("a non-public navigation timeout keeps the existing fail-closed behavior", async () => {
  const failedUrl = "https://example.test/timeout";
  const fake = new TimeoutRecoveryFakeCdp("https://example.test/start", failedUrl);
  const page = new BrowserPage({
    environmentId: "private-recovery-timeout",
    pageId: "private-recovery-timeout",
    approvedOrigins: ["https://example.test"],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: false,
  });
  const before = await page.observe();
  await assert.rejects(
    () => page.navigate({ mode: "open", url: failedUrl, source: "explicit", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId } }),
    /CDP command timed out: Page\.navigate/u,
  );
  assert.equal(fake.navigateCount("about:blank"), 0);
  page.close();
});

test("a second explicit navigation clears timeout quarantine before a late frame", async () => {
  const failedUrl = "https://public.example.com/timeout-next";
  const nextUrl = "https://public.example.com/next";
  const fake = new TimeoutRecoveryFakeCdp("https://public.example.com/start", failedUrl);
  const page = new BrowserPage({
    environmentId: "public-recovery-timeout-next",
    pageId: "public-recovery-timeout-next",
    approvedOrigins: [],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: true,
    publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
  });
  const before = await page.observe();
  await assert.rejects(() => page.navigate({ mode: "open", url: failedUrl, source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId } }), /NET::ERR_TIMED_OUT/u);

  const blank = await page.observe();
  const next = await page.navigate({ mode: "open", url: nextUrl, source: "public", target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: blank.observationId } });
  assert.equal(next.url, nextUrl);
  fake.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "chrome-error://chromewebdata/" } } });
  const current = await page.observe();
  assert.equal(current.url, nextUrl);
  assert.equal(fake.navigateCount(failedUrl), 1);
  page.close();
});

test("public HTTP navigation, history, and reload share the thirty-second budget", async () => {
  const fake = new NavigationTimingFakeCdp("https://public.example.com/start");
  const page = new BrowserPage({
    environmentId: "public-navigation-budget",
    pageId: "public-navigation-budget",
    approvedOrigins: [],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: true,
    publicWebResolver: async () => [{ address: "93.184.216.34", family: 4 as const }],
  });
  const waitTimeouts: number[] = [];
  const originalWaitForReady = page.waitForReady.bind(page);
  page.waitForReady = async (signal, minimumGeneration, timeoutMs, expectedUrl) => {
    waitTimeouts.push(timeoutMs ?? 10_000);
    return originalWaitForReady(signal, minimumGeneration, timeoutMs, expectedUrl);
  };
  try {
    const before = await page.observe();
    fake.emit({ method: "Network.requestWillBeSent", params: { type: "Document", request: { url: fake.url, method: "GET" } } });
    await page.navigate({
      mode: "open",
      url: "https://public.example.com/target",
      source: "public",
      target: { locator: { kind: "page" }, expectedPageId: page.pageId, expectedObservationId: before.observationId },
    });
    const openCommand = fake.lastCommand("Page.navigate");
    assert.ok(openCommand.timeoutMs !== undefined && openCommand.timeoutMs > 29_000 && openCommand.timeoutMs <= 30_000);
    assert.ok(waitTimeouts[0] !== undefined && waitTimeouts[0] < openCommand.timeoutMs, "ready wait must receive the remaining shared budget");
    const navigationReads = fake.readTimeouts.filter((timeout) => timeout !== undefined);
    assert.ok(navigationReads.length >= 4, "the URL and snapshot are read for readiness and again after observer installation");
    assert.ok(navigationReads.every((timeout) => timeout > 10_000 && timeout < openCommand.timeoutMs!), "reads during a redirect share the remaining budget");
    await page.observe();
    assert.equal(fake.readTimeouts.at(-1), undefined, "ordinary observations keep the default CDP timeout");

    await page.navigate({ mode: "back" });
    const historyCommand = fake.lastCommand("Page.navigateToHistoryEntry");
    assert.ok(historyCommand.timeoutMs !== undefined && historyCommand.timeoutMs > 29_000 && historyCommand.timeoutMs <= 30_000);

    await page.navigate({ mode: "reload" });
    const reloadCommand = fake.lastCommand("Page.reload");
    assert.ok(reloadCommand.timeoutMs !== undefined && reloadCommand.timeoutMs > 29_000 && reloadCommand.timeoutMs <= 30_000);
  } finally {
    page.close();
  }
});

test("private navigation keeps the ordinary ten-second CDP default", async () => {
  const fake = new NavigationTimingFakeCdp("https://example.test/start");
  const page = new BrowserPage({
    environmentId: "private-navigation-budget",
    pageId: "private-navigation-budget",
    approvedOrigins: ["https://example.test"],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: false,
  });
  const waitTimeouts: number[] = [];
  const originalWaitForReady = page.waitForReady.bind(page);
  page.waitForReady = async (signal, minimumGeneration, timeoutMs, expectedUrl) => {
    waitTimeouts.push(timeoutMs ?? 10_000);
    return originalWaitForReady(signal, minimumGeneration, timeoutMs, expectedUrl);
  };
  try {
    await page.observe();
    await page.navigate({ mode: "open", url: "https://example.test/target", source: "explicit" });
    const command = fake.lastCommand("Page.navigate");
    assert.equal(command.timeoutMs, undefined);
    assert.equal(waitTimeouts[0], 10_000);
  } finally {
    page.close();
  }
});

test("a cancelled dispatched navigation stops only the current page load", async () => {
  const fake = new CancellationNavigationFakeCdp("https://example.test/start");
  const page = new BrowserPage({
    environmentId: "navigation-cancel-stop",
    pageId: "navigation-cancel-stop",
    approvedOrigins: ["https://example.test"],
    cdp: fake as unknown as CdpClient,
    initialUrl: fake.url,
    publicWeb: false,
  });
  const controller = new AbortController();
  try {
    const pending = page.navigate({ mode: "open", url: "https://example.test/slow", source: "explicit" }, controller.signal);
    for (let attempt = 0; attempt < 10 && !fake.navigationStarted; attempt += 1) await Promise.resolve();
    controller.abort(new Error("navigation cancelled"));
    const cancelled = assert.rejects(pending, /navigation cancelled/u);
    const nextRead = page.observe();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(fake.stopLoadingCount, 1);
    assert.equal(fake.reads, 0, "a new task must not read the previous navigation while Edge is stopping");
    fake.finishStopping();
    await cancelled;
    assert.equal((await nextRead).url, fake.url);
    assert.ok(fake.reads > 0);
  } finally {
    page.close();
  }
});

class NavigationTimingFakeCdp {
  public url: string;
  public readonly readTimeouts: (number | undefined)[] = [];
  public readonly commands: { readonly method: string; readonly timeoutMs?: number }[] = [];
  private readonly initialUrl: string;
  private listener: ((event: CdpEvent) => void) | undefined;

  public constructor(initialUrl: string) {
    this.url = initialUrl;
    this.initialUrl = initialUrl;
  }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  public emit(event: CdpEvent): void { this.listener?.(event); }

  public lastCommand(method: string): { readonly method: string; readonly timeoutMs?: number } {
    const command = [...this.commands].reverse().find((entry) => entry.method === method);
    assert.ok(command, `expected ${method} to be dispatched`);
    return command;
  }

  public async command(method: string, params: Record<string, unknown> = {}, _signal?: AbortSignal, timeoutMs?: number): Promise<Record<string, unknown>> {
    this.commands.push({ method, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    if (method === "Page.getNavigationHistory") {
      return {
        entries: [
          { id: 1, url: this.initialUrl, userTypedURL: this.initialUrl, transitionType: "typed" },
          { id: 2, url: this.url, userTypedURL: this.url, transitionType: "typed" },
        ],
        currentIndex: this.url === this.initialUrl ? 0 : 1,
      };
    }
    if (method === "Page.navigate") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      this.url = String(params.url);
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
    } else if (method === "Page.navigateToHistoryEntry") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      this.url = this.initialUrl;
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
    } else if (method === "Page.reload") {
      await new Promise((resolve) => setTimeout(resolve, 25));
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
    }
    return {};
  }

  public async evaluate<T>(expression: string, _signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    this.readTimeouts.push(timeoutMs);
    if (expression === "location.href") return this.url as T;
    if (expression.includes("if (!Number.isInteger(window.__lightspeakerDomMutationVersion))")) return 0 as T;
    return rawRecoveryObservation(this.url) as T;
  }

  public close(): void { this.listener = undefined; }
}

class CancellationNavigationFakeCdp {
  public url: string;
  public navigationStarted = false;
  public stopLoadingCount = 0;
  public reads = 0;
  public finishStopping!: () => void;
  private listener: ((event: CdpEvent) => void) | undefined;

  public constructor(initialUrl: string) {
    this.url = initialUrl;
  }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  public async command(method: string, _params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (method === "Page.navigate") {
      this.navigationStarted = true;
      return new Promise<Record<string, unknown>>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("navigation cancelled")), { once: true });
      });
    }
    if (method === "Page.stopLoading") {
      this.stopLoadingCount += 1;
      await new Promise<void>((resolve) => { this.finishStopping = resolve; });
    }
    return {};
  }

  public async evaluate<T>(expression: string): Promise<T> {
    this.reads += 1;
    if (expression === "location.href") return this.url as T;
    if (expression.includes("if (!Number.isInteger(window.__lightspeakerDomMutationVersion))")) return 0 as T;
    return rawRecoveryObservation(this.url) as T;
  }

  public close(): void { this.listener = undefined; }
}

class RecoveryFakeCdp {
  public url: string;
  public chromeErrorSnapshotEvaluations = 0;
  private readonly commandLog: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
  private listener: ((event: CdpEvent) => void) | undefined;

  public constructor(initialUrl: string, private readonly failedUrl: string, private readonly mode: "immediate-error-page" | "network-failure-before-error-frame" | "late-error-page") {
    this.url = initialUrl;
  }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  public emit(event: CdpEvent): void { this.listener?.(event); }

  public navigateCount(url: string): number {
    return this.commandLog.filter((entry) => entry.method === "Page.navigate" && entry.params.url === url).length;
  }

  public async command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.commandLog.push({ method, params });
    if (method === "Page.navigate") {
      const target = String(params.url);
      if (target === this.failedUrl) {
        if (this.mode === "network-failure-before-error-frame") {
          this.url = this.failedUrl;
          this.emit({ method: "Network.loadingFailed", params: { type: "Document", errorText: "net::ERR_CONNECTION_CLOSED" } });
          this.url = "chrome-error://chromewebdata/";
          this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
        }
        if (this.mode === "immediate-error-page") {
          this.url = "chrome-error://chromewebdata/";
          this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
        }
        return { errorText: "net::ERR_CONNECTION_CLOSED" };
      }
      this.url = target;
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
    }
    return {};
  }

  public async evaluate<T>(expression: string): Promise<T> {
    if (expression === "location.href") return this.url as T;
    if (expression.includes("if (!Number.isInteger(window.__lightspeakerDomMutationVersion))")) return 0 as T;
    if (expression.includes("const bodyText")) {
      if (/^chrome-error:/iu.test(this.url)) this.chromeErrorSnapshotEvaluations += 1;
      return rawRecoveryObservation(this.url) as T;
    }
    return rawRecoveryObservation(this.url) as T;
  }

  public close(): void { this.listener = undefined; }
}

class TimeoutRecoveryFakeCdp {
  public url: string;
  public chromeErrorSnapshotEvaluations = 0;
  private readonly commandLog: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
  private listener: ((event: CdpEvent) => void) | undefined;

  public constructor(initialUrl: string, private readonly failedUrl: string) {
    this.url = initialUrl;
  }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  public emit(event: CdpEvent): void { this.listener?.(event); }

  public navigateCount(url: string): number {
    return this.commandLog.filter((entry) => entry.method === "Page.navigate" && entry.params.url === url).length;
  }

  public async command(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.commandLog.push({ method, params });
    if (method === "Page.navigate") {
      const target = String(params.url);
      if (target === this.failedUrl) return Promise.reject(new Error("CDP command timed out: Page.navigate"));
      this.url = target;
      this.emit({ method: "Page.frameNavigated", params: { frame: { id: "main", url: this.url } } });
    }
    return {};
  }

  public async evaluate<T>(expression: string): Promise<T> {
    if (expression === "location.href") return this.url as T;
    if (expression.includes("if (!Number.isInteger(window.__lightspeakerDomMutationVersion))")) return 0 as T;
    if (expression.includes("const bodyText")) {
      if (/^chrome-error:/iu.test(this.url)) this.chromeErrorSnapshotEvaluations += 1;
      return rawRecoveryObservation(this.url) as T;
    }
    return rawRecoveryObservation(this.url) as T;
  }

  public close(): void { this.listener = undefined; }
}

function rawRecoveryObservation(url: string) {
  const parsed = new URL(url);
  return {
    url,
    origin: parsed.origin,
    title: "Recovery test",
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
