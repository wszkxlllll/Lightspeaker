const { spawnSync } = require("node:child_process");
const { join } = require("node:path");

const root = join(__dirname, "..");
const runtime = process.env.npm_node_execpath || process.env.NODE || process.execPath;
const env = { ...process.env, npm_node_execpath: runtime, NODE: runtime };

function run(args) {
  const result = spawnSync(runtime, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) {
    console.error(`[check] ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run([join(root, "scripts", "self-check.cjs")]);
run([join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.json")]);
run([join(root, "scripts", "check-boundaries.cjs")]);
run([join(root, "scripts", "test.cjs"), "--run-only"]);
console.log("[check] OK: self-check, build, module boundaries, and tests");
