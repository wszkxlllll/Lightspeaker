const { spawnSync } = require("node:child_process");

const runtime = process.env.npm_node_execpath || process.env.NODE || process.execPath;
const [script, ...args] = process.argv.slice(2);
if (!script) {
  console.error("Usage: node scripts/with-runtime.cjs <script-or-entry> [...args]");
  process.exit(2);
}
const env = { ...process.env, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY ?? "1" };
const result = spawnSync(runtime, [script, ...args], { env, stdio: "inherit" });
if (result.error) {
  console.error(`[runtime] ${result.error.message}`);
  process.exit(1);
}
if (result.signal) {
  console.error(`[runtime] child terminated by ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
