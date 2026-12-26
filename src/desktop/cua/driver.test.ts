import assert from "node:assert/strict";
import test from "node:test";
import type { ActStepProposal } from "../../provider/contracts.js";
import { validateDesktopDriverContract, type DesktopTaskIdentity } from "../contracts.js";
import { CuaDesktopDriver, screenConfirmationBinding } from "./driver.js";
import type { CuaSdkDriver, CuaSdkModule, CuaSdkToolResult } from "./types.js";
import type { CuaObservation } from "./types.js";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_100X80 = (() => {
  const bytes = Buffer.from(PNG_1X1, "base64");
  bytes.writeUInt32BE(100, 16);
  bytes.writeUInt32BE(80, 20);
  return bytes.toString("base64");
})();
const PNG_WHITE_100X80 = "iVBORw0KGgoAAAANSUhEUgAAAGQAAABQCAIAAABga0e4AAAAvUlEQVR4nO3QQQ0AIAzAwPk3DRbWFyG5U9B0DmvzOuAnZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFZgVmBWYFF5Z6Z7T8fzcqAAAAAElFTkSuQmCC";
const PNG_BLACK_100X80 = "iVBORw0KGgoAAAANSUhEUgAAAGQAAABQCAIAAABga0e4AAAALklEQVR4nO3BMQEAAADCoPVPbQo/oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAeBheEAABpaEqHQAAAABJRU5ErkJggg==";

class FakeCuaDriver implements CuaSdkDriver {
  readonly calls: { name: string; input: Record<string, unknown> }[] = [];
  failElementFocus = false;
  textValue = "before";
  desktopImage = PNG_WHITE_100X80;
  started = 0;
  ended = 0;
  shutdowns = 0;
  destroyed = 0;
  desktopRevision = 1;
  desktopElements: readonly Record<string, unknown>[] = [];
  windowElements: readonly Record<string, unknown>[] = [{ role: "Edit", label: "Probe text", value: this.textValue, enabled: true, frame: { x: 10, y: 10, width: 80, height: 20 } }];

  public async metadata(): Promise<Record<string, unknown>> { return { driverVersion: "0.76.2" }; }
  public async startSession(input: unknown): Promise<void> { this.started += 1; assert.deepEqual(input, { session: "test-cua" }); }
  public async endSession(): Promise<void> { this.ended += 1; }
  public async shutdown(): Promise<void> { this.shutdowns += 1; }
  public uniffiDestroy(): void { this.destroyed += 1; }

  public async callTool(name: string, argumentsJson: string): Promise<CuaSdkToolResult> {
    const input = JSON.parse(argumentsJson) as Record<string, unknown>;
    this.calls.push({ name, input });
    if (name === "list_windows") return result({ windows: [
      { pid: 1234, window_id: 5678, app_name: "OwnProbe.exe", title: "Own probe", is_on_screen: true, minimized: false, bounds: { x: 10, y: 20, width: 100, height: 80 } },
      { pid: 4321, window_id: 8765, app_name: "Other.exe", title: "Other", is_on_screen: true, minimized: false, bounds: { x: 0, y: 0, width: 20, height: 20 } },
    ] });
    if (name === "get_desktop_state") {
      assert.deepEqual(Object.keys(input).sort(), input.max_image_dimension === undefined ? ["session"] : ["max_image_dimension", "session"]);
      return { ...result({ complete: true, display_id: "primary", desktop_revision: this.desktopRevision, elements: this.desktopElements }, true), images: [{ mimeType: "image/png", dataBase64: this.desktopImage }] };
    }
    if (name === "get_window_state") {
      assert.ok(input.pid === 1234 || input.pid === 4321);
      assert.equal(input.window_id, input.pid === 1234 ? 5678 : 8765);
      return result({ pid: input.pid, window_id: input.window_id, is_on_screen: true, minimized: false, complete: true, bounds: { x: 10, y: 20, width: 100, height: 80 }, elements: this.windowElements }, input.include_screenshot === true);
    }
    if (name === "bring_to_front") return result({ landed_on_target: true });
    if (name === "type_text" && this.failElementFocus && typeof input.element_token === "string") {
      return { isError: true, errorCode: "foreground_unavailable", text: "no keyboard input was sent" };
    }
    if (name === "type_text" && typeof input.text === "string") {
      this.textValue = input.text;
      this.windowElements = this.windowElements.map((value) => ({ ...value, ...(typeof value.value === "string" ? { value: this.textValue } : {}) }));
    }
    return result({ action: { completed: true } });
  }
}

function result(structured: Record<string, unknown>, image = false): CuaSdkToolResult {
  return { isError: false, degraded: false, structuredJson: JSON.stringify(structured), ...(image ? { images: [{ mimeType: "image/png", dataBase64: PNG_100X80 }] } : {}) };
}

function rig(allowCoordinateInput = true): { driver: CuaDesktopDriver; fake: FakeCuaDriver } {
  const fake = new FakeCuaDriver();
  const sdk: CuaSdkModule = {
    CuaDriver: { connect: () => fake },
    StartSessionInput: { new: (value) => value },
    EndSessionInput: { new: (value) => value },
  };
  const driver = new CuaDesktopDriver({
    driverExecutablePath: "C:\\owned\\cua-driver.exe",
    sdkEntryPath: "C:\\owned\\sdk.js",
    target: { pid: 1234, windowId: 5678, displayName: "owned probe" },
    sessionLabel: "test-cua",
    allowCoordinateInput,
    sdkLoader: async () => sdk,
    driverFactory: () => fake,
  });
  return { driver, fake };
}

function desktopRig(allowCoordinateInput = true, maxImageDimension?: number): { driver: CuaDesktopDriver; fake: FakeCuaDriver } {
  const fake = new FakeCuaDriver();
  const sdk: CuaSdkModule = {
    CuaDriver: { connect: () => fake },
    StartSessionInput: { new: (value) => value },
    EndSessionInput: { new: (value) => value },
  };
  const driver = new CuaDesktopDriver({
    driverExecutablePath: "C:\\owned\\cua-driver.exe",
    sdkEntryPath: "C:\\owned\\sdk.js",
    desktopMode: true,
    sessionLabel: "test-cua",
    allowCoordinateInput,
    ...(maxImageDimension === undefined ? {} : { maxImageDimension }),
    sdkLoader: async () => sdk,
    driverFactory: () => fake,
  });
  return { driver, fake };
}

const task: DesktopTaskIdentity = { taskId: "task-1", revision: 1, controlGeneration: 1 };

function step(action: string, args: Record<string, unknown>, target: { coordinates?: readonly [number, number]; reference?: string; from?: { coordinates?: readonly [number, number] }; to?: { coordinates?: readonly [number, number] } } = {}): ActStepProposal {
  return { id: `step-${action}`, action, arguments: args, effect: "read", target } as unknown as ActStepProposal;
}

test("CUA advertises the native pointer, keyboard, hover, scroll, drag, focus, and switch matrix", () => {
  const { driver } = rig();
  validateDesktopDriverContract(driver);
  assert.deepEqual(driver.capabilities().actions.map((action) => action.name), ["click", "type", "press", "scroll", "hover", "drag", "focus", "switch"]);
  assert.equal(driver.safety.targeting, "explicit-single-target");
});

test("screen confirmation binds viewport and foreground owner, not unrelated desktop pixels", () => {
  const base = {
    fields: { desktop: { foregroundWindowId: 42 }, desktopRevision: "desktop-1" },
    viewport: { width: 1_600, height: 1_000, coordinateSpace: "screen-pixels" },
    screenshot: { dataBase64: "frame-one", width: 1_600, height: 1_000, mediaType: "image/png" },
  } as unknown as CuaObservation;
  const changedPixels = { ...base, fields: { desktop: { foregroundWindowId: 42 }, desktopRevision: "desktop-2" }, screenshot: { ...base.screenshot!, dataBase64: "frame-two" } } as CuaObservation;
  const otherWindow = { ...changedPixels, fields: { desktop: { foregroundWindowId: 43 }, desktopRevision: "desktop-3" } } as CuaObservation;
  const otherViewport = { ...changedPixels, viewport: { width: 1_280, height: 800, coordinateSpace: "screen-pixels" } } as CuaObservation;
  assert.equal(screenConfirmationBinding(base), screenConfirmationBinding(changedPixels));
  assert.notEqual(screenConfirmationBinding(base), screenConfirmationBinding(otherWindow));
  assert.notEqual(screenConfirmationBinding(base), screenConfirmationBinding(otherViewport));
});

test("CUA desktop mode captures the primary display and sends desktop-targeted input", async () => {
  const { driver, fake } = desktopRig();
  assert.deepEqual(driver.capabilities().actions.map((action) => action.name), ["click", "type", "press", "scroll", "hover", "drag", "switch"]);
  const clickCapability = driver.capabilities().actions.find((action) => action.name === "click");
  assert.equal(clickCapability?.target, "coordinates");
  assert.equal(JSON.stringify(driver.capabilities().actions).includes("elementToken"), false);
  assert.equal(driver.capabilities().actions.find((action) => action.name === "drag")?.coordinateSpace, "screen-pixels");
  const observation = await driver.observe({ task, scope: "workspace" }, new AbortController().signal);
  assert.ok(observation.viewport);
  assert.equal(observation.viewport.coordinateSpace, "screen-pixels");
  assert.equal(observation.target.kind, "windows-cua-desktop");
  assert.equal((observation.fields as Record<string, unknown>).elements, undefined);
  assert.equal(observation.summary.includes("bounded controls"), false);
  assert.ok(observation.screenshot?.dataBase64);
  const proposed = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, new AbortController().signal);
  assert.equal(inspection.live, true);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, new AbortController().signal);
  assert.equal(execution.status, "performed");
  const click = fake.calls.find((call) => call.name === "click");
  assert.deepEqual(click?.input.target, { kind: "desktop", display_id: "primary" });
  assert.equal(click?.input.delivery_mode, "foreground");
  await driver.close();
});

test("CUA full desktop refuses element identities without exposing or consulting UIA", async () => {
  const { driver, fake } = desktopRig();
  const observation = await driver.observe({ task, scope: "workspace" }, new AbortController().signal);
  const proposed = step("click", { elementToken: "native-token" }, { reference: "native-token" });
  const inspection = await driver.inspect({ task, step: proposed, observation }, new AbortController().signal);
  assert.equal(inspection.live, false);
  assert.equal(inspection.reason, "CUA_DESKTOP_ELEMENT_REFERENCE_UNSUPPORTED");
  assert.equal(fake.calls.some((call) => call.name === "get_window_state"), false);
  await driver.close();
});

test("CUA can cap desktop screenshots while keeping the scaled coordinate frame", async () => {
  const { driver, fake } = desktopRig(true, 1_600);
  const observation = await driver.observe({ task, scope: "workspace" }, new AbortController().signal);
  const capture = fake.calls.find((call) => call.name === "get_desktop_state");
  assert.equal(capture?.input.max_image_dimension, 1_600);
  assert.ok(observation.viewport);
  assert.equal(observation.viewport.coordinateSpace, "screen-pixels");
  await driver.close();
});

test("CUA desktop preserves an unstructured native action error as uncertain", async () => {
  const { driver, fake } = desktopRig();
  const original = fake.callTool.bind(fake);
  fake.callTool = async (name, argumentsJson) => {
    if (name === "click") {
      fake.calls.push({ name, input: JSON.parse(argumentsJson) as Record<string, unknown> });
      return { isError: true, errorCode: "foreground_unavailable", text: "native action outcome is unavailable" };
    }
    return original(name, argumentsJson);
  };
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const proposed = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, true);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "possibly-dispatched");
  assert.equal((execution.receipt as { status?: string }).status, "possibly-dispatched");
  assert.equal(fake.calls.filter((call) => call.name === "click").length, 1);
  await driver.close();
});

test("CUA full desktop preserves the native uncertainty when focus naturally changes after a click", async () => {
  const { driver, fake } = desktopRig();
  const original = fake.callTool.bind(fake);
  fake.callTool = async (name, argumentsJson) => {
    if (name === "click") {
      fake.calls.push({ name, input: JSON.parse(argumentsJson) as Record<string, unknown> });
      return {
        isError: true,
        text: "foreground_unavailable: exact target HWND 0x9015f2 or a verified same-process post-action window was not foreground after the click (actual foreground HWND 0xc260e22)",
      };
    }
    return original(name, argumentsJson);
  };
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const proposed = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, true);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "possibly-dispatched");
  assert.equal((execution.receipt as { status?: string }).status, "possibly-dispatched");
  assert.match((execution.receipt as { message?: string }).message ?? "", /after the click/u);
  assert.equal(fake.calls.filter((call) => call.name === "click").length, 1);
  await driver.close();
});

test("CUA exact-window mode keeps post-click foreground diagnostics out of the desktop promotion", async () => {
  const { driver, fake } = rig();
  const original = fake.callTool.bind(fake);
  fake.callTool = async (name, argumentsJson) => {
    if (name === "click") {
      fake.calls.push({ name, input: JSON.parse(argumentsJson) as Record<string, unknown> });
      return {
        isError: true,
        text: "foreground_unavailable: exact target HWND 0x9015f2 or a verified same-process post-action window was not foreground after the click (actual foreground HWND 0xc260e22)",
      };
    }
    return original(name, argumentsJson);
  };
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window", includeScreenshot: true }, signal);
  const proposed = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, true);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "failed");
  assert.notEqual((execution.receipt as { status?: string }).status, "performed");
  await driver.close();
});

test("CUA desktop honors structured native refusal and delivery evidence", async () => {
  const { driver, fake } = desktopRig();
  const original = fake.callTool.bind(fake);
  let mode: "refused" | "delivered" = "refused";
  fake.callTool = async (name, argumentsJson) => {
    if (name === "click") {
      return mode === "refused"
        ? { isError: true, errorCode: "foreground_unavailable", action: { effect: 4, delivery: { mode: 1, deliveredCount: 0 } } }
        : { isError: true, errorCode: "driver_outcome_unknown", action: { effect: 2, delivery: { mode: 1, deliveredCount: 1 } } };
    }
    return original(name, argumentsJson);
  };
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const proposed = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal((await driver.execute({ task, step: proposed, observation, inspection }, signal)).status, "not-dispatched");
  mode = "delivered";
  const next = await driver.observe({ task, scope: "workspace" }, signal);
  const nextInspection = await driver.inspect({ task, step: proposed, observation: next }, signal);
  const delivered = await driver.execute({ task, step: proposed, observation: next, inspection: nextInspection }, signal);
  assert.equal(delivered.status, "possibly-dispatched");
  await driver.close();
});

test("CUA desktop switch uses physical Alt+Tab and returns a fresh observation", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const proposed = step("switch", { direction: "next" });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, true);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "performed");
  assert.notEqual(execution.after?.observationId, observation.observationId);
  const hotkey = fake.calls.find((call) => call.name === "hotkey");
  assert.deepEqual(hotkey?.input.keys, ["alt", "tab"]);
  assert.equal(fake.calls.filter((call) => call.name === "get_desktop_state").length, 2);
  await driver.close();
});

test("CUA desktop hover moves without clicking", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const proposed = step("hover", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, true);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "performed");
  assert.ok(fake.calls.some((call) => call.name === "move_mouse" && call.input.x === 40 && call.input.y === 50));
  assert.equal(fake.calls.some((call) => call.name === "click"), false);
  await driver.close();
});

test("CUA current-focus typing does not inject an extra click after Ctrl+A", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const selectAll = step("press", { key: "a", modifiers: ["ctrl"] }, { reference: "current-focus" });
  const selectInspection = await driver.inspect({ task, step: selectAll, observation }, signal);
  assert.equal(selectInspection.live, true);
  const selectExecution = await driver.execute({ task, step: selectAll, observation, inspection: selectInspection }, signal);
  assert.equal(selectExecution.status, "performed");

  const typeStep = step("type", { text: "replacement", focus: "current" }, { reference: "current-focus" });
  const typeInspection = await driver.inspect({ task, step: typeStep, observation }, signal);
  assert.equal(typeInspection.live, true);
  const typeExecution = await driver.execute({ task, step: typeStep, observation, inspection: typeInspection }, signal);
  assert.equal(typeExecution.status, "performed");
  assert.equal(fake.calls.filter((call) => call.name === "click").length, 0);
  assert.ok(fake.calls.some((call) => call.name === "hotkey" && JSON.stringify(call.input.keys) === JSON.stringify(["ctrl", "a"])));
  assert.ok(fake.calls.some((call) => call.name === "type_text" && call.input.text === "replacement"));
  await driver.close();
});

test("CUA uses the already observed desktop frame for multiple coordinate inspections", async () => {
  const { driver, fake } = desktopRig();
  const observation = await driver.observe({ task, scope: "workspace" }, new AbortController().signal);
  for (const [x, y] of [[20, 30], [40, 50], [60, 60]] as const) {
    const proposed = step("click", { x, y }, { coordinates: [x, y] });
    const inspection = await driver.inspect({ task, step: proposed, observation }, new AbortController().signal);
    assert.equal(inspection.live, true, `${x},${y}:${inspection.reason ?? ""}`);
  }
  assert.equal(fake.calls.filter((call) => call.name === "get_desktop_state").length, 1);
  await driver.close();
});

test("CUA invalidates the coordinate frame after an action and rejects a changed next target", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const first = step("click", { x: 20, y: 30 }, { coordinates: [20, 30] });
  const firstInspection = await driver.inspect({ task, step: first, observation }, signal);
  assert.equal(firstInspection.live, true);
  const firstExecution = await driver.execute({ task, step: first, observation, inspection: firstInspection }, signal);
  assert.equal(firstExecution.status, "performed");

  fake.desktopImage = PNG_BLACK_100X80;
  fake.desktopRevision = 2;
  const second = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const secondInspection = await driver.inspect({ task, step: second, observation }, signal);
  assert.equal(secondInspection.live, false);
  assert.equal(secondInspection.reason, "CUA_COORDINATE_OBSERVATION_STALE");
  assert.equal(fake.calls.filter((call) => call.name === "get_desktop_state").length, 1);
  await driver.close();
});

test("CUA accepts a new post-action desktop frame despite ordinary pixel changes", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const beforeA = await driver.observe({ task, scope: "workspace" }, signal);
  const first = step("click", { x: 20, y: 30 }, { coordinates: [20, 30] });
  const firstInspection = await driver.inspect({ task, step: first, observation: beforeA }, signal);
  assert.equal(firstInspection.live, true);
  const firstExecution = await driver.execute({ task, step: first, observation: beforeA, inspection: firstInspection }, signal);
  assert.equal(firstExecution.status, "performed");

  // The first action produced B. The next point is selected from B; the
  // ordinary pixel change between A and B is not a reason to reject it.
  fake.desktopImage = PNG_BLACK_100X80;
  fake.desktopRevision = 2;
  const afterB = await driver.observe({ task, scope: "workspace", postAction: true }, signal);
  const second = step("click", { x: 40, y: 50 }, { coordinates: [40, 50] });
  const secondInspection = await driver.inspect({ task, step: second, observation: afterB }, signal);
  assert.equal(secondInspection.live, true, secondInspection.reason);
  assert.equal(fake.calls.filter((call) => call.name === "click").length, 1);
  await driver.close();
});

test("CUA allows a consecutive scroll from the post-action frame", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const before = await driver.observe({ task, scope: "workspace" }, signal);
  const first = step("scroll", { direction: "down", amount: 2, by: "page" }, { coordinates: [20, 30] });
  const firstInspection = await driver.inspect({ task, step: first, observation: before }, signal);
  assert.equal(firstInspection.live, true);
  const firstExecution = await driver.execute({ task, step: first, observation: before, inspection: firstInspection }, signal);
  assert.equal(firstExecution.status, "performed");

  // Scrolling changes the pixels at the old point by design. The new Host
  // observation is authoritative for the next scroll; only an intervening
  // change between that frame and its fresh inspection should stale it.
  fake.desktopImage = PNG_BLACK_100X80;
  fake.desktopRevision = 2;
  const after = await driver.observe({ task, scope: "workspace", postAction: true }, signal);
  const second = step("scroll", { direction: "down", amount: 2, by: "page" }, { coordinates: [40, 50] });
  const secondInspection = await driver.inspect({ task, step: second, observation: after }, signal);
  assert.equal(secondInspection.live, true, secondInspection.reason);
  await driver.close();
});

test("CUA keeps a stable frame for serial draft typing through execute", async () => {
  const { driver, fake } = desktopRig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "workspace" }, signal);
  const first = step("type", { text: "first", x: 20, y: 30 }, { coordinates: [20, 30] });
  const firstInspection = await driver.inspect({ task, step: first, observation }, signal);
  assert.equal(firstInspection.live, true);
  const firstExecution = await driver.execute({ task, step: first, observation, inspection: firstInspection }, signal);
  assert.equal(firstExecution.status, "performed");

  const second = step("type", { text: "second", x: 40, y: 50 }, { coordinates: [40, 50] });
  const secondInspection = await driver.inspect({ task, step: second, observation }, signal);
  assert.equal(secondInspection.live, true);
  const secondExecution = await driver.execute({ task, step: second, observation, inspection: secondInspection }, signal);
  assert.equal(secondExecution.status, "performed");
  assert.equal(fake.calls.filter((call) => call.name === "get_desktop_state").length, 1);
  assert.equal(fake.calls.filter((call) => call.name === "type_text").length, 2);
  await driver.close();
});

test("CUA observes one exact window, dispatches full actions, and reads back independently", async () => {
  const { driver, fake } = rig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window", includeScreenshot: true }, signal);
  assert.equal(observation.mode, "hybrid");
  assert.equal(observation.screenshot?.mediaType, "image/png");
  assert.equal(observation.target.identity.startsWith("target:"), true);
  assert.equal((observation.fields.elements as unknown[]).length, 1);

  const cases = [
    step("click", { x: 4, y: 5, button: "right", count: 2 }, { coordinates: [4, 5] }),
    step("type", { text: "owned text" }, { coordinates: [20, 20] }),
    step("press", { key: "return" }, { coordinates: [4, 5] }),
    step("press", { key: "c", modifiers: ["ctrl"] }, { coordinates: [4, 5] }),
    step("scroll", { direction: "down", amount: 2, by: "page" }, { coordinates: [8, 9] }),
    step("drag", {}, { from: { coordinates: [1, 2] }, to: { coordinates: [30, 40] } }),
    step("focus", {}, { reference: "owned-window" }),
  ];
  for (const proposed of cases) {
    const inspected = await driver.inspect({ task, step: proposed, observation }, signal);
    assert.equal(inspected.live, true, `${proposed.action}:${inspected.reason ?? ""}`);
    const execution = await driver.execute({ task, step: proposed, observation, inspection: inspected }, signal);
    assert.equal(execution.status, "performed", proposed.action);
  }
  const verification = await driver.verify({
    task,
    step: step("type", { text: "owned text" }, { coordinates: [20, 20] }),
    execution: { status: "performed", operationId: "op", observationId: observation.observationId, receipt: {}, before: observation },
  }, signal);
  assert.equal(verification.status, "confirmed");
  assert.ok(fake.calls.some((call) => call.name === "click" && call.input.button === "right" && call.input.count === 2));
  assert.ok(fake.calls.some((call) => call.name === "type_text" && call.input.text === "owned text"));
  assert.ok(fake.calls.some((call) => call.name === "hotkey" && JSON.stringify(call.input.keys) === JSON.stringify(["ctrl", "c"])));
  assert.ok(fake.calls.some((call) => call.name === "scroll" && call.input.by === "page"));
  assert.ok(fake.calls.some((call) => call.name === "drag" && call.input.to_x === 30));
  assert.ok(fake.calls.some((call) => call.name === "bring_to_front" && call.input.pid === 1234));
  assert.equal(fake.calls.some((call) => call.name === "get_desktop_state"), false);
  await driver.close();
  assert.equal(fake.ended, 1);
  assert.equal(fake.shutdowns, 1);
  assert.equal(fake.destroyed, 1);
});

test("CUA consumes the native element token and snapshot fields advertised by the action schema", async () => {
  const { driver, fake } = rig();
  fake.windowElements = [{ element_index: 7, element_token: "element-token-7", snapshot_id: "snapshot-7", role: "Button", label: "Open", frame: { x: 20, y: 10, width: 40, height: 20 } }];
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window", includeScreenshot: true }, signal);
  const capability = driver.capabilities().actions.find((action) => action.name === "click");
  assert.equal(capability?.target, "either");
  const proposed = step("click", { snapshotId: "snapshot-7" }, { reference: "element-token-7" });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, true, inspection.reason);
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "performed");
  const click = fake.calls.find((call) => call.name === "click");
  assert.equal(click?.input.element_token, "element-token-7");
  assert.equal(click?.input.snapshot_id, "snapshot-7");
  assert.equal(click?.input.x, undefined);
  await driver.close();
});

test("CUA retries a no-input UIA focus failure through the same visible point", async () => {
  const { driver, fake } = rig();
  fake.failElementFocus = true;
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window", includeScreenshot: true }, signal);
  const proposed = step("type", { text: "before", x: 20, y: 20, elementToken: "snapshot:0" }, { coordinates: [20, 20] });
  const inspected = await driver.inspect({ task, step: proposed, observation }, signal);
  const execution = await driver.execute({ task, step: proposed, observation, inspection: inspected }, signal);
  assert.equal(execution.status, "performed");
  const typeCalls = fake.calls.filter((call) => call.name === "type_text");
  assert.equal(typeCalls.length, 2);
  assert.equal(typeCalls[0]?.input.element_token, "snapshot:0");
  assert.equal(typeCalls[1]?.input.x, 20);
  assert.equal(typeCalls[1]?.input.y, 20);
  assert.ok(fake.calls.some((call) => call.name === "click" && call.input.x === 20 && call.input.y === 20));
  await driver.close();
});

test("CUA refuses stale observations and denied authorization before dispatch", async () => {
  const { driver, fake } = rig();
  const observation = await driver.observe({ task, scope: "window" }, new AbortController().signal);
  await driver.observe({ task, scope: "window" }, new AbortController().signal);
  const proposed = step("click", { x: 2, y: 3 }, { coordinates: [2, 3] });
  const staleInspection = await driver.inspect({ task, step: proposed, observation }, new AbortController().signal);
  assert.equal(staleInspection.live, false);
  const staleExecution = await driver.execute({ task, step: proposed, observation, inspection: staleInspection }, new AbortController().signal);
  assert.equal(staleExecution.status, "not-dispatched");
  assert.equal(fake.calls.some((call) => call.name === "click"), false);
  await driver.close();

  const denied = rig();
  const deniedDriver = new CuaDesktopDriver({
    driverExecutablePath: "C:\\owned\\cua-driver.exe",
    sdkEntryPath: "C:\\owned\\sdk.js",
    target: { pid: 1234, windowId: 5678 },
    sessionLabel: "test-cua",
    sdkLoader: async () => ({ CuaDriver: { connect: () => denied.fake } }),
    driverFactory: () => denied.fake,
    authorize: async ({ operation }) => operation !== "act",
  });
  const deniedObservation = await deniedDriver.observe({ task, scope: "window" }, new AbortController().signal);
  const deniedInspection = await deniedDriver.inspect({ task, step: proposed, observation: deniedObservation }, new AbortController().signal);
  const deniedExecution = await deniedDriver.execute({ task, step: proposed, observation: deniedObservation, inspection: deniedInspection }, new AbortController().signal);
  assert.equal(deniedExecution.status, "not-dispatched");
  assert.equal(denied.fake.calls.some((call) => call.name === "click"), false);
  await deniedDriver.close();
});

test("CUA requires one-session authorization for coordinate-only input", async () => {
  const { driver, fake } = rig(false);
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window", includeScreenshot: true }, signal);
  const proposed = step("click", { x: 4, y: 5 }, { coordinates: [4, 5] });
  const inspection = await driver.inspect({ task, step: proposed, observation }, signal);
  assert.equal(inspection.live, false);
  assert.equal(inspection.reason, "CUA_COORDINATE_AUTHORIZATION_REQUIRED");
  const execution = await driver.execute({ task, step: proposed, observation, inspection }, signal);
  assert.equal(execution.status, "not-dispatched");
  assert.equal(fake.calls.some((call) => call.name === "click"), false);
  await driver.close();
});

test("CUA switch uses only an opaque picker reference and invalidates the previous observation", async () => {
  const { driver, fake } = rig();
  const observation = await driver.observe({ task, scope: "window" }, new AbortController().signal);
  const windows = await driver.listWindowRefs(new AbortController().signal);
  const other = windows.find((candidate) => candidate.title === "Other");
  assert.ok(other?.windowRef);
  const proposed = step("switch", { windowRef: other!.windowRef }, { reference: other!.windowRef });
  const inspected = await driver.inspect({ task, step: proposed, observation }, new AbortController().signal);
  const execution = await driver.execute({ task, step: proposed, observation, inspection: inspected }, new AbortController().signal);
  assert.equal(execution.status, "performed");
  assert.ok(fake.calls.some((call) => call.name === "bring_to_front" && call.input.pid === 4321));
  await driver.close();
});

test("CUA stop aborts an admitted task without closing the target application", async () => {
  const { driver, fake } = rig();
  const observation = await driver.observe({ task, scope: "window" }, new AbortController().signal);
  const proposed = step("click", { x: 2, y: 3 }, { coordinates: [2, 3] });
  const inspected = await driver.inspect({ task, step: proposed, observation }, new AbortController().signal);
  const controller = new AbortController();
  const running = driver.execute({ task, step: proposed, observation, inspection: inspected }, controller.signal);
  const stopped = await driver.stop(task.taskId, task.controlGeneration);
  assert.equal(stopped.confirmed, false);
  await running;
  await driver.close();
  assert.equal(fake.calls.some((call) => call.name === "kill_app"), false);
});

test("CUA confirms a stop for an in-flight screenshot read", async () => {
  const { driver, fake } = rig();
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const original = fake.callTool.bind(fake);
  fake.callTool = async (name, argumentsJson) => {
    if (name === "get_window_state") {
      entered();
      await blocked;
    }
    return original(name, argumentsJson);
  };
  const running = driver.observe({ task, scope: "window", includeScreenshot: true }, new AbortController().signal);
  await enteredPromise;
  const stopped = await driver.stop(task.taskId, task.controlGeneration);
  assert.equal(stopped.confirmed, true);
  release();
  await assert.rejects(running);
  await driver.close();
});

test("CUA option validation fails closed without a target", () => {
  assert.throws(() => new CuaDesktopDriver({
    driverExecutablePath: "driver",
    sdkEntryPath: "sdk",
    target: { pid: 0, windowId: 1 },
  }), /CUA_EXPLICIT_WINDOW_TARGET_REQUIRED/u);
});

test("CUA rejects conflicting coordinate sources and unsafe system key combinations", async () => {
  const { driver, fake } = rig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window" }, signal);
  const inspected = await driver.inspect({ task, step: step("click", { x: 3, y: 4 }, { coordinates: [4, 4] }), observation }, signal);
  const conflicting = await driver.execute({ task, step: step("click", { x: 3, y: 4 }, { coordinates: [4, 4] }), observation, inspection: inspected }, signal);
  assert.equal(conflicting.status, "not-dispatched");
  assert.equal(fake.calls.some((call) => call.name === "click"), false);

  const unsafe = await driver.execute({ task, step: step("press", { key: "f4", modifiers: ["alt"] }, { coordinates: [4, 4] }), observation, inspection: inspected }, signal);
  assert.equal(unsafe.status, "not-dispatched");
  const allowed = await driver.execute({ task, step: step("press", { key: "s", modifiers: ["ctrl"] }, { coordinates: [4, 4] }), observation, inspection: inspected }, signal);
  assert.equal(allowed.status, "performed");
  await driver.close();
});

test("CUA leaves ordinary actions partial until an explicit visible readback is requested", async () => {
  const { driver } = rig();
  const signal = new AbortController().signal;
  const observation = await driver.observe({ task, scope: "window", includeScreenshot: true }, signal);
  const inspected = await driver.inspect({ task, step: step("click", { x: 2, y: 3 }, { coordinates: [2, 3] }), observation }, signal);
  const execution = await driver.execute({ task, step: step("click", { x: 2, y: 3 }, { coordinates: [2, 3] }), observation, inspection: inspected }, signal);
  const verification = await driver.verify({ task, step: step("click", { x: 2, y: 3 }, { coordinates: [2, 3] }), execution }, signal);
  assert.equal(execution.status, "performed");
  assert.equal(verification.status, "partial");
  assert.match(verification.reason ?? "", /READBACK_REQUIRED/u);
  await driver.close();
});
