import assert from "node:assert/strict";
import { test } from "node:test";
import { createPhoneBridge } from "../phone-bridge.js";
import type { HostServices, TaskView } from "../contracts.js";
import { INTERACTION_PROTOCOL } from "../../interaction/protocol.js";

function task(taskId: string): TaskView {
  return { taskId, status: "active", revision: 0, controlGeneration: 0, userRequest: "", facts: [] };
}

test("phone bridge exposes the formal page, pairing, and first text task through one Host path", async () => {
  let createdText = "";
  let createdScope: unknown;
  let createdStartBackend: unknown;
  const commands: Array<{ type: string; taskId: string }> = [];
  const views = new Map<string, TaskView>();
  const fakeTask = {
    async create(input: { text: string; scope?: unknown }) {
      createdText = input.text;
      createdScope = input.scope;
      createdStartBackend = (input as { startBackend?: unknown }).startBackend;
      const view = task("task-phone-1");
      view.userRequest = input.text;
      views.set(view.taskId, view);
      return view;
    },
    async view(taskId: string) { return views.get(taskId); },
    async command(command: { taskId: string; type?: string; text?: string }) {
      commands.push({ taskId: command.taskId, type: command.type ?? "unknown" });
      const current = views.get(command.taskId) ?? task(command.taskId);
      const next = command.type === "revise" ? { ...current, revision: current.revision + 1, userRequest: command.text ?? current.userRequest } : current;
      views.set(command.taskId, next);
      return { accepted: true, view: next };
    },
    async requestApproval() {},
    async recordExecution() {},
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: { text: string; pairingId?: string; scope?: unknown }) {
      const view = await fakeTask.create(input);
      await services.interaction?.publish(view);
      return view;
    },
    async view(taskId: string) { return fakeTask.view(taskId); },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  const page = bridge.staticAsset("/phone/app.js");
  assert.equal(page?.contentType, "text/javascript; charset=utf-8");
  assert.ok(page?.body.includes("开启边播边听"));
  assert.equal(bridge.staticAsset("/phone/mobile-feedback.js")?.contentType, "text/javascript; charset=utf-8");
  assert.equal(bridge.staticAsset("/phone/mobile-feedback-presenter.js")?.contentType, "text/javascript; charset=utf-8");
  assert.equal(bridge.staticAsset("/phone/voice-confirmation.js")?.contentType, "text/javascript; charset=utf-8");
  assert.equal(bridge.staticAsset("/phone/mobile-recap.js")?.contentType, "text/javascript; charset=utf-8");
  const handoff = bridge.staticAsset("/phone/result-handoff.js");
  assert.equal(handoff?.contentType, "text/javascript; charset=utf-8");
  assert.match(handoff?.body ?? "", /createResultHandoff/u);
  const savedMethods = bridge.staticAsset("/phone/saved-methods.js");
  assert.equal(savedMethods === undefined || savedMethods.contentType === "text/javascript; charset=utf-8", true);
  assert.equal(bridge.staticAsset("/manage")?.contentType, "text/html; charset=utf-8");
  assert.ok(bridge.staticAsset("/manage.js")?.body.includes("/api/pairing/challenge"));

  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const pairingUrl = (challenge.body as { pairingUrl: string }).pairingUrl;
  const token = new URL(pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "测试手机" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  const auth = { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
  const invalidScope = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "read", allowCommit: true } } });
  assert.equal(invalidScope.status, 400);
  const reservation = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "draft", allowCommit: false } } });
  assert.equal(reservation.status, 201);
  const reservedTaskId = (reservation.body as { taskId: string }).taskId;
  // Simulate a reconnect/projection race that created a phone-side placeholder;
  // the first text must still take the durable Host-task creation branch.
  bridge.interaction.controller(reservedTaskId);
  const command = await bridge.phoneApi.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "phone-command-1", taskId: reservedTaskId, kind: "text", text: "查一下东馆安排", startBackend: "cua" },
  });
  assert.equal(command.status, 200);
  assert.notEqual((command.body as { receipt: { status: string } }).receipt.status, "outcome_unknown");
  assert.equal((command.body as { snapshot: { revision: number } }).snapshot.revision, 0);
  assert.equal(createdText, "查一下东馆安排");
  assert.deepEqual(createdScope, { maxEffect: "draft", allowCommit: false, explicit: true });
  assert.equal(createdStartBackend, "cua");
  const revised = await bridge.phoneApi.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "phone-command-revise-1", taskId: "task-phone-1", kind: "text", text: "改查下午场" },
  });
  assert.equal(revised.status, 200);
  assert.equal((revised.body as { snapshot: { revision: number } }).snapshot.revision, 1);
  const urgentStop = await bridge.phoneApi.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken },
    body: { commandId: "phone-command-stop-1", taskId: "task-phone-1", kind: "urgent_stop" },
  });
  assert.equal(urgentStop.status, 200);
  assert.equal(commands.at(-1)?.type, "pause");
  const cancel = await bridge.phoneApi.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken },
    body: { commandId: "phone-command-cancel-1", taskId: "task-phone-1", kind: "cancel" },
  });
  assert.equal(cancel.status, 200);
  assert.equal(commands.at(-1)?.type, "cancel");
  await bridge.close();
});

test("Host bridge routes a paused voice correction to revise without a second pause", async () => {
  const taskId = "paused-voice-bridge";
  let view: TaskView = { taskId, status: "paused", revision: 0, controlGeneration: 1, userRequest: "旧要求", facts: [] };
  const commands: Array<{ type?: string; text?: string }> = [];
  const fakeTask = {
    async create() { return view; },
    async view() { return view; },
    async command() { return { accepted: true, view }; },
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask() { return view; },
    async view() { return view; },
    async command(command: { type?: string; text?: string }) {
      commands.push(command);
      if (command.type === "revise") view = { ...view, status: "active", revision: 1, controlGeneration: 2, userRequest: command.text };
      return { accepted: true, view };
    },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  await bridge.interaction.publish(view);
  const controller = bridge.interaction.controller(taskId);
  const base = { protocol: INTERACTION_PROTOCOL, sessionId: "phone-1", taskId } as const;
  const onset = await controller.handle({ ...base, commandId: "paused-voice-onset", kind: "speech_onset", utteranceId: "paused-voice-new" });
  assert.equal(onset.status, "accepted");
  const final = await controller.handle({ ...base, commandId: "paused-voice-final", kind: "speech_final", utteranceId: "paused-voice-new", text: "新的改口要求" });
  assert.equal(final.status, "applied");
  assert.deepEqual(commands.map((command) => command.type), ["revise"]);
  assert.equal(commands[0]?.text, "新的改口要求");
  assert.equal(view.revision, 1);
  assert.equal(view.controlGeneration, 2);
  await bridge.close();
});

test("phone bootstrap exposes only explicitly enabled and available start backends", async () => {
  const view = task("bootstrap-start-backend");
  const fakeTask = {
    async create() { return view; },
    async view() { return view; },
    async command(_command: unknown) { return { accepted: true, view }; },
    async requestApproval() {},
    async recordExecution() {},
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    backend: {
      descriptor: { id: "lightspeaker-managed-edge", version: "test", kind: "browser", environmentId: "edge-env" },
      capabilities: { actions: [{ name: "switch_app", inputSchema: { properties: { backend: { enum: ["edge", "cua"] } } } }] },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = {
    async createTask() { return view; },
    async view() { return view; },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const enabled = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780, autoStartBackend: true } });
  const enabledBootstrap = await enabled.phoneApi.handle({ method: "GET", path: "/api/phone/bootstrap" });
  assert.deepEqual((enabledBootstrap.body as { startBackends?: string[] }).startBackends, ["auto", "edge", "cua"]);
  await enabled.close();

  const disabled = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780, autoStartBackend: false } });
  const disabledBootstrap = await disabled.phoneApi.handle({ method: "GET", path: "/api/phone/bootstrap" });
  assert.equal("startBackends" in (disabledBootstrap.body as Record<string, unknown>), false);
  await disabled.close();
});

test("failed initial backend selection is retryable but never acknowledged as an initial requirement", async () => {
  const failedView = { ...task("failed-route-task"), status: "failed", lastResult: { outcome: "unknown", text: "route unavailable", checkedAt: Date.now() } } as TaskView;
  let creations = 0;
  let commands = 0;
  const fakeTask = {
    async create() { return failedView; },
    async view() { return failedView; },
    async command(_command: unknown) { commands += 1; return { accepted: true, view: failedView }; },
    async requestApproval() {},
    async recordExecution() {},
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: { text: string }) { creations += 1; await services.interaction?.publish(failedView); return { ...failedView, userRequest: input.text }; },
    async view() { return failedView; },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780, autoStartBackend: true } });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "失败重试手机" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string } }).session;
  const headers = { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
  const commandBody = () => ({ commandId: "failed-route-command", taskId: "default", kind: "text", text: "查公开安排", startBackend: "cua" });
  const first = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers, body: commandBody() });
  assert.equal(first.status, 503, JSON.stringify(first.body));
  assert.equal((first.body as { error: { code: string; retryable?: boolean } }).error.code, "TASK_START_FAILED");
  assert.equal((first.body as { error: { retryable?: boolean } }).error.retryable, true);
  assert.equal((first.body as { snapshot: { status: string } }).snapshot.status, "error");
  assert.equal(creations, 1);
  assert.equal(commands, 0, "failed creation must not enter Interaction as an initial requirement");
  const retry = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers, body: commandBody() });
  assert.equal(retry.status, 503);
  assert.equal((retry.body as { error: { code: string } }).error.code, "TASK_START_FAILED");
  assert.equal(creations, 1, "same command id must not create or send again");
  assert.equal(commands, 0);
  await bridge.close();
});

test("control lease expiry pauses the device-owned Host task before going offline", async () => {
  let now = 1_000;
  const commands: Array<{ type: string; taskId: string }> = [];
  const view = task("lease-task");
  const fakeTask = {
    async create() { return view; },
    async view() { return view; },
    async command(command: { taskId: string; type?: string }) {
      commands.push({ taskId: command.taskId, type: command.type ?? "unknown" });
      return { accepted: true, view: { ...view, status: "paused" } };
    },
    async requestApproval() {},
    async recordExecution() {},
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask() { return view; },
    async view() { return view; },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({ runtime, services, controlLeaseMs: 1_000, now: () => now, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "lease-phone" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  assert.equal(bridge.claimTask(view.taskId, session.deviceId), true);
  await bridge.phoneApi.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  now += 2_001;
  const expired = await bridge.phoneApi.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal((expired.body as { pairingRequired: boolean }).pairingRequired, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(commands.some((command) => command.taskId === view.taskId && command.type === "pause"));
  assert.equal(bridge.interaction.controller(view.taskId).snapshot().connection, "offline");
  await bridge.close();
});

test("formal paired device can revise and approve, while another device is rejected", async () => {
  const commands: Array<{ type?: string; taskId: string; pairingId?: string }> = [];
  const views = new Map<string, TaskView>();
  const fakeTask = {
    async create(input: { text: string }) {
      const created = task("owned-task");
      created.userRequest = input.text;
      views.set(created.taskId, created);
      return created;
    },
    async view(taskId: string) { return views.get(taskId); },
    async command(command: { taskId: string; type?: string; pairingId?: string }) {
      commands.push(command);
      const current = views.get(command.taskId) ?? task(command.taskId);
      const next = command.type === "pause"
        ? { ...current, status: "paused", controlGeneration: current.controlGeneration + 1 }
        : command.type === "resume"
          ? { ...current, status: "active", controlGeneration: current.controlGeneration + 1 }
          : command.type === "revise"
            ? { ...current, status: "active", revision: current.revision + 1, controlGeneration: current.controlGeneration + 1 }
            : current;
      views.set(command.taskId, next);
      return { accepted: true, view: next };
    },
    async requestApproval() {},
    async recordExecution() {},
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: { text: string; pairingId?: string }) {
      const created = await fakeTask.create(input);
      await services.interaction?.publish(created);
      return created;
    },
    async view(taskId: string) { return fakeTask.view(taskId); },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });

  async function pair(deviceName: string) {
    const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
    const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
    const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName } });
    const requestId = (request.body as { requestId: string }).requestId;
    await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
    const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
    return (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  }

  const first = await pair("第一台手机");
  const auth = { authorization: `Bearer ${first.sessionToken}`, "x-csrf-token": first.csrfToken };
  const created = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "owned-text", taskId: "default", kind: "text", text: "查东馆" } });
  assert.equal(created.status, 200);
  const paused = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "owned-pause", taskId: "owned-task", kind: "urgent_stop", revision: 1, controlGeneration: 0 } });
  assert.equal(paused.status, 200);
  const resumed = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "owned-resume", taskId: "owned-task", kind: "resume", revision: 1, controlGeneration: 1 } });
  assert.equal(resumed.status, 200);
  assert.equal(commands.find((item) => item.type === "pause")?.pairingId, first.deviceId);
  assert.equal(commands.find((item) => item.type === "resume")?.pairingId, first.deviceId);
  const revised = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "owned-revise", taskId: "owned-task", kind: "revise", revision: 1, controlGeneration: 1, text: "改查下午场" } });
  assert.equal(revised.status, 200);
  assert.equal(commands.at(-1)?.type, "revise");
  assert.equal(commands.at(-1)?.pairingId, first.deviceId);

  await bridge.interaction.publish({ taskId: "owned-task", status: "waiting_approval", revision: 1, controlGeneration: 3, pendingApproval: { approvalId: "approval-1", operationId: "operation-1", summary: "发送下午场安排", expiresAt: Date.now() + 60_000 } });
  const approved = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "owned-approve", taskId: "owned-task", kind: "approve", approvalId: "approval-1", revision: 1, controlGeneration: 3 } });
  assert.equal(approved.status, 200);
  assert.equal(commands.at(-1)?.type, "approve");
  assert.equal(commands.at(-1)?.pairingId, first.deviceId);

  const second = await pair("第二台手机");
  const denied = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: { authorization: `Bearer ${second.sessionToken}`, "x-csrf-token": second.csrfToken }, body: { commandId: "cross-device", taskId: "owned-task", kind: "revise", text: "偷偷改写" } });
  assert.equal(denied.status, 403);
  assert.equal((denied.body as { error: { code: string } }).error.code, "TASK_NOT_OWNED");
  await bridge.close();
});

test("pending answer uses its question id while an explicit 改口 stays a revision", async () => {
  const views = new Map<string, TaskView>();
  const answers: Array<{ taskId: string; questionId: string; text: string; pairingId?: string }> = [];
  const commands: Array<{ type?: string; taskId: string; text?: string }> = [];
  const fakeTask = {
    async create(input: { text: string; pairingId?: string }) {
      const created = task("question-task");
      created.userRequest = input.text;
      views.set(created.taskId, created);
      return created;
    },
    async view(taskId: string) { return views.get(taskId); },
    async answerClarification(input: { taskId: string; questionId: string; text: string; pairingId?: string }) {
      answers.push(input);
      const current = views.get(input.taskId)!;
      assert.equal(current.pendingQuestion?.questionId, input.questionId);
      const next = { ...current, revision: current.revision + 1, controlGeneration: current.controlGeneration + 1, status: "active", pendingQuestion: undefined };
      views.set(input.taskId, next);
      return { accepted: true, view: next };
    },
    async command(command: { taskId: string; type?: string; text?: string }) {
      commands.push(command);
      const current = views.get(command.taskId) ?? task(command.taskId);
      const next = command.type === "revise"
        ? { ...current, revision: current.revision + 1, controlGeneration: current.controlGeneration + 1, status: "active", userRequest: command.text ?? current.userRequest, pendingQuestion: undefined }
        : current;
      views.set(command.taskId, next);
      return { accepted: true, view: next };
    },
    async requestApproval() {},
    async recordExecution() {},
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: { text: string; pairingId?: string }) {
      const created = await fakeTask.create(input);
      await services.interaction?.publish(created);
      return created;
    },
    async view(taskId: string) { return fakeTask.view(taskId); },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
    async answerClarification(input: { taskId: string; questionId: string; text: string; pairingId?: string }) { return fakeTask.answerClarification(input); },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });

  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "澄清手机" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string } }).session;
  const auth = { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };

  const created = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "question-create", taskId: "default", kind: "text", text: "查展览安排" } });
  assert.equal(created.status, 200);
  const taskId = (created.body as { snapshot: { taskId: string } }).snapshot.taskId;
  const firstQuestion = { questionId: "question-1", question: "上午场还是下午场？", revision: 0, controlGeneration: 0 };
  views.set(taskId, { ...views.get(taskId)!, status: "waiting_user", pendingQuestion: firstQuestion });
  await bridge.interaction.publish({ taskId, status: "waiting_user", revision: 0, controlGeneration: 0, pendingQuestion: firstQuestion });

  const answer = await bridge.phoneApi.handle({
    method: "POST", path: "/api/phone/commands", headers: auth,
    body: { commandId: "question-answer", taskId, kind: "text", questionId: "question-1", revision: 0, controlGeneration: 0, text: "下午场" },
  });
  assert.equal(answer.status, 200);
  assert.equal((answer.body as { receipt: { status: string } }).receipt.status, "applied");
  assert.deepEqual(answers.map(({ questionId, text }) => ({ questionId, text })), [{ questionId: "question-1", text: "下午场" }]);
  assert.equal(commands.length, 0);

  const secondQuestion = { questionId: "question-2", question: "需要改查别的场次吗？", revision: 1, controlGeneration: 1 };
  views.set(taskId, { ...views.get(taskId)!, status: "waiting_user", revision: 1, pendingQuestion: secondQuestion });
  await bridge.interaction.publish({ taskId, status: "waiting_user", revision: 1, controlGeneration: 1, pendingQuestion: secondQuestion });
  const revise = await bridge.phoneApi.handle({
    method: "POST", path: "/api/phone/commands", headers: auth,
    body: { commandId: "question-revise", taskId, kind: "text", questionId: "question-2", revision: 1, controlGeneration: 1, text: "改成只查晚场" },
  });
  assert.equal(revise.status, 200);
  assert.equal((revise.body as { receipt: { status: string } }).receipt.status, "applied");
  assert.equal(commands.at(-1)?.type, "revise");

  views.set(taskId, { ...views.get(taskId)!, status: "active", revision: 2, controlGeneration: 2, pendingQuestion: undefined });
  await bridge.interaction.publish({ taskId, status: "active", revision: 2, controlGeneration: 2 });
  const late = await bridge.phoneApi.handle({
    method: "POST", path: "/api/phone/commands", headers: auth,
    body: { commandId: "question-late", taskId, kind: "text", questionId: "question-2", revision: 1, controlGeneration: 1, text: "继续" },
  });
  assert.equal((late.body as { receipt: { status: string } }).receipt.status, "rejected");
  assert.equal(answers.length, 1);
  assert.equal(commands.length, 1);
  await bridge.close();
});

test("terminal follow-up creates one read-only task with public continuation and deduplicates retries", async () => {
  const oldTask: TaskView = {
    taskId: "finished-task",
    status: "succeeded",
    revision: 2,
    controlGeneration: 2,
    userRequest: "查周一开放时间",
    facts: [{ key: "read.observation", source: "browser", value: { url: "https://example.test/museum?token=private" } }],
    lastResult: { outcome: "succeeded", text: "周一 10:00 开放。", checkedAt: 10, source: "agent", verified: true },
    scope: { maxEffect: "commit", allowCommit: true, explicit: true },
  };
  const views = new Map<string, TaskView>([[oldTask.taskId, oldTask]]);
  const createdInputs: Array<Record<string, unknown>> = [];
  const fakeTask = {
    async create(input: Record<string, unknown>) {
      createdInputs.push(input);
      const next: TaskView = { taskId: "follow-up-task", status: "active", revision: 0, controlGeneration: 0, userRequest: String(input.text), facts: [], scope: { maxEffect: "read", allowCommit: false, explicit: true } };
      views.set(next.taskId, next);
      return next;
    },
    async view(taskId: string) { return views.get(taskId); },
    async command(command: { taskId: string; type?: string }) { return { accepted: true, view: views.get(command.taskId) ?? oldTask }; },
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: Record<string, unknown>) {
      const view = await fakeTask.create(input);
      await services.interaction?.publish(view);
      return view;
    },
    async view(taskId: string) { return fakeTask.view(taskId); },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "接续手机" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  const auth = { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
  assert.equal(bridge.claimTask(oldTask.taskId, session.deviceId), true);
  await bridge.interaction.publish(oldTask);

  const first = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "terminal-followup", taskId: oldTask.taskId, kind: "text", text: "刚才来源呢" } });
  assert.equal(first.status, 200);
  assert.equal((first.body as { snapshot: { taskId: string } }).snapshot.taskId, "follow-up-task");
  assert.equal(createdInputs.length, 1);
  const input = createdInputs[0]!;
  assert.deepEqual(input.scope, { maxEffect: "read", allowCommit: false, explicit: true });
  const continuation = input.continuation as { parentTaskId: string; originalRequest: string; latestAnswer: { summary: string; sourceUrl?: string } };
  assert.equal(continuation.parentTaskId, oldTask.taskId);
  assert.equal(continuation.originalRequest, oldTask.userRequest);
  assert.equal(continuation.latestAnswer.summary, "周一 10:00 开放。");
  assert.equal(continuation.latestAnswer.sourceUrl, "https://example.test");
  assert.equal((oldTask.lastResult as { text?: string }).text, "周一 10:00 开放。");

  const duplicate = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "terminal-followup", taskId: oldTask.taskId, kind: "text", text: "刚才来源呢" } });
  assert.equal(duplicate.status, 200);
  assert.equal(createdInputs.length, 1);
  const conflict = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "terminal-followup", taskId: oldTask.taskId, kind: "text", text: "换一个问题" } });
  assert.equal(conflict.status, 409);
  assert.equal((conflict.body as { error: { code: string } }).error.code, "COMMAND_CONFLICT");
  const lateDifferentCommand = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "terminal-followup-late", taskId: oldTask.taskId, kind: "text", text: "旧的乱序消息" } });
  assert.equal(lateDifferentCommand.status, 409);
  assert.equal((lateDifferentCommand.body as { error: { code: string } }).error.code, "TASK_FOLLOWUP_EXISTS");
  assert.equal(createdInputs.length, 1);
  await bridge.close();
});

test("same-device new-task switch stays blocked while a write result is unverified", async () => {
  const unresolved: TaskView = {
    taskId: "unresolved-write",
    status: "waiting_verification",
    revision: 1,
    controlGeneration: 0,
    lastResult: { outcome: "unknown", text: "结果待核实", checkedAt: 1, source: "verifier" },
    facts: [{ key: "verification.pending", value: { next: "waiting_verification" }, source: "verifier" }],
  };
  const fakeTask = {
    async create() { return unresolved; },
    async view(taskId: string) { return taskId === unresolved.taskId ? unresolved : undefined; },
    async command(_command: unknown) { return { accepted: true, view: unresolved }; },
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = { async createTask() { return unresolved; }, async view(taskId: string) { return fakeTask.view(taskId); }, async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); } };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "查证手机" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  assert.equal(bridge.claimTask(unresolved.taskId, session.deviceId), true);
  const result = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(result.status, 409);
  assert.equal((result.body as { error: { code: string } }).error.code, "TASK_RESULT_UNVERIFIED");
  await bridge.close();
});

test("same-device can start a read-only task after a dispatched write has a receipt", async () => {
  const unresolved: TaskView = {
    taskId: "receipt-backed-unresolved-write",
    status: "waiting_verification",
    revision: 1,
    controlGeneration: 0,
    facts: [
      { key: "verification.pending", value: { operationId: "operation-receipt-backed", next: "waiting_verification" }, source: "verifier" },
      { key: "execution", value: { operationId: "operation-receipt-backed", executionStatus: "executed", verificationStatus: "unconfirmed" }, source: "host" },
    ],
  };
  const views = new Map<string, TaskView>([[unresolved.taskId, unresolved]]);
  const fakeTask = {
    async create() { return unresolved; },
    async view(taskId: string) { return views.get(taskId); },
    async command(_command: unknown) { return { accepted: true, view: unresolved }; },
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = { async createTask() { return unresolved; }, async view(taskId: string) { return fakeTask.view(taskId); }, async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); } };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "只读查询手机" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  await bridge.interaction.publish(unresolved);
  assert.equal(bridge.claimTask(unresolved.taskId, session.deviceId), true);
  views.set(unresolved.taskId, { ...unresolved, status: "active" });
  await bridge.interaction.publish({ ...unresolved, status: "active" });
  const activeConflict = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(activeConflict.status, 409);
  const approvalView: TaskView = { ...unresolved, status: "waiting_approval", pendingApproval: { approvalId: "approval-active", revision: 1, summary: "pending" } };
  views.set(unresolved.taskId, approvalView);
  await bridge.interaction.publish(approvalView);
  const approvalConflict = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(approvalConflict.status, 409);
  views.set(unresolved.taskId, unresolved);
  await bridge.interaction.publish(unresolved);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(bridge.interaction.controller(unresolved.taskId).snapshot().canStartReadOnlyTask, true);
  views.set(unresolved.taskId, {
    ...unresolved,
    facts: [
      { key: "verification.pending", value: { operationId: "operation-receipt-backed", next: "waiting_verification" }, source: "verifier" },
      { key: "execution", value: { operationId: "different-operation", executionStatus: "executed", verificationStatus: "unconfirmed" }, source: "host" },
    ],
  });
  const unrelatedReceipt = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(unrelatedReceipt.status, 409);
  views.set(unresolved.taskId, {
    ...unresolved,
    facts: [
      { key: "verification.pending", value: { operationId: "operation-receipt-backed", next: "waiting_verification" }, source: "verifier" },
      { key: "verification.pending", value: { operationId: "operation-second-unknown", next: "waiting_verification" }, source: "verifier" },
      { key: "execution", value: { operationId: "operation-receipt-backed", executionStatus: "executed", verificationStatus: "unconfirmed" }, source: "host" },
    ],
  });
  const oneUnknownMissing = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(oneUnknownMissing.status, 409);
  views.set(unresolved.taskId, unresolved);
  const readOnly = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(readOnly.status, 201);
  const draft = await bridge.phoneApi.handle({ method: "POST", path: "/api/phone/tasks/new", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { scope: { mode: "draft", allowCommit: false } } });
  assert.equal(draft.status, 409);
  assert.equal((draft.body as { error: { code: string } }).error.code, "TASK_SCOPE_CONFLICT");
  await bridge.close();
});

test("revoking during Host task creation cancels the late task and leaves no device claim", async () => {
  const oldTask: TaskView = {
    taskId: "deferred-old-task",
    status: "succeeded",
    revision: 1,
    controlGeneration: 1,
    userRequest: "old request",
    facts: [],
    lastResult: { outcome: "succeeded", text: "old result", checkedAt: 1, verified: true },
  };
  const lateTask: TaskView = {
    taskId: "late-created-task",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    userRequest: "late follow-up",
    facts: [],
  };
  const views = new Map<string, TaskView>([[oldTask.taskId, oldTask]]);
  const commands: Array<{ taskId: string; type?: string }> = [];
  let createStarted!: () => void;
  let finishCreate!: () => void;
  const createStartedPromise = new Promise<void>((resolve) => { createStarted = resolve; });
  const createGate = new Promise<void>((resolve) => { finishCreate = resolve; });
  const fakeTask = {
    async create(input: Record<string, unknown>) {
      assert.equal(input.text, "ask the old source");
      createStarted();
      await createGate;
      views.set(lateTask.taskId, lateTask);
      return lateTask;
    },
    async view(taskId: string) { return views.get(taskId); },
    async command(command: { taskId: string; type?: string }) {
      commands.push(command);
      return { accepted: true, view: views.get(command.taskId) ?? oldTask };
    },
    async close() {},
  };
  const services = {
    task: fakeTask,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: Record<string, unknown>) {
      const view = await fakeTask.create(input);
      await services.interaction?.publish(view);
      return view;
    },
    async view(taskId: string) { return fakeTask.view(taskId); },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({ runtime, services, config: { phoneOrigin: "https://localhost:4780", port: 4780 } });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const request = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "deferred-phone" } });
  const requestId = (request.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionId: string; sessionToken: string; csrfToken: string; deviceId: string } }).session;
  const auth = { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
  assert.equal(bridge.claimTask(oldTask.taskId, session.deviceId), true);
  await bridge.interaction.publish(oldTask);

  const commandPromise = bridge.phoneApi.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "deferred-create", taskId: oldTask.taskId, kind: "text", text: "ask the old source" } });
  await createStartedPromise;
  const revoked = await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/sessions/${session.sessionId}`, local: true, body: { action: "revoke" } });
  assert.equal(revoked.status, 200);
  finishCreate();
  const response = await commandPromise;
  assert.equal(response.status, 401);
  assert.ok(commands.some((command) => command.taskId === lateTask.taskId && command.type === "cancel"));

  const secondChallenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const secondToken = new URL((secondChallenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const secondRequest = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token: secondToken, deviceName: "next-phone" } });
  const secondRequestId = (secondRequest.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${secondRequestId}`, local: true, body: { action: "approve" } });
  const secondStatus = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${secondRequestId}?token=${encodeURIComponent(secondToken)}` });
  const secondSession = (secondStatus.body as { session: { sessionToken: string } }).session;
  const lateState = await bridge.phoneApi.handle({ method: "GET", path: `/api/phone/state?taskId=${lateTask.taskId}`, headers: { authorization: `Bearer ${secondSession.sessionToken}` } });
  assert.equal(lateState.status, 403);
  await bridge.close();
});
