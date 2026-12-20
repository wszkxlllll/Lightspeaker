import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createHostControl, hostProcessBelongsToRound, requestGracefulHostShutdown, resolveOpenManage, sendHostShutdown, waitForHost } from "./portable-drill.mjs";

const hostInfo = {
  ExecutablePath: "E:\\portable\\runtime\\node\\node.exe",
  CommandLine: '"E:\\portable\\runtime\\node\\node.exe" E:\\portable\\scripts\\run-host.cjs E:\\portable\\dist\\src\\host\\main.js --host 127.0.0.1',
};
const metadata = {
  hostPid: 42,
  root: "E:\\portable",
  entry: "E:\\portable\\dist\\src\\host\\main.js",
  processIdentity: { executablePath: hostInfo.ExecutablePath, commandLine: hostInfo.CommandLine },
  control: { protocol: "lightspeaker-host-control-v1", pipe: "mock-host-pipe", controlId: "mock-control-id" },
};
const hostConfig = {
  node: "E:\\portable\\runtime\\node\\node.exe",
  hostRoot: "E:\\portable",
  hostEntry: "E:\\portable\\dist\\src\\host\\main.js",
  hostPort: 14890,
  intelligent: false,
};

class MockSocket extends EventEmitter {
  request;
  setEncoding() {}
  setTimeout(_milliseconds, _callback) {}
  destroy() {}
  write(value) {
    this.request = JSON.parse(String(value));
    queueMicrotask(() => this.emit("data", "ok\n"));
  }
}

test("portable drill requests Host shutdown through the authenticated local control", async () => {
  const socket = new MockSocket();
  let connectedPipe;
  const stopped = await requestGracefulHostShutdown(metadata, {
    processInfo: async () => hostInfo,
    connect: (pipe) => {
      connectedPipe = pipe;
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    },
    waitForExit: async () => true,
  });
  assert.equal(stopped, true);
  assert.equal(connectedPipe, "mock-host-pipe");
  assert.deepEqual(socket.request, { protocol: "lightspeaker-host-control-v1", controlId: "mock-control-id", command: "shutdown" });
});

test("portable drill refuses a reused Host PID before opening the control pipe", async () => {
  let connected = false;
  const stopped = await requestGracefulHostShutdown(metadata, {
    processInfo: async () => ({ ...hostInfo, CommandLine: hostInfo.CommandLine.replace("127.0.0.1", "127.0.0.2") }),
    connect: () => {
      connected = true;
      throw new Error("must not connect");
    },
  });
  assert.equal(stopped, false);
  assert.equal(connected, false);
});

test("a denied local control request is not treated as a graceful stop", async () => {
  const socket = new MockSocket();
  socket.write = function write(value) {
    this.request = JSON.parse(String(value));
    queueMicrotask(() => this.emit("data", "denied\n"));
  };
  const accepted = await sendHostShutdown(metadata.control, (pipe) => {
    assert.equal(pipe, "mock-host-pipe");
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  assert.equal(accepted, false);
});

test("Host control descriptors are per-round and use the run-host protocol", () => {
  const first = createHostControl("C:/portable/run/mail-drill");
  const second = createHostControl("C:/portable/run/mail-drill");
  assert.equal(first.protocol, "lightspeaker-host-control-v1");
  assert.equal(first.pipe.includes("lightspeaker-mail-drill"), true);
  assert.notEqual(first.controlId, second.controlId);
  assert.notEqual(first.pipe, second.pipe);
});

test("health cannot pass when Host identity is unavailable, even if the API is healthy", async () => {
  let clock = 0;
  const goodHealth = { ok: true, json: async () => ({ ok: true, capabilities: { mailboxVerification: true } }) };
  await assert.rejects(
    waitForHost(hostConfig, { pid: 42, exitCode: null }, { info: undefined }, {
      processInfo: async () => undefined,
      fetchHealth: async () => goodHealth,
      sleep: async () => undefined,
      now: () => clock++ === 0 ? 0 : 100,
      timeoutMs: 10,
    }),
    /Host identity was not confirmed/u,
  );
});

test("delayed Host identity can be confirmed inside the same health wait", async () => {
  const goodHealth = { ok: true, json: async () => ({ ok: true, capabilities: { mailboxVerification: true } }) };
  const result = await waitForHost(hostConfig, { pid: 42, exitCode: null }, { info: undefined }, {
    processInfo: async () => hostInfo,
    fetchHealth: async () => goodHealth,
    now: () => 0,
    timeoutMs: 10,
  });
  assert.equal(result.info.CommandLine, hostInfo.CommandLine);
  assert.equal(hostProcessBelongsToRound(hostConfig, hostInfo), true);
});

test("portable drill no longer contains the process-tree taskkill path", async () => {
  const source = await readFile(new URL("./portable-drill.mjs", import.meta.url), "utf8");
  assert.equal(source.includes("taskkill.exe"), false);
  assert.equal(source.includes("terminateProcess("), false);
  assert.equal(source.includes("child.kill("), false);
});

test("smart mail entry opens the existing management and execution browsers by default", () => {
  assert.equal(resolveOpenManage({ intelligent: true }), false);
  assert.equal(resolveOpenManage({ intelligent: true, open: true }), true);
  assert.equal(resolveOpenManage({ intelligent: true, noOpen: true }), false);
  assert.equal(resolveOpenManage({ intelligent: false }), false);
});

test("portable-entry keeps offline mail and explicit no-open rounds headless", async () => {
  const source = await readFile(new URL("../../scripts/mail-lab/portable-entry.ps1", import.meta.url), "utf8");
  assert.match(source, /\[switch\] \$NoOpen/u);
  assert.match(source, /if \(\$MailCommand\s*-eq\s*'start'\s*-or\s*\$NoOpen\)/u);
  assert.match(source, /elseif \(\$MailCommand\s*-eq\s*'smart-start'\) \{ \$drillParameters\.Open = \$true \}/u);
  assert.doesNotMatch(source, /NoOpen\s*=\s*\$true\s*\r?\n/u);
  const advanced = await readFile(new URL("../../scripts/mail-lab/smart-start.cmd", import.meta.url), "utf8");
  assert.doesNotMatch(advanced, /-Command smart-start\s+-Open/u);
});
