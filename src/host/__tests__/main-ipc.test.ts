import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { installIpcShutdownHandlers } from "../main.js";

test("IPC shutdown is available only to a Node child with process.send", async () => {
  const target = new EventEmitter() as EventEmitter & { send: () => void };
  target.send = () => undefined;
  let shutdowns = 0;
  let exits = 0;
  const dispose = installIpcShutdownHandlers(
    async () => { shutdowns += 1; },
    target,
    () => { exits += 1; },
  );
  target.emit("message", { type: "lightspeaker.other" });
  assert.equal(shutdowns, 0);
  target.emit("message", { type: "lightspeaker.shutdown" });
  target.emit("disconnect");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(shutdowns, 1);
  assert.equal(exits, 1);
  dispose();
});

test("ordinary non-IPC Host processes do not gain a shutdown listener", async () => {
  const target = new EventEmitter();
  let shutdowns = 0;
  let exits = 0;
  installIpcShutdownHandlers(
    async () => { shutdowns += 1; },
    target,
    () => { exits += 1; },
  );
  target.emit("message", { type: "lightspeaker.shutdown" });
  target.emit("disconnect");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(shutdowns, 0);
  assert.equal(exits, 0);
});
