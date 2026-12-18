const { existsSync, mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

function fail(message) {
  console.error(`[self-check] FAIL: ${message}`);
  process.exitCode = 1;
}

const major = Number(process.versions.node.split(".")[0]);
if (!Number.isFinite(major) || major < 24) {
  fail(`Node 24 or newer is required for the built-in SQLite runtime (found ${process.versions.node})`);
} else {
  try {
    const { DatabaseSync } = require("node:sqlite");
    const temp = mkdtempSync(join(tmpdir(), "lightspeaker-self-check-"));
    const dbPath = join(temp, "check.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE check_value(value INTEGER); INSERT INTO check_value VALUES (1);");
    const row = db.prepare("SELECT value FROM check_value").get();
    db.close();
    rmSync(temp, { recursive: true, force: true });
    if (!row || Number(row.value) !== 1) fail("SQLite round-trip failed");
  } catch (error) {
    fail(`node:sqlite is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

for (const relative of ["package.json", "tsconfig.json", "src/task", "src/store", "src/shared"]) {
  if (!existsSync(join(__dirname, "..", relative))) fail(`missing ${relative}`);
}

if (process.exitCode) process.exit(process.exitCode);
console.log(`[self-check] OK: Node ${process.versions.node}, built-in SQLite, core directories present`);
