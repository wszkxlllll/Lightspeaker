import assert from "node:assert/strict";
import { test } from "node:test";
import { ExperienceCore } from "../../experience/core.js";
import { InMemoryExperienceStore } from "../../experience/store.js";
import { createExperienceAdapter, deriveIntent } from "../experience-adapter.js";
import type { ExperienceScopeKey } from "../experience-port.js";
import type { TaskView } from "../contracts.js";

const scope: ExperienceScopeKey = {
  authorizationSubject: "profile-anna",
  backendId: "edge-private",
  sourceId: "https://museum.example",
};

function completedTask(taskId: string, request: string, sourceUrl = "https://museum.example/visit?token=private"): TaskView {
  return {
    taskId,
    status: "succeeded",
    revision: 0,
    controlGeneration: 0,
    userRequest: request,
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
    lastResult: { outcome: "succeeded", text: "old answer must not be stored", checkedAt: Date.now(), source: "agent", sourceUrl },
  };
}

test("experience adapter learns a successful public read and retrieves only the same profile/backend/source", async () => {
  const core = new ExperienceCore(new InMemoryExperienceStore());
  const adapter = createExperienceAdapter({
    core,
    enabled: true,
    resolveScope: () => scope,
  });
  const first = completedTask("learn-1", "查官网开放时间");
  const resolved = await adapter.resolveScope?.({ taskId: first.taskId, pairingId: "new-session", task: first });
  assert.deepEqual(resolved, scope);
  await adapter.bindTask?.({ taskId: first.taskId, subjectKey: scope.authorizationSubject, scope });
  const learned = await adapter.recordSuccess?.({ task: first, scope, sourceOrigin: "https://museum.example", stages: [
    { action: "navigate", effect: "read", status: "executed", dispatched: true, verified: true },
    { action: "observe", effect: "read", status: "executed", dispatched: true, verified: true },
  ] });
  assert.equal(learned?.status, "stored");

  const next = { ...completedTask("next-1", "查官网哪天开放"), status: "active" as const, lastResult: undefined };
  await adapter.bindTask?.({ taskId: next.taskId, subjectKey: scope.authorizationSubject, scope });
  const same = await adapter.hintsForTask?.({ task: next, signal: new AbortController().signal, scope });
  assert.equal(same?.length, 1);
  assert.match(same?.[0]?.method ?? "", /open.*read/u);
  assert.equal(JSON.stringify(same).includes("old answer"), false);

  const unrelated = await adapter.hintsForTask?.({
    task: { ...next, taskId: "next-unrelated", userRequest: "查官网联系邮箱" },
    signal: new AbortController().signal,
    scope,
  });
  assert.deepEqual(unrelated, []);

  const wrongSource = await adapter.hintsForTask?.({
    task: { ...next, taskId: "next-wrong-source" },
    signal: new AbortController().signal,
    scope: { ...scope, sourceId: "https://other.example" },
  });
  assert.deepEqual(wrongSource, []);
});

test("experience adapter does not learn an unverified or non-public result", async () => {
  const core = new ExperienceCore(new InMemoryExperienceStore());
  const adapter = createExperienceAdapter({ core, enabled: true, resolveScope: () => scope });
  const task = completedTask("learn-blocked", "查官网开放时间");
  await adapter.bindTask?.({ taskId: task.taskId, subjectKey: scope.authorizationSubject, scope });
  await adapter.recordSuccess?.({ task: { ...task, lastResult: { outcome: "partial", text: "not verified", checkedAt: Date.now(), source: "agent" } }, scope, sourceOrigin: "https://museum.example" });
  await adapter.recordSuccess?.({ task, scope, sourceOrigin: "https://other.example" });
  const next = { ...task, taskId: "next-blocked", status: "active" as const, lastResult: undefined };
  await adapter.bindTask?.({ taskId: next.taskId, subjectKey: scope.authorizationSubject, scope });
  assert.deepEqual(await adapter.hintsForTask?.({ task: next, signal: new AbortController().signal, scope }), []);
});

test("experience adapter discards a hint that finishes after the lifecycle generation changed", async () => {
  let generation = 0;
  let release!: (value: readonly []) => void;
  const pending = new Promise<readonly []>((resolve) => { release = resolve; });
  const core = {
    async retrieve() { return pending; },
    async learn() { return { status: "rejected" as const, reason: "unused" }; },
  } as unknown as Pick<ExperienceCore, "learn" | "retrieve">;
  const adapter = createExperienceAdapter({ core, enabled: true, generation: () => generation, resolveScope: () => scope });
  const task = { ...completedTask("generation-task", "查官网开放时间"), status: "active" as const, lastResult: undefined };
  await adapter.bindTask?.({ taskId: task.taskId, subjectKey: scope.authorizationSubject, scope });
  const result = adapter.hintsForTask?.({ task, signal: new AbortController().signal, scope });
  generation = 1;
  release([]);
  assert.deepEqual(await result, []);
});

test("intent features stay within the core facet contract and keep long Chinese and English topics distinct", () => {
  const chinese = deriveIntent("请帮我查官网开放时间以及周末是否安排调整");
  const chineseNear = deriveIntent("查官网周末开放时间");
  const english = deriveIntent("please find the opening schedule for this weekend");
  assert.equal(chinese.facets.length <= 16, true);
  assert.equal(chineseNear.facets.length <= 16, true);
  assert.equal(english.facets.length <= 16, true);
  assert.equal(JSON.stringify(chinese).match(/[\u3400-\u9fff]/u), null);
  assert.notDeepEqual(chinese.facets, deriveIntent("查官网联系邮箱").facets);
});
