"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function acquireLifecycleLock(lockPath, owner, inspectProcess) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = randomUUID();
    let fd;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const existing = readLock(lockPath);
      if (!existing || !Number.isInteger(existing.pid)) throw new Error("便携包启停锁状态损坏；未修改任何 Host 或浏览器。");
      const processState = inspectProcess(existing.pid);
      if (processState?.state === "query-failed") throw new Error("无法确认便携包启停锁持有进程；未修改任何 Host 或浏览器。");
      if (processState?.state !== "absent") throw new Error(`便携包已有 ${existing.operation ?? "未知"} 操作进行中；未重复启动或停止。`);
      fs.rmSync(lockPath, { force: false });
      continue;
    }
    const metadata = { schemaVersion: 1, token, pid: process.pid, root: owner.root, operation: owner.operation, startedAt: new Date().toISOString() };
    try {
      fs.writeFileSync(fd, `${JSON.stringify(metadata)}\n`, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = readLock(lockPath);
      if (current?.token === token && current.pid === process.pid) fs.rmSync(lockPath, { force: false });
    };
  }
  throw new Error("无法取得便携包启停锁；未修改任何 Host 或浏览器。");
}

function readLock(lockPath) {
  try { return JSON.parse(fs.readFileSync(lockPath, "utf8")); }
  catch { return undefined; }
}

module.exports = { acquireLifecycleLock, readLock };
