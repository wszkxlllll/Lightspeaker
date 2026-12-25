import assert from "node:assert/strict";
import test from "node:test";
import { CuaDesktopDriver } from "./driver.js";
import type { CuaSdkDriver, CuaSdkModule, CuaSdkToolResult } from "./types.js";
import type { ActStepProposal } from "../../provider/contracts.js";
import type { DesktopTaskIdentity } from "../contracts.js";

const PNG_100X80 = "iVBORw0KGgoAAAANSUhEUgAAAGQAAABQCAIAAABga0e4AAAAvUlEQVR4nO3QQQ0AIAzAwPk3DRbWFyG5U9B0DmvzOuAnZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFF5Z6Z7T8fzcqAAAAAElFTkSuQmCC";
const task: DesktopTaskIdentity = { taskId: "type-settle-task", revision: 1, controlGeneration: 1 };

test("full-desktop coordinate type settles focus and the post-type frame", async () => {
  const fake = new TimingDriver();
  const driver = createDriver(fake);
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const step = typeStep();
  const inspection = await driver.inspect({ task, step, observation }, signal);
  assert.equal(inspection.live, true);
  const startedAt = performance.now();
  const result = await driver.execute({ task, step, observation, inspection }, signal);
  const finishedAt = performance.now();
  assert.equal(result.status, "performed");
  const click = fake.calls.find((call) => call.name === "click");
  const type = fake.calls.find((call) => call.name === "type_text");
  assert.ok(click);
  assert.ok(type);
  assert.ok(type.at - click.at >= 90, `focus settle was ${type.at - click.at}ms`);
  assert.ok(finishedAt - startedAt >= 3080, `post-type settle was ${finishedAt - startedAt}ms total`);
  assert.equal(fake.calls.filter((call) => call.name === "type_text").length, 1);
  await driver.close();
});

test("cancellation during the post-type settle keeps the native receipt", async () => {
  const fake = new TimingDriver();
  const driver = createDriver(fake);
  const controller = new AbortController();
  const observation = await driver.observe({ task, scope: "workspace" }, controller.signal);
  const step = typeStep();
  const inspection = await driver.inspect({ task, step, observation }, controller.signal);
  fake.onType = () => controller.abort(new Error("cancel after native type"));
  const result = await driver.execute({ task, step, observation, inspection }, controller.signal);
  assert.equal(result.status, "performed");
  assert.equal(fake.calls.filter((call) => call.name === "type_text").length, 1);
  await driver.close();
});

function createDriver(fake: TimingDriver): CuaDesktopDriver {
  const sdk: CuaSdkModule = {
    CuaDriver: { connect: () => fake },
    StartSessionInput: { new: (value) => value },
    EndSessionInput: { new: (value) => value },
  };
  return new CuaDesktopDriver({
    driverExecutablePath: "C:\\owned\\cua-driver.exe",
    sdkEntryPath: "C:\\owned\\sdk.js",
    desktopMode: true,
    sessionLabel: "type-settle",
    allowCoordinateInput: true,
    sdkLoader: async () => sdk,
    driverFactory: () => fake,
  });
}

function typeStep(): ActStepProposal {
  return { id: "type-draft", action: "type", arguments: { text: "settled text", focus: "point" }, effect: "draft", target: { coordinates: [20, 30] } } as unknown as ActStepProposal;
}

class TimingDriver implements CuaSdkDriver {
  public readonly calls: { readonly name: string; readonly at: number; readonly input: Record<string, unknown> }[] = [];
  public onType?: () => void;
  public async metadata(): Promise<Record<string, unknown>> { return { driverVersion: "0.76.2" }; }
  public async startSession(): Promise<void> {}
  public async endSession(): Promise<void> {}
  public async shutdown(): Promise<void> {}
  public uniffiDestroy(): void {}

  public async callTool(name: string, argumentsJson: string): Promise<CuaSdkToolResult> {
    const input = JSON.parse(argumentsJson) as Record<string, unknown>;
    this.calls.push({ name, at: performance.now(), input });
    if (name === "get_desktop_state") return { isError: false, degraded: false, structuredJson: JSON.stringify({ complete: true, display_id: "primary", desktop_revision: 1 }), images: [{ mimeType: "image/png", dataBase64: PNG_100X80 }] };
    if (name === "type_text") this.onType?.();
    return { isError: false, degraded: false, structuredJson: JSON.stringify({ action: { completed: true } }) };
  }
}
