import assert from "node:assert/strict";
import { test } from "node:test";
import { createPhoneBridge } from "../phone-bridge.js";
import type { HostServices, TaskView } from "../contracts.js";

function task(taskId: string): TaskView {
  return { taskId, status: "active", revision: 0, controlGeneration: 0, userRequest: "", facts: [] };
}

test("phone bridge exposes the formal page, pairing, and first text task through one Host path", async () => {
  let createdText = "";
  let createdScope: unknown;
  const commands: Array<{ type: string; taskId: string }> = [];
  const views = new Map<string, TaskView>();
  const fakeTask = {
    async create(input: { text: string; scope?: unknown }) {
      createdText = input.text;
      createdScope = input.scope;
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
    body: { commandId: "phone-command-1", taskId: reservedTaskId, kind: "text", text: "查一下东馆安排" },
  });
  assert.equal(command.status, 200);
  assert.notEqual((command.body as { receipt: { status: string } }).receipt.status, "outcome_unknown");
  assert.equal((command.body as { snapshot: { revision: number } }).snapshot.revision, 0);
  assert.equal(createdText, "查一下东馆安排");
  assert.deepEqual(createdScope, { maxEffect: "draft", allowCommit: false, explicit: true });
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
