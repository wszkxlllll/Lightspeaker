const { existsSync } = require("node:fs");
const { join, sep } = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { applyNodeProxyEnv } = require("./proxy-env.cjs");

const root = join(__dirname, "..");
const runtime = process.env.npm_node_execpath || process.env.NODE || process.execPath;
const runtimeEnv = applyNodeProxyEnv(process.env);
const compiler = join(root, "node_modules", "typescript", "bin", "tsc");
if (!existsSync(compiler)) {
  console.error("Lightspeaker is not installed. Run npm install in this product directory first.");
  process.exit(1);
}

const build = spawnSync(runtime, [compiler, "-p", join(root, "tsconfig.json")], { env: runtimeEnv, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const check = spawnSync(runtime, [join(root, "scripts", "self-check.cjs")], { env: runtimeEnv, stdio: "inherit" });
if (check.status !== 0) process.exit(check.status ?? 1);

// Integration may provide the full Host entry. Until then, the core-only
// entry proves that a clean product directory can start without a driver.
const args = process.argv.slice(2);
const coreOnly = args.includes("--core");
if (coreOnly) args.splice(args.indexOf("--core"), 1);
const fullEntries = [
  join(root, "dist", "src", "host", "cli.js"),
  join(root, "dist", "src", "host", "main.js"),
];
const coreEntry = join(root, "dist", "src", "task", "standalone.js");
const entry = coreOnly ? coreEntry : (fullEntries.find((candidate) => existsSync(candidate)) ?? coreEntry);
if (entry === coreEntry && !args.includes("--once")) args.push("--once");

const hostRunner = join(root, "scripts", "run-host.cjs");
const childArgs = entry.includes(`${sep}host${sep}`)
  ? [hostRunner, entry, ...args]
  : [entry, ...args];
const child = spawn(runtime, childArgs, {
  cwd: root,
  env: runtimeEnv,
  stdio: "inherit",
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
