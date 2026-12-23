import assert from "node:assert/strict";
import test from "node:test";
import { createE2bComputer } from "./sdk.js";

test("E2B adapter binds click and scroll input to screenshot coordinates, including zero edges", async () => {
  const calls: unknown[][] = [];
  let abortController: AbortController | undefined;
  let abortOnMove = false;
  const sandbox = {
    sandboxId: "sdk-action-test",
    async screenshot() { return new Uint8Array([1]); },
    async getScreenSize() { return { width: 1280, height: 800 }; },
    async moveMouse(x: number, y: number) { calls.push(["moveMouse", x, y]); if (abortOnMove) abortController?.abort(); },
    async leftClick(...args: unknown[]) { calls.push(["leftClick", ...args]); },
    async doubleClick(...args: unknown[]) { calls.push(["doubleClick", ...args]); },
    async rightClick(...args: unknown[]) { calls.push(["rightClick", ...args]); },
    async middleClick(...args: unknown[]) { calls.push(["middleClick", ...args]); },
    async scroll(...args: unknown[]) { calls.push(["scroll", ...args]); },
    async write() { calls.push(["write"]); },
    async press() { calls.push(["press"]); },
    async drag() { calls.push(["drag"]); },
    async wait() { calls.push(["wait"]); },
    async kill() { calls.push(["kill"]); },
    commands: { async run() { return { stdout: "" }; } },
    files: {
      async write() { calls.push(["file.write"]); },
      async read() { return new Uint8Array(); },
    },
  };
  const module = { Sandbox: { async create() { return sandbox; } } };
  const computer = createE2bComputer({ apiKey: "test", template: "desktop" }, "@e2b/desktop", () => module);
  const signal = new AbortController().signal;
  const session = await computer.open({ viewport: { width: 1280, height: 800, coordinateSpace: "physical" } }, signal);
  for (const action of [
    { actionId: "left", basedOn: "obs", kind: "click" as const, point: { x: 0, y: 0 } },
    { actionId: "double", basedOn: "obs", kind: "double_click" as const, point: { x: 0, y: 10 } },
    { actionId: "right", basedOn: "obs", kind: "right_click" as const, point: { x: 10, y: 0 } },
    { actionId: "middle", basedOn: "obs", kind: "middle_click" as const, point: { x: 5, y: 6 } },
    { actionId: "scroll", basedOn: "obs", kind: "scroll" as const, point: { x: 0, y: 0 }, direction: "down" as const, ticks: 2 },
  ]) {
    const receipt = await computer.execute(session, action, signal);
    assert.equal(receipt.status, "completed");
  }
  assert.deepEqual(calls.slice(0, 10), [
    ["moveMouse", 0, 0], ["leftClick"],
    ["moveMouse", 0, 10], ["doubleClick"],
    ["moveMouse", 10, 0], ["rightClick"],
    ["moveMouse", 5, 6], ["middleClick"],
    ["moveMouse", 0, 0], ["scroll", "down", 2],
  ]);
  abortController = new AbortController();
  abortOnMove = true;
  const cancelled = await computer.execute(session, { actionId: "cancelled-click", basedOn: "obs", kind: "click", point: { x: 1, y: 1 } }, abortController.signal);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(calls.some((entry) => entry[0] === "leftClick" && entry.length === 1 && calls.indexOf(entry) > 9), false);
  await computer.close(session);
});
