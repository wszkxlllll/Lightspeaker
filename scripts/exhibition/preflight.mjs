#!/usr/bin/env node

import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";

const args = parseArgs(process.argv.slice(2));
const nodePath = String(args.node ?? process.execPath);
const edgeCandidates = [args.edge, "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"].filter(Boolean);
const oldRoot = args["old-root"] ? path.resolve(String(args["old-root"])) : undefined;
const ports = [3025, 3026, 3143, 4177, 4180];
const report = {
  node: { path: nodePath, available: existsSync(nodePath) },
  edge: { path: edgeCandidates.find((candidate) => existsSync(candidate)) ?? null, available: edgeCandidates.some((candidate) => existsSync(candidate)) },
  oldExhibition: oldRoot ? inspectOld(oldRoot) : { selected: false, note: "Pass --old-root to inspect the legacy exhibition only; the V2 Host has no path dependency." },
  ports: Object.fromEntries(await Promise.all(ports.map(async (port) => [String(port), await isFree(port)]))),
};

if (args["probe-old"] === true) {
  if (!oldRoot) fail("--probe-old requires --old-root");
  report.oldExhibition.probe = await probeOld(oldRoot, nodePath);
}
console.log(JSON.stringify(report, null, 2));
if (!report.node.available || !report.edge.available || Object.values(report.ports).some((free) => !free)) process.exitCode = 2;

function inspectOld(root) {
  const launcher = path.join(root, "scripts", "exhibition", "exhibition.mjs");
  const pythonCandidates = [path.join(root, "runs", "diagnostics", "mail-venv", "Scripts", "python.exe"), path.join(root, "runs", "exhibition", "tools", "mail-venv", "Scripts", "python.exe")];
  return {
    selected: true,
    root,
    launcher: existsSync(launcher),
    python: pythonCandidates.find((candidate) => existsSync(candidate)) ?? null,
    mailboxReadme: existsSync(path.join(root, "scripts", "exhibition", "mail", "README.md")),
    acceptanceTests: existsSync(path.join(root, "apps", "host", "src", "exhibition-acceptance.test.ts")),
  };
}

async function probeOld(root, node) {
  const launcher = path.join(root, "scripts", "exhibition", "exhibition.mjs");
  const python = inspectOld(root).python;
  if (!existsSync(launcher) || !python) return { ok: false, reason: "legacy launcher or mail venv missing" };
  const env = { ...process.env, EXHIBITION_MAIL_PASSWORD: `Synthetic-${Date.now()}!`, EXHIBITION_HOST_TOKEN: "0123456789abcdef0123456789abcdef0123456789abcdef" };
  const child = spawn(node, [launcher, "start", "--python", python], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const onData = (chunk) => { output += chunk.toString("utf8"); };
  child.stdout.on("data", onData); child.stderr.on("data", onData);
  const ready = await waitForOutput(child, () => /Exhibition ready:/u.test(output), 35_000);
  let stopped = false;
  if (ready) {
    const stop = spawn(node, [launcher, "stop"], { cwd: root, env: process.env, windowsHide: true, stdio: "ignore" });
    await waitExit(stop, 15_000);
    stopped = true;
  }
  await waitExit(child, 15_000);
  return { ok: ready && stopped, ready, stopped, output: output.replace(/Synthetic-[^\s]+/gu, "<redacted>").slice(-1_000) };
}

function waitForOutput(child, predicate, timeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeout);
    const check = () => { if (predicate()) { clearTimeout(timer); resolve(true); } };
    child.stdout.on("data", check); child.stderr.on("data", check); child.once("exit", () => { clearTimeout(timer); resolve(predicate()); });
  });
}

function waitExit(child, timeout) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    const timer = setTimeout(() => resolve(undefined), timeout);
    child.once("exit", (code) => { clearTimeout(timer); resolve(code); });
  });
}

function isFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) fail(`Unexpected argument: ${item}`);
    const equal = item.indexOf("=");
    if (equal > 2) result[item.slice(2, equal)] = item.slice(equal + 1);
    else if (argv[index + 1] && !argv[index + 1].startsWith("--")) result[item.slice(2)] = argv[++index];
    else result[item.slice(2)] = true;
  }
  return result;
}

function fail(message) {
  console.error(`exhibition-preflight: ${message}`);
  process.exit(64);
}
