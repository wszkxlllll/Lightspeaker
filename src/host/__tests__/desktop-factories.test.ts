import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createConfiguredDesktopFactories } from "../desktop-factories.js";
import { HostBackendManager } from "../backend-manager.js";
import type { HostConfig } from "../config.js";

function config(overrides: Partial<HostConfig> = {}): HostConfig {
  const sourceFile = path.resolve("src/host/desktop-factories.ts");
  assert.equal(existsSync(sourceFile), true);
  return {
    backend: "edge",
    host: "127.0.0.1",
    port: 4780,
    model: "gpt-6.1-terra",
    dataDir: "data",
    browserMode: "visible",
    maxTurns: 4,
    openBrowser: false,
    checkOnly: false,
    approvedOrigins: [],
    phoneOrigin: "http://127.0.0.1:4780",
    allowCommit: false,
    cuaDriverPath: sourceFile,
    cuaSdkEntryPath: sourceFile,
    ...overrides,
  };
}

test("Edge stays browser-only until the desktop session is explicitly enabled", () => {
  assert.deepEqual(createConfiguredDesktopFactories(config({ cuaDesktopMode: false })), []);
  const factories = createConfiguredDesktopFactories(config({ cuaDesktopMode: true }));
  assert.deepEqual(factories.map((factory) => factory.id), ["cua"]);
});

test("legacy CUA backend defaults to desktop mode and does not require a window target", () => {
  const factories = createConfiguredDesktopFactories(config({ backend: "cua", cuaDesktopMode: true }));
  assert.deepEqual(factories.map((factory) => factory.id), ["cua"]);
});

test("CUA and E2B register independently for one auto-start Host", async () => {
  const fixtureDir = await mkdtemp(path.join(tmpdir(), "lightspeaker-desktop-factories-"));
  const driverPath = path.join(fixtureDir, "cua-driver.exe");
  const sdkPath = path.join(fixtureDir, "cua-sdk.mjs");
  try {
    await writeFile(driverPath, "fixture", "utf8");
    await writeFile(sdkPath, "export {};\n", "utf8");
    const factories = createConfiguredDesktopFactories(config({
      backend: "edge",
      autoStartBackend: true,
      cuaDesktopMode: true,
      cuaDriverPath: driverPath,
      cuaSdkEntryPath: sdkPath,
      e2bApiKey: "fixture-e2b-key",
      e2bTemplate: "fixture-desktop",
    }));
    assert.deepEqual(factories.map((factory) => factory.id), ["cua", "e2b"]);
    assert.equal(factories.find((factory) => factory.id === "e2b")?.descriptor.kind, "cloud");
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

test("auto-start Host publishes both configured desktop choices to its route capability", async () => {
  const fixtureDir = await mkdtemp(path.join(tmpdir(), "lightspeaker-desktop-route-"));
  const driverPath = path.join(fixtureDir, "cua-driver.exe");
  const sdkPath = path.join(fixtureDir, "cua-sdk.mjs");
  try {
    await writeFile(driverPath, "fixture", "utf8");
    await writeFile(sdkPath, "export {};\n", "utf8");
    const hostConfig = config({
      backend: "edge",
      autoStartBackend: true,
      cuaDesktopMode: true,
      cuaDriverPath: driverPath,
      cuaSdkEntryPath: sdkPath,
      e2bApiKey: "fixture-e2b-key",
      e2bTemplate: "fixture-desktop",
    });
    const factories = createConfiguredDesktopFactories(hostConfig);
    const manager = new HostBackendManager({ list: () => [{ id: "edge" }, ...factories] } as any, { config: hostConfig, task: {} as any }, "edge", undefined, { lazy: true });
    try {
      assert.deepEqual(manager.availableStartBackends(), ["auto", "edge", "cua", "e2b"]);
    } finally {
      await manager.close();
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

test("missing CUA configuration omits CUA while separately configured E2B remains explicit", async () => {
  const factories = createConfiguredDesktopFactories(config({
    backend: "cua",
    cuaDesktopMode: true,
    cuaDriverPath: undefined,
    cuaSdkEntryPath: undefined,
    e2bApiKey: "fixture-e2b-key",
  }));
  assert.deepEqual(factories.map((factory) => factory.id), ["e2b"]);
});

test("configured E2B exposes coordinate click only after the explicit Host grant", async () => {
  const task = { async view() { return undefined; } } as any;
  const deniedFactory = createConfiguredDesktopFactories(config({ backend: "e2b", e2bApiKey: "fixture" }))[0]!;
  const denied = await deniedFactory.create({ config: config({ backend: "e2b", e2bApiKey: "fixture" }), task });
  assert.equal(denied.capabilities.actions.some((action) => action.name === "click"), false);
  await denied.close();

  const enabledConfig = config({ backend: "e2b", e2bApiKey: "fixture", e2bAllowCoordinateInput: true });
  const enabledFactory = createConfiguredDesktopFactories(enabledConfig)[0]!;
  const enabled = await enabledFactory.create({ config: enabledConfig, task });
  assert.equal(enabled.capabilities.actions.some((action) => action.name === "click"), true);
  await enabled.close();
});
