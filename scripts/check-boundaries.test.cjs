const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { checkBoundaries } = require("./check-boundaries.cjs");

function fixture(files) {
  const root = mkdtempSync(join(require("node:os").tmpdir(), "lightspeaker-boundaries-"));
  for (const [relative, source] of Object.entries(files)) {
    const file = join(root, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source, "utf8");
    assert.equal(readFileSync(file, "utf8"), source, `fixture must remain UTF-8: ${relative}`);
  }
  return {
    root,
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function assertBoundaryFailure(files, expected) {
  const value = fixture(files);
  try {
    const failures = checkBoundaries({ root: value.root });
    assert.ok(failures.some((item) => item.includes(expected)), `expected boundary failure containing ${expected}; got ${failures.join(" | ")}`);
  } finally {
    value.close();
  }
}

test("interaction rejects Agent and Execution implementations", () => {
  assertBoundaryFailure({
    "src/interaction/port.ts": 'import { AgentLoop } from "../agent/loop.js";\nimport { SerialExecutor } from "../execution/serial-executor.js";\n',
  }, "Interaction cannot import implementation");
});

test("interaction keeps the existing public Task type contract", () => {
  const value = fixture({
    "src/interaction/port.ts": 'import type { AgentTaskMemory } from "../agent/contracts.js";\nimport type { PublicTaskContinuation } from "../task/types.js";\n',
  });
  try {
    assert.deepEqual(checkBoundaries({ root: value.root }), []);
  } finally {
    value.close();
  }
});

test("phone presentation modules cannot reach Node core or Host facts", () => {
  assertBoundaryFailure({
    "web/result-handoff.js": 'import { TaskState } from "../src/task/types.js";\n',
  }, "web module must use only web-local imports");
  assertBoundaryFailure({
    "web/mobile-feedback.js": 'import { HostRuntime } from "../src/host/runtime.js";\n',
  }, "web module must use only web-local imports");
});

test("Host cannot import a web module, and Task/Review cannot import Agent or UI", () => {
  assertBoundaryFailure({
    "src/host/server.ts": 'import page from "../../web/app.js";\n',
  }, "Host must compose web assets without importing web code");
  assertBoundaryFailure({
    "src/task/index.ts": 'import type { AgentTaskMemory } from "../agent/contracts.js";\n',
  }, "Task cannot import upper-layer implementation");
  assertBoundaryFailure({
    "src/review/engine.ts": 'import view from "../../web/app.js";\n',
  }, "review cannot import web or UI implementation");
});

test("local web presentation contracts remain valid", () => {
  const value = fixture({
    "web/mobile-feedback.js": 'export const value = 1;\n',
    "web/mobile-feedback-presenter.js": 'import { value } from "./mobile-feedback.js";\nexport { value };\n',
    "web/result-handoff.js": 'export const handoff = true;\n',
  });
  try {
    assert.deepEqual(checkBoundaries({ root: value.root }), []);
  } finally {
    value.close();
  }
});
