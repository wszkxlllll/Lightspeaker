import test from "node:test";
import assert from "node:assert/strict";
import { NativeUiaBackendImpl } from "../uia-backend.js";
import { NATIVE_UIA_POWERSHELL_BOOTSTRAP, NATIVE_UIA_POWERSHELL_SCRIPT } from "../power-shell-uia-worker.js";
import { nativeElementFingerprint, type NativeUiaWorker, type NativeUiaWorkerRequest, type NativeUiaWorkerResponse, type NativeWindowTarget } from "../contracts.js";

const target: NativeWindowTarget = { applicationId: "fixture-app", pid: 41, hwnd: "1001", displayName: "Synthetic UIA" };

class FakeWorker implements NativeUiaWorker {
  readonly requests: NativeUiaWorkerRequest[] = [];
  public async request(request: NativeUiaWorkerRequest): Promise<NativeUiaWorkerResponse> {
    this.requests.push(request);
    const base = observation(request);
    if (request.operation === "observe") return { ok: true, result: base };
    if (request.operation === "scroll") return { ok: true, result: { operation: "scroll", target: { pid: target.pid, hwnd: target.hwnd }, runtimeId: request.runtimeId, before: base, after: { ...base, scroll: { verticalPercent: 50 } }, delivered: true } };
    return { ok: true, result: { operation: "selectText", target: { pid: target.pid, hwnd: target.hwnd }, runtimeId: request.runtimeId, selectedText: "chosen text", before: base, after: base, delivered: true } };
  }
}

test("native UIA capabilities expose only bounded read actions", () => {
  const backend = new NativeUiaBackendImpl({ target, worker: new FakeWorker(), authorize: () => ({ allowed: true }) });
  const capabilities = backend.capabilities();
  assert.equal(capabilities.backendId, "lightspeaker-native-uia");
  assert.deepEqual(capabilities.actions.map(action => action.name), ["scroll", "selectText"]);
  assert.ok(capabilities.actions.every(action => action.effects.length === 1 && action.effects[0] === "read"));
});

test("the backend refuses to start without a live authorization checker", () => {
  assert.throws(() => new NativeUiaBackendImpl({ target, worker: new FakeWorker() }), /requires a live authorization/u);
});

test("the fixed worker has no arbitrary command or desktop enumeration surface", () => {
  assert.match(NATIVE_UIA_POWERSHELL_SCRIPT, /UIAutomationClient/u);
  assert.match(NATIVE_UIA_POWERSHELL_BOOTSTRAP, /OpenStandardInput/u);
  assert.ok(Buffer.byteLength(NATIVE_UIA_POWERSHELL_BOOTSTRAP, "utf16le") < 16_384);
  assert.doesNotMatch(NATIVE_UIA_POWERSHELL_SCRIPT, /Invoke-Expression|Start-Process|Get-Process|EnumWindows|SetForegroundWindow|SendInput/iu);
  assert.doesNotMatch(NATIVE_UIA_POWERSHELL_SCRIPT, /FindAll\s*\(/u);
  assert.doesNotMatch(NATIVE_UIA_POWERSHELL_BOOTSTRAP, /ExecutionPolicy|Invoke-Expression|Start-Process/iu);
  assert.doesNotMatch(NATIVE_UIA_POWERSHELL_SCRIPT, /`/u);
});

test("observe forwards query pagination, redacts sensitive values, and binds a grant version", async () => {
  const worker = new FakeWorker();
  const grants: string[] = [];
  const backend = new NativeUiaBackendImpl({
    target,
    worker,
    authorize: context => { grants.push(`${context.operation}:${context.target.hwnd}`); return { allowed: true, version: "grant-7" }; },
  });
  const result = await backend.observe({ scope: "window", query: "beta", offset: 1, limit: 2 });
  assert.deepEqual(worker.requests[0], { operation: "observe", target, scope: "window", query: "beta", offset: 1, limit: 2 });
  assert.equal(result.authorizationVersion, "grant-7");
  assert.equal(result.elements[0]?.value, undefined);
  assert.equal(result.elements[0]?.sensitive, true);
  assert.deepEqual(grants, ["observe:1001"]);
});

test("scroll and selectText recheck the exact target and return read-only receipts", async () => {
  const worker = new FakeWorker();
  const backend = new NativeUiaBackendImpl({ target, worker, authorize: () => ({ allowed: true }) });
  const observation = await backend.observe();
  const text = observation.elements.find(element => element.actions.includes("selectText"));
  assert.ok(text);
  const scrolled = await backend.scroll({ observationId: observation.observationId, runtimeId: text.runtimeId, deltaY: 200 });
  assert.equal(scrolled.status, "performed");
  assert.equal(scrolled.operation, "scroll");
  const selected = await backend.selectText({ observationId: observation.observationId, runtimeId: text.runtimeId, text: "chosen text" });
  assert.equal(selected.status, "performed");
  assert.equal(selected.selectedText, "chosen text");
  assert.equal(worker.requests.at(-1)?.operation, "selectText");
});

test("invalid pagination, stale observations, and revoked grants stop before worker dispatch", async () => {
  const worker = new FakeWorker();
  const backend = new NativeUiaBackendImpl({ target, worker, authorize: () => ({ allowed: false, reason: "grant revoked" }) });
  await assert.rejects(() => backend.observe({ offset: 5_000 }), /offset/u);
  await assert.rejects(() => backend.observe(), /grant revoked/u);
  assert.equal(worker.requests.length, 0);
});

test("a worker response for a different PID or HWND is rejected", async () => {
  const worker: NativeUiaWorker = { request: async request => ({ ok: true, result: { ...observation(request), target: { pid: 99, hwnd: "1001" } } }) };
  const backend = new NativeUiaBackendImpl({ target, worker, authorize: () => ({ allowed: true }) });
  await assert.rejects(() => backend.observe(), /different window identity|another window/u);
});

test("a changed element fingerprint blocks dispatch even when RuntimeId stays the same", async () => {
  let observes = 0;
  const requests: NativeUiaWorkerRequest[] = [];
  const worker: NativeUiaWorker = {
    request: async request => {
      requests.push(request);
      if (request.operation !== "observe") return { ok: true, result: { operation: "scroll", target: { pid: target.pid, hwnd: target.hwnd }, delivered: true } };
      observes += 1;
      const raw = observation(request);
      if (observes > 1) raw.elements[1].value = "changed after observation";
      return { ok: true, result: raw };
    },
  };
  const backend = new NativeUiaBackendImpl({ target, worker, authorize: () => ({ allowed: true }) });
  const first = await backend.observe();
  const element = first.elements[1]!;
  const result = await backend.scroll({ observationId: first.observationId, runtimeId: element.runtimeId, fingerprint: nativeElementFingerprint(element), deltaY: 200 });
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /fingerprint|changed/u);
  assert.deepEqual(requests.map(request => request.operation), ["observe", "observe"]);
});

test("a field that becomes sensitive cannot leak selectedText or enter a receipt", async () => {
  const worker: NativeUiaWorker = {
    request: async request => {
      const raw = observation(request);
      if (request.operation === "observe") return { ok: true, result: raw };
      if (request.operation === "selectText") {
        const sensitiveAfter = { ...raw, elements: [{ ...raw.elements[1]!, name: "Password", sensitive: true, value: undefined, selectedText: undefined, actions: ["read" as const] }] };
        return { ok: true, result: { operation: "selectText", target: { pid: target.pid, hwnd: target.hwnd }, runtimeId: request.runtimeId, selectedText: "secret should not escape", after: sensitiveAfter, delivered: true } };
      }
      return { ok: true, result: { operation: "scroll", target: { pid: target.pid, hwnd: target.hwnd }, delivered: true } };
    },
  };
  const backend = new NativeUiaBackendImpl({ target, worker, authorize: () => ({ allowed: true }) });
  const first = await backend.observe();
  const element = first.elements[1]!;
  const result = await backend.selectText({ observationId: first.observationId, runtimeId: element.runtimeId, fingerprint: nativeElementFingerprint(element), text: "chosen text" });
  assert.equal(result.status, "performed");
  assert.equal(result.selectedText, undefined);
  assert.equal(result.after?.elements[0]?.sensitive, true);
});

function observation(request: NativeUiaWorkerRequest) {
  return {
    operation: "observe" as const,
    target: { pid: target.pid, hwnd: target.hwnd },
    title: "Synthetic UIA",
    text: "Beta content",
    textLength: 12,
    textComplete: true,
    elements: [
      { runtimeId: "r-password", role: "Edit", name: "Password", value: "do-not-leak", enabled: true, offscreen: false, focused: false, sensitive: true, actions: ["read" as const] },
      { runtimeId: "r-text", role: "Document", name: "Beta document", value: "chosen text", enabled: true, offscreen: false, focused: true, actions: ["read" as const, "scroll" as const, "selectText" as const] },
    ],
    complete: true,
    scope: request.operation === "observe" ? request.scope : "window" as const,
    ...(request.operation === "observe" && request.query === undefined ? {} : { query: request.operation === "observe" ? request.query : undefined }),
    offset: request.operation === "observe" ? request.offset : 0,
    limit: request.operation === "observe" ? request.limit : 96,
    totalCandidateCount: 2,
    matchingCandidateCount: 2,
    hasMore: false,
    focusedRuntimeId: "r-text",
  };
}
