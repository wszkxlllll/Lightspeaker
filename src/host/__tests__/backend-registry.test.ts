import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHostConfig } from "../config.js";
import { createDefaultHostBackendRegistry, createHostBackendRegistry } from "../backend-registry.js";
import { loadHostServices } from "../wiring.js";
import { HostRuntime } from "../runtime.js";
import { createDefaultHostServices } from "../default-services.js";
import { NativeGrantResolver } from "../native-production.js";
import type { NativeUiaWorker, NativeWindowTarget } from "../../native/contracts.js";
import type { HostBackendFactory, HostBackendSession } from "../backend-contracts.js";

function fakeSession(id = "fake-backend"): HostBackendSession {
  const execution = {
    execute: async () => ({ status: "blocked" as const, reason: "test" }),
    stop: async () => ({ confirmed: true }),
    health: async () => ({}),
    close: async () => undefined,
  };
  const review = { evaluate: async () => ({ kind: "stop" as const, reason: "test" }) };
  const verifier = { verify: async () => ({ status: "unconfirmed" as const, missing: ["test"] }) };
  const capabilities = {
    backendId: id,
    version: "test",
    observe: { scopes: ["page" as const], supportsText: true, supportsStructured: true, supportsScreenshot: false },
    actions: [],
  };
  return {
    descriptor: { id, version: "test", kind: "browser", environmentId: `${id}-environment` },
    capabilities,
    agentBrowser: {
      capabilities: () => capabilities,
      observeForAgent: async () => ({ id: "observation", summary: "test", complete: true, fields: {} }),
    },
    execution,
    review,
    verifier,
    close: async () => undefined,
  };
}

function fakeFactory(id = "fake-backend"): HostBackendFactory {
  return {
    id,
    descriptor: { id, version: "test", kind: "browser" },
    create: async () => fakeSession(id),
  };
}

test("default backend registry contains only explicit production browser adapters", () => {
  const ids = createDefaultHostBackendRegistry().list().map((factory) => factory.id);
  assert.deepEqual(ids, ["edge", "remote-cdp"]);
});

test("unknown backend ids fail instead of falling back", () => {
  const registry = createHostBackendRegistry([fakeFactory()]);
  assert.throws(() => registry.resolve("other-machine"), /HOST_BACKEND_UNKNOWN:other-machine/u);
  assert.throws(() => registry.resolve(undefined), /HOST_BACKEND_REQUIRED/u);
});

test("registry rejects duplicate ownership and validates concrete session identity", async () => {
  const registry = createHostBackendRegistry([fakeFactory()]);
  assert.throws(() => registry.register(fakeFactory()), /HOST_BACKEND_DUPLICATE:fake-backend/u);
  const session = await registry.create("fake-backend", { config: {} as never, task: {} as never });
  assert.equal(session.descriptor.environmentId, "fake-backend-environment");
});

test("Host config selects remote CDP explicitly and keeps the endpoint separate", () => {
  const config = loadHostConfig([
    "--backend", "remote-cdp",
    "--browser-cdp-endpoint", "ws://127.0.0.1:9222/devtools/browser/owned",
  ], "E:\\Lightspeaker-Acceptance-20261219\\upgrade");
  assert.equal(config.backend, "remote-cdp");
  assert.equal(config.browserCdpEndpoint, "ws://127.0.0.1:9222/devtools/browser/owned");
});

test("remote CDP backend does not silently use local Edge when its endpoint is absent", async () => {
  const factory = createDefaultHostBackendRegistry().resolve("remote-cdp");
  await assert.rejects(
    factory.create({ config: { backend: "remote-cdp" } as never, task: {} as never }),
    /HOST_BACKEND_REMOTE_CDP_ENDPOINT_REQUIRED/u,
  );
});

test("production wiring binds the selected Edge backend before HostRuntime starts", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lightspeaker-backend-hub-"));
  const config = loadHostConfig(["--data-dir", dataDir], dataDir);
  const services = await loadHostServices(config);
  try {
    assert.equal(services.backend?.descriptor.id, "lightspeaker-managed-edge");
    assert.equal(services.backend?.capabilities.backendId, "lightspeaker-managed-edge");
    const runtime = new HostRuntime(services);
    assert.equal((await runtime.health()).authorizationRequired, true);
    await runtime.close();
  } catch (error) {
    await services.execution.close().catch(() => undefined);
    await services.task.close?.();
    throw error;
  }
});

test("native grant binds one exact target and revocation fails closed", () => {
  const grant = new NativeGrantResolver();
  const target: NativeWindowTarget = { applicationId: "calculator", pid: 1234, hwnd: "4567", displayName: "Calculator" };
  assert.equal(grant.snapshot().active, false);
  const version = grant.activate(target);
  assert.equal(grant.snapshot().version, version);
  assert.equal(grant.authorize({ operation: "observe", target }, {}).allowed, true);
  assert.equal(grant.authorize({ operation: "observe", target: { ...target, hwnd: "9999" } }, {}).allowed, false);
  grant.revoke();
  assert.equal(grant.authorize({ operation: "observe", target }, {}).allowed, false);
});

test("native production selection requires a grant resolver and then stays independent of browser origins", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lightspeaker-native-production-"));
  const config = loadHostConfig(["--backend", "native-uia", "--data-dir", dataDir], dataDir);
  await assert.rejects(createDefaultHostServices(config), /HOST_NATIVE_UIA_GRANT_RESOLVER_REQUIRED/u);

  const grant = new NativeGrantResolver();
  const target: NativeWindowTarget = { applicationId: "notepad", pid: 2345, hwnd: "6789" };
  grant.activate(target);
  let workerCalls = 0;
  const worker: NativeUiaWorker = {
    async request() {
      workerCalls += 1;
      return { ok: false as const, errorCode: "TEST_NO_DESKTOP" };
    },
    async close() {},
  };
  const services = await loadHostServices(config, { native: { grant, workerFactory: () => worker } });
  try {
    assert.equal(services.backend?.descriptor.id, "lightspeaker-native-uia");
    const task = { taskId: "native-production-test", status: "running", revision: 0, controlGeneration: 0 };
    const beforeRevoke = await services.execution.observe?.({
      task,
      proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: {} },
      signal: new AbortController().signal,
    });
    assert.equal(beforeRevoke?.status, "failed");
    grant.revoke();
    const afterRevoke = await services.execution.observe?.({
      task,
      proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: {} },
      signal: new AbortController().signal,
    });
    assert.equal(afterRevoke?.status, "blocked");
    assert.match(afterRevoke?.reason ?? "", /NATIVE_GRANT_INACTIVE|not authorized|authorization/u);
    assert.equal(workerCalls, 1);
  } finally {
    await services.execution.close();
    await services.task.close?.();
  }
});
