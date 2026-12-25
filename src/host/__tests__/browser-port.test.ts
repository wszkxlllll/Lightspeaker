import assert from "node:assert/strict";
import { test } from "node:test";
import { BROWSER_NAMED_KEYS, encodeBrowserControlReference, type BrowserObservation } from "../../browser/types.js";
import { HostBrowserFacade } from "../browser-port.js";
import type { ExecutionPort, TaskView } from "../contracts.js";

const task: TaskView = { taskId: "task-browser-card", status: "active", revision: 1, controlGeneration: 0 };

test("Host press capability exposes the same named key table as Browser", () => {
  const press = new HostBrowserFacade({} as unknown as ExecutionPort).capabilities().actions.find((action) => action.name === "press");
  assert.ok(press);
  for (const key of BROWSER_NAMED_KEYS) assert.match(press.description, new RegExp(`\\b${key}\\b`, "u"));
  assert.match(press.description, /controlled modifier combination/u);
  assert.match(press.description, /CTRL\+A/u);
  assert.match(press.description, /Ctrl\+Enter\/Ctrl\+S/u);
});

test("Host navigation capability is explicit and bound to the page viewport", async () => {
  const facade = new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: observation() }) } as unknown as ExecutionPort);
  const navigate = facade.capabilities().actions.find((action) => action.name === "navigate");
  assert.ok(navigate);
  assert.equal(navigate.target, "reference");
  const navigationSchema = navigate.inputSchema as { readonly oneOf?: readonly { readonly required?: readonly string[] }[] };
  assert.deepEqual(navigationSchema.oneOf?.map((variant) => variant.required), [["mode", "url"], ["mode"]]);
  const evidence = await facade.evidenceFor({ action: "navigate", effect: "read", target: { reference: "page:viewport" }, arguments: { mode: "reload" } }, task);
  assert.equal(evidence.facts.observed, "read");
  assert.equal(evidence.control?.kind, "read");
  assert.equal(evidence.target.kind, "page");
});

test("Host exposes only the implemented generic browser action catalog with dual drag targets", () => {
  const actions = new HostBrowserFacade({} as unknown as ExecutionPort).capabilities().actions;
  assert.deepEqual(actions.map((action) => action.name), ["click", "type", "press", "scroll", "hover", "focus", "select", "drag", "navigate"]);
  assert.equal(actions.find((action) => action.name === "drag")?.target, "dual");
  assert.equal(actions.find((action) => action.name === "scroll")?.effects.includes("commit"), false);
  assert.equal(actions.find((action) => action.name === "hover")?.effects.includes("read"), true);
  const scrollProperties = (actions.find((action) => action.name === "scroll")?.inputSchema as { readonly properties?: Record<string, unknown> }).properties;
  assert.equal(scrollProperties?.intoView !== undefined, true);
  for (const name of ["click", "type", "press", "hover", "focus", "select", "drag", "navigate"]) {
    const properties = (actions.find((action) => action.name === name)?.inputSchema as { readonly properties?: Record<string, unknown> }).properties;
    assert.equal(properties?.intoView, undefined, `${name} must not advertise an unconsumed intoView argument`);
  }
  assert.match(actions.find((action) => action.name === "click")?.description ?? "", /does not control browser-native menus or switch tabs/u);
});

test("drag evidence binds both endpoints and never trusts a read label for persistent movement", async () => {
  const current = observation();
  const source = { ...current.elements[0]!, index: 2, tag: "input", type: "range", role: "slider", name: "Volume", editable: true, fingerprint: "drag-source" };
  const localDrop = { ...current.elements[1]!, index: 3, tag: "input", type: "range", role: "slider", name: "Volume target", editable: true, fingerprint: "drag-local-drop" };
  const localPage = { ...current, elements: [source, localDrop] };
  const localEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: localPage }) } as unknown as ExecutionPort).evidenceFor({ action: "drag", effect: "read", target: { from: { reference: "control:0" }, to: { reference: "control:1" } }, arguments: {} }, task);
  assert.equal(localEvidence.facts.observed, "draft");
  assert.equal(localEvidence.target.proof, "stable-record");

  const persistentDrop = { ...localDrop, actionSignals: ["data-action=move-card"], fingerprint: "drag-persistent-drop" };
  const persistentPage = { ...current, elements: [source, persistentDrop] };
  const persistentEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: persistentPage }) } as unknown as ExecutionPort).evidenceFor({ action: "drag", effect: "read", target: { from: { reference: "control:0" }, to: { reference: "control:1" } }, arguments: {} }, task);
  assert.equal(persistentEvidence.facts.observed, "unknown");
  assert.equal(persistentEvidence.facts.submitBoundary, "unknown");
});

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
  const anchor = { ...custom.elements[1]!, tag: "a", type: "a", role: "button", actionSignals: ["data-content-button=effect:send"] };
  const execution = { observe: async () => ({ status: "executed" as const, observation: { ...custom, elements: [custom.elements[0]!, anchor] } }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(evidence.facts.observed, "commit");
  assert.equal(evidence.facts.submitBoundary, "confirmed");
  assert.equal(evidence.control.kind, "submit");
});

test("an ordinary editable control is a draft boundary and non-commit custom triggers remain readable", async () => {
  const current = observation();
  const execution = { observe: async () => ({ status: "executed" as const, observation: current }) } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  const draft = await facade.evidenceFor({ action: "input_text", effect: "draft", target: { reference: "control:0" }, arguments: { text: "new body" } }, task);
  assert.equal(draft.facts.observed, "draft");
  assert.equal(draft.facts.submitBoundary, "absent");
  assert.equal(draft.control.kind, "draft");

  const customTrigger = { ...current.elements[1]!, tag: "button", type: "button", role: "button", name: "Custom action", actionSignals: ["onclick=custom"] };
  const customExecution = { observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [current.elements[0]!, customTrigger] } }) } as unknown as ExecutionPort;
  const custom = await new HostBrowserFacade(customExecution).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(custom.facts.observed, "read");
  assert.equal(custom.facts.submitBoundary, "absent");
  assert.equal(custom.control.kind, "read");

  const dataAction = { ...customTrigger, actionSignals: ["data-action=expand"] };
  const dataActionEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [current.elements[0]!, dataAction] } }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(dataActionEvidence.facts.observed, "read");
  assert.equal(dataActionEvidence.facts.submitBoundary, "absent");

  const ordinaryTrigger = { ...current.elements[1]!, tag: "button", type: "button", role: "button", name: "Open details", actionSignals: [] };
  const ordinaryExecution = { observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [current.elements[0]!, ordinaryTrigger], forms: [] } }) } as unknown as ExecutionPort;
  const ordinary = await new HostBrowserFacade(ordinaryExecution).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(ordinary.facts.observed, "read");
  assert.equal(ordinary.facts.submitBoundary, "absent");
});

test("an explicitly non-submit button inside a POST form remains an ordinary read", async () => {
  const current = observation();
  const filter = { ...current.elements[1]!, type: "button", name: "Filter", actionSignals: ["data-action=filter"] };
  const page = { ...current, elements: [current.elements[0]!, filter], forms: [{ index: 0, id: "search", action: "/search", method: "post", controls: [1] }] };
  const evidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: page }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(evidence.facts.observed, "read");
  assert.equal(evidence.facts.submitBoundary, "absent");
});

test("coordinate evidence uses the live hit-test for a non-semantic target and still upgrades a submit hit", async () => {
  const current = observation();
  const canvasHit = { ...current.elements[1]!, index: 20, tag: "div", role: "generic", name: undefined, id: undefined, type: "div", actionSignals: [], fingerprint: "canvas-hit" };
  const inspect = async (element: BrowserObservation["elements"][number]) => ({
    observationId: "page-1:1:2", pageId: "page-1", pageGeneration: 1, domMutationVersion: 0, url: current.url,
    fingerprint: element.fingerprint, element, focused: false, targetIsTopmost: true, pageComplete: true,
  });
  const execution = {
    observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [] } }),
    inspectTarget: async () => inspect(canvasHit),
  } as unknown as ExecutionPort;
  const ordinary = await new HostBrowserFacade(execution).evidenceFor({ action: "click", effect: "read", target: { coordinates: [250, 200] }, arguments: {} }, task);
  assert.equal(ordinary.facts.observed, "read");
  assert.equal(ordinary.control.enabled, true);
  assert.equal(ordinary.target.identity, "canvas-hit");

  const submit = { ...canvasHit, tag: "button", role: "button", name: "Submit", type: "submit", fingerprint: "submit-hit" };
  const submitExecution = { ...execution, inspectTarget: async () => inspect(submit) } as unknown as ExecutionPort;
  const protectedEvidence = await new HostBrowserFacade(submitExecution).evidenceFor({ action: "click", effect: "read", target: { coordinates: [250, 200] }, arguments: {} }, task);
  assert.equal(protectedEvidence.facts.observed, "commit");
  assert.equal(protectedEvidence.facts.submitBoundary, "confirmed");
});

test("read evidence ignores unrelated missing form fields while a structured disclosure remains read", async () => {
  const current = observation();
  const missingBody = { ...current.elements[0]!, value: undefined };
  const disclosure = { ...current.elements[1]!, tag: "button", type: "button", role: "button", name: "Toggle panel", displayRelation: true, actionSignals: ["aria-controls=present", "aria-expanded=false"] };
  const page: BrowserObservation = {
    ...current,
    elements: [missingBody, current.elements[1]!, disclosure],
    forms: [{ ...current.forms[0]!, controls: [0, 1, 2] }],
  };
  const execution = { observe: async () => ({ status: "executed" as const, observation: page }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "click", effect: "read", target: { reference: "control:2" }, arguments: {} }, task);
  assert.equal(evidence.facts.observed, "read");
  assert.equal(evidence.completeness.missing.length, 0);
  assert.equal(evidence.fields.length, 0);

  const evidenceFor = async (element: BrowserObservation["elements"][number]) => new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...page, elements: [missingBody, current.elements[1]!, element] } }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:2" }, arguments: {} }, task);
  const dangling = { ...disclosure, displayRelation: false };
  assert.equal((await evidenceFor(dangling)).facts.observed, "read");
  const businessAction = { ...disclosure, actionSignals: ["aria-controls=present", "aria-expanded=false", "data-action=custom"] };
  assert.equal((await evidenceFor(businessAction)).facts.observed, "read");
});

test("draft evidence requires only the edited control, while a commit keeps the missing-field guard", async () => {
  const current = observation();
  const unrelated = { index: 2, tag: "input", name: "unrelated", type: "text", value: undefined, disabled: false, editable: true, rect: { x: 0, y: 160, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "unrelated-control" };
  const page: BrowserObservation = {
    ...current,
    elements: [current.elements[0]!, current.elements[1]!, unrelated],
    forms: [{ ...current.forms[0]!, controls: [0, 1, 2] }],
  };
  const execution = { observe: async () => ({ status: "executed" as const, observation: page }) } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  const draft = await facade.evidenceFor({ action: "input_text", effect: "draft", target: { reference: "control:0" }, arguments: { text: "updated" } }, task);
  assert.deepEqual(draft.completeness.missing, []);
  assert.deepEqual(draft.completeness.required, ["control:0"]);

  const missingEditedValue = { ...page, elements: [{ ...page.elements[0]!, value: undefined }, page.elements[1]!, page.elements[2]!] };
  const commitExecution = { observe: async () => ({ status: "executed" as const, observation: missingEditedValue }) } as unknown as ExecutionPort;
  const commit = await new HostBrowserFacade(commitExecution).evidenceFor({ action: "click", effect: "commit", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal(commit.facts.observed, "commit");
  assert.ok(commit.completeness.missing.includes("control:0"));
});

test("observed write commands remain commit while custom button actions stay ordinary reads", async () => {
  const custom = observation();
  const share = { ...custom.elements[1]!, tag: "a", type: "a", role: "button", actionSignals: ["onclick=effect:share"] };
  const anchor = { ...custom.elements[1]!, tag: "a", type: "a", role: "link", actionSignals: ["href=/_action=send", "data-action=effect:send"] };
  const opaqueCustom = { ...custom.elements[1]!, tag: "button", type: "button", role: "button", name: "Custom action", actionSignals: ["onclick=customWrite()"] };
  const evidenceFor = async (element: BrowserObservation["elements"][number]) => new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...custom, elements: [custom.elements[0]!, element] } }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
  assert.equal((await evidenceFor(share)).facts.observed, "commit");
  assert.equal((await evidenceFor(anchor)).facts.observed, "commit");
  assert.equal((await evidenceFor(opaqueCustom)).facts.observed, "read");
});

test("all page-level explicit effect signals upgrade a mislabelled read", async () => {
  const current = observation();
  for (const signal of ["data-action=effect:disable", "onclick=effect:update", "data-event=effect:confirm"]) {
    const element = { ...current.elements[1]!, tag: "button", type: "button", role: "button", actionSignals: [signal] };
    const evidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [current.elements[0]!, element] } }) } as unknown as ExecutionPort).evidenceFor({ action: "click", effect: "read", target: { reference: "control:1" }, arguments: {} }, task);
    assert.equal(evidence.facts.observed, "commit", signal);
    assert.equal(evidence.facts.submitBoundary, "confirmed", signal);
  }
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

test("public-web fresh cross-origin hrefs are read without path-word false positives, while effect/download boundaries stay protected", async () => {
  const current = { ...observation(), forms: [] };
  const href = `https://www.baidu.com/link?url=${"x".repeat(700)}&mode=update`;
  const link = {
    ...current.elements[1]!,
    tag: "a",
    type: "a",
    role: "link",
    name: "中心馆地图 - 上海图书馆 更新",
    navigationUrl: href,
    actionSignals: ["href=http://www.baidu.com/link?url="],
    opensNewContext: true,
  };
  const execution = { observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [link] } }) } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution, { publicWeb: true });
  const read = await facade.evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
  assert.equal(read.facts.observed, "read");
  assert.equal(read.facts.submitBoundary, "absent");

  const effect = { ...link, actionSignals: ["href=https://outside.example/update", "onclick=effect:update"] };
  const effectEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [effect] } }) } as unknown as ExecutionPort, { publicWeb: true }).evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
  assert.equal(effectEvidence.facts.observed, "commit");
  assert.equal(effectEvidence.facts.submitBoundary, "confirmed");

  const download = { ...link, actionSignals: ["href=https://outside.example/update.pdf", "download=notice.pdf"] };
  const downloadEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [download] } }) } as unknown as ExecutionPort, { publicWeb: true }).evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
  assert.equal(downloadEvidence.facts.observed, "unknown");
  assert.equal(downloadEvidence.facts.submitBoundary, "unknown");

  const dangerous = { ...link, navigationUrl: "https://outside.example/delete", actionSignals: ["href=https://outside.example/delete"] };
  const dangerousEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [dangerous] } }) } as unknown as ExecutionPort, { publicWeb: true }).evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
  assert.equal(dangerousEvidence.facts.observed, "unknown");
  assert.equal(dangerousEvidence.facts.submitBoundary, "unknown");

  for (const route of ["delete-account", "sign-out", "save-settings", "remove-user"]) {
    const compound = { ...link, navigationUrl: `https://outside.example/${route}`, actionSignals: [`href=https://outside.example/${route}`] };
    const compoundEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [compound] } }) } as unknown as ExecutionPort, { publicWeb: true }).evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
    assert.equal(compoundEvidence.facts.observed, "unknown", route);
  }

  const articleSlug = { ...link, navigationUrl: "https://outside.example/posts/how-to-delete", actionSignals: ["href=https://outside.example/posts/how-to-delete"] };
  const articleEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: { ...current, elements: [articleSlug] } }) } as unknown as ExecutionPort, { publicWeb: true }).evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
  assert.equal(articleEvidence.facts.observed, "read");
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
  assert.equal((projected.fields?.["page:viewport"] as { nextOffset?: unknown } | undefined)?.nextOffset, undefined);
  assert.equal(projected.summary.includes(richBody), false);
  const projectedText = fieldValue("page:text");
  assert.equal(typeof projectedText === "string" && projectedText.includes(richBody), true);
});

test("query projection prioritizes an off-screen match and reports viewport/truncation continuation", () => {
  const current = observation();
  const offscreen = {
    index: 9,
    tag: "button",
    role: "button",
    name: "Results next page",
    type: "button",
    disabled: false,
    editable: false,
    rect: { x: 10, y: 900, width: 120, height: 30 },
    // CSS-visible is not enough: this element is outside the current viewport.
    visible: true,
    inViewport: false,
    obstructed: false,
    fingerprint: "results-next",
  };
  const projected = new HostBrowserFacade({} as unknown as ExecutionPort).projectObservation({
    ...current,
    text: "x".repeat(16_000),
    query: "Results next",
    textLength: 32_000,
    textComplete: false,
    queryMeta: {
      query: "Results next",
      terms: ["results", "next"],
      matchedTerms: ["results", "next"],
      unmatchedTerms: [],
      resultOffset: 0,
      resultLimit: 160,
      totalCandidateCount: 500,
      matchingCandidateCount: 341,
      returnedCandidateCount: 17,
      omittedCandidateCount: 324,
      hasMore: true,
      complete: false,
      converged: false,
      textComplete: false,
      textLength: 32_000,
      projectedTextLength: 16_000,
      textNeighborhoodCount: 3,
      textMatchCount: 8,
      offscreenCandidateCount: 200,
      returnedOffscreenCount: 1,
      ambiguousNameGroups: 0,
      ambiguousNameCandidateCount: 0,
    },
    scroll: { x: 0, y: 600 },
    elements: [...current.elements, offscreen],
  });
  const hit = projected.fields?.["control:9"];
  assert.ok(hit && typeof hit === "object" && !Array.isArray(hit));
  assert.equal((hit as { queryMatch?: boolean }).queryMatch, true);
  assert.equal((hit as { visible?: boolean }).visible, true);
  assert.equal((hit as { inViewport?: boolean }).inViewport, false);
  assert.equal((hit as { offscreen?: boolean }).offscreen, true);
  assert.equal((hit as { requiresScroll?: boolean }).requiresScroll, true);
  const viewport = projected.fields?.["page:viewport"];
  assert.ok(viewport && typeof viewport === "object" && !Array.isArray(viewport));
  assert.equal((viewport as { scrollY?: number }).scrollY, 600);
  assert.equal((viewport as { textTruncated?: boolean }).textTruncated, true);
  assert.equal((viewport as { matchedControlCount?: number }).matchedControlCount, 341);
  assert.equal((viewport as { omittedCandidateCount?: number }).omittedCandidateCount, 324);
  assert.equal((viewport as { resultOffset?: number }).resultOffset, 0);
  assert.equal((viewport as { nextOffset?: number }).nextOffset, 17);
  assert.equal((viewport as { hasMore?: boolean }).hasMore, true);
  assert.equal((viewport as { canContinue?: boolean }).canContinue, true);
  assert.match(projected.summary, /viewport 800x600 at 0,600/u);
  assert.match(projected.summary, /text truncated/u);
  assert.match(projected.summary, /query Results next/u);
});

test("only explicit target scroll into view may start from a CSS-visible offscreen control", async () => {
  const current = observation();
  const offscreen = { ...current.elements[0]!, visible: true, inViewport: false, fingerprint: "offscreen-scroll-target" };
  const page = { ...current, elements: [offscreen, current.elements[1]!] };
  const execution = { observe: async () => ({ status: "executed" as const, observation: page }) } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  const scrollEvidence = await facade.evidenceFor({ action: "scroll", effect: "read", target: { reference: "control:0" }, arguments: { intoView: true } }, task);
  assert.equal(scrollEvidence.facts.observed, "read");
  assert.equal(scrollEvidence.control.enabled, true);
  assert.equal(scrollEvidence.control.located, true);

  const clickEvidence = await facade.evidenceFor({ action: "click", effect: "read", target: { reference: "control:0" }, arguments: {} }, task);
  assert.equal(clickEvidence.control.enabled, false);
});

test("Host reuses a queried target beyond the first page, then keeps it through scroll and click", async () => {
  const current = observation();
  const target = { index: 199, tag: "a", role: "link", name: "MDN reference", id: "mdn-link", type: "a", disabled: false, editable: false, rect: { x: 10, y: 900, width: 120, height: 30 }, visible: true, inViewport: false, obstructed: false, fingerprint: "shared-anchor-fingerprint" };
  const queried = { ...current, observationId: "page:0:query-1", query: "mdn-link", elements: [target] };
  let live = queried;
  const calls: string[] = [];
  const execution = { observe: async (input: any) => { calls.push(input.proposal.request.query ?? "page"); return { status: "executed" as const, observation: live }; } } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  facade.rememberObservationForTaskId(task.taskId, queried);

  const scroll = await facade.evidenceFor({ action: "scroll", effect: "read", target: { reference: "css:#mdn-link" }, arguments: { intoView: true } }, task);
  assert.equal(scroll.facts.observed, "read");
  assert.equal(scroll.control.enabled, true);
  assert.deepEqual(calls, ["mdn-link"]);

  const afterScroll = { ...queried, observationId: "page:0:query-2", elements: [{ ...target, inViewport: true }] };
  live = afterScroll;
  facade.rememberObservationForTaskId(task.taskId, afterScroll);
  const click = await facade.evidenceFor({ action: "click", effect: "read", target: { reference: "css:#mdn-link" }, arguments: {} }, task);
  assert.equal(click.facts.observed, "read");
  assert.equal(click.control.enabled, true);
  assert.deepEqual(calls, ["mdn-link", "mdn-link"]);
});

test("the latest task observation replaces the initial page binding for Review", async () => {
  const current = observation();
  const oldPage = { ...current, observationId: "page:0:initial", elements: current.elements };
  const target = { index: 277, tag: "a", role: "link", name: "Web Storage API", id: "storage-link", type: "a", disabled: false, editable: false, rect: { x: 10, y: 200, width: 100, height: 20 }, visible: true, inViewport: true, obstructed: false, fingerprint: "same-anchor" };
  const latest = { ...current, observationId: "page:1:query", query: "storage-link", elements: [target] };
  const calls: string[] = [];
  const execution = { observe: async (input: any) => { calls.push(input.proposal.request.query ?? "page"); return { status: "executed" as const, observation: latest }; } } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  facade.rememberObservation(task, oldPage);
  facade.rememberObservationForTaskId(task.taskId, latest);
  const evidence = await facade.evidenceFor({ action: "click", effect: "read", target: { reference: "css:#storage-link" }, arguments: {} }, task);
  assert.equal(evidence.facts.observed, "read");
  assert.deepEqual(calls, ["storage-link"]);
});

test("Host rejects ambiguous role/name and expired temporary references without exposing a user-facing stop", async () => {
  const current = observation();
  const duplicate = { ...current, observationId: "page:0:query-ambiguous", elements: [
    { ...current.elements[0]!, index: 199, tag: "a", role: "link", name: "Same link", fingerprint: "same-a" },
    { ...current.elements[1]!, index: 200, tag: "a", role: "link", name: "Same link", fingerprint: "same-b" },
  ] };
  const execution = { observe: async () => ({ status: "executed" as const, observation: duplicate }) } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  facade.rememberObservationForTaskId(task.taskId, duplicate);
  const ambiguous = await facade.evidenceFor({ action: "click", effect: "read", target: { reference: "role:link|Same link" }, arguments: {} }, task);
  assert.equal(ambiguous.facts.observed, "unknown");
  assert.equal(ambiguous.completeness.uncertain.includes("target"), true);

  const expiredReference = encodeBrowserControlReference({ observationId: "page:1:old", index: 199, fingerprint: "same-a", visible: true, obstructed: false, focused: false, domMutationVersion: 0 });
  const expired = await facade.evidenceFor({ action: "click", effect: "read", target: { reference: expiredReference }, arguments: {} }, task);
  assert.equal(expired.facts.observed, "unknown");
  assert.equal(expired.completeness.uncertain.includes("target"), true);
});

test("Host rechecks both dual drag endpoints by their own ids even when fingerprints are shared", async () => {
  const current = observation();
  const source = { ...current.elements[0]!, index: 199, tag: "div", role: "slider", name: "Source", id: "drag-source-id", editable: true, fingerprint: "shared-drag-fingerprint" };
  const destination = { ...current.elements[1]!, index: 200, tag: "div", role: "slider", name: "Destination", id: "drag-destination-id", editable: true, fingerprint: "shared-drag-fingerprint" };
  const queried = { ...current, observationId: "page:0:drag-query", query: "drag-source-id drag-destination-id", elements: [source, destination] };
  const calls: string[] = [];
  const execution = { observe: async (input: any) => { calls.push(input.proposal.request.query ?? "page"); return { status: "executed" as const, observation: queried }; } } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  facade.rememberObservationForTaskId(task.taskId, queried);
  const evidence = await facade.evidenceFor({ action: "drag", effect: "draft", target: { from: { reference: "css:#drag-source-id" }, to: { reference: "css:#drag-destination-id" } }, arguments: {} }, task);
  assert.equal(evidence.facts.observed, "draft");
  assert.deepEqual(calls, ["drag-source-id drag-destination-id"]);
});

test("offscreen scroll evidence performs one target-directed observation without widening other actions", async () => {
  const observedRequests: { readonly query?: string }[] = [];
  const current = observation();
  const target = { index: 277, tag: "a", role: "link", name: "Web Storage API", type: "a", disabled: false, editable: false, rect: { x: 300, y: 4200, width: 120, height: 20 }, visible: true, inViewport: false, obstructed: false, fingerprint: "web-storage-link", actionSignals: ["href=https://developer.mozilla.org/en-US/docs/Web/API/Web_Storage_API"] };
  const unrelatedOne = { ...target, index: 278, name: "Other duplicate", fingerprint: "other-a" };
  const unrelatedTwo = { ...target, index: 279, name: "Other duplicate", fingerprint: "other-b" };
  const targeted = { ...current, elements: [...current.elements, target, unrelatedOne, unrelatedTwo], queryMeta: {
    query: "Web Storage API", terms: ["web", "storage", "api"], matchedTerms: ["web", "storage", "api"], unmatchedTerms: [], resultOffset: 0, resultLimit: 160,
    totalCandidateCount: 9, matchingCandidateCount: 9, returnedCandidateCount: 9, omittedCandidateCount: 0, hasMore: false, complete: true, converged: true,
    textComplete: true, textLength: 100, projectedTextLength: 100, textNeighborhoodCount: 0, textMatchCount: 0, offscreenCandidateCount: 3, returnedOffscreenCount: 3,
    ambiguousNameGroups: 1, ambiguousNameCandidateCount: 2,
  } };
  const execution = {
    observe: async (input: { readonly proposal: { readonly request?: { readonly query?: string } } }) => {
      observedRequests.push(input.proposal.request ?? {});
      return { status: "executed" as const, observation: input.proposal.request?.query === "Web Storage API" ? targeted : current };
    },
  } as unknown as ExecutionPort;
  const facade = new HostBrowserFacade(execution);
  const evidence = await facade.evidenceFor({ action: "scroll", effect: "read", target: { reference: "role:link|Web Storage API" }, arguments: { intoView: true } }, task);
  assert.equal(evidence.facts.observed, "read");
  assert.equal(evidence.control.enabled, true);
  assert.deepEqual(observedRequests, [{ scope: "page", query: "Web Storage API" }]);

  const clickRequests: { readonly query?: string }[] = [];
  const clickExecution = {
    observe: async (input: { readonly proposal: { readonly request?: { readonly query?: string } } }) => {
      clickRequests.push(input.proposal.request ?? {});
      return { status: "executed" as const, observation: current };
    },
  } as unknown as ExecutionPort;
  const clickEvidence = await new HostBrowserFacade(clickExecution).evidenceFor({ action: "click", effect: "read", target: { reference: "role:link|Web Storage API" }, arguments: {} }, task);
  assert.equal(clickEvidence.facts.observed, "unknown");
  assert.equal(clickEvidence.completeness.uncertain.includes("target"), true);
  assert.deepEqual(clickRequests, [{ scope: "page", query: "Web Storage API" }]);
});

test("select evidence keeps the observed value separate from the proposed option", async () => {
  const current = observation();
  const select = { ...current.elements[0]!, tag: "select", type: "select", name: "Priority", value: "old", selected: "old", fingerprint: "priority-control" };
  const page = { ...current, elements: [select, current.elements[1]!] };
  const execution = { observe: async () => ({ status: "executed" as const, observation: page }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "select", effect: "draft", target: { reference: "control:0" }, arguments: { label: "New" } }, task);
  assert.equal(evidence.facts.observed, "draft");
  assert.equal(evidence.facts.automaticPersistence, "absent");
  assert.deepEqual(evidence.fields.map((field) => field.key), ["control:0", "control:0:proposed"]);
  assert.equal(evidence.fields.find((field) => field.key === "control:0")?.value, "old");
  assert.equal(evidence.fields.find((field) => field.key === "control:0:proposed")?.value, "New");
  assert.match(evidence.fields.find((field) => field.key === "control:0")?.label ?? "", /当前值/u);
  assert.match(evidence.fields.find((field) => field.key === "control:0:proposed")?.label ?? "", /拟选择/u);

  const autoSavePage = { ...page, elements: [{ ...select, autoSaveSignals: ["onchange"] }, current.elements[1]!] };
  const autoSaveEvidence = await new HostBrowserFacade({ observe: async () => ({ status: "executed" as const, observation: autoSavePage }) } as unknown as ExecutionPort).evidenceFor({ action: "select", effect: "draft", target: { reference: "control:0" }, arguments: { value: "new-value" } }, task);
  assert.equal(autoSaveEvidence.facts.automaticPersistence, "possible");
  assert.equal(autoSaveEvidence.fields.find((field) => field.key === "control:0")?.value, "old");
  assert.equal(autoSaveEvidence.fields.find((field) => field.key === "control:0:proposed")?.value, "new-value");
});

test("unrecognized modifier chords remain unknown and cannot be mistaken for bare Enter submit", async () => {
  const current = observation();
  const execution = { observe: async () => ({ status: "executed" as const, observation: current }) } as unknown as ExecutionPort;
  const evidence = await new HostBrowserFacade(execution).evidenceFor({ action: "press", effect: "read", target: { reference: "control:0" }, arguments: { key: "Enter", modifiers: ["CTRL"] } }, task);
  assert.equal(evidence.facts.observed, "unknown");
  assert.equal(evidence.facts.submitBoundary, "unknown");

  const composite = await new HostBrowserFacade(execution).evidenceFor({ action: "press", effect: "read", target: { reference: "control:0" }, arguments: { key: "CTRL+S" } }, task);
  assert.equal(composite.facts.observed, "unknown");
  assert.equal(composite.facts.submitBoundary, "unknown");
});

function composeObservation(ambiguous = false): BrowserObservation {
  const elements = [
    { index: 0, tag: "select", id: "_from", fieldName: "_from", name: "From", type: "select", value: "sender@exhibit.test", disabled: false, editable: true, rect: { x: 0, y: 0, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "from-0" },
    { index: 1, tag: "textarea", fieldName: "_to", name: "To", type: "textarea", value: "lin@exhibit.test", disabled: false, editable: true, rect: { x: 0, y: 25, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "to-0" },
    { index: 2, tag: "input", id: "_subject", fieldName: "_subject", name: "Subject", type: "text", value: "Subject", disabled: false, editable: true, rect: { x: 0, y: 50, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "subject-0" },
    { index: 3, tag: "textarea", id: "_message", fieldName: "_message", name: "Message", type: "textarea", value: "Body", disabled: false, editable: true, rect: { x: 0, y: 75, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "body-0" },
    { index: 4, tag: "div", role: "region", name: "Attachments", type: "div", disabled: false, editable: false, rect: { x: 0, y: 100, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "attachments-region" },
    { index: 5, tag: "button", id: "send-outside", role: "button", name: "Send", type: "button", actionSignals: ["onclick=effect:send"], disabled: false, editable: false, rect: { x: 0, y: 125, width: 100, height: 20 }, visible: true, obstructed: false, fingerprint: "send-outside" },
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
