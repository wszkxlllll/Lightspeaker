const { existsSync, readdirSync } = require("node:fs");
const { join } = require("node:path");
const { spawnSync } = require("node:child_process");

const root = join(__dirname, "..");
if (process.argv.includes("--run-only") === false) {
  const compiler = join(root, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(compiler)) {
    console.error("[test] TypeScript is not installed; run npm install first");
    process.exit(1);
  }
  const build = spawnSync(process.execPath, [compiler, "-p", join(root, "tsconfig.json")], { stdio: "inherit" });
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

const tests = walk(join(root, "dist"));
if (!tests.length) {
  console.error("[test] no compiled tests found");
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--test", ...tests], { stdio: "inherit" });
process.exit(result.status ?? 1);
