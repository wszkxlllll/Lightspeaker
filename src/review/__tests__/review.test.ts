import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ReviewEngine,
  adaptEmailEvidence,
  adaptFormEvidence,
  createReviewPort,
  type ActionProposal,
  type SurfaceEvidence,
} from "../index.js";

const surface = { sessionId: "session-1", generation: "generation-1", origin: "http://mail.test", path: "/compose", revision: "r1" } as const;
const target = { kind: "mail-compose", identity: "draft-1", account: "sender@mail.test", proof: "stable-record" as const, displayName: "draft" };

function proposal(overrides: Partial<ActionProposal> = {}): ActionProposal {
  return {
    actionId: "action-1",
    operationId: "operation-1",
    description: "send one message",
    modelEffect: "commit",
    requestedOperation: "send",
    ...overrides,
  };
}

function email(overrides: Partial<Parameters<typeof adaptEmailEvidence>[0]> = {}): SurfaceEvidence {
  return adaptEmailEvidence({
    surface,
    target,
    account: "sender@mail.test",
    from: "sender@mail.test",
    recipients: ["person@example.test"],
    cc: [],
    bcc: [],
    replyTo: [],
    followupTo: [],
    subject: "Meeting",
    body: "The meeting is at 15:20.",
    attachments: [],
    observed: "commit",
    submitBoundary: "confirmed",
    automaticPersistence: "absent",
    control: { kind: "submit", enabled: true, located: true, activation: "click" },
    source: { kind: "dom", direct: true, authoritative: true },
    ...overrides,
  });
}

function commitInput(evidence: SurfaceEvidence, overrides: Partial<Parameters<ReviewEngine["prepare"]>[0]> = {}) {
  return {
    taskId: "task-1",
    revision: 1,
    proposal: proposal(),
    evidence,
    scope: { allowCommit: true },
    ...overrides,
  };
}

function readback(approvalId: string, channel: "button" | "voice" = "button") {
  return {
    approvalId,
    revision: 1,
    playbackId: "playback-1",
    completed: true,
    channel,
    ...(channel === "voice" ? { voiceEligible: true } : {}),
  } as const;
}

test("email evidence produces an audible complete confirmation while private binding stays private", () => {
  const engine = new ReviewEngine();
  const evidence = email();
  const result = engine.prepare(commitInput(evidence));
  assert.equal(result.status, "approval_required");
  if (result.status !== "approval_required") return;
  assert.equal(result.confirmation.completeness.complete, true);
  assert.ok(/person@example\.test/u.test(result.confirmation.speech.text));
  assert.ok(/The meeting is at 15:20/u.test(result.confirmation.speech.text));
  assert.equal(result.confirmation.speech.complete, true);
});

test("email confirmation is a Chinese structured card built from live fields and consequences", () => {
  const engine = new ReviewEngine();
  const previous = email({ body: "旧正文" });
  const evidence = email({
    body: "新正文",
    hiddenFields: [],
    consequences: [{ key: "notify", kind: "notification", label: "notify participants", value: true, publicValue: "参与者会收到通知", source: "application", status: "confirmed" }],
  });
  const result = engine.prepare({ ...commitInput(evidence), previousEvidence: previous });
  assert.equal(result.status, "approval_required");
  if (result.status !== "approval_required") return;
  const card = result.confirmation;
  assert.match(card.title, /请确认发送/u);
  assert.match(card.target.displayName, /邮件/u);
  assert.equal(card.fields.find((field) => field.key === "recipients")?.label, "收件人");
  assert.equal(card.fields.find((field) => field.key === "subject")?.label, "主题");
  assert.equal(card.differences.find((difference) => difference.key === "body")?.kind, "changed");
  assert.equal(card.consequences[0]?.status, "confirmed");
  assert.ok(card.speech.segments.some((segment) => segment.includes("变化")));
  assert.ok(card.speech.segments.some((segment) => segment.includes("附带后果")));
  assert.equal(card.speech.complete, true);
});

test("full-desktop visual confirmation is short, asks for a screen check, and does not echo an untrusted object", () => {
  const engine = new ReviewEngine();
  const evidence = {
    ...adaptFormEvidence({
      surface: { ...surface, origin: "windows-cua-desktop", path: "/desktop" },
      target: { kind: "windows-cua-desktop", identity: "desktop-target", proof: "form-instance", displayName: "Primary desktop" },
      fields: [
        { key: "cua.desktop", label: "授权桌面", value: "Primary desktop", publicValue: "Primary desktop", visibility: "public", source: "accessibility", stable: true },
        { key: "cua.confirmation.action", label: "本次操作", value: "屏幕坐标 (1558, 777)点击", publicValue: "屏幕坐标 (1558, 777)点击", visibility: "public", source: "accessibility", stable: true },
        { key: "cua.confirmation.note", label: "核对说明", value: "模型请求执行提交或写入操作；具体对象和后果尚未核实，请本人对照电脑画面确认", publicValue: "模型请求执行提交或写入操作；具体对象和后果尚未核实，请本人对照电脑画面确认", visibility: "public", source: "user", stable: true },
      ],
      facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
      control: { kind: "commit", enabled: true, located: true, activation: "click" },
      source: { kind: "accessibility", direct: true, authoritative: true },
    }),
    userConfirmable: true,
    userConfirmationBinding: "screen-binding",
  } satisfies SurfaceEvidence;
  const result = engine.prepare(commitInput(evidence, { proposal: proposal({ operationId: "desktop-send", description: "click the send control for jokersun" }) }));
  assert.equal(result.status, "approval_required");
  if (result.status !== "approval_required") return;
  assert.deepEqual(result.confirmation.speech.segments, [
    "电脑准备点击，尚未执行。",
    "请核对画面中的对象和操作，选择“确认执行”或“不执行”。",
  ]);
  assert.equal(result.confirmation.speech.complete, true);
  assert.ok(result.confirmation.speech.text.length < 180);
  assert.doesNotMatch(result.confirmation.speech.text, /windows-cua-desktop|Primary desktop|jokersun|1558|777|变化|附带后果/u);
  assert.match(result.confirmation.speech.text, /请核对画面中的对象和操作/u);
  assert.match(result.confirmation.speech.text, /确认执行/u);
  assert.match(result.confirmation.speech.text, /不执行/u);

  const keyEvidence = {
    ...evidence,
    fields: evidence.fields.map((field) => field.key === "cua.confirmation.action"
      ? { ...field, value: "当前焦点按下ENTER", publicValue: "当前焦点按下ENTER" }
      : field),
  } satisfies SurfaceEvidence;
  const keyResult = engine.prepare(commitInput(keyEvidence, { proposal: proposal({ operationId: "desktop-key" }) }));
  assert.equal(keyResult.status, "approval_required");
  if (keyResult.status === "approval_required") assert.match(keyResult.confirmation.speech.text, /电脑准备按键/u);
});

test("generic form confirmation splits a long public value into complete playback segments", () => {
  const engine = new ReviewEngine();
  const longBody = "正文".repeat(220);
  const evidence = adaptFormEvidence({
    surface: { ...surface, path: "/generic-form" },
    target: { kind: "record-form", identity: "record-1", proof: "stable-record", displayName: "客户记录" },
    fields: [
      { key: "recipient", label: "recipient", value: "person@example.test", publicValue: "person@example.test", visibility: "public", required: true },
      { key: "body", label: "body", value: longBody, publicValue: longBody, visibility: "public", required: true },
    ],
    facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
    control: { kind: "submit", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
  const result = engine.prepare(commitInput(evidence, { proposal: proposal({ operationId: "form-submit", requestedOperation: "submit" }) }));
  assert.equal(result.status, "approval_required");
  if (result.status !== "approval_required") return;
  const body = result.confirmation.fields.find((field) => field.key === "body");
  assert.equal(body?.truncated, undefined);
  assert.equal((body?.segments?.length ?? 0) > 1, true);
  assert.equal(result.confirmation.speech.complete, true);
  assert.match(result.confirmation.speech.text, /第1段/u);
});

test("a browser preview marked truncated is recovered from private evidence before approval", () => {
  const engine = new ReviewEngine();
  const longBody = "正文".repeat(220);
  const evidence = adaptFormEvidence({
    surface: { ...surface, path: "/browser-preview" },
    target: { kind: "record-form", identity: "record-preview", proof: "stable-record", displayName: "客户记录" },
    fields: [{ key: "body", label: "body", value: longBody, publicValue: longBody.slice(0, 300), publicValueTruncated: true, visibility: "public", required: true }],
    facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
    control: { kind: "submit", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
  const result = engine.prepare(commitInput(evidence, { proposal: proposal({ operationId: "preview-recovered" }) }));
  assert.equal(result.status, "approval_required");
  if (result.status !== "approval_required") return;
  assert.equal(result.confirmation.fields[0]?.truncated, undefined);
  assert.equal((result.confirmation.fields[0]?.segments?.length ?? 0) > 1, true);
  assert.equal(result.confirmation.speech.complete, true);
});

test("a model read label cannot lower a commit boundary, while ordinary read and draft remain allowed", () => {
  const engine = new ReviewEngine();
  const misclassified = engine.prepare(commitInput(email(), { proposal: proposal({ modelEffect: "read" }) }));
  assert.equal(misclassified.status, "approval_required");
  const unclassified = engine.prepare(commitInput(email(), { proposal: proposal({ operationId: "unclassified", modelEffect: "unknown" }) }));
  assert.equal(unclassified.status, "approval_required");

  const readEvidence = adaptFormEvidence({
    surface: { ...surface, path: "/search" },
    target: { kind: "search", identity: "query-1", proof: "form-instance" },
    fields: [{ key: "query", label: "query", value: "museum", publicValue: "museum", visibility: "public", required: true }],
    facts: { observed: "read", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "read", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
  const readResult = engine.prepare({ taskId: "task-read", revision: 1, proposal: proposal({ operationId: "read-1", modelEffect: "read", requestedOperation: "read" }), evidence: readEvidence, scope: { allowCommit: false } });
  assert.equal(readResult.status, "allowed");
  if (readResult.status === "allowed") assert.equal(readResult.effect, "read");

  const currentControlRead = adaptFormEvidence({
    surface: { ...surface, path: "/current-control" },
    target: { kind: "control", proof: "unknown" },
    fields: [],
    facts: { observed: "read", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "read", enabled: true, located: true },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
  const currentControlResult = engine.prepare({ taskId: "task-read-control", revision: 1, proposal: proposal({ operationId: "read-control", modelEffect: "read", requestedOperation: "read" }), evidence: currentControlRead, scope: { allowCommit: false } });
  assert.equal(currentControlResult.status, "allowed");

  const draftEvidence = adaptFormEvidence({
    surface: { ...surface, path: "/draft" },
    target: { kind: "form", identity: "form-1", proof: "form-instance" },
    fields: [{ key: "name", label: "name", value: "Ada", publicValue: "Ada", visibility: "public", required: true }],
    facts: { observed: "draft", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "draft", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
  const draftResult = engine.prepare({ taskId: "task-draft", revision: 1, proposal: proposal({ operationId: "draft-1", modelEffect: "draft", requestedOperation: "edit" }), evidence: draftEvidence, scope: { allowCommit: false } });
  assert.equal(draftResult.status, "allowed");
  if (draftResult.status === "allowed") assert.equal(draftResult.effect, "draft");

  const currentControlDraft = adaptFormEvidence({
    surface: { ...surface, path: "/current-draft" },
    target: { kind: "control", proof: "unknown" },
    fields: [{ key: "value", value: "Ada", visibility: "private", required: true }],
    facts: { observed: "draft", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "draft", enabled: true, located: true },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
  const currentControlDraftResult = engine.prepare({ taskId: "task-draft-control", revision: 1, proposal: proposal({ operationId: "draft-control", modelEffect: "draft", requestedOperation: "edit" }), evidence: currentControlDraft, scope: { allowCommit: false } });
  assert.equal(currentControlDraftResult.status, "allowed");
});

test("a read-only task scope blocks a commit even when the Host system switch is on", () => {
  const engine = new ReviewEngine();
  const result = engine.prepare(commitInput(email(), { scope: { allowCommit: true, maxEffect: "read" } }));
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.reasons.some((item) => item.code === "out_of_scope"), true);
});

test("an unknown live boundary is an evidence gap, not an out-of-scope approval", () => {
  const engine = new ReviewEngine();
  const unknownEvidence = adaptFormEvidence({
    surface: { ...surface, path: "/custom-action" },
    target: { kind: "control", proof: "unknown" },
    fields: [],
    facts: { observed: "unknown", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "none", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
  const result = engine.prepare({
    taskId: "task-unknown-boundary",
    revision: 1,
    proposal: proposal({ operationId: "unknown-boundary", modelEffect: "draft", requestedOperation: "edit" }),
    evidence: unknownEvidence,
    scope: { allowCommit: true, maxEffect: "commit" },
  });
  assert.equal(result.status, "needs_evidence");
  assert.equal(result.status === "needs_evidence" && result.reasons.some((item) => item.code === "unknown_effect"), true);
  if (result.status === "needs_evidence") assert.match(result.reasons.find((item) => item.code === "unknown_effect")?.detail ?? "", /will not be dispatched|independently proven equivalent operation/iu);

  const readOnly = engine.prepare({
    taskId: "task-unknown-boundary-read-only",
    revision: 1,
    proposal: proposal({ operationId: "unknown-boundary-read-only", modelEffect: "commit" }),
    evidence: unknownEvidence,
    scope: { allowCommit: false, maxEffect: "read" },
  });
  assert.equal(readOnly.status, "blocked");
  if (readOnly.status === "blocked") assert.equal(readOnly.reasons[0]?.code, "out_of_scope");
});

test("an adapter without explicit live provenance cannot authorize even a draft", () => {
  const evidence = adaptFormEvidence({
    surface: { ...surface, path: "/draft-no-provenance" },
    target: { kind: "form", identity: "form-2", proof: "form-instance" },
    fields: [{ key: "name", value: "Ada", visibility: "public", required: true }],
    facts: { observed: "draft", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "draft", enabled: true, located: true },
  });
  const result = new ReviewEngine().prepare({ taskId: "task-provenance", revision: 1, proposal: proposal({ operationId: "draft-no-provenance", modelEffect: "draft", requestedOperation: "edit" }), evidence, scope: { allowCommit: false } });
  assert.equal(result.status, "needs_evidence");
});

test("missing hidden fields, auto-save, and follow-up consequences fail closed", () => {
  const engine = new ReviewEngine();
  const hiddenRecipientMissing = engine.prepare(commitInput(email({ bcc: undefined })));
  assert.equal(hiddenRecipientMissing.status, "needs_evidence");
  const missing = engine.prepare(commitInput(email({ hiddenFields: [{ key: "serverFlag", value: undefined, visibility: "private", hidden: true, required: true }] })));
  assert.equal(missing.status, "needs_evidence");
  if (missing.status === "needs_evidence") assert.equal(missing.reasons.some((item) => item.code === "missing_required_field" && item.field === "serverFlag"), true);
  const hiddenAttached = engine.prepare(commitInput(email({ hiddenFields: [{ key: "antiCsrf", value: "secret-token", visibility: "private", hidden: true, required: true }] })));
  assert.equal(hiddenAttached.status, "needs_evidence");
  if (hiddenAttached.status === "needs_evidence") {
    assert.equal(hiddenAttached.reasons.some((item) => item.code === "uncertain_field" && item.field === "antiCsrf"), true);
    assert.equal(JSON.stringify(hiddenAttached).includes("secret-token"), false);
  }

  const autoSaved = engine.prepare({ ...commitInput(email({ observed: "draft", submitBoundary: "absent", automaticPersistence: "confirmed", control: { kind: "draft", enabled: true, located: true } })), proposal: proposal({ operationId: "auto-save", modelEffect: "draft", requestedOperation: "edit" }) });
  assert.equal(autoSaved.status, "approval_required");

  const unprovenCommit = engine.prepare(commitInput(email({ observed: "commit", submitBoundary: "absent", automaticPersistence: "absent", control: { kind: "none", enabled: false, located: false } })));
  assert.equal(unprovenCommit.status, "needs_evidence");

  const extraPrompt = engine.prepare(commitInput(email({ consequences: [{ kind: "notification", label: "notify participants", value: true, publicValue: "yes", source: "application", status: "confirmed", requiresSeparateDecision: true }] })));
  assert.equal(extraPrompt.status, "needs_evidence");
  if (extraPrompt.status === "needs_evidence") assert.equal(extraPrompt.reasons.some((item) => item.code === "separate_decision"), true);

  const uncertainConsequence = engine.prepare(commitInput(email({ consequences: [{ kind: "notification", label: "notify participants", value: true, publicValue: "maybe", source: "application", status: "possible" }] })));
  assert.equal(uncertainConsequence.status, "needs_evidence");
  if (uncertainConsequence.status === "needs_evidence") assert.equal(uncertainConsequence.reasons.some((item) => item.code === "uncertain_field"), true);
});

test("recipient replacement and corrected revision invalidate the old permit", () => {
  const engine = new ReviewEngine();
  const prepared = engine.prepare(commitInput(email()));
  assert.equal(prepared.status, "approval_required");
  if (prepared.status !== "approval_required") return;
  const decision = engine.decide({ approvalId: prepared.confirmation.approvalId, taskId: "task-1", operationId: "operation-1", revision: 1, decision: "approve", readback: readback(prepared.confirmation.approvalId) });
  assert.equal(decision.status, "approved");
  if (decision.status !== "approved") return;
  const changed = email({ recipients: ["new-person@example.test"] });
  const stale = engine.authorize(decision.permit, 1, changed);
  assert.equal(stale.status, "blocked");
  if (stale.status === "blocked") assert.equal(stale.reasons[0]?.code, "binding_changed");
  assert.equal(engine.authorize(decision.permit, 1, email()).status, "blocked");

  const second = engine.prepare(commitInput(email({ surface: { ...surface, revision: "r2" } })));
  assert.equal(second.status, "approval_required");
  if (second.status !== "approval_required") return;
  const approved = engine.decide({ approvalId: second.confirmation.approvalId, taskId: "task-1", operationId: "operation-1", revision: 1, decision: "approve", readback: readback(second.confirmation.approvalId) });
  assert.equal(approved.status, "approved");
  if (approved.status !== "approved") return;
  engine.invalidateTask("task-1", 2);
  assert.equal(engine.authorize(approved.permit, 2, email({ surface: { ...surface, revision: "r2" } })).status, "blocked");
});

test("unrelated refresh is allowed, but reject, replay, and non-eligible voice never dispatch", () => {
  const engine = new ReviewEngine();
  const prepared = engine.prepare(commitInput(email()));
  assert.equal(prepared.status, "approval_required");
  if (prepared.status !== "approval_required") return;
  const rejected = engine.decide({ approvalId: prepared.confirmation.approvalId, taskId: "task-1", operationId: "operation-1", revision: 1, decision: "reject", readback: readback(prepared.confirmation.approvalId) });
  assert.equal(rejected.status, "rejected");
  assert.equal(engine.decide({ approvalId: prepared.confirmation.approvalId, taskId: "task-1", operationId: "operation-1", revision: 1, decision: "approve", readback: readback(prepared.confirmation.approvalId) }).status, "blocked");

  const second = engine.prepare(commitInput(email({ surface: { ...surface, revision: "r3" }, control: { kind: "submit", enabled: true, located: true, activation: "keypress" } })));
  assert.equal(second.status, "approval_required");
  if (second.status !== "approval_required") return;
  const voiceBlocked = engine.decide({ approvalId: second.confirmation.approvalId, taskId: "task-1", operationId: "operation-1", revision: 1, decision: "approve", readback: { ...readback(second.confirmation.approvalId, "voice"), voiceEligible: false } });
  assert.equal(voiceBlocked.status, "blocked");
  const approved = engine.decide({ approvalId: second.confirmation.approvalId, taskId: "task-1", operationId: "operation-1", revision: 1, decision: "approve", readback: readback(second.confirmation.approvalId) });
  assert.equal(approved.status, "approved");
  if (approved.status !== "approved") return;
  const refreshed = email({ surface: { ...surface, generation: "capture-2", revision: "unrelated-refresh" }, control: { kind: "submit", enabled: true, located: true, activation: "keypress" } });
  assert.equal(engine.authorize(approved.permit, 1, refreshed).status, "authorized");
  assert.equal(engine.authorize(approved.permit, 1, refreshed).status, "blocked");
});

test("Review refuses a multi-step approval so the loop can authorize each item separately", () => {
  const engine = new ReviewEngine();
  const result = engine.prepare(commitInput(email(), { proposal: proposal({ steps: ["send", "notify"] }) }));
  assert.equal(result.status, "blocked");
  if (result.status === "blocked") assert.equal(result.reasons[0]?.code, "not_one_item");
});

test("the Host review factory fails closed until a structured live observation is supplied", async () => {
  const port = createReviewPort();
  const result = await port.evaluate({
    task: { taskId: "task-factory", revision: 1 },
    proposal: { steps: [{ id: "step-1", action: "click", effect: "commit", arguments: {}, target: {} }] },
  });
  assert.equal(result.kind, "observe");
});

