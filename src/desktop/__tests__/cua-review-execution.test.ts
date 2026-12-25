import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CuaDesktopDriver } from "../cua/driver.js";
import type { CuaSdkDriver, CuaSdkModule, CuaSdkToolResult } from "../cua/types.js";
import { createDesktopBackendFactory } from "../../host/desktop-backend.js";
import type { HostConfig } from "../../host/config.js";
import type { TaskPort, TaskView } from "../../host/contracts.js";
import { createTaskPort } from "../../task/index.js";

const PNG_100X80 = (() => {
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  bytes.writeUInt32BE(100, 16);
  bytes.writeUInt32BE(80, 20);
  return bytes.toString("base64");
})();

class FakeCuaDriver implements CuaSdkDriver {
  readonly calls: { name: string; input: Record<string, unknown> }[] = [];
  elements: readonly Record<string, unknown>[] = [];
  desktopImage = PNG_100X80;
  desktopRevision = 1;

  async metadata(): Promise<Record<string, unknown>> { return { driverVersion: "0.76.2" }; }
  async startSession(): Promise<void> {}
  async endSession(): Promise<void> {}
  async shutdown(): Promise<void> {}
  uniffiDestroy(): void {}

  async callTool(name: string, argumentsJson: string): Promise<CuaSdkToolResult> {
    const input = JSON.parse(argumentsJson) as Record<string, unknown>;
    this.calls.push({ name, input });
    if (name === "get_desktop_state") {
      return {
        isError: false,
        degraded: false,
        structuredJson: JSON.stringify({ complete: true, display_id: "primary", desktop_revision: this.desktopRevision, elements: this.elements }),
        images: [{ mimeType: "image/png", dataBase64: this.desktopImage }],
      };
    }
    return { isError: false, degraded: false, structuredJson: JSON.stringify({ action: { completed: true } }) };
  }
}

const config: HostConfig = {
  backend: "cua-test",
  host: "127.0.0.1",
  port: 4780,
  model: "test",
  dataDir: "E:\\Lightspeaker-Acceptance-20261220\\cua-review",
  browserMode: "headless",
  maxTurns: 4,
  openBrowser: false,
  checkOnly: true,
  approvedOrigins: [],
  phoneOrigin: "http://127.0.0.1:4780",
  allowCommit: true,
};

const task: TaskView = {
  taskId: "cua-review-task",
  status: "running",
  revision: 0,
  controlGeneration: 0,
  userRequest: "点击当前桌面上的提交按钮",
  scope: { maxEffect: "commit", allowCommit: true, explicit: true },
  facts: [],
};

function taskPort(): TaskPort {
  return {
    async create() { return task; },
    async view() { return task; },
    async command() { return { accepted: true, view: task }; },
    async recordIntent() {},
    async recordReceipt() {},
  };
}

function createSession(fake: FakeCuaDriver, currentTask: TaskView = task, currentTaskPort: TaskPort = taskPort()) {
  const sdk: CuaSdkModule = {
    CuaDriver: { connect: () => fake },
    StartSessionInput: { new: (value) => value },
    EndSessionInput: { new: (value) => value },
  };
  const driver = new CuaDesktopDriver({
    driverExecutablePath: "C:\\acceptance\\cua-driver.exe",
    sdkEntryPath: "C:\\acceptance\\sdk.js",
    desktopMode: true,
    sessionLabel: "cua-review",
    allowCoordinateInput: true,
    sdkLoader: async () => sdk,
    driverFactory: () => fake,
  });
  return createDesktopBackendFactory({
    id: "cua-test",
    descriptor: { id: "lightspeaker-cua-test", version: "test", kind: "native" },
    expectedIsolation: "authorized-host-target",
    createDriver: async () => driver,
  }).create({ config, task: currentTaskPort });
}

function proposalForStep(step: { id: string; action: string; arguments: Record<string, unknown>; effect: "read" | "draft" | "commit" | "unknown"; target: Record<string, unknown> }, currentTask: TaskView = task) {
  return {
    kind: "act" as const,
    taskId: currentTask.taskId,
    revision: currentTask.revision,
    generation: currentTask.controlGeneration,
    action: { steps: [step] },
  };
}

function clickProposal(effect: "commit" | "unknown" = "commit", currentTask: TaskView = task) {
  return proposalForStep({ id: "submit", action: "click", arguments: { x: 40, y: 50 }, effect, target: { coordinates: [40, 50] } }, currentTask);
}

test("formal CUA Review approval reaches Execution when the live UIA marker proves commit", async () => {
  const fake = new FakeCuaDriver();
  fake.elements = [{ role: "Button", label: "提交", enabled: true, frame: { x: 0, y: 0, width: 100, height: 80 }, effect: "commit", submit_boundary: "confirmed" }];
  const session = await createSession(fake);
  try {
    await session.execution.observe?.({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const proposal = clickProposal("commit");
    const pending = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(pending.kind, "approval", pending.kind === "observe" ? pending.reason : undefined);
    if (pending.kind !== "approval") return;
    const decided = await session.review.decide?.({ task, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const allowed = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(allowed.kind, "allow");
    const result = await session.execution.execute({ task, proposal, permit: allowed.kind === "allow" ? allowed.permit : undefined, signal: new AbortController().signal });
    assert.equal(result.status, "executed", result.reason);
    assert.ok(fake.calls.some((call) => call.name === "click"));
    assert.ok(result.observation);
    assert.notEqual((result.observation as { observationId?: string }).observationId, undefined);
  } finally {
    await session.close();
  }
});

test("formal CUA Review offers one explicit screen confirmation for a visual commit without claiming verification", async () => {
  const fake = new FakeCuaDriver();
  fake.elements = [{ role: "Edit", label: "正文", value: "private editor value", enabled: true, frame: { x: 0, y: 0, width: 100, height: 80 } }];
  const session = await createSession(fake);
  try {
    await session.execution.observe?.({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const proposal = clickProposal("commit");
    const decision = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(decision.kind, "approval");
    if (decision.kind !== "approval") return;
    assert.ok(decision.approval.confirmation?.fields.some((field) => field.label === "核对说明"));
    assert.equal(decision.approval.confirmation?.fields.some((field) => field.label === "正文" || field.value.includes("private editor value")), false);
    assert.match(decision.approval.summary, /核对|确认/u);
    assert.equal(fake.calls.some((call) => call.name === "click"), false);
    const decided = await session.review.decide?.({ task, approvalId: decision.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const allowed = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(allowed.kind, "allow");
    const result = await session.execution.execute({ task, proposal, permit: allowed.kind === "allow" ? allowed.permit : undefined, signal: new AbortController().signal });
    assert.equal(result.status, "executed", result.reason);
    assert.equal(fake.calls.filter((call) => call.name === "click").length, 1);
    const shortcutCommit = proposalForStep({ id: "shortcut-commit", action: "press", arguments: { key: "a", modifiers: ["ctrl"] }, effect: "commit", target: { reference: "current-focus" } });
    const shortcutDecision = await session.review.evaluate({ task, proposal: shortcutCommit, signal: new AbortController().signal });
    assert.equal(shortcutDecision.kind, "approval");
    if (shortcutDecision.kind === "approval") {
      const voice = await session.review.decide?.({ task, approvalId: shortcutDecision.approval.approvalId, decision: "approve", channel: "voice", readback: { completed: true, playbackId: "screen-confirm-voice", voiceEligible: true } });
      assert.equal(voice?.accepted, false);
      assert.equal(voice?.reason, "DESKTOP_SCREEN_CONFIRM_BUTTON_REQUIRED");
      const rejected = await session.review.decide?.({ task, approvalId: shortcutDecision.approval.approvalId, decision: "reject", channel: "text" });
      assert.equal(rejected?.accepted, true);
      const afterReject = await session.review.evaluate({ task, proposal: shortcutCommit, signal: new AbortController().signal });
      assert.equal(afterReject.kind, "stop");
    }
  } finally {
    await session.close();
  }
});

test("formal CUA Review dispatches ordinary pure-visual click, type, and safe shortcut", async () => {
  const fake = new FakeCuaDriver();
  const session = await createSession(fake);
  try {
    await session.execution.observe?.({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const proposals = [
      proposalForStep({ id: "right-click", action: "click", arguments: { x: 40, y: 50, button: "right" }, effect: "read", target: { coordinates: [40, 50] } }),
      proposalForStep({ id: "focused-type", action: "type", arguments: { text: "replacement", focus: "current" }, effect: "draft", target: { reference: "current-focus" } }),
      proposalForStep({ id: "select-all", action: "press", arguments: { key: "a", modifiers: ["ctrl"] }, effect: "draft", target: { reference: "current-focus" } }),
    ];
    for (const proposal of proposals) {
      const decision = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
      assert.equal(decision.kind, "allow", `${proposal.action}:${decision.kind}:${decision.kind === "observe" || decision.kind === "stop" ? decision.reason : ""}`);
      const result = await session.execution.execute({ task, proposal, permit: decision.kind === "allow" ? decision.permit : undefined, signal: new AbortController().signal });
      assert.equal(result.status, "executed", String((proposal.action.steps[0] as { action?: unknown }).action ?? "action"));
    }
    assert.ok(fake.calls.some((call) => call.name === "click" && call.input.button === "right"));
    assert.ok(fake.calls.some((call) => call.name === "type_text" && call.input.text === "replacement"));
    assert.ok(fake.calls.some((call) => call.name === "hotkey" && JSON.stringify(call.input.keys) === JSON.stringify(["ctrl", "a"])));
    assert.equal(fake.calls.filter((call) => call.name === "click" && call.input.button === undefined).length, 0);
  } finally {
    await session.close();
  }
});

test("full-desktop Enter keeps the declared effect instead of being downgraded to read", async () => {
  const fake = new FakeCuaDriver();
  const session = await createSession(fake);
  try {
    await session.execution.observe?.({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const readEnter = proposalForStep({ id: "enter-read", action: "press", arguments: { key: "ENTER" }, effect: "read", target: { reference: "current-focus" } });
    const draftEnter = proposalForStep({ id: "enter-draft", action: "press", arguments: { key: "ENTER" }, effect: "draft", target: { reference: "current-focus" } });
    const commitEnter = proposalForStep({ id: "enter-commit", action: "press", arguments: { key: "ENTER" }, effect: "commit", target: { reference: "current-focus" } });
    const unknownEnter = proposalForStep({ id: "enter-unknown", action: "press", arguments: { key: "ENTER" }, effect: "unknown", target: { reference: "current-focus" } });
    assert.equal((await session.review.evaluate({ task, proposal: readEnter, signal: new AbortController().signal })).kind, "allow");
    assert.equal((await session.review.evaluate({ task, proposal: draftEnter, signal: new AbortController().signal })).kind, "allow");
    assert.equal((await session.review.evaluate({ task, proposal: commitEnter, signal: new AbortController().signal })).kind, "approval");
    assert.notEqual((await session.review.evaluate({ task, proposal: unknownEnter, signal: new AbortController().signal })).kind, "allow");
    assert.equal(fake.calls.some((call) => call.name === "press_key" || call.name === "hotkey"), false);
  } finally {
    await session.close();
  }
});

test("screen confirmation survives unrelated frame changes while the approved foreground/action stay bound", async () => {
  const fake = new FakeCuaDriver();
  const session = await createSession(fake);
  try {
    await session.execution.observe?.({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const proposal = clickProposal("commit");
    const pending = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(pending.kind, "approval");
    if (pending.kind !== "approval") return;
    const decided = await session.review.decide?.({ task, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const allowed = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(allowed.kind, "allow");
    fake.desktopRevision = 2;
    const result = await session.execution.execute({ task, proposal, permit: allowed.kind === "allow" ? allowed.permit : undefined, signal: new AbortController().signal });
    assert.equal(result.status, "executed");
    assert.equal(fake.calls.some((call) => call.name === "click"), true);
  } finally {
    await session.close();
  }
});

test("screen confirmation rejects a changed approved action on the same task binding", async () => {
  const fake = new FakeCuaDriver();
  const session = await createSession(fake);
  try {
    await session.execution.observe?.({ task, proposal: { kind: "observe", taskId: task.taskId, revision: 0, generation: 0, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const proposal = clickProposal("commit");
    const pending = await session.review.evaluate({ task, proposal, signal: new AbortController().signal });
    assert.equal(pending.kind, "approval");
    if (pending.kind !== "approval") return;
    const decided = await session.review.decide?.({ task, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const changed = proposalForStep({ id: "submit", action: "click", arguments: { x: 41, y: 51 }, effect: "commit", target: { coordinates: [41, 51] } });
    const decision = await session.review.evaluate({ task, proposal: changed, signal: new AbortController().signal });
    assert.equal(decision.kind, "stop");
    if (decision.kind === "stop") assert.match(decision.reason, /APPROVED_STEP_CHANGED|approval|changed/iu);
    assert.equal(fake.calls.some((call) => call.name === "click"), false);
  } finally {
    await session.close();
  }
});

test("formal CUA Execution records a real Task intent before dispatch", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-cua-intent-"));
  const realTaskPort = createTaskPort({ config: { dataDir: directory, allowCommit: true } });
  const currentTask = await realTaskPort.create({ text: "提交当前桌面动作", pairingId: "local-host", scope: { maxEffect: "commit", allowCommit: true, explicit: true } }) as unknown as TaskView;
  const fake = new FakeCuaDriver();
  fake.elements = [{ role: "Button", label: "提交", enabled: true, frame: { x: 0, y: 0, width: 100, height: 80 }, effect: "commit", submit_boundary: "confirmed" }];
  const session = await createSession(fake, currentTask, realTaskPort as unknown as TaskPort);
  try {
    await session.execution.observe?.({ task: currentTask, proposal: { kind: "observe", taskId: currentTask.taskId, revision: currentTask.revision, generation: currentTask.controlGeneration, request: { scope: "workspace" } }, signal: new AbortController().signal });
    const proposal = clickProposal("commit", currentTask);
    const pending = await session.review.evaluate({ task: currentTask, proposal, signal: new AbortController().signal });
    assert.equal(pending.kind, "approval");
    if (pending.kind !== "approval") return;
    await realTaskPort.requestApproval?.(currentTask.taskId, pending.approval);
    const taskDecision = await realTaskPort.command({ type: "approve", taskId: currentTask.taskId, commandId: "approve-cua-intent", pairingId: "local-host", approvalId: pending.approval.approvalId });
    assert.equal(taskDecision.accepted, true, taskDecision.reason);
    const decided = await session.review.decide?.({ task: currentTask, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const allowed = await session.review.evaluate({ task: currentTask, proposal, signal: new AbortController().signal });
    assert.equal(allowed.kind, "allow");
    const result = await session.execution.execute({ task: currentTask, proposal, permit: allowed.kind === "allow" ? allowed.permit : undefined, signal: new AbortController().signal });
    assert.equal(result.status, "executed", result.reason);
    assert.ok(fake.calls.some((call) => call.name === "click"));
  } finally {
    await session.close();
    realTaskPort.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
