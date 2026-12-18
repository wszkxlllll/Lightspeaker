import { strict as assert } from "node:assert";
import { test } from "node:test";
import { BrowserExecutionPort } from "../port.js";

const task = { taskId: "task", status: "running", revision: 0, controlGeneration: 0 };
const proposal = { kind: "act" as const, taskId: "task", revision: 0, generation: 0, action: { steps: [{ id: "read", action: "click", arguments: {}, effect: "read" as const, target: { reference: "css:#read" } }] } };

test("formal execution port requires an authorized non-blank entry URL", async () => {
  const missing = await new BrowserExecutionPort({}).execute({ task, proposal, signal: new AbortController().signal });
  assert.equal(missing.status, "blocked");
  const blank = await new BrowserExecutionPort({ browserUrl: "about:blank", browserOrigins: [] }).execute({ task, proposal, signal: new AbortController().signal });
  assert.equal(blank.status, "blocked");
  assert.match(blank.reason ?? "", /authorization|blank/u);
});

test("read-only preparation requires an authorized source and does not invent a candidate action", async () => {
  const result = await new BrowserExecutionPort({}).prepareRead({
    taskId: task.taskId,
    revision: task.revision,
    controlGeneration: task.controlGeneration,
    request: { scope: "focused", query: "subject", maxElements: 4 },
    signal: new AbortController().signal,
  });
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /authorization|origin/u);
  assert.equal(result.receipt, undefined);
});

