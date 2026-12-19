import assert from "node:assert/strict";
import test from "node:test";
import { createTrustedExperienceManagement, type TrustedExperienceStore } from "../experience-management.js";
import { ExperienceCore } from "../../experience/core.js";
import { InMemoryExperienceStore } from "../../experience/store.js";
import { createExperienceAdapter } from "../experience-adapter.js";
import type { ExperienceScopeKey } from "../experience-port.js";
import type { TaskView } from "../contracts.js";

function store(initial: unknown = { enabled: false, items: [] }): TrustedExperienceStore & { state: unknown; calls: string[] } {
  const result = {
    state: initial,
    calls: [] as string[],
    getSnapshot() { result.calls.push("read"); return result.state; },
    setEnabled(enabled: boolean) { result.calls.push(enabled ? "enable" : "pause"); result.state = { ...(result.state as Record<string, unknown>), enabled }; return result.state; },
    clear() { result.calls.push("clear"); result.state = { enabled: false, items: [] }; return result.state; },
  };
  return result;
}

test("trusted experience management stays local and exposes a disabled empty state by default", async () => {
  const source = store();
  const management = createTrustedExperienceManagement(source);

  const remote = await management.handle({ method: "GET", path: "/api/management/experience", local: false });
  assert.equal(remote.status, 403);
  assert.deepEqual(source.calls, []);

  const initial = await management.handle({ method: "GET", path: "/api/management/experience", local: true });
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, { ok: true, enabled: false, items: [] });
});

test("only explicit enable, pause and clear actions reach the learning store", async () => {
  const source = store({
    enabled: false,
    updatedAt: "2026-12-19T12:00:00.000Z",
    items: [{ id: "mail", title: "安全的只读查询", summary: "先读当前页面再回答。", learnedAt: "2026-12-19T11:00:00.000Z", readOnlyTaskCount: 2, secret: "must not leave Host" }],
  });
  const management = createTrustedExperienceManagement(source);

  const enabled = await management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable" } });
  assert.equal(enabled.status, 200);
  assert.equal((enabled.body as { enabled: boolean }).enabled, true);
  assert.deepEqual(source.calls, ["enable"]);

  const paused = await management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "disable" } });
  assert.equal(paused.status, 200);
  assert.equal((paused.body as { enabled: boolean }).enabled, false);
  assert.deepEqual(source.calls, ["enable", "pause"]);

  const invalid = await management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", learned: "arbitrary write" } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(source.calls, ["enable", "pause"]);

  const cleared = await management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "delete" } });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body, { ok: true, enabled: false, items: [] });
  assert.deepEqual(source.calls, ["enable", "pause", "pause", "clear"]);
});

test("snapshot output is redacted to public learned facts", async () => {
  const source = store({
    enabled: true,
    items: [
      { id: "one", title: "标题\u0000", summary: "摘要\n第二行", learnedAt: "not-a-date", readOnlyTaskCount: -1, token: "private" },
      { title: "", summary: "" },
    ],
    privateLedger: "never expose",
  });
  const management = createTrustedExperienceManagement(source);
  const response = await management.handle({ method: "GET", path: "/api/management/experience", local: true });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    ok: true,
    enabled: true,
    items: [{ id: "one", title: "标题", summary: "摘要 第二行" }],
  });
});

test("missing production source is explicit instead of a fake writable memory", async () => {
  const management = createTrustedExperienceManagement(undefined);
  const response = await management.handle({ method: "GET", path: "/api/management/experience", local: true });
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { error: { code: "EXPERIENCE_UNAVAILABLE", message: "本机经验服务尚未接入；当前不会读取或写入任何经验。" } });
});

test("delete prefers the store's atomic clear-and-disable operation", async () => {
  const calls: string[] = [];
  const management = createTrustedExperienceManagement({
    getSnapshot: () => ({ enabled: false, items: [] }),
    setEnabled: () => { calls.push("setEnabled"); return { enabled: false, items: [] }; },
    clear: () => { calls.push("clear"); return { enabled: false, items: [] }; },
    clearAndDisable: () => { calls.push("clearAndDisable"); return { enabled: false, items: [] }; },
  });
  const response = await management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "clear" } });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ["clearAndDisable"]);
});

test("management enable drives the real adapter: learn a read-only success and reuse it", async () => {
  const core = new ExperienceCore(new InMemoryExperienceStore(), { clock: { now: () => 1_700_000_000_000 } });
  let enabled = false;
  const scope: ExperienceScopeKey = {
    authorizationSubject: "private-profile",
    backendId: "edge",
    sourceId: "https://museum.example.test",
  };
  const adapter = createExperienceAdapter({ core, enabled: () => enabled, resolveScope: () => scope });
  const stages = [
    { action: "navigate", effect: "read", status: "executed", dispatched: true, verified: true },
    { action: "observe", effect: "read", status: "executed", dispatched: true, verified: true },
  ] as const;
  const snapshot = async () => ({
    enabled,
    items: (await core.list(true)).map((method) => ({
      id: method.id,
      title: "已验证的只读做法",
      summary: method.stages.map((stage) => stage.action).join(" → "),
      learnedAt: new Date(method.updatedAt).toISOString(),
      readOnlyTaskCount: method.evidenceCount,
    })),
  });
  const source: TrustedExperienceStore = {
    getSnapshot: snapshot,
    async setEnabled(next) { enabled = next; return snapshot(); },
    async clear() {
      for (const method of await core.list(true)) await core.remove(method.id);
      enabled = false;
      return snapshot();
    },
  };
  const management = createTrustedExperienceManagement(source);
  const task: TaskView = {
    taskId: "management-learn",
    status: "succeeded",
    revision: 0,
    controlGeneration: 0,
    userRequest: "查官网开放时间",
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
    lastResult: { outcome: "succeeded", sourceUrl: "https://museum.example.test/visit?private=drop" },
  };
  await adapter.recordSuccess?.({ task, scope, sourceOrigin: scope.sourceId, stages });
  assert.equal((await core.list()).length, 0);

  const enabledResponse = await management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable" } });
  assert.equal(enabledResponse.status, 200);
  assert.equal(enabled, true);
  await adapter.bindTask?.({ taskId: task.taskId, subjectKey: scope.authorizationSubject, scope });
  await adapter.recordSuccess?.({ task, scope, sourceOrigin: scope.sourceId, stages });
  assert.equal((await core.list()).length, 1);

  const listed = await management.handle({ method: "GET", path: "/api/management/experience", local: true });
  assert.equal(listed.status, 200);
  assert.equal((listed.body as { items: readonly unknown[] }).items.length, 1);
  const nextTask: TaskView = { ...task, taskId: "management-reuse", status: "active", lastResult: undefined, userRequest: "查官网哪天开放" };
  await adapter.bindTask?.({ taskId: nextTask.taskId, subjectKey: scope.authorizationSubject, scope });
  const reused = await adapter.hintsForTask?.({ task: nextTask, scope, signal: new AbortController().signal });
  assert.equal(reused?.length, 1);
  assert.equal(reused?.[0]?.sourceOrigin, scope.sourceId);
  assert.match(reused?.[0]?.method ?? "", /现场复查/u);
});
