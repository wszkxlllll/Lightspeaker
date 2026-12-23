import assert from "node:assert/strict";
import { test } from "node:test";
import type { CdpClient, CdpEvent } from "../cdp.js";
import { BrowserPage } from "../page.js";

const element = {
  index: 0,
  tag: "button",
  role: "button",
  id: "open",
  name: "Open details",
  type: "button",
  disabled: false,
  editable: false,
  rect: { x: 10, y: 10, width: 100, height: 30 },
  visible: true,
  inViewport: true,
  obstructed: false,
  fingerprint: "open-button",
};

class SpyCdp {
  public snapshots = 0;
  public lightweightInspections = 0;
  public domMutationVersion = 0;

  public onEvent(_listener: (event: CdpEvent) => void): () => void { return () => undefined; }
  public async command(): Promise<Record<string, unknown>> { return {}; }
  public async evaluate<T>(expression: string): Promise<T> {
    if (expression === "location.href") return "https://effects.test/current" as T;
    if (expression.includes("bodyText")) {
      this.snapshots += 1;
      return rawObservation(this.domMutationVersion) as T;
    }
    if (expression.includes("domMutationVersion") && expression.includes("location.href")) {
      this.lightweightInspections += 1;
      return { url: "https://effects.test/current", domMutationVersion: this.domMutationVersion, element, focused: true, targetIsTopmost: true, pageComplete: true } as T;
    }
    return { element, focused: true, targetIsTopmost: true, pageComplete: true } as T;
  }
  public close(): void {}
}

function rawObservation(domMutationVersion: number) {
  return {
    url: "https://effects.test/current",
    origin: "https://effects.test",
    title: "Effects",
    text: "Open details",
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    domMutationVersion,
    elements: [element],
    forms: [],
    complete: true,
    pageFingerprint: "effects-page",
  };
}

test("BrowserPage reuses the cached generation for local target inspection", async () => {
  const cdp = new SpyCdp();
  const page = new BrowserPage({ environmentId: "effects", pageId: "page-effects", approvedOrigins: ["https://effects.test"], cdp: cdp as unknown as CdpClient });
  const observed = await page.observe();
  const target = {
    locator: { kind: "css" as const, selector: "#open" },
    expectedPageId: "page-effects",
    expectedObservationId: observed.observationId,
    expectedDomMutationVersion: 0,
    fingerprint: "open-button",
  };
  const inspection = await page.inspect(target);
  assert.equal(inspection.observationId, observed.observationId);
  assert.equal(cdp.snapshots, 1);
  assert.equal(cdp.lightweightInspections, 1);
  page.close();
});

test("BrowserPage falls back to a complete observation after a DOM mutation", async () => {
  const cdp = new SpyCdp();
  const page = new BrowserPage({ environmentId: "effects-mutation", pageId: "page-effects-mutation", approvedOrigins: ["https://effects.test"], cdp: cdp as unknown as CdpClient });
  const observed = await page.observe();
  cdp.domMutationVersion = 1;
  const inspection = await page.inspect({ locator: { kind: "css", selector: "#open" }, expectedPageId: "page-effects-mutation", expectedObservationId: observed.observationId, fingerprint: "open-button" });
  assert.equal(inspection.domMutationVersion, 1);
  assert.equal(cdp.snapshots, 2);
  assert.equal(cdp.lightweightInspections, 1);
  page.close();
});
