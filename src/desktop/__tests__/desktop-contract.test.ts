import assert from "node:assert/strict";
import test from "node:test";
import { adaptSurfaceEvidence } from "../../review/adapters.js";
import { buildProviderRequest } from "../../agent/context.js";
import { createDesktopBackendFactory } from "../../host/desktop-backend.js";
import type { HostConfig, } from "../../host/config.js";
import type { HostBackendFactoryContext } from "../../host/backend-contracts.js";
import type { TaskPort, TaskView } from "../../host/contracts.js";
import type { GuiBackendCapabilities } from "../../provider/contracts.js";
import { validateDesktopDriverContract, type DesktopActionResult, type DesktopDriver, type DesktopInspection, type DesktopObservation, type DesktopVerification } from "../contracts.js";
import { DesktopExecutionPort } from "../execution.js";
import { DesktopHostFacade } from "../facade.js";

const baseTask: TaskView = {
  taskId: "desktop-contract-task",
  status: "running",
  revision: 0,
  controlGeneration: 0,
  userRequest: "在专用编辑器中查看并修改文本",
  scope: { maxEffect: "read", allowCommit: false, explicit: true, allowedTargetKinds: ["editor"] },
  facts: [],
};

function config(allowCommit = false): HostConfig {
  return {
    backend: "desktop-test",
    host: "127.0.0.1",
    port: 4780,
    model: "test",
    dataDir: "E:\\Lightspeaker-Acceptance-20261220\\desktop-contract",
    browserMode: "headless",
    maxTurns: 4,
    openBrowser: false,
    checkOnly: true,
    approvedOrigins: [],
    phoneOrigin: "http://127.0.0.1:4780",
    allowCommit,
  };
}

class FakeDesktopDriver implements DesktopDriver {
  public readonly environmentId = "fake-desktop-environment";
  public readonly safety = {
    targeting: "explicit-single-target" as const,
    isolation: "authorized-host-target" as const,
    coordinateMode: "viewport" as const,
    coordinateSpace: "fake-window",
    preDispatchCheck: true as const,
    postDispatchVerification: true as const,
    keyPolicy: "capability-declared" as const,
    forbiddenOperations: [] as const,
  };
  public observes = 0;
  public inspections = 0;
  public executions = 0;
  public verifications = 0;
  public closed = false;
  public nextStatus: DesktopActionResult["status"] = "performed";
  public nextReason: string | undefined;
  public nextReceiptTargetKind: "desktop" | "window" | undefined;
  public omitAfter = false;
  public inspectionObservationIds: string[] = [];
  public stopResult: { confirmed: boolean; reason?: string } = { confirmed: true };

  public capabilities(): GuiBackendCapabilities {
    return {
      backendId: "fake-desktop",
      version: "test",
      observe: { scopes: ["focused", "page"] as const, supportsText: true, supportsStructured: true, supportsScreenshot: true, screenshotDescription: "fake authorized target" },
      actions: [
        { name: "click", description: "click current control", inputSchema: { type: "object", additionalProperties: false, properties: { button: { enum: ["left", "right"] }, clickCount: { type: "integer", minimum: 1, maximum: 2 } } }, effects: ["read", "draft", "commit", "unknown"] as const, target: "reference" as const },
        { name: "type", description: "type into current editor", inputSchema: { type: "object", additionalProperties: false, properties: { text: { type: "string" }, mode: { enum: ["replace", "append", "insert"] } }, required: ["text"] }, effects: ["draft"] as const, target: "reference" as const },
        { name: "press", description: "press a declared key or combination", inputSchema: { type: "object", additionalProperties: false, properties: { key: { type: "string" }, modifiers: { type: "array", items: { type: "string" } } }, required: ["key"] }, effects: ["read"] as const, target: "reference" as const },
        { name: "drag", description: "drag between two current controls", inputSchema: { type: "object", additionalProperties: false, properties: {} }, effects: ["draft"] as const, target: "dual" as const },
      ],
    } as GuiBackendCapabilities;
  }

  public async observe(): Promise<DesktopObservation> {
    this.observes += 1;
    return observation(`observation-${this.observes}`);
  }

  public async inspect(input: { readonly step: { readonly effect: string }; readonly observation: DesktopObservation }): Promise<DesktopInspection> {
    this.inspections += 1;
    this.inspectionObservationIds.push(input.observation.observationId);
    return { observationId: input.observation.observationId, live: true, evidence: evidence(input.step.effect) };
  }

  public async execute(input: { readonly observation: DesktopObservation }): Promise<DesktopActionResult> {
    this.executions += 1;
    const after = observation(`${input.observation.observationId}:after`);
    const status = this.nextStatus;
    return {
      status,
      operationId: `driver-operation-${this.executions}`,
      observationId: input.observation.observationId,
      before: input.observation,
      ...(status === "performed" && !this.omitAfter ? { after } : {}),
      receipt: {
        driver: status,
        ...(this.nextReceiptTargetKind === undefined ? {} : { target: { kind: this.nextReceiptTargetKind } }),
        ...(status === "not-dispatched" ? { status: "not-dispatched" } : {}),
      },
      ...(this.nextReason === undefined ? (status === "failed" ? { reason: "driver outcome is unknown" } : {}) : { reason: this.nextReason }),
    };
  }

  public async verify(input: { readonly execution: DesktopActionResult }): Promise<DesktopVerification> {
    this.verifications += 1;
    return { status: "confirmed", result: { actualText: "read back from fake editor", source: input.execution.after?.observationId ?? "none" } };
  }

  public async stop(): Promise<{ confirmed: boolean; reason?: string }> { return this.stopResult; }
  public async close(): Promise<void> { this.closed = true; }
}

function observation(id: string): DesktopObservation {
  return {
    observationId: id,
    environmentId: "fake-desktop-environment",
    target: { kind: "editor", displayName: "专用编辑器", identity: "editor-instance-1", proof: "form-instance" },
    mode: "hybrid",
    scope: "window",
    summary: "专用编辑器 · fake target",
    fields: {
      "desktop:control:0": { reference: "desktop-ref:editor-instance-1", role: "edit", name: "正文", value: "before" },
    },
    complete: true,
    capturedAt: new Date(0).toISOString(),
    viewport: { width: 1_280, height: 720, coordinateSpace: "fake-window" },
    screenshot: { mediaType: "image/png", dataBase64: "desktop-image", width: 1_280, height: 720 },
  };
}

function evidence(effect: string) {
  const isCommit = effect === "commit";
  const isDraft = effect === "draft";
  return adaptSurfaceEvidence({
    kind: "generic",
    surface: { sessionId: "fake-desktop-environment", generation: "observation-generation", origin: "desktop://fake", path: "/editor", revision: "editor-instance-1" },
    target: { kind: "editor", displayName: "专用编辑器", identity: "editor-instance-1", proof: "form-instance" },
    fields: [{ key: "content", label: "正文", value: "before", publicValue: "before", visibility: "public", source: "accessibility", required: isCommit, stable: true }],
    requiredFields: isCommit ? ["content"] : [],
    facts: { observed: isCommit ? "commit" : isDraft ? "draft" : "read", submitBoundary: isCommit ? "confirmed" : "absent", automaticPersistence: "absent", consequences: [] },
    control: { kind: isCommit ? "submit" : isDraft ? "draft" : "read", enabled: true, located: true, activation: "click" },
    source: { kind: "accessibility", direct: true, authoritative: true },
  });
}

function taskPort(current: TaskView, intents: unknown[], receipts: unknown[], failActionReceipts = false, intentResult?: { accepted: boolean; reason?: string }): TaskPort {
  return {
    async create() { return current; },
    async view() { return current; },
    async command() { return { accepted: true, view: current }; },
    async recordIntent(_taskId, intent) { intents.push(intent); return intentResult; },
    async recordReceipt(_taskId, receipt) {
      if (failActionReceipts && typeof receipt === "object" && receipt !== null && (receipt as { kind?: unknown }).kind === "desktop-action") throw new Error("simulated SQLite receipt failure");
      receipts.push(receipt);
    },
  };
}

function context(task: TaskPort, driver: FakeDesktopDriver, allowCommit = false): HostBackendFactoryContext {
  return { config: config(allowCommit), task, learning: { onReceipt: () => undefined, onObservation: () => undefined } };
}

test("desktop factory binds one driver to the shared Host session and verifies an actual readback", async () => {
  const driver = new FakeDesktopDriver();
  const intents: unknown[] = [];
  const receipts: unknown[] = [];
  const task = taskPort(baseTask, intents, receipts);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  try {
    assert.equal(session.execution, session.execution);
    const observed = await session.execution.observe?.({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: { scope: "window", includeScreenshot: true } }, signal: new AbortController().signal });
    assert.equal(observed?.status, "executed");
    const step = { id: "read-editor", action: "click", arguments: { button: "left", clickCount: 2 }, effect: "read" as const, target: { reference: "desktop-ref:editor-instance-1" } };
    const proposal = { kind: "act" as const, taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [step] } };
    const decision = await session.review.evaluate({ task: baseTask, proposal, signal: new AbortController().signal });
    assert.equal(decision.kind, "allow");
    const result = await session.execution.execute({ task: baseTask, proposal, signal: new AbortController().signal });
    assert.equal(result.status, "executed");
    const verification = await session.verifier.verify({ task: baseTask, proposal, execution: result });
    assert.equal(verification.status, "confirmed");
    assert.equal(driver.observes, 1);
    assert.equal(driver.inspections, 2);
    assert.equal(driver.executions, 1);
    assert.equal(driver.verifications, 1);
    assert.equal(intents.length, 0);
    assert.ok(receipts.some((receipt) => typeof receipt === "object" && receipt !== null && (receipt as { kind?: string }).kind === "desktop-action"));
  } finally {
    await session.close();
  }
  assert.equal(driver.closed, true);
});

test("desktop stop keeps an unconfirmed generation retryable and task-local", async () => {
  const driver = new FakeDesktopDriver();
  const task = taskPort(baseTask, [], []);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  const otherTask = { ...baseTask, taskId: "desktop-contract-other-task" };
  try {
    await session.execution.observe?.({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    await session.execution.observe?.({ task: otherTask, proposal: { kind: "observe", taskId: otherTask.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });

    driver.stopResult = { confirmed: false, reason: "desktop input may still be in flight" };
    const first = await session.execution.stop(baseTask.taskId, 0);
    assert.equal(first.confirmed, false);

    driver.stopResult = { confirmed: true };
    const other = await session.execution.stop(otherTask.taskId, 0);
    assert.equal(other.confirmed, true);
    // The failed stop above did not consume task A's durable generation.  A
    // later cancel/pause with generation 0 must still reach the driver.
    const retry = await session.execution.stop(baseTask.taskId, 0);
    assert.equal(retry.confirmed, true);
  } finally {
    await session.close();
  }
});

test("desktop execution continues only a declared read click after a known foreground handoff and keeps the native receipt", async () => {
  const driver = new FakeDesktopDriver();
  driver.nextStatus = "possibly-dispatched";
  driver.nextReason = "foreground_unavailable: exact target HWND 0x9015f2 or a verified same-process post-action window was not foreground after the click (actual foreground HWND 0xc260e22)";
  driver.nextReceiptTargetKind = "desktop";
  const intents: unknown[] = [];
  const receipts: unknown[] = [];
  const task = taskPort(baseTask, intents, receipts);
  const facade = new DesktopHostFacade(driver);
  const execution = new DesktopExecutionPort(
    facade,
    task,
    { id: "desktop-test", version: "v1", kind: "native", environmentId: driver.environmentId },
    { evaluate: async () => ({ kind: "allow" as const, permit: {} }), authorize: async () => ({ authorized: true }) },
  );
  const signal = new AbortController().signal;
  try {
    await execution.observe({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: {} }, signal });
    const readStep = { id: "read-handoff", action: "click", arguments: {}, effect: "read" as const, target: { reference: "desktop-ref:editor-instance-1" } };
    const readResult = await execution.execute({ task: baseTask, proposal: { kind: "act", taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [readStep] } }, signal });
    assert.equal(readResult.status, "executed");
    assert.equal((readResult.receipt as { status?: string }).status, "possibly-dispatched");
    assert.equal((readResult.receipt as { dispatched?: boolean }).dispatched, true);
    assert.match(JSON.stringify(readResult.receipt), /foreground_unavailable/u);
    assert.ok(readResult.observation);

    for (const effect of ["commit", "unknown"] as const) {
      const step = { id: `${effect}-handoff`, action: "click", arguments: {}, effect, target: { reference: "desktop-ref:editor-instance-1" } };
      const result = await execution.execute({
        task: baseTask,
        proposal: { kind: "act", taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [step] } },
        permit: { approvalId: `${effect}-approval` },
        signal,
      });
      assert.equal(result.status, "uncertain", effect);
      assert.equal((result.receipt as { status?: string }).status, "possibly-dispatched", effect);
    }
    assert.equal(driver.executions, 3);
    assert.equal(intents.length, 2);

    const missingEffect = { id: "missing-effect", action: "click", arguments: {}, target: { reference: "desktop-ref:editor-instance-1" } };
    const malformed = await execution.execute({
      task: baseTask,
      proposal: { kind: "act", taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [missingEffect] } } as never,
      signal,
    });
    assert.equal(malformed.status, "blocked");
    assert.equal(driver.executions, 3);
  } finally {
    await execution.close();
  }
});

test("desktop protected writes keep the existing approval, intent, pre-dispatch and verification gates", async () => {
  const driver = new FakeDesktopDriver();
  const intents: unknown[] = [];
  const receipts: unknown[] = [];
  const taskValue = { ...baseTask, scope: { maxEffect: "commit" as const, allowCommit: true, explicit: true, allowedTargetKinds: ["editor"] } };
  const task = taskPort(taskValue, intents, receipts);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver, true));
  try {
    await session.execution.observe?.({ task: taskValue, proposal: { kind: "observe", taskId: taskValue.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    const step = { id: "save-editor", action: "click", arguments: { button: "left", clickCount: 1 }, effect: "commit" as const, target: { reference: "desktop-ref:editor-instance-1" } };
    const proposal = { kind: "act" as const, taskId: taskValue.taskId, revision: 0, generation: 0, action: { steps: [step] } };
    const pending = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.equal(pending.kind, "approval");
    if (pending.kind !== "approval") return;
    const decided = await session.review.decide?.({ task: taskValue, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const allowed = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.equal(allowed.kind, "allow");
    const result = await session.execution.execute({ task: taskValue, proposal, permit: allowed.kind === "allow" ? allowed.permit : undefined, signal: new AbortController().signal });
    assert.equal(result.status, "executed");
    assert.equal(intents.length, 1);
    assert.equal(driver.executions, 1);
    const verification = await session.verifier.verify({ task: taskValue, proposal, execution: result });
    assert.equal(verification.status, "confirmed");
  } finally {
    await session.close();
  }
});

test("desktop stops before driver input when the durable Task rejects the intent", async () => {
  const driver = new FakeDesktopDriver();
  const intents: unknown[] = [];
  const receipts: unknown[] = [];
  const taskValue = { ...baseTask, scope: { maxEffect: "commit" as const, allowCommit: true, explicit: true, allowedTargetKinds: ["editor"] } };
  const task = taskPort(taskValue, intents, receipts, false, { accepted: false, reason: "approval already revoked" });
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver, true));
  try {
    await session.execution.observe?.({ task: taskValue, proposal: { kind: "observe", taskId: taskValue.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    const step = { id: "revoked-save", action: "click", arguments: { button: "left", clickCount: 1 }, effect: "commit" as const, target: { reference: "desktop-ref:editor-instance-1" } };
    const proposal = { kind: "act" as const, taskId: taskValue.taskId, revision: 0, generation: 0, action: { steps: [step] } };
    const pending = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.equal(pending.kind, "approval");
    if (pending.kind !== "approval") return;
    const decided = await session.review.decide?.({ task: taskValue, approvalId: pending.approval.approvalId, decision: "approve", channel: "button", readback: { completed: true } });
    assert.equal(decided?.accepted, true);
    const allowed = await session.review.evaluate({ task: taskValue, proposal, signal: new AbortController().signal });
    assert.equal(allowed.kind, "allow");
    const result = await session.execution.execute({ task: taskValue, proposal, permit: allowed.kind === "allow" ? allowed.permit : undefined, signal: new AbortController().signal });
    assert.equal(result.status, "blocked");
    assert.match(result.reason ?? "", /approval already revoked/u);
    assert.equal(driver.executions, 0);
    assert.equal(intents.length, 1);
    const verification = await session.verifier.verify({ task: taskValue, proposal, execution: { status: "uncertain", receipt: { status: "failed" }, reason: "foreground changed" } });
    assert.equal(verification.status, "unconfirmed");
  } finally {
    await session.close();
  }
});

test("desktop execution refuses stale task bindings and invalid driver contracts", async () => {
  const driver = new FakeDesktopDriver();
  const task = taskPort(baseTask, [], []);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  try {
    await session.execution.observe?.({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    const stale = { ...baseTask, revision: 1 };
    const result = await session.execution.execute({
      task: stale,
      proposal: { kind: "act", taskId: stale.taskId, revision: 1, generation: 0, action: { steps: [{ id: "stale", action: "click", arguments: {}, effect: "read", target: { reference: "desktop-ref:editor-instance-1" } }] } },
      signal: new AbortController().signal,
    });
    assert.equal(result.status, "blocked");
    assert.equal(driver.executions, 0);
  } finally {
    await session.close();
  }
  const invalid = { ...driver, safety: { ...driver.safety, targeting: "implicit" } } as never;
  assert.throws(() => validateDesktopDriverContract(invalid), /EXPLICIT_SINGLE_TARGET_REQUIRED/u);
});

test("desktop preserves a performed receipt and operation id when receipt persistence fails", async () => {
  const driver = new FakeDesktopDriver();
  const intents: unknown[] = [];
  const receipts: unknown[] = [];
  const task = taskPort(baseTask, intents, receipts, true);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  try {
    await session.execution.observe?.({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    const proposal = { kind: "act" as const, taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [{ id: "persist-failure", action: "click", arguments: {}, effect: "read" as const, target: { reference: "desktop-ref:editor-instance-1" } }] } };
    const result = await session.execution.execute({ task: baseTask, proposal, signal: new AbortController().signal });
    assert.equal(result.status, "uncertain");
    assert.equal(driver.executions, 1);
    assert.equal((result.receipt as { operationId?: string }).operationId, "driver-operation-1");
    assert.equal(((result.receipt as { desktopAction?: { operationId?: string } }).desktopAction)?.operationId, "driver-operation-1");
    assert.match(result.reason ?? "", /receipt persistence failed/u);
  } finally {
    await session.close();
  }
});

test("desktop keeps explicit no-dispatch distinct from an unknown failed delivery", async () => {
  const driver = new FakeDesktopDriver();
  const task = taskPort(baseTask, [], [], true);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  try {
    await session.execution.observe?.({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    const proposal = { kind: "act" as const, taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [{ id: "no-dispatch", action: "click", arguments: {}, effect: "read" as const, target: { reference: "desktop-ref:editor-instance-1" } }] } };
    driver.nextStatus = "not-dispatched";
    const notDispatched = await session.execution.execute({ task: baseTask, proposal, signal: new AbortController().signal });
    assert.equal(notDispatched.status, "blocked");
    assert.match(notDispatched.reason ?? "", /receipt persistence failed/u);
    driver.nextStatus = "failed";
    const unknown = await session.execution.execute({ task: baseTask, proposal: { ...proposal, action: { steps: [{ ...proposal.action.steps[0]!, id: "unknown-delivery" }] } }, signal: new AbortController().signal });
    assert.equal(unknown.status, "uncertain");
  } finally {
    await session.close();
  }
});

test("desktop observations with screenshots reach the model provider as image content", async () => {
  const driver = new FakeDesktopDriver();
  const task = taskPort(baseTask, [], []);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  try {
    const projected = await session.agentBrowser.observeForAgent(baseTask, new AbortController().signal);
    assert.equal(projected.image?.dataBase64, "desktop-image");
    const request = buildProviderRequest({
      taskId: baseTask.taskId,
      revision: baseTask.revision,
      controlGeneration: baseTask.controlGeneration,
      userRequest: baseTask.userRequest ?? "查看桌面",
      facts: [],
      observations: [projected],
      capabilities: session.capabilities,
    }, [], "desktop-image-request");
    assert.ok(request.input[0]?.content?.some((item) => item.type === "image" && item.dataBase64 === "desktop-image"));
  } finally {
    await session.close();
  }
});

test("desktop never exposes before as after when a driver omits after-state", async () => {
  const driver = new FakeDesktopDriver();
  driver.omitAfter = true;
  const task = taskPort(baseTask, [], []);
  const factory = createDesktopBackendFactory({ id: "desktop-test", descriptor: { id: "lightspeaker-desktop-test", version: "v1", kind: "native" }, createDriver: async () => driver });
  const session = await factory.create(context(task, driver));
  try {
    await session.execution.observe?.({ task: baseTask, proposal: { kind: "observe", taskId: baseTask.taskId, revision: 0, generation: 0, request: {} }, signal: new AbortController().signal });
    const firstStep = { id: "first", action: "click", arguments: {}, effect: "read" as const, target: { reference: "desktop-ref:editor-instance-1" } };
    const firstProposal = { kind: "act" as const, taskId: baseTask.taskId, revision: 0, generation: 0, action: { steps: [firstStep] } };
    const first = await session.execution.execute({ task: baseTask, proposal: firstProposal, signal: new AbortController().signal });
    assert.equal(first.status, "executed");
    assert.equal(driver.observes, 2);
    const secondStep = { ...firstStep, id: "second" };
    const secondProposal = { ...firstProposal, action: { steps: [secondStep] } };
    const second = await session.execution.execute({ task: baseTask, proposal: secondProposal, signal: new AbortController().signal });
    assert.equal(second.status, "executed");
    assert.deepEqual(driver.inspectionObservationIds, ["observation-1", "observation-2"]);
    assert.equal(driver.observes, 3);
  } finally {
    await session.close();
  }
});
