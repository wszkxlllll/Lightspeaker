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
});

test("a locally observed custom send control is a commit boundary even without a native submit type", async () => {
  const custom = observation();
  const anchor = { ...custom.elements[1]!, tag: "a", type: "a", role: "button", actionSignals: ["data-content-button=send"] };
  const execution = { observe: async () => ({ status: "executed" as const, observation: { ...custom, elements: [custom.elements[0]!, anchor] } }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(evidence.facts.observed, "commit");
  assert.equal(evidence.facts.submitBoundary, "confirmed");
  assert.equal(evidence.control.kind, "submit");
});

test("a normal editable control is a draft boundary, but an unlabeled custom trigger remains unknown", async () => {
  const current = observation();
  const execution = { observe: async () => ({ status: "executed" as const, observation: current }) } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  const draft = await facade.evidenceFor({ action: "input_text", effect: "draft", target: { reference: "control:0" }, arguments: { text: "new body" } }, task);
  assert.equal(draft.facts.observed, "draft");
  assert.equal(draft.facts.submitBoundary, "absent");
  assert.equal(draft.control.kind, "draft");

  const customTrigger = { ...current.elements[1]!, tag: "button", type: "button", role: "button", name: "Open editor", actionSignals: ["onclick=custom"] };
  const customExecution = { observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [current.elements[0]!, customTrigger] } }) } as unknown as ExecutionPort;
  const unknown = await new HostBrowserFacade(customExecution).evidenceFor({ action: "click", effect: "draft", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(unknown.facts.observed, "unknown");
  assert.equal(unknown.facts.submitBoundary, "unknown");
  assert.equal(unknown.control.kind, "read");
});

test("an observed share command or write-action anchor is reviewed as commit, while a label alone is not", async () => {
  const custom = observation();
  const share = { ...custom.elements[1]!, tag: "a", type: "a", role: "button", actionSignals: ["onclick=return app.share()"] };
  const anchor = { ...custom.elements[1]!, tag: "a", type: "a", role: "link", actionSignals: ["href=/_action=send"] };
  const plain = { ...custom.elements[1]!, tag: "button", type: "button", role: "button", name: "Send", actionSignals: [] };
  const evidenceFor = async (element: BrowserObservation["elements"][number]) => new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...custom, elements: [custom.elements[0]!, element] } }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal((await evidenceFor(share)).facts.observed, "commit");
  assert.equal((await evidenceFor(anchor)).facts.observed, "commit");
  assert.equal((await evidenceFor(plain)).facts.observed, "unknown");
});

test("safe same-origin navigation is read, while exit, download, external, and arbitrary actions stay unknown", async () => {
  const current = observation();
  const evidenceFor = async (element: BrowserObservation["elements"][number]) => new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [current.elements[0]!, element] } }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  const safe = { ...current.elements[1]!, tag: "a", type: "a", role: "button", actionSignals: ["href=/?_task=mail", "onclick=return app.command('list',this)"] };
  const logout = { ...safe, actionSignals: ["href=/?_task=logout", "onclick=return app.command('logout',this)"] };
  const download = { ...safe, actionSignals: ["href=/download/notice.pdf", "download=notice.pdf"] };
  const downloadAttribute = { ...safe, actionSignals: ["href=/read", "download=notice.txt"] };
  const external = { ...safe, actionSignals: ["href=https://outside.example/read"] };
  const arbitrary = { ...safe, actionSignals: ["href=/?_task=mail", "onclick=doSomething()"] };
  const safeEvidence = await evidenceFor(safe);
  assert.equal(safeEvidence.facts.observed, "read");
  assert.equal(safeEvidence.facts.submitBoundary, "absent");
  for (const element of [logout, download, downloadAttribute, external, arbitrary]) {
    const evidence = await evidenceFor(element);
    assert.equal(evidence.facts.observed, "unknown");
    assert.equal(evidence.facts.submitBoundary, "unknown");
  }
});

test("model projection removes hidden tokens/options and avoids repeating visible rich-editor text", () => {
  const current = observation();
  const richBody = "visible rich editor body and signature that should be carried once";
  const projected = new HostBrowserFacade({} as unknown as ExecutionPort).projectObservation({
    ...current,
    text: `${current.text} ${richBody}`,
    elements: [
      ...current.elements,
      { index: 2, tag: "div", role: "generic", name: richBody, value: richBody, id: "rich-editor", disabled: false, editable: true, rect: { x: 0, y: 160, width: 200, height: 40 }, visible: true, obstructed: false, fingerprint: "rich-body" },
      { index: 3, tag: "input", fieldName: "_token", type: "hidden", value: "csrf-secret", disabled: false, editable: true, rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false, obstructed: false, fingerprint: "hidden-token" },
      { index: 4, tag: "textarea", fieldName: "_to", type: "textarea", value: "lin@exhibit.test", disabled: false, editable: true, rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false, obstructed: false, fingerprint: "hidden-recipient" },
      { index: 5, tag: "select", fieldName: "_priority", type: "select", value: "普通", selected: "普通", disabled: false, editable: true, rect: { x: 0, y: 0, width: 0, height: 0 }, visible: false, obstructed: false, fingerprint: "hidden-option" },
    ],
  });
  const fieldValue = (key: string) => {
    const field = projected.fields?.[key];
    return field && typeof field === "object" && !Array.isArray(field) ? (field as { value?: unknown }).value : undefined;
  };
  assert.equal(fieldValue("control:2"), undefined);
  assert.equal((projected.fields?.["control:2"] as { name?: unknown } | undefined)?.name, undefined);
  assert.equal((projected.fields?.["control:2"] as { id?: unknown } | undefined)?.id, "rich-editor");
  assert.equal(projected.fields?.["control:3"], undefined);
  assert.equal(fieldValue("control:4"), "lin@exhibit.test");
  assert.equal(projected.fields?.["control:5"], undefined);
  assert.equal(projected.summary.includes(richBody), false);
  const projectedText = fieldValue("page:text");
  assert.equal(typeof projectedText === "string" && projectedText.includes(richBody), true);
});

function composeObservation(ambiguous = false): BrowserObservation {
  const elements = [
    { index: 0, tag: "select", id: "_from", fieldName: "_from", name: "From", type: "select", value: "sender@exhibit.test", disabled: false, editable: true, rect: { x: 0, y: 0, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "from-0" },
    { index: 1, tag: "textarea", fieldName: "_to", name: "To", type: "textarea", value: "lin@exhibit.test", disabled: false, editable: true, rect: { x: 0, y: 25, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "to-0" },
    { index: 2, tag: "input", id: "_subject", fieldName: "_subject", name: "Subject", type: "text", value: "Subject", disabled: false, editable: true, rect: { x: 0, y: 50, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "subject-0" },
    { index: 3, tag: "textarea", id: "_message", fieldName: "_message", name: "Message", type: "textarea", value: "Body", disabled: false, editable: true, rect: { x: 0, y: 75, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "body-0" },
    { index: 4, tag: "div", role: "region", name: "Attachments", type: "div", disabled: false, editable: false, rect: { x: 0, y: 100, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "attachments-region" },
    { index: 5, tag: "button", id: "send-outside", role: "button", name: "Send", type: "button", actionSignals: ["onclick=app.command('send')"], disabled: false, editable: false, rect: { x: 0, y: 125, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "send-outside" },
  ];
  const forms = [{ index: 0, name: "compose", action: "/send", method: "post", controls: [0, 1, 2, 3] }];
  if (!ambiguous) return { ...observation(), elements, forms };
  const second = elements.slice(0, 4).map((element, offset) => ({ ...element, index: element.index + 6, id: element.id === undefined ? undefined : `${element.id}-second`, fieldName: element.fieldName, fingerprint: `${element.fingerprint}-second` }));
  return { ...observation(), elements: [...elements, ...second], forms: [...forms, { index: 1, name: "compose-second", action: "/send", method: "post", controls: second.map((element) => element.index) }] };
}

test("a form-outside send command binds to one complete compose context", async () => {
  const current = composeObservation();
  const execution = { observe: async () => ({ status: "executed" as const, observation: current }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "click", effect: "commit", target: { reference: "control:5" }, arguments: {} }, task);
  assert.equal(evidence.kind, "email");
  assert.equal(evidence.target.kind, "mail-compose");
  assert.equal(evidence.target.proof, "account-record");
  assert.equal(evidence.completeness.missing.length, 0);
  assert.deepEqual(evidence.fields.map((field) => field.key), ["account", "from", "recipients", "cc", "bcc", "replyTo", "followupTo", "subject", "body", "attachments"]);
});

test("a form-outside send command is unproven when two compose forms are present", async () => {
  const current = composeObservation(true);
  const execution = { observe: async () => ({ status: "executed" as const, observation: current }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "click", effect: "commit", target: { reference: "control:5" }, arguments: {} }, task);
  assert.equal(evidence.target.proof, "unknown");
  assert.equal(evidence.fields.length, 0);
  assert.equal(evidence.facts.observed, "commit");
});
