import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareIfNeeded } from "./mail-lab.mjs";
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

function mailLabConfig(root) {
  const runtime = path.join(root, "runtime");
  return {
    runtime,
    roundcube: path.join(runtime, "assets", "roundcubemail-1.7.7"),
    php: path.join(runtime, "assets", "php"),
    greenmail: path.join(runtime, "assets", "greenmail-standalone-2.1.18.jar"),
    state: path.join(root, "state"),
    rounds: path.join(root, "state", "rounds"),
    logs: path.join(root, "state", "logs"),
    evidence: path.join(root, "evidence"),
  };
}

async function completeAssets(config) {
  await mkdir(path.join(config.roundcube, "public_html"), { recursive: true });
  await mkdir(config.php, { recursive: true });
  await writeFile(path.join(config.roundcube, "public_html", "index.php"), "<?php\n", "utf8");
  await writeFile(path.join(config.php, "php.exe"), "portable-test-php\n", "utf8");
  await writeFile(config.greenmail, "portable-test-greenmail\n", "utf8");
}

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test("assets-only mail runtime rebuilds omitted generated helpers without a source root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "lightspeaker-mail-assets-"));
  try {
    const config = mailLabConfig(root);
    await completeAssets(config);
    await prepareIfNeeded(config);
    assert.match(await readFile(path.join(config.runtime, "GreenMailServer.java"), "utf8"), /class GreenMailServer/u);
    assert.match(await readFile(path.join(config.runtime, "initialize-db.php"), "utf8"), /Database initialization failed/u);
    await assert.rejects(readFile(path.join(config.runtime, "asset-manifest.json"), "utf8"), /ENOENT/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assets-only mail runtime preserves valid helpers and uses controlled siblings for stale ones", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "lightspeaker-mail-existing-"));
  try {
    const config = mailLabConfig(root);
    await completeAssets(config);
    await prepareIfNeeded(config);
    const javaFile = path.join(config.runtime, "GreenMailServer.java");
    const phpFile = path.join(config.runtime, "initialize-db.php");
    const javaBefore = await readFile(javaFile, "utf8");
    const phpBefore = await readFile(phpFile, "utf8");
    const javaMtime = (await stat(javaFile)).mtimeMs;
    const phpMtime = (await stat(phpFile)).mtimeMs;
    await prepareIfNeeded(config);
    assert.equal(await readFile(javaFile, "utf8"), javaBefore);
    assert.equal(await readFile(phpFile, "utf8"), phpBefore);
    assert.equal((await stat(javaFile)).mtimeMs, javaMtime);
    assert.equal((await stat(phpFile)).mtimeMs, phpMtime);

    await writeFile(javaFile, "sentinel-java\n", "utf8");
    await writeFile(phpFile, "sentinel-php\n", "utf8");
    await prepareIfNeeded(config);
    assert.equal(await readFile(javaFile, "utf8"), "sentinel-java\n");
    assert.equal(await readFile(phpFile, "utf8"), "sentinel-php\n");
    assert.notEqual(config.greenmailServerSource, javaFile);
    assert.notEqual(config.initializeDbSource, phpFile);
    assert.match(await readFile(config.greenmailServerSource, "utf8"), /class GreenMailServer/u);
    assert.match(await readFile(config.initializeDbSource, "utf8"), /Database initialization failed/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mail-lab packaged entry executes its help command directly", async () => {
  const script = fileURLToPath(new URL("./mail-lab.mjs", import.meta.url));
  const invoked = process.platform === "win32"
    ? path.join(path.dirname(script).toUpperCase(), path.basename(script))
    : script;
  const result = await runNode([invoked, "help"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /mail-lab\.mjs prepare/u);
});

test("mail runtime still reports the missing source error when a large asset is absent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "lightspeaker-mail-missing-"));
  try {
    const config = mailLabConfig(root);
    await mkdir(path.join(config.roundcube, "public_html"), { recursive: true });
    await mkdir(config.php, { recursive: true });
    await writeFile(path.join(config.roundcube, "public_html", "index.php"), "<?php\n", "utf8");
    await writeFile(path.join(config.php, "php.exe"), "portable-test-php\n", "utf8");
    await assert.rejects(prepareIfNeeded(config), /A source root is required to prepare the lab/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
