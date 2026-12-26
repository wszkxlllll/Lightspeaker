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

test("E2B type transfers UTF-8 through a task file and fixed clipboard paste without command interpolation", async () => {
  const calls: unknown[][] = [];
  const text = "\u5149\u8bed\u8005\u4e2d\u6587\u8f93\u5165";
  const files = {
    removed: [] as string[],
    async write(path: string, data: Uint8Array) { calls.push(["write", path, new TextDecoder().decode(data)]); },
    async read() { return new Uint8Array(); },
    async remove(this: { readonly removed: string[] }, path: string) { this.removed.push(path); calls.push(["remove", path]); },
  };
  const sandbox = {
    sandboxId: "sdk-type-test",
    async screenshot() { return new Uint8Array([1]); },
    async getScreenSize() { return { width: 1280, height: 800 }; },
    async moveMouse() {},
    async leftClick() {},
    async doubleClick() {},
    async rightClick() {},
    async middleClick() {},
    async scroll() {},
    async write() { throw new Error("direct SDK write must not be used"); },
    async press() {},
    async drag() {},
    async wait() {},
    async kill() {},
    commands: {
      async run(command: string) { calls.push(["command", command]); return { exitCode: 0, stdout: "" }; },
    },
    files,
  };
  const module = { Sandbox: { async create() { return sandbox; } } };
  const computer = createE2bComputer({ apiKey: "test", template: "desktop" }, "@e2b/desktop", () => module);
  const session = await computer.open({ viewport: { width: 1280, height: 800, coordinateSpace: "physical" } }, new AbortController().signal);
  const result = await computer.execute(session, { actionId: "type", basedOn: "obs", kind: "type", text }, new AbortController().signal);
  assert.equal(result.status, "completed");
  const write = calls.find((entry) => entry[0] === "write");
  const command = calls.find((entry) => entry[0] === "command");
  assert.deepEqual(write?.slice(0, 2), ["write", "/home/user/task/input/lightspeaker-type-sdk-type-test.txt"]);
  assert.equal(write?.[2], text);
  assert.equal(typeof command?.[1], "string");
  assert.equal(String(command?.[1]).includes(text), false);
  assert.match(String(command?.[1]), /xclip[\s\S]*xdotool key[\s\S]*ctrl\+v/u);
  assert.deepEqual(calls.at(-1), ["remove", "/home/user/task/input/lightspeaker-type-sdk-type-test.txt"]);
  assert.deepEqual(files.removed, ["/home/user/task/input/lightspeaker-type-sdk-type-test.txt"]);
  const outputPath = "/home/user/task/output/lightspeaker-0123456789abcdef01234567-01234567-89ab-4cde-8123-456789abcdef.docx";
  await computer.host!.removeFile!(session, outputPath, new AbortController().signal);
  assert.deepEqual(files.removed, [
    "/home/user/task/input/lightspeaker-type-sdk-type-test.txt",
    outputPath,
  ]);
  await computer.close(session);
});
