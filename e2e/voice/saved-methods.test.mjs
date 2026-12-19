import assert from "node:assert/strict";
import { test } from "node:test";
import { createSavedMethods, normalizePublicOrigin } from "../../web/saved-methods.js";

function session(overrides = {}) {
  return { deviceId: "device-1", sessionId: "session-1", sessionToken: "do-not-copy", csrfToken: "do-not-copy", ...overrides };
}

function snapshot(overrides = {}) {
  return {
    taskId: "task-1",
    status: "completed",
    controlPending: false,
    approval: undefined,
    scope: { maxEffect: "read", allowCommit: false },
    result: {
      outcome: "succeeded",
      verified: true,
      text: "公开页面的结果",
      sourceUrl: "https://public.example/en/hours?private-search=1#result",
    },
    ...overrides,
  };
}

function create(overrides = {}) {
  const methods = createSavedMethods(overrides);
  assert.equal(methods.setSnapshot({ snapshot: snapshot(), session: session() }).ok, true);
  return methods;
}

test("normalizes the existing result.sourceUrl to origin and discards query/hash", () => {
  assert.equal(normalizePublicOrigin("https://PUBLIC.example/en/hours?private=1#answer"), "https://public.example");
  assert.equal(normalizePublicOrigin("https://public.example:443/"), "https://public.example");
  assert.equal(normalizePublicOrigin("http://127.0.0.1/page"), undefined);
});

test("requires the existing completed read-only phone snapshot and paired session", () => {
  const statuses = [];
  const methods = createSavedMethods({ onStatus: (status) => statuses.push(status) });
  const missingScope = methods.setSnapshot({ snapshot: snapshot({ scope: undefined }), session: session() });
  assert.equal(missingScope.ok, false);
  assert.equal(missingScope.reason, "scope");
  assert.match(statuses.at(-1).message, /只查看范围/u);

  const missingSession = methods.setSnapshot({ snapshot: snapshot(), session: { deviceId: "device-1" } });
  assert.equal(missingSession.ok, false);
  assert.equal(missingSession.reason, "pairing");

  const draftSnapshot = methods.setSnapshot({ snapshot: snapshot({ scope: { maxEffect: "draft" } }), session: session() });
  assert.equal(draftSnapshot.ok, false);
  assert.equal(draftSnapshot.reason, "readOnly");
});

test("explicit confirmation stores only the public title and steps, never session or task data", () => {
  const methods = create();
  const notConfirmed = methods.saveDraft({ title: "查营业时间", steps: ["打开公开页面"], confirmPublic: false });
  assert.equal(notConfirmed.ok, false);
  assert.equal(notConfirmed.reason, "confirmation");

  const saved = methods.saveDraft({
    title: "查公开营业时间",
    steps: ["打开公开的营业时间页面", "读取当前页面的闭馆日"],
    confirmPublic: true,
    originalRequest: "不要保存原任务",
    answer: "不要保存答案",
    approvalId: "approval-private",
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(methods.list(), [{
    methodId: saved.method.methodId,
    origin: "https://public.example",
    title: "查公开营业时间",
    steps: ["打开公开的营业时间页面", "读取当前页面的闭馆日"],
  }]);
  const serialized = JSON.stringify(methods.list());
  assert.equal(serialized.includes("session-1"), false);
  assert.equal(serialized.includes("do-not-copy"), false);
  assert.equal(serialized.includes("approval-private"), false);
  assert.equal(serialized.includes("原任务"), false);
});

test("the user enters all reusable steps explicitly", () => {
  const methods = create();
  const empty = methods.saveDraft({ title: "公开目标", steps: "", confirmPublic: true });
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, "steps");
  const saved = methods.saveDraft({ title: "公开目标", steps: "打开公开入口\n读取当前页面", confirmPublic: true });
  assert.equal(saved.ok, true);
});

test("credential-like values, locators and URLs in the user-authored card are rejected", () => {
  const methods = create();
  for (const value of ["给 a@example.com 查公开页面", "使用 password: abc", "点击 css:#submit", "打开 https://public.example/page"]) {
    const result = methods.saveDraft({ title: value, steps: ["读取页面"], confirmPublic: true });
    assert.equal(result.ok, false, value);
  }
  const step = methods.saveDraft({ title: "公开目标", steps: ["点击 css:#visible"], confirmPublic: true });
  assert.equal(step.ok, false);
});

test("same paired page session reuses across tasks, while session/device changes clear methods", () => {
  const methods = create();
  const saved = methods.saveDraft({ title: "公开做法", steps: ["读公开页面"], confirmPublic: true });
  assert.equal(saved.ok, true);

  assert.equal(methods.setSnapshot({ snapshot: snapshot({ taskId: "task-2" }), session: session() }).ok, true);
  assert.equal(methods.list().length, 1);

  assert.equal(methods.setSnapshot({ snapshot: snapshot({ taskId: "task-3" }), session: session({ sessionId: "session-2" }) }).ok, true);
  assert.equal(methods.list().length, 0);
  methods.saveDraft({ title: "再次保存", steps: ["读公开页面"], confirmPublic: true });
  assert.equal(methods.setSnapshot({ snapshot: snapshot({ taskId: "task-4" }), session: session({ deviceId: "device-2", sessionId: "session-3" }) }).ok, true);
  assert.equal(methods.list().length, 0);
});

test("apply button is gated by the real applyToDraft callback and origin is isolated", async () => {
  const applied = [];
  const methods = createSavedMethods({ applyToDraft: (payload) => applied.push(payload) });
  assert.equal(methods.setSnapshot({ snapshot: snapshot(), session: session() }).ok, true);
  const saved = methods.saveDraft({ title: "公开做法", steps: ["读公开页面"], confirmPublic: true });
  assert.equal(saved.ok, true);
  assert.equal(methods.openApplyEditor(saved.method.methodId).ok, true);
  const appliedResult = await methods.applyDraft("查下周一是否开放", saved.method.methodId);
  assert.equal(appliedResult.ok, true);
  assert.equal(applied.length, 1);
  assert.match(applied[0].text, /^查下周一是否开放\n/u);
  assert.match(applied[0].text, /仅作为本次观察线索/u);
  assert.equal(applied[0].method.methodId, saved.method.methodId);
  assert.equal(applied[0].origin, "https://public.example");

  const other = methods.setSnapshot({
    snapshot: snapshot({ result: { ...snapshot().result, sourceUrl: "https://other.example/page" } }),
    session: session(),
  });
  assert.equal(other.ok, true);
  assert.equal(methods.list().length, 0);
});

test("without applyToDraft, reusable methods remain viewable/editable but cannot enter a draft", () => {
  const methods = create();
  const saved = methods.saveDraft({ title: "公开做法", steps: ["读公开页面"], confirmPublic: true });
  assert.equal(saved.ok, true);
  assert.equal(methods.openApplyEditor(saved.method.methodId).ok, false);
});

test("update/delete and explicit session clearing are local, reversible actions", () => {
  const methods = create();
  const saved = methods.saveDraft({ title: "旧目标", steps: ["旧步骤"], confirmPublic: true });
  assert.equal(saved.ok, true);
  const updated = methods.saveDraft({ title: "新目标", steps: ["新步骤"], confirmPublic: true }, saved.method.methodId);
  assert.equal(updated.ok, true);
  assert.equal(methods.list()[0].title, "新目标");
  assert.equal(methods.removeMethod(saved.method.methodId).ok, true);
  assert.equal(methods.list().length, 0);
  methods.saveDraft({ title: "再次保存", steps: ["公开步骤"], confirmPublic: true });
  methods.clearSession("session-revoked");
  assert.equal(methods.list().length, 0);
  assert.equal(methods.getState().eligible, false);
});
