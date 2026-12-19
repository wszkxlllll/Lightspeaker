import assert from "node:assert/strict";
import { test } from "node:test";
import { TaskExperienceCoordinator } from "../task-experience.js";
import type { TaskView } from "../contracts.js";
import type { ExperiencePort, ExperienceScopeKey } from "../experience-port.js";

const scope: ExperienceScopeKey = { authorizationSubject: "profile", backendId: "edge", sourceId: "https://museum.example" };

function task(taskId: string, status: string, outcome?: string): TaskView {
  return {
    taskId,
    status,
    revision: 0,
    controlGeneration: 0,
    userRequest: "查官网开放时间",
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
    ...(outcome === undefined ? {} : { lastResult: { outcome, text: "result", checkedAt: Date.now(), source: "agent", sourceUrl: "https://museum.example/page" } }),
  };
}

test("TaskExperienceCoordinator clears cancelled and failed terminal records", async () => {
  const experience: ExperiencePort = { enabled: true, resolveScope: () => scope, bindTask() {}, hintsForTask: async () => [] };
  const coordinator = new TaskExperienceCoordinator({ experience });
  await coordinator.bindTask(task("cancelled", "active"), "pair");
  assert.equal(coordinator.size(), 1);
  coordinator.terminal(task("cancelled", "cancelled"));
  assert.equal(coordinator.size(), 0);
  await coordinator.bindTask(task("failed", "active"), "pair");
  coordinator.terminal(task("failed", "failed"));
  assert.equal(coordinator.size(), 0);
});

test("TaskExperienceCoordinator safely drops validation exceptions and clears after terminal write", async () => {
  let writes = 0;
  const experience: ExperiencePort = {
    enabled: true,
    resolveScope: () => scope,
    bindTask() {},
    validateTask: async () => { throw new Error("pairing revoked"); },
    recordSuccess: async () => { writes += 1; return { status: "stored" as const }; },
  };
  const coordinator = new TaskExperienceCoordinator({ experience });
  const completed = task("completed", "succeeded", "succeeded");
  await coordinator.bindTask(completed, "pair");
  coordinator.appendStage(completed, { action: "navigate", effect: "read", status: "executed", dispatched: true, verified: true });
  coordinator.appendStage(completed, { action: "read", effect: "read", status: "executed", dispatched: true, verified: true });
  assert.deepEqual(await coordinator.hintsFor({ ...completed, status: "active", lastResult: undefined }, new AbortController().signal), undefined);
  await coordinator.finish(completed);
  assert.equal(writes, 0);
  assert.equal(coordinator.size(), 0);
});
