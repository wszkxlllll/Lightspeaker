import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { ManagedBrowserWindowController, type ManagedBrowserControl } from "../managed-browser-host.js";
import { buildNativeManagedWindowScript, parseNativeManagedWindowState } from "../native-managed-window.js";

type FakeWindowState = "normal" | "minimized" | "maximized" | "fullscreen" | "docked" | "unknown";

class FakeBrowserControl implements ManagedBrowserControl {
  public windowId = 42;
  public state: FakeWindowState = "normal";
  public gone = false;
  public failSet = false;
  public failActivate = false;
  public activated = false;
  public readonly calls: { readonly method: string; readonly params: Record<string, unknown> }[] = [];

  public async command(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    this.calls.push({ method, params });
    if (method === "Browser.getWindowForTarget") {
      if (this.gone) throw new Error("No web contents with id target-owned");
      return {
        windowId: this.windowId,
        bounds: { left: 10, top: 20, width: 800, height: 600, windowState: this.state },
      };
    }
    if (method === "Browser.setWindowBounds") {
      if (this.failSet) throw new Error("window permission denied");
      if (params.windowId !== this.windowId) throw new Error("window id changed");
      const bounds = params.bounds;
      if (!bounds || typeof bounds !== "object" || Array.isArray(bounds)) throw new Error("bounds missing");
      const nextState = (bounds as Record<string, unknown>).windowState;
      if (typeof nextState !== "string") throw new Error("window state missing");
      if (nextState !== "normal" && ["left", "top", "width", "height"].some((key) => key in (bounds as Record<string, unknown>))) {
        throw new Error("geometry is not accepted for non-normal window state");
      }
      this.state = nextState as FakeWindowState;
      return {};
    }
    if (method === "Target.activateTarget") {
      if (params.targetId !== "target-owned") throw new Error("target id changed");
      if (this.failActivate) throw new Error("activation permission denied");
      this.activated = true;
      return {};
    }
    throw new Error(`unexpected CDP command: ${method}`);
  }

  public close(): void {}
}

test("managed window handoff uses the trusted target window and restores normal bounds", async () => {
  const control = new FakeBrowserControl();
  const controller = new ManagedBrowserWindowController(control, "target-owned");

  const minimized = await controller.prepareForDesktopSwitch();
  assert.deepEqual(minimized, { action: "minimized", changed: true });
  assert.deepEqual(control.calls.map((call) => call.method), ["Browser.getWindowForTarget", "Browser.setWindowBounds"]);
  assert.deepEqual(control.calls[1]?.params, { windowId: 42, bounds: { windowState: "minimized" } });
  assert.equal(control.state, "minimized");

  const restored = await controller.restoreAfterDesktopSwitch();
  assert.deepEqual(restored, { action: "restored", changed: true, activated: true });
  assert.deepEqual(control.calls.map((call) => call.method), [
    "Browser.getWindowForTarget",
    "Browser.setWindowBounds",
    "Browser.getWindowForTarget",
    "Browser.setWindowBounds",
    "Target.activateTarget",
  ]);
  assert.deepEqual(control.calls[3]?.params, {
    windowId: 42,
    bounds: { left: 10, top: 20, width: 800, height: 600, windowState: "normal" },
  });
  assert.equal(control.state, "normal");
});

test("managed window handoff preserves maximized state and serializes concurrent requests", async () => {
  const control = new FakeBrowserControl();
  control.state = "maximized";
  const controller = new ManagedBrowserWindowController(control, "target-owned");

  const [minimized, restored] = await Promise.all([
    controller.prepareForDesktopSwitch(),
    controller.restoreAfterDesktopSwitch(),
  ]);
  assert.deepEqual(minimized, { action: "minimized", changed: true });
  assert.deepEqual(restored, { action: "restored", changed: true, activated: true });
  assert.equal(control.state, "maximized");
  assert.deepEqual(control.calls.map((call) => call.method), [
    "Browser.getWindowForTarget",
    "Browser.setWindowBounds",
    "Browser.getWindowForTarget",
    "Browser.setWindowBounds",
    "Target.activateTarget",
  ]);
  assert.deepEqual(control.calls[3]?.params, { windowId: 42, bounds: { windowState: "maximized" } });
});

test("fullscreen restoration sends only the state accepted by CDP", async () => {
  const control = new FakeBrowserControl();
  control.state = "fullscreen";
  const controller = new ManagedBrowserWindowController(control, "target-owned");
  assert.equal((await controller.prepareForDesktopSwitch()).changed, true);
  assert.deepEqual(await controller.restoreAfterDesktopSwitch(), { action: "restored", changed: true, activated: true });
  assert.deepEqual(control.calls.at(-2)?.params, { windowId: 42, bounds: { windowState: "fullscreen" } });
  assert.deepEqual(control.calls.at(-1)?.params, { targetId: "target-owned" });
});

test("a user-minimized managed window is restored on return, while an unknown window is left alone", async () => {
  const alreadyMinimized = new FakeBrowserControl();
  alreadyMinimized.state = "minimized";
  const minimizedController = new ManagedBrowserWindowController(alreadyMinimized, "target-owned");
  assert.deepEqual(await minimizedController.prepareForDesktopSwitch(), {
    action: "unchanged",
    changed: false,
    reason: "managed window was already minimized",
  });
  assert.deepEqual(await minimizedController.restoreAfterDesktopSwitch(), { action: "restored", changed: true, activated: true });
  assert.deepEqual(alreadyMinimized.calls.map((call) => call.method), ["Browser.getWindowForTarget", "Browser.getWindowForTarget", "Browser.setWindowBounds", "Target.activateTarget"]);

  const unknown = new FakeBrowserControl();
  unknown.state = "unknown";
  const unknownController = new ManagedBrowserWindowController(unknown, "target-owned");
  const result = await unknownController.prepareForDesktopSwitch();
  assert.equal(result.changed, false);
  assert.match(result.reason ?? "", /state was unknown/u);
  assert.deepEqual(unknown.calls.map((call) => call.method), ["Browser.getWindowForTarget"]);
});

test("handoff failures, cancellation, target close, and a moved window never block or touch another window", async () => {
  const failed = new FakeBrowserControl();
  failed.failSet = true;
  const failedController = new ManagedBrowserWindowController(failed, "target-owned");
  const failedResult = await failedController.prepareForDesktopSwitch();
  assert.equal(failedResult.changed, false);
  assert.match(failedResult.reason ?? "", /permission denied/u);

  const cancelled = new FakeBrowserControl();
  const cancelledController = new ManagedBrowserWindowController(cancelled, "target-owned");
  const abort = new AbortController();
  abort.abort(new Error("switch interrupted"));
  const cancelledResult = await cancelledController.prepareForDesktopSwitch(abort.signal);
  assert.equal(cancelledResult.changed, false);

  const closed = new FakeBrowserControl();
  const closedController = new ManagedBrowserWindowController(closed, "target-owned");
  assert.equal((await closedController.prepareForDesktopSwitch()).changed, true);
  closed.gone = true;
  const closedResult = await closedController.restoreAfterDesktopSwitch();
  assert.equal(closedResult.changed, false);

  const moved = new FakeBrowserControl();
  const movedController = new ManagedBrowserWindowController(moved, "target-owned");
  assert.equal((await movedController.prepareForDesktopSwitch()).changed, true);
  moved.windowId = 43;
  const movedResult = await movedController.restoreAfterDesktopSwitch();
  assert.equal(movedResult.changed, false);
  assert.match(movedResult.reason ?? "", /different window/u);
  assert.equal(moved.calls.filter((call) => call.method === "Browser.setWindowBounds").length, 1);
});

test("activation failure never claims focus and can be retried without replaying the browser action", async () => {
  const control = new FakeBrowserControl();
  const controller = new ManagedBrowserWindowController(control, "target-owned");
  assert.equal((await controller.prepareForDesktopSwitch()).changed, true);
  control.failActivate = true;
  const failed = await controller.restoreAfterDesktopSwitch();
  assert.deepEqual(failed, {
    action: "restored",
    changed: true,
    activated: false,
    reason: "managed window restore unavailable: activation permission denied",
  });
  control.failActivate = false;
  const retried = await controller.restoreAfterDesktopSwitch();
  assert.deepEqual(retried, { action: "unchanged", changed: false, activated: true });
  assert.equal(control.calls.filter((call) => call.method === "Browser.setWindowBounds").length, 2);
});

test("visible Edge restoration invokes the PID-scoped native foreground hook after CDP activation", async () => {
  const control = new FakeBrowserControl();
  let nativeCalls = 0;
  const controller = new ManagedBrowserWindowController(control, "target-owned", async () => {
    nativeCalls += 1;
    return { found: true, visible: true, minimized: false, foreground: true };
  });
  await controller.prepareForDesktopSwitch();
  const restored = await controller.restoreAfterDesktopSwitch();
  assert.deepEqual(restored, { action: "restored", changed: true, activated: true, visible: true, foreground: true });
  assert.equal(nativeCalls, 1);
  assert.equal(control.calls.at(-1)?.method, "Target.activateTarget");
});

test("native foreground refusal is reported without blocking the managed browser route", async () => {
  const control = new FakeBrowserControl();
  const controller = new ManagedBrowserWindowController(control, "target-owned", async () => ({
    found: true,
    visible: true,
    minimized: false,
    foreground: false,
  }));
  await controller.prepareForDesktopSwitch();
  assert.deepEqual(await controller.restoreAfterDesktopSwitch(), {
    action: "restored",
    changed: true,
    activated: false,
    visible: true,
    foreground: false,
    reason: "managed Edge window is visible but not foreground",
  });
});

test("the same restored CDP window remains usable without claiming native focus", async () => {
  const control = new FakeBrowserControl();
  const controller = new ManagedBrowserWindowController(control, "target-owned", async () => undefined);
  await controller.prepareForDesktopSwitch();
  assert.deepEqual(await controller.restoreAfterDesktopSwitch(), {
    action: "restored",
    changed: true,
    activated: false,
    visible: true,
    reason: "managed Edge window restored by CDP; native focus unverified",
  });
});

test("CDP fallback never claims a different or still minimized window", async () => {
  for (const change of ["moved", "minimized"]) {
    const control = new FakeBrowserControl();
    const controller = new ManagedBrowserWindowController(control, "target-owned", async () => {
      if (change === "moved") control.windowId++;
      else control.state = "minimized";
      return undefined;
    });
    const result = await controller.restoreAfterDesktopSwitch();
    assert.equal(result.activated, false);
    assert.notEqual(result.visible, true);
  }
});

test("native helper parser rejects malformed or non-boolean state", () => {
  assert.equal(parseNativeManagedWindowState("not-json"), undefined);
  assert.equal(parseNativeManagedWindowState(JSON.stringify({ found: true, visible: true, minimized: false })), undefined);
  assert.deepEqual(parseNativeManagedWindowState(JSON.stringify({ found: true, visible: true, minimized: false, foreground: false })), {
    found: true,
    visible: true,
    minimized: false,
    foreground: false,
  });
});

test("native helper follows an Edge launcher handoff without widening window ownership", () => {
  const script = buildNativeManagedWindowScript(4242, "C:\\isolated\\lightspeaker-edge");
  assert.doesNotMatch(script, /__LIGHTSPEAKER_(?:TARGET_PID|PROFILE_B64)__/u);
  assert.match(script, /\[uint32\]4242/u);
  assert.match(script, /Get-CimInstance -ClassName Win32_Process/u);
  assert.match(script, /HashSet\[uint32\]/u);
  assert.match(script, /ownedProcessIds\.Contains\(\$owner\)/u);
  assert.match(script, /ownedProcessIds\.Count -ne 1/u);
  assert.doesNotMatch(script, /ownedProcessIds\.Add\(\$targetProcessId/u);
  assert.match(script, /--user-data-dir=/u);
  assert.match(script, /Has-OwnedProfileArgument/u);
  assert.match(script, /msedge\.exe/u);
  assert.match(script, /msedge_proxy\.exe/u);
  assert.doesNotMatch(script, /commandLine\.IndexOf\(\$profileMarker/u);
  assert.match(script, /GetForegroundWindow/u);
  assert.match(script, /QzpcaXNvbGF0ZWRcbGlnaHRzcGVha2VyLWVkZ2U=/u);
});

test("native profile match handles quoted paths and rejects prefixes without activating a window", { skip: process.platform !== "win32" }, () => {
  const script = buildNativeManagedWindowScript(4242);
  const matcher = script.slice(script.indexOf("function Has-OwnedProfileArgument"), script.indexOf("$ownedProcessIds ="));
  const probe = matcher + String.raw`
    $dir = 'E:\中文 资料\edge-[test]'
    if (-not (Has-OwnedProfileArgument ('msedge.exe "--user-data-dir=' + $dir + '" --no-first-run') $dir)) { exit 1 }
    if (-not (Has-OwnedProfileArgument ('msedge.exe --user-data-dir="' + $dir + '"') $dir)) { exit 2 }
    if (-not (Has-OwnedProfileArgument 'msedge.exe --user-data-dir=E:\abc' 'e:\ABC')) { exit 3 }
    if (Has-OwnedProfileArgument 'msedge.exe --user-data-dir=E:\abc2' 'E:\abc') { exit 4 }
    if (Has-OwnedProfileArgument 'msedge.exe --user-data-dir=E:\abc' '') { exit 5 }
    if (Has-OwnedProfileArgument 'msedge.exe --foo=--user-data-dir=E:\abc' 'E:\abc') { exit 6 }
    exit 0
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(probe, "utf16le").toString("base64")], { windowsHide: true, timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr?.toString());
});
