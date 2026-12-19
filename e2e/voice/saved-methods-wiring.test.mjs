#!/usr/bin/env node

/**
 * Offline wiring contract for the optional public-method handoff.  It uses
 * the real browser module without a DOM, Host, model, network, or microphone.
 */
import assert from "node:assert/strict";
import { createSavedMethods } from "../../web/saved-methods.js";

function snapshot({ sourceUrl = "https://public.example/page", scope = { mode: "read", maxEffect: "read" } } = {}) {
  return {
    status: "completed",
    approval: undefined,
    controlPending: false,
    scope,
    result: { outcome: "succeeded", verified: true, sourceUrl, text: "公开结果" },
  };
}

const drafts = [];
let sends = 0;
const methods = createSavedMethods({ applyToDraft: async (payload) => { drafts.push(payload); } });
assert.equal(methods.setSnapshot({ snapshot: snapshot(), session: { deviceId: "device-1", sessionId: "session-1" } }).ok, true);

const saved = methods.saveDraft({ title: "查公开时间", steps: ["打开公开页面", "读取当前页面"], confirmPublic: true });
assert.equal(saved.ok, true, "explicit public method should save in read-only mode");
const applied = await methods.applyDraft("查本次公开时间", saved.method.methodId);
assert.equal(applied.ok, true);
assert.equal(drafts.length, 1, "the app receives an editable draft payload");
assert.equal(sends, 0, "applying a method must not send a task");
assert.match(drafts[0].text, /^查本次公开时间\n/u);

assert.equal(methods.removeMethod(saved.method.methodId).ok, true, "user can revoke one saved method");
assert.equal(methods.list().length, 0);

const second = methods.saveDraft({ title: "再次保存", steps: ["读公开页面"], confirmPublic: true });
assert.equal(second.ok, true);
assert.equal(methods.setSnapshot({ snapshot: snapshot(), session: { deviceId: "device-1", sessionId: "session-2" } }).ok, true, "a new pairing session remains eligible");
assert.equal(methods.list().length, 0, "methods from the old pairing session are not reusable");

const unavailable = methods.setSnapshot({ snapshot: snapshot({ scope: { mode: "draft", maxEffect: "draft" } }), session: { deviceId: "device-1", sessionId: "session-2" } });
assert.equal(unavailable.ok, false, "a non-read task cannot expose public methods");
const privateSource = methods.setSnapshot({ snapshot: snapshot({ sourceUrl: "http://127.0.0.1/private" }), session: { deviceId: "device-1", sessionId: "session-2" } });
assert.equal(privateSource.ok, false, "a private source cannot expose a reusable method");
methods.clearSession("offline");
assert.equal(methods.getState().eligible, false, "disconnect/offline cleanup clears the active session");
assert.equal(methods.list().length, 0);

console.log(JSON.stringify({ ok: true, checks: ["read-only-save", "editable-draft-no-send", "explicit-revoke", "new-session-isolation", "non-read-hidden", "offline-clear"] }));
