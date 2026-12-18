import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserObservation } from "../../browser/types.js";
import { HostBrowserFacade } from "../browser-port.js";
import type { ExecutionPort, TaskView } from "../contracts.js";

const task: TaskView = { taskId: "task-browser-card", status: "active", revision: 1, controlGeneration: 0 };

function observation(): BrowserObservation {
  const body = "中文正文".repeat(160);
  return {
    observationId: "obs:1",
    pageId: "page-1",
    url: "http://form.test/compose",
    origin: "http://form.test",
    title: "Compose",
    text: body,
    readyState: "complete",
    viewport: { width: 800, height: 600, deviceScaleFactor: 1, zoom: 1 },
    scroll: { x: 0, y: 0 },
    elements: [
      { index: 0, tag: "textarea", name: "body", type: "textarea", value: body, disabled: false, editable: true, rect: { x: 0, y: 0, width: 300, height: 100 }, visible: true, obstructed: false, fingerprint: "body-control" },
      { index: 1, tag: "button", role: "button", name: "提交", type: "submit", disabled: false, editable: false, rect: { x: 0, y: 120, width: 80, height: 30 }, visible: true, obstructed: false, fingerprint: "submit-control" },
    ],
    forms: [{ index: 0, id: "compose", action: "/submit", method: "post", controls: [0, 1] }],
    fingerprint: "page-fingerprint",
    complete: true,
    capturedAt: "2026-12-19T00:00:00.000Z",
  };
}

test("browser evidence keeps the full private value for Review segmentation", async () => {
  const execution = {
    observe: async () => ({ status: "executed" as const, observation: observation() }),
  } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  const evidence = await facade.evidenceFor({ action: "click", effect: "commit", target: { reference: "control:1" }, arguments: {} }, task);
  const field = evidence.fields.find((candidate) => candidate.key === "control:0");
  assert.equal(field?.value, "中文正文".repeat(160));
  assert.equal(field?.publicValue, "中文正文".repeat(160));
  assert.equal(field?.publicValue?.length, 640);
  assert.equal(field?.publicValueTruncated, undefined);
});
