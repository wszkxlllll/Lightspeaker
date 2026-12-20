import assert from "node:assert/strict";
import { test } from "node:test";
import { adaptFormEvidence } from "../../review/adapters.js";
import type { SurfaceEvidence } from "../../review/contracts.js";
import { BrowserReviewPort } from "../review-port.js";
import type { HostConfig } from "../config.js";
import { createSecureEntry } from "../secure-entry.js";
import type { HostBrowserFacade } from "../browser-port.js";
import type { ReviewContext, ReviewDecision, TaskView } from "../contracts.js";

const config: HostConfig = {
  host: "127.0.0.1",
  port: 4780,
  model: "test",
  dataDir: "test-data",
  browserMode: "headless",
  maxTurns: 4,
  openBrowser: false,
  checkOnly: false,
  approvedOrigins: ["http://form.test"],
  phoneOrigin: "http://127.0.0.1:4780",
  secureEntry: createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 4780, publicOrigin: "http://127.0.0.1:4780" }),
  browserUrl: "http://form.test",
  allowCommit: true,
};

const baseTask: TaskView = { taskId: "task-port", status: "waiting_approval", revision: 1, controlGeneration: 0, scope: { maxEffect: "commit", allowCommit: true, explicit: true } };

function commitEvidence(overrides: Partial<Parameters<typeof adaptFormEvidence>[0]> = {}): SurfaceEvidence {
  return adaptFormEvidence({
    surface: { sessionId: "page-1", generation: "capture-1", origin: "http://form.test", path: "/compose", revision: "r1" },
    target: { kind: "record-form", identity: "record-1", proof: "stable-record", displayName: "record" },
    fields: [
      { key: "recipient", label: "recipient", value: "person@example.test", publicValue: "person@example.test", visibility: "public", required: true },
      { key: "body", label: "body", value: "hello", publicValue: "hello", visibility: "public", required: true },
      { key: "hidden-option", label: "hidden option", value: "off", publicValue: "off", visibility: "private", hidden: true, required: true },
    ],
    facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
    control: { kind: "submit", enabled: true, located: true, activation: "click" },
    source: { kind: "dom", direct: true, authoritative: true },
    ...overrides,
  });
}

function readEvidence(): SurfaceEvidence {
  return adaptFormEvidence({
    surface: { sessionId: "page-1", generation: "capture-read", origin: "http://form.test", path: "/search", revision: "r1" },
    target: { kind: "control", proof: "unknown" },
    fields: [],
    facts: { observed: "read", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "read", enabled: true, located: true },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function action(effect: "read" | "draft" | "commit" = "commit", id = "send-1") {
  return { kind: "act" as const, taskId: baseTask.taskId, revision: baseTask.revision, generation: baseTask.controlGeneration, action: { steps: [{ id, action: effect === "read" ? "click" : "submit", effect, arguments: {}, target: { reference: "control:1" } }] } };
}

function context(task: TaskView, proposal = action()): ReviewContext {
  return { task, proposal };
}

function fakeBrowser(current: () => SurfaceEvidence | Error): HostBrowserFacade {
  return { evidenceFor: async () => { const value = current(); if (value instanceof Error) throw value; return value; } } as unknown as HostBrowserFacade;
}

function stepFor(proposal = action()): unknown {
  return (proposal.action as { steps: readonly unknown[] }).steps[0];
}

async function decide(port: BrowserReviewPort, task: TaskView, approvalId: string, decision: "approve" | "reject" = "approve") {
  return port.decide({ task, approvalId, decision, channel: "button", readback: { completed: true } });
}

test("approval is only handed to execution after a fresh unchanged re-read", async () => {
  let current = commitEvidence();
  const port = new BrowserReviewPort(fakeBrowser(() => current), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  const decision = await decide(port, baseTask, first.approval.approvalId);
  assert.deepEqual(decision, { accepted: true });
  const allowed = await port.evaluate(context(baseTask));
  assert.equal(allowed.kind, "allow");
  if (allowed.kind === "allow") {
    assert.equal(typeof (allowed.permit as { approvalId?: unknown }).approvalId, "string");
    const final = await port.authorize({ task: baseTask, step: stepFor(), permit: allowed.permit, evidence: current });
    assert.deepEqual(final, { authorized: true });
  }

  // The one-shot engine permit and the port handoff are both consumed.
  const replay = await port.evaluate(context(baseTask));
  assert.equal(replay.kind, "approval");
});

test("Host approval carries the structured public confirmation card", async () => {
  const port = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const result = await port.evaluate(context(baseTask));
  assert.equal(result.kind, "approval");
  if (result.kind !== "approval") return;
  assert.match(result.approval.summary, /请确认/u);
  assert.equal(result.approval.confirmation?.title, "请确认提交操作");
  assert.equal(result.approval.confirmation?.fields.find((field) => field.key === "recipient")?.label, "收件人");
  assert.equal(result.approval.confirmation?.target.displayName.includes("record"), true);
  assert.ok(result.approval.confirmation?.speech.segments.length);
});

test("Host card differences come from successive live evidence, not the model step", async () => {
  let current = commitEvidence();
  const port = new BrowserReviewPort(fakeBrowser(() => current), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  current = commitEvidence({ fields: [
    { key: "recipient", label: "recipient", value: "changed@example.test", publicValue: "changed@example.test", visibility: "public", required: true },
    { key: "body", label: "body", value: "hello", publicValue: "hello", visibility: "public", required: true },
    { key: "hidden-option", label: "hidden option", value: "off", publicValue: "off", visibility: "private", hidden: true, required: true },
  ] });
  const second = await port.evaluate(context(baseTask));
  assert.equal(second.kind, "approval");
  if (second.kind === "approval") assert.equal(second.approval.confirmation?.differences.find((difference) => difference.key === "recipient")?.kind, "changed");
});

test("recipient or hidden-field changes after approval stop before dispatch", async () => {
  let current = commitEvidence();
  const port = new BrowserReviewPort(fakeBrowser(() => current), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId)).accepted, true);
  current = commitEvidence({ fields: [
    { key: "recipient", label: "recipient", value: "new@example.test", publicValue: "new@example.test", visibility: "public", required: true },
    { key: "body", label: "body", value: "hello", publicValue: "hello", visibility: "public", required: true },
    { key: "hidden-option", label: "hidden option", value: "on", publicValue: "on", visibility: "private", hidden: true, required: true },
  ] });
  const allowed = await port.evaluate(context(baseTask));
  assert.equal(allowed.kind, "allow");
  if (allowed.kind === "allow") {
    const blocked = await port.authorize({ task: baseTask, step: stepFor(), permit: allowed.permit, evidence: current });
    assert.equal(blocked.authorized, false);
  }
});

test("a changed model step cannot reuse the approved operation id", async () => {
  let current = commitEvidence();
  const port = new BrowserReviewPort(fakeBrowser(() => current), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId)).accepted, true);
  const changedStep = { ...action("commit", "send-1"), action: { steps: [{ id: "send-1", action: "submit", effect: "commit" as const, arguments: { recipient: "other@example.test" }, target: { reference: "control:2" } }] } };
  const blocked = await port.evaluate(context(baseTask, changedStep));
  assert.equal(blocked.kind, "stop");
  if (blocked.kind === "stop") assert.equal(blocked.reason, "APPROVED_STEP_CHANGED");
});

test("an unrelated refresh and activation path change preserve the approved business binding", async () => {
  let current = commitEvidence();
  const port = new BrowserReviewPort(fakeBrowser(() => current), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId)).accepted, true);
  current = commitEvidence({ surface: { ...current.surface, generation: "capture-2", revision: "unrelated-refresh" }, control: { kind: "submit", enabled: true, located: true, activation: "keypress" } });
  const allowed = await port.evaluate(context(baseTask));
  assert.equal(allowed.kind, "allow");
  if (allowed.kind === "allow") assert.deepEqual(await port.authorize({ task: baseTask, step: stepFor(), permit: allowed.permit, evidence: current }), { authorized: true });
});

test("rejection is scoped to its revision and a revised request can be approved again", async () => {
  const port = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId, "reject")).accepted, true);
  assert.equal((await port.evaluate(context(baseTask))).kind, "stop");

  const revisedTask = { ...baseTask, revision: 2, status: "active" };
  const revised = await port.evaluate(context(revisedTask));
  assert.equal(revised.kind, "approval");
});

test("a paused control generation invalidates a previously approved permit", async () => {
  const port = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId)).accepted, true);
  const paused = { ...baseTask, controlGeneration: 1, status: "paused" };
  const result = await port.evaluate(context(paused));
  assert.equal(result.kind, "approval");
});

test("decision channel and real readback are required; an ineligible voice attempt can be corrected", async () => {
  const port = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const first = await port.evaluate(context(baseTask));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  const missingContext = await port.decide({ task: baseTask, approvalId: first.approval.approvalId, decision: "approve" });
  assert.deepEqual(missingContext, { accepted: false, reason: "DECISION_READBACK_REQUIRED" });
  const voiceMissingPlayback = await port.decide({ task: baseTask, approvalId: first.approval.approvalId, decision: "approve", channel: "voice", readback: { completed: true, voiceEligible: true } });
  assert.equal(voiceMissingPlayback.accepted, false);
  const voice = await port.decide({ task: baseTask, approvalId: first.approval.approvalId, decision: "approve", channel: "voice", readback: { playbackId: "playback-real", completed: true, voiceEligible: true } });
  assert.equal(voice.accepted, true);
});

test("ordinary read and draft evidence stays usable while an unproven commit asks for evidence", async () => {
  const readPort = new BrowserReviewPort(fakeBrowser(() => readEvidence()), { ...config, allowCommit: false });
  const read = await readPort.evaluate(context(baseTask, action("read", "read-1")));
  assert.equal(read.kind, "allow");

  const unprovenCommit = adaptFormEvidence({
    ...commitEvidence(),
    target: { kind: "control", proof: "unknown" },
    facts: { observed: "commit", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "none", enabled: false, located: false },
  });
  const commitPort = new BrowserReviewPort(fakeBrowser(() => unprovenCommit), config);
  const result = await commitPort.evaluate(context(baseTask, action("commit", "unproven-commit")));
  assert.equal(result.kind, "observe");
});

test("a model draft with an unknown live boundary asks for evidence despite a commit-capable task scope", async () => {
  const unknown = adaptFormEvidence({
    surface: { sessionId: "page-1", generation: "capture-unknown", origin: "http://form.test", path: "/custom-action", revision: "r1" },
    target: { kind: "control", proof: "unknown" },
    fields: [],
    facts: { observed: "unknown", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "none", enabled: true, located: true },
    source: { kind: "dom", direct: true, authoritative: true },
  });
  const port = new BrowserReviewPort(fakeBrowser(() => unknown), config);
  const result = await port.evaluate(context(baseTask, action("draft", "unknown-boundary")));
  assert.equal(result.kind, "observe");
  if (result.kind === "observe") assert.match(result.reason, /effect|write boundary/iu);
});

test("a live commit boundary canonicalizes a mislabeled read before approval replay", async () => {
  const current = commitEvidence();
  const port = new BrowserReviewPort(fakeBrowser(() => current), config);
  const mislabeled = action("read", "mislabeled-submit");
  const first = await port.evaluate(context(baseTask, mislabeled));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId)).accepted, true);

  // HostRuntime promotes the replayed step to the effect proven by Review.
  // The original read-labelled step must not be treated as a changed action.
  const canonicalBase = action("read", "mislabeled-submit");
  const canonical = { ...canonicalBase, action: { steps: [{ ...canonicalBase.action.steps[0], effect: "commit" as const }] } };
  const allowed = await port.evaluate(context(baseTask, canonical));
  assert.equal(allowed.kind, "allow");
  if (allowed.kind !== "allow") return;
  assert.deepEqual(await port.authorize({ task: baseTask, step: stepFor(canonical), permit: allowed.permit, evidence: current }), { authorized: true });
});

test("legacy or unspecified task scope cannot inherit the Host write switch", async () => {
  const port = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const legacyTask: TaskView = { ...baseTask, scope: undefined };
  const result = await port.evaluate(context(legacyTask));
  assert.equal(result.kind, "stop");
  const readPort = new BrowserReviewPort(fakeBrowser(() => readEvidence()), config);
  const read = await readPort.evaluate(context(legacyTask, action("read", "legacy-read")));
  assert.equal(read.kind, "allow");
});

test("task write scope is intersected with the system cap and target allowance", async () => {
  const systemReadOnly = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), { ...config, allowCommit: false });
  const denied = await systemReadOnly.evaluate(context(baseTask));
  assert.equal(denied.kind, "stop");

  const targetLimited = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const limitedTask: TaskView = { ...baseTask, scope: { maxEffect: "commit", allowCommit: true, explicit: true, allowedTargetKinds: ["other-form"] } };
  const limited = await targetLimited.evaluate(context(limitedTask));
  assert.equal(limited.kind, "stop");
});

test("a permit cannot cross from one business operation to another in the same task version", async () => {
  const port = new BrowserReviewPort(fakeBrowser(() => commitEvidence()), config);
  const first = await port.evaluate(context(baseTask, action("commit", "send-a")));
  assert.equal(first.kind, "approval");
  if (first.kind !== "approval") return;
  assert.equal((await decide(port, baseTask, first.approval.approvalId)).accepted, true);
  const allowedA = await port.evaluate(context(baseTask, action("commit", "send-a")));
  assert.equal(allowedA.kind, "allow");
  if (allowedA.kind !== "allow") return;
  const crossed = await port.authorize({ task: baseTask, step: stepFor(action("commit", "send-b")), permit: allowedA.permit, evidence: commitEvidence() });
  assert.equal(crossed.authorized, false);
  assert.equal(crossed.reason, "APPROVAL_NOT_CURRENT");
});
