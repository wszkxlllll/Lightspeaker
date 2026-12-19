"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { acquireLifecycleLock } = require("./portable-lifecycle-lock.cjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lightspeaker-lock-mock-"));
const lockPath = path.join(root, "run", "lifecycle.lock");
const absent = () => ({ state: "absent" });
const present = () => ({ state: "present", info: { ProcessId: 1 } });
const failed = () => ({ state: "query-failed" });

const release = acquireLifecycleLock(lockPath, { root, operation: "start" }, absent);
assert.throws(() => acquireLifecycleLock(lockPath, { root, operation: "stop" }, present), /已有 start 操作/);
assert.throws(() => acquireLifecycleLock(lockPath, { root, operation: "stop" }, failed), /无法确认.*启停锁/);
release();

fs.mkdirSync(path.dirname(lockPath), { recursive: true });
fs.writeFileSync(lockPath, JSON.stringify({ token: "stale", pid: 999, operation: "old" }), "utf8");
const recovered = acquireLifecycleLock(lockPath, { root, operation: "restart" }, absent);
recovered();
console.log("portable-lifecycle-lock mock: concurrent, CIM-failure, and stale-lock cases passed");
