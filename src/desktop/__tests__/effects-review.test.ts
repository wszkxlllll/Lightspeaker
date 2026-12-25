import assert from "node:assert/strict";
import { test } from "node:test";
import { adaptFormEvidence } from "../../review/adapters.js";
import type { SurfaceEvidence } from "../../review/contracts.js";
import { DesktopReviewPort } from "../review.js";
import type { DesktopHostFacade } from "../facade.js";
import type { HostConfig } from "../../host/config.js";
import { createSecureEntry } from "../../host/secure-entry.js";
import type { ReviewContext, TaskView } from "../../host/contracts.js";

const config: HostConfig = {
  backend: "cua-effects",
  host: "127.0.0.1",
  port: 4780,
  model: "test",
  dataDir: "test-data",
  browserMode: "headless",
  maxTurns: 4,
  openBrowser: false,
  checkOnly: false,
  approvedOrigins: [],
  phoneOrigin: "http://127.0.0.1:4780",
  secureEntry: createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 4780, publicOrigin: "http://127.0.0.1:4780" }),
  allowCommit: true,
};

const task: TaskView = {
  taskId: "desktop-effects-task",
  status: "active",
  revision: 0,
  controlGeneration: 0,
  scope: { maxEffect: "read", allowCommit: false, explicit: true },
};

function readEvidence(): SurfaceEvidence {
  return adaptFormEvidence({
    surface: { sessionId: "desktop-session", generation: "frame-1", origin: "windows-cua", path: "/desktop", revision: "frame-1" },
    target: { kind: "windows-cua-desktop", identity: "desktop-frame", proof: "stable-record", displayName: "当前桌面" },
    fields: [],
    facts: { observed: "read", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "read", enabled: true, located: true, activation: "click" },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function commitEvidence(): SurfaceEvidence {
  return adaptFormEvidence({
    surface: { sessionId: "desktop-session", generation: "frame-commit", origin: "windows-cua", path: "/desktop", revision: "frame-commit" },
    target: { kind: "windows-cua-desktop", identity: "desktop-frame", proof: "stable-record", displayName: "当前桌面" },
    fields: [{ key: "cua.confirmation.body", value: "controlled value", publicValue: "controlled value", visibility: "public", required: true }],
    facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
    control: { kind: "commit", enabled: true, located: true, activation: "click" },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function e2bDraftEvidence(): SurfaceEvidence {
  return adaptFormEvidence({
    surface: { sessionId: "e2b-session", generation: "e2b-frame", origin: "e2b://desktop", path: "/desktop", revision: "e2b-frame" },
    target: { kind: "e2b-desktop", identity: "e2b-frame", proof: "stable-record", displayName: "isolated E2B Desktop" },
    fields: [],
    facts: { observed: "draft", submitBoundary: "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: "draft", enabled: true, located: true, activation: "click" },
    source: { kind: "application", direct: true, authoritative: true },
  });
}

function screenCommitEvidence(binding: string): SurfaceEvidence {
  return {
    ...adaptFormEvidence({
      surface: { sessionId: "desktop-session", generation: "screen-frame", origin: "windows-cua-desktop", path: "/desktop", revision: "desktop-frame" },
      target: { kind: "windows-cua-desktop", identity: "desktop-target", proof: "stable-record", displayName: "Primary desktop" },
      fields: [
        { key: "cua.desktop", label: "授权桌面", value: "Primary desktop", publicValue: "Primary desktop", visibility: "public", source: "accessibility", stable: true },
        { key: "cua.confirmation.action", label: "本次操作", value: "屏幕坐标 (20, 20)点击", publicValue: "屏幕坐标 (20, 20)点击", visibility: "public", source: "accessibility", stable: true },
      ],
      facts: { observed: "commit", submitBoundary: "confirmed", automaticPersistence: "absent", consequences: [] },
      control: { kind: "commit", enabled: true, located: true, activation: "click" },
      source: { kind: "accessibility", direct: true, authoritative: true },
    }),
    userConfirmable: true,
    userConfirmationBinding: binding,
  };
}

test("Desktop Review exposes the live ordinary effect to Host instead of retaining model unknown", async () => {
  const facade = {
    capabilities: () => ({ backendId: "cua-effects", version: "test", observe: { scopes: ["workspace"], supportsText: true, supportsStructured: true, supportsScreenshot: true }, actions: [{ name: "click", description: "click", effects: ["read", "unknown", "commit"], target: "either", inputSchema: { type: "object" } }] }),
    inspect: async () => ({ observationId: "frame-1", live: true, evidence: readEvidence() }),
  } as unknown as DesktopHostFacade;
  const review = new DesktopReviewPort(facade, config);
  const proposal: ReviewContext["proposal"] = {
    kind: "act",
    taskId: task.taskId,
    revision: task.revision,
    generation: task.controlGeneration,
    action: { steps: [{ id: "open-details", action: "click", effect: "unknown", arguments: { x: 20, y: 20 }, target: { coordinates: [20, 20] } }] },
  };
  const result = await review.evaluate({ task, proposal, signal: new AbortController().signal });
  assert.equal(result.kind, "allow");
  if (result.kind === "allow") assert.equal(result.effect, "read");
});

test("Desktop Review revokes a decided commit when the task write scope changes", async () => {
  const commitTask: TaskView = { ...task, taskId: "desktop-effects-revoke", scope: { maxEffect: "commit", allowCommit: true, explicit: true } };
  const facade = {
    capabilities: () => ({ backendId: "cua-effects", version: "test", observe: { scopes: ["workspace"], supportsText: true, supportsStructured: true, supportsScreenshot: true }, actions: [{ name: "click", description: "click", effects: ["read", "unknown", "commit"], target: "either", inputSchema: { type: "object" } }] }),
    inspect: async () => ({ observationId: "frame-commit", live: true, evidence: commitEvidence() }),
  } as unknown as DesktopHostFacade;
  const review = new DesktopReviewPort(facade, config);
  const proposal: ReviewContext["proposal"] = {
    kind: "act",
    taskId: commitTask.taskId,
    revision: commitTask.revision,
    generation: commitTask.controlGeneration,
    action: { steps: [{ id: "commit", action: "click", effect: "unknown", arguments: { x: 20, y: 20 }, target: { coordinates: [20, 20] } }] },
  };
  const pending = await review.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(pending.kind, "approval");
  if (pending.kind !== "approval") return;
  assert.equal((await review.decide({ task: commitTask, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } })).accepted, true);
  const revokedTask: TaskView = { ...commitTask, scope: { maxEffect: "read", allowCommit: false, explicit: true } };
  const proposalSteps = (proposal.action as { readonly steps: readonly unknown[] }).steps;
  const canonical = { ...proposal, action: { steps: [{ ...(proposalSteps[0] as Record<string, unknown>), effect: "commit" as const }] } };
  const blocked = await review.evaluate({ task: revokedTask, proposal: canonical, signal: new AbortController().signal });
  assert.equal(blocked.kind, "stop");
  if (blocked.kind === "stop") assert.equal(blocked.reason, "DESKTOP_TASK_WRITE_SCOPE_NOT_CURRENT");
});

test("E2B live draft evidence cannot be downgraded to a read by the model label", async () => {
  const facade = {
    capabilities: () => ({ backendId: "e2b-effects", version: "test", observe: { scopes: ["workspace"], supportsText: false, supportsStructured: false, supportsScreenshot: true }, actions: [{ name: "click", description: "click", effects: ["read", "draft", "commit", "unknown"], target: "coordinates", inputSchema: { type: "object" } }] }),
    inspect: async () => ({ observationId: "e2b-frame", live: true, evidence: e2bDraftEvidence() }),
  } as unknown as DesktopHostFacade;
  const review = new DesktopReviewPort(facade, config);
  const readTask: TaskView = { ...task, taskId: "e2b-effects-read", scope: { maxEffect: "read", allowCommit: false, explicit: true } };
  const proposal: ReviewContext["proposal"] = {
    kind: "act",
    taskId: readTask.taskId,
    revision: readTask.revision,
    generation: readTask.controlGeneration,
    action: { steps: [{ id: "coordinate-click", action: "click", effect: "read", arguments: { x: 20, y: 20 }, target: { coordinates: [20, 20] } }] },
  };
  const result = await review.evaluate({ task: readTask, proposal, signal: new AbortController().signal });
  assert.equal(result.kind, "stop");
  if (result.kind === "stop") assert.match(result.reason, /scope|effect/u);
});

test("full-desktop human confirmation tolerates a changed frame but keeps window, action, and replay gates", async () => {
  const commitTask: TaskView = { ...task, taskId: "desktop-screen-binding", scope: { maxEffect: "commit", allowCommit: true, explicit: true } };
  const facade = {
    capabilities: () => ({ backendId: "cua-screen", version: "test", observe: { scopes: ["workspace"], supportsText: false, supportsStructured: false, supportsScreenshot: true }, actions: [{ name: "click", description: "click", effects: ["commit"], target: "coordinates", inputSchema: { type: "object" } }] }),
    inspect: async () => ({ observationId: "screen-frame", live: true, evidence: screenCommitEvidence("frame-binding") }),
  } as unknown as DesktopHostFacade;
  const proposal: ReviewContext["proposal"] = {
    kind: "act",
    taskId: commitTask.taskId,
    revision: commitTask.revision,
    generation: commitTask.controlGeneration,
    action: { steps: [{ id: "send", action: "click", effect: "commit", arguments: { x: 20, y: 20 }, target: { coordinates: [20, 20] } }] },
  };
  const review = new DesktopReviewPort(facade, config);
  const pending = await review.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(pending.kind, "approval");
  if (pending.kind !== "approval") return;
  const decision = await review.decide({ task: commitTask, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
  assert.equal(decision.accepted, true);
  const allowed = await review.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(allowed.kind, "allow");
  if (allowed.kind !== "allow") return;
  const permit = allowed.permit;
  assert.equal((await review.authorize({ task: commitTask, step: (proposal.action as { steps: readonly unknown[] }).steps[0], permit, evidence: screenCommitEvidence("frame-binding") })).authorized, true);
  assert.equal((await review.authorize({ task: commitTask, step: (proposal.action as { steps: readonly unknown[] }).steps[0], permit, evidence: screenCommitEvidence("frame-binding") })).authorized, false);

  const windowReview = new DesktopReviewPort(facade, config);
  const windowPending = await windowReview.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(windowPending.kind, "approval");
  if (windowPending.kind !== "approval") return;
  const windowDecision = await windowReview.decide({ task: commitTask, approvalId: windowPending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
  assert.equal(windowDecision.accepted, true);
  const windowAllowed = await windowReview.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(windowAllowed.kind, "allow");
  if (windowAllowed.kind !== "allow") return;
  const windowBlocked = await windowReview.authorize({ task: commitTask, step: (proposal.action as { steps: readonly unknown[] }).steps[0], permit: windowAllowed.permit, evidence: screenCommitEvidence("other-foreground") });
  assert.equal(windowBlocked.authorized, false);

  const actionReview = new DesktopReviewPort(facade, config);
  const actionPending = await actionReview.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(actionPending.kind, "approval");
  if (actionPending.kind !== "approval") return;
  const actionDecision = await actionReview.decide({ task: commitTask, approvalId: actionPending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
  assert.equal(actionDecision.accepted, true);
  const actionAllowed = await actionReview.evaluate({ task: commitTask, proposal, signal: new AbortController().signal });
  assert.equal(actionAllowed.kind, "allow");
  if (actionAllowed.kind !== "allow") return;
  const changedStep = { ...(proposal.action as { steps: readonly Record<string, unknown>[] }).steps[0], arguments: { x: 21, y: 20 }, target: { coordinates: [21, 20] } };
  const actionBlocked = await actionReview.authorize({ task: commitTask, step: changedStep, permit: actionAllowed.permit, evidence: screenCommitEvidence("frame-binding") });
  assert.equal(actionBlocked.authorized, false);
  assert.equal(actionBlocked.reason, "DESKTOP_APPROVED_STEP_CHANGED");
});
