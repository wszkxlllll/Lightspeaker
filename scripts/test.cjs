const { existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");

const root = join(__dirname, "..");
const runtime = process.env.npm_node_execpath || process.env.NODE || process.execPath;
const runtimeEnv = { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" };
if (process.argv.includes("--run-only") === false) {
  const compiler = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(compiler)) {
    console.error("[test] TypeScript is not installed; run npm install first");
    process.exit(1);
  }
  const build = spawnSync(runtime, [compiler, "-p", join(root, "tsconfig.json")], { env: runtimeEnv, stdio: "inherit" });
  if (build.status !== 0) process.exit(build.status ?? 1);
}

function walk(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile() && path.endsWith(".test.js")) files.push(path);
  }
  return files;
}

// The active TypeScript layout is dist/src (tsconfig rootDir is the repository
// root). Older local builds may leave ignored dist/task or dist/store mirrors;
// those are stale artifacts, not a second test suite. Running them would count
// and potentially fail the same test twice after a layout change.
const compiledRoot = join(root, "dist", "src");
const tests = walk(compiledRoot);
if (!tests.length) {
  console.error(`[test] no compiled tests found under ${compiledRoot}`);
  process.exit(1);
}
const result = spawnSync(runtime, ["--test", ...tests], { env: runtimeEnv, stdio: "inherit" });
process.exit(result.status ?? 1);
