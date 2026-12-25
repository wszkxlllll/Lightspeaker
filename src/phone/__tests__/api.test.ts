import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractionController } from "../../interaction/protocol.js";
import type { TaskScopeSelection } from "../../interaction/protocol.js";
import { PhoneApi } from "../api.js";
import { UnavailableVoiceProvider, VoiceSessionManager } from "../audio.js";
import { PairingService } from "../pairing.js";

interface TestPhoneSession {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly deviceId: string;
}

async function pairPhone(api: PhoneApi, deviceName: string): Promise<TestPhoneSession> {
  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  return (status.body as { session: TestPhoneSession }).session;
}

function phoneAuth(session: TestPhoneSession): Record<string, string> {
  return { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
}

test("phone API exposes a real pairing flow, guarded commands, and an explicit voice fallback", async () => {
  let tokenCounter = 0;
  const pairing = new PairingService({ randomToken: () => `token-${String(++tokenCounter).padStart(2, "0")}-abcdefghijklmnopqrstuvwxyz` });
  const interaction = new InteractionController("default", { onUserText: () => undefined });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const claimed: string[] = [];
  const api = new PhoneApi({ pairing, voice, interaction, defaultOrigin: "https://localhost:4123", onTaskClaimed: (taskId, deviceId) => claimed.push(`${taskId}:${deviceId}`) });

  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const pairingUrl = (challenge.body as { pairingUrl: string }).pairingUrl;
  const token = new URL(pairingUrl).searchParams.get("pair")!;
  const request = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "无障碍手机" } });
  const requestId = (request.body as { requestId: string }).requestId;
  const approved = await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  assert.equal(approved.status, 200);
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  assert.ok(session.sessionToken);

  const bootstrap = await api.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal((bootstrap.body as { pairingRequired: boolean }).pairingRequired, false);
  const noCsrf = await api.handle({ method: "POST", path: "/api/phone/commands", headers: { authorization: `Bearer ${session.sessionToken}` }, body: { commandId: "c1", kind: "text", text: "查询东馆" } });
  assert.equal(noCsrf.status, 401);
  const command = await api.handle({ method: "POST", path: "/api/phone/commands", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { commandId: "c1", kind: "text", text: "查询东馆" } });
  assert.equal(command.status, 200);
  assert.equal(api.claimTask("default", session.deviceId), true);
  assert.ok(claimed.some((entry) => entry === `default:${session.deviceId}`));
  assert.equal(api.claimTask("default", "another-device"), false);
  const capabilities = await api.handle({ method: "GET", path: "/api/voice/capabilities", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal((capabilities.body as { available: boolean }).available, false);
  const voiceStart = await api.handle({ method: "POST", path: "/api/voice/sessions", headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken }, body: { requestId: "v1" } });
  assert.equal(voiceStart.status, 503);
  await voice.close();
});

test("phone API forwards startBackend only when materializing the first task and keeps retries idempotent", async () => {
  const pairing = new PairingService({ randomToken: () => "start-backend-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const controllers = new Map<string, InteractionController>();
  const routed: Array<string | undefined> = [];
  const observedInputs: Array<Record<string, unknown>> = [];
  const api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => controllers.get(taskId),
    createTaskFromText: async (_session, _text, _scope, _continuation, startBackend) => {
      routed.push(startBackend);
      const controller = new InteractionController("task-start-backend", {
        onUserText: (input) => { observedInputs.push(input as unknown as Record<string, unknown>); return { initial: true }; },
      });
      controllers.set(controller.taskId, controller);
      return { taskId: controller.taskId };
    },
  });
  const session = await pairPhone(api, "start-backend-phone");
  const auth = phoneAuth(session);
  const invalid = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "start-backend-invalid", taskId: "default", kind: "text", text: "打开网页", startBackend: "remote" },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(routed, []);
  const first = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "start-backend-first", taskId: "default", kind: "text", text: "打开网页", startBackend: "cua" },
  });
  assert.equal(first.status, 200);
  assert.deepEqual(routed, ["cua"]);
  assert.equal("startBackend" in (observedInputs[0] ?? {}), false, "route selection must not enter the Interaction command");

  const retry = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "start-backend-first", taskId: "default", kind: "text", text: "打开网页", startBackend: "cua" },
  });
  assert.equal(retry.status, 200);
  assert.deepEqual(routed, ["cua"], "same command id must not create a second routed task");

  const conflict = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "start-backend-first", taskId: "default", kind: "text", text: "打开网页", startBackend: "edge" },
  });
  assert.equal(conflict.status, 409);

  const revised = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "start-backend-revise", taskId: "task-start-backend", kind: "text", text: "改看桌面", startBackend: "edge" },
  });
  assert.equal(revised.status, 200);
  assert.deepEqual(routed, ["cua"], "a revise cannot change the task route");
  assert.equal("startBackend" in (observedInputs.at(-1) ?? {}), false);

  controllers.get("task-start-backend")!.setResult({ outcome: "succeeded", text: "已完成", checkedAt: Date.now(), verified: true });
  const followup = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth,
    body: { commandId: "start-backend-followup", taskId: "task-start-backend", kind: "text", text: "继续只读追问", startBackend: "auto" },
  });
  assert.equal(followup.status, 200);
  assert.deepEqual(routed, ["cua", undefined], "terminal follow-up remains read-only compatibility and does not select a route");
  await voice.close();
});

test("phone API never accepts a non-HTTPS pairing origin except loopback development", async () => {
  const pairing = new PairingService();
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const api = new PhoneApi({ pairing, voice });
  const result = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "http://192.168.1.10:4123" });
  assert.equal(result.status, 400);
  assert.equal((result.body as { error: { code: string } }).error.code, "PAIRING_ORIGIN_INSECURE");
  await voice.close();
});

test("phone API forwards replay to the current Interaction approval without creating a task or model turn", async () => {
  const pairing = new PairingService({ randomToken: () => "replay-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const controller = new InteractionController("task-phone-replay");
  controller.presentApproval({
    approvalId: "approval-phone-replay",
    operationId: "operation-phone-replay",
    revision: 0,
    title: "准备受控操作",
    consequence: "公开测试操作",
    fields: [{ label: "内容", value: "公开测试操作" }],
    speakText: "准备受控操作。",
    speechComplete: true,
    expiresAt: Date.now() + 60_000,
    buttonAvailable: true,
    voiceAvailable: false,
  });
  const firstPlayback = controller.queuePlayback("准备受控操作。", "approval-phone-replay");
  const api = new PhoneApi({ pairing, voice, interaction: controller, defaultOrigin: "https://localhost:4123" });
  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "replay-phone" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  assert.equal(api.claimTask("task-phone-replay", session.deviceId), true);

  const response = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken },
    body: { commandId: "phone-replay", taskId: "task-phone-replay", kind: "replay", approvalId: "approval-phone-replay", revision: 0 },
  });
  assert.equal(response.status, 200);
  const snapshot = (response.body as { snapshot: { status: string; approval?: { approvalId: string }; playback?: { playbackId: string } } }).snapshot;
  assert.equal(snapshot.status, "waiting_user");
  assert.equal(snapshot.approval?.approvalId, "approval-phone-replay");
  assert.notEqual(snapshot.playback?.playbackId, firstPlayback.playbackId);
  await voice.close();
});

test("released tasks stay isolated across state, events, commands, receipts, playback, and terminal follow-up", async () => {
  const pairing = new PairingService({ randomToken: (() => { let n = 0; return () => `released-token-${String(++n)}-abcdefghijklmnopqrstuvwxyz`; })() });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const oldController = new InteractionController("released-task", { onUserText: () => ({ initial: true }) });
  const controllers = new Map<string, InteractionController>([[oldController.taskId, oldController]]);
  let followupCreations = 0;
  const api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => controllers.get(taskId),
    createTaskFromText: async () => {
      followupCreations += 1;
      const next = new InteractionController("unexpected-follow-up", { onUserText: () => ({ initial: true }) });
      controllers.set(next.taskId, next);
      return { taskId: next.taskId };
    },
  });
  const first = await pairPhone(api, "first-phone");
  const second = await pairPhone(api, "second-phone");
  const firstAuth = phoneAuth(first);
  const secondAuth = phoneAuth(second);
  assert.equal(api.claimTask(oldController.taskId, first.deviceId), true);

  const oldCommand = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: firstAuth,
    body: { commandId: "released-command", taskId: oldController.taskId, kind: "text", text: "old request" },
  });
  assert.equal(oldCommand.status, 200);
  const approval = { approvalId: "released-approval", operationId: "released-operation", revision: 0, title: "old approval", consequence: "old consequence", fields: [], speakText: "old announcement", expiresAt: Date.now() + 60_000, buttonAvailable: true, voiceAvailable: false };
  assert.equal(oldController.presentApproval(approval), true);
  const playback = oldController.queuePlayback("old announcement", approval.approvalId);
  oldController.setResult({ outcome: "succeeded", text: "old result", checkedAt: Date.now(), verified: true });
  api.releaseTask(oldController.taskId);

  const releasedOwnerState = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${oldController.taskId}`, headers: firstAuth });
  const state = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${oldController.taskId}`, headers: secondAuth });
  const events = await api.handle({ method: "GET", path: `/api/phone/events?taskId=${oldController.taskId}`, headers: secondAuth });
  const receipt = await api.handle({ method: "GET", path: `/api/phone/commands/${"released-command"}?taskId=${oldController.taskId}`, headers: secondAuth });
  const playbackResponse = await api.handle({ method: "POST", path: "/api/phone/playback", headers: secondAuth, body: { taskId: oldController.taskId, playbackId: playback.playbackId, action: "started" } });
  const duplicate = await api.handle({ method: "POST", path: "/api/phone/commands", headers: secondAuth, body: { commandId: "released-command", taskId: oldController.taskId, kind: "text", text: "old request" } });
  const followup = await api.handle({ method: "POST", path: "/api/phone/commands", headers: secondAuth, body: { commandId: "released-follow-up", taskId: oldController.taskId, kind: "text", text: "ask the old result source" } });
  for (const response of [releasedOwnerState, state, events, receipt, playbackResponse, duplicate, followup]) {
    assert.equal(response.status, 403);
    assert.equal((response.body as { error: { code: string } }).error.code, "TASK_NOT_OWNED");
  }
  assert.equal(followupCreations, 0);

  // Host may intentionally assign the retained controller to a new device;
  // only that explicit claim clears the release tombstone.
  assert.equal(api.claimTask(oldController.taskId, second.deviceId), true);
  const reassignedState = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${oldController.taskId}`, headers: secondAuth });
  assert.equal(reassignedState.status, 200);
  api.releaseTask(oldController.taskId, first.deviceId);
  const protectedReassignment = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${oldController.taskId}`, headers: secondAuth });
  assert.equal(protectedReassignment.status, 200);
  api.releaseTask(oldController.taskId, second.deviceId);
  await voice.close();
});

test("a pending reservation can retry a lost first response through its session command alias", async () => {
  const pairing = new PairingService({ randomToken: (() => { let n = 0; return () => `pending-token-${String(++n)}-abcdefghijklmnopqrstuvwxyz`; })() });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  let inputCalls = 0;
  const realTask = new InteractionController("pending-real-task", { onUserText: () => { inputCalls += 1; return { initial: true }; } });
  const controllers = new Map<string, InteractionController>([[realTask.taskId, realTask]]);
  const api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => controllers.get(taskId),
    createTaskFromText: async () => ({ taskId: realTask.taskId }),
  });
  const first = await pairPhone(api, "pending-first");
  const second = await pairPhone(api, "pending-second");
  const firstAuth = phoneAuth(first);
  const secondAuth = phoneAuth(second);
  const pendingTaskId = "pending-response-loss";
  assert.equal(api.claimTask(pendingTaskId, first.deviceId), true);

  const firstResponse = await api.handle({ method: "POST", path: "/api/phone/commands", headers: firstAuth, body: { commandId: "pending-create", taskId: pendingTaskId, kind: "text", text: "start" } });
  assert.equal(firstResponse.status, 200);
  assert.equal((firstResponse.body as { snapshot: { taskId: string } }).snapshot.taskId, realTask.taskId);
  assert.equal(inputCalls, 1);

  const retry = await api.handle({ method: "POST", path: "/api/phone/commands", headers: firstAuth, body: { commandId: "pending-create", taskId: pendingTaskId, kind: "text", text: "start" } });
  assert.equal(retry.status, 200);
  assert.ok(["accepted", "applied"].includes((retry.body as { receipt: { status: string } }).receipt.status));
  assert.equal(inputCalls, 1);
  const receiptThroughPending = await api.handle({ method: "GET", path: `/api/phone/commands/pending-create?taskId=${pendingTaskId}`, headers: firstAuth });
  assert.equal(receiptThroughPending.status, 200);
  assert.equal((receiptThroughPending.body as { snapshot: { taskId: string } }).snapshot.taskId, realTask.taskId);

  const wrongTaskRetry = await api.handle({ method: "POST", path: "/api/phone/commands", headers: firstAuth, body: { commandId: "pending-create", taskId: "default", kind: "text", text: "start" } });
  assert.equal(wrongTaskRetry.status, 409);
  assert.equal((wrongTaskRetry.body as { error: { code: string } }).error.code, "COMMAND_CONFLICT");
  const wrongTaskReceipt = await api.handle({ method: "GET", path: "/api/phone/commands/pending-create?taskId=default", headers: firstAuth });
  assert.equal(wrongTaskReceipt.status, 404);

  const otherDeviceRetry = await api.handle({ method: "POST", path: "/api/phone/commands", headers: secondAuth, body: { commandId: "pending-create", taskId: pendingTaskId, kind: "text", text: "start" } });
  assert.equal(otherDeviceRetry.status, 403);

  api.releaseTask(realTask.taskId);
  const retryAfterRelease = await api.handle({ method: "POST", path: "/api/phone/commands", headers: firstAuth, body: { commandId: "pending-create", taskId: pendingTaskId, kind: "text", text: "start" } });
  const receiptAfterRelease = await api.handle({ method: "GET", path: `/api/phone/commands/pending-create?taskId=${pendingTaskId}`, headers: firstAuth });
  assert.equal(retryAfterRelease.status, 403);
  assert.equal(receiptAfterRelease.status, 403);
  await voice.close();
});

test("a pending read-only reservation cannot be widened by its first command", async () => {
  const pairing = new PairingService({ randomToken: () => "pending-scope-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const realTask = new InteractionController("pending-scope-real", { onUserText: () => ({ initial: true }) });
  let createdScope: TaskScopeSelection | undefined;
  const api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => taskId === realTask.taskId ? realTask : undefined,
    createTask: async () => ({ taskId: "pending-scope-slot" }),
    createTaskFromText: async (_session, _text, scope) => { createdScope = scope; return { taskId: realTask.taskId }; },
  });
  const session = await pairPhone(api, "pending-scope-phone");
  const auth = phoneAuth(session);
  const reservation = await api.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(reservation.status, 201);
  const pendingTaskId = (reservation.body as { taskId: string }).taskId;
  assert.equal(api.claimTask(pendingTaskId, session.deviceId), true);

  const widened = await api.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: {
    commandId: "pending-scope-widen",
    taskId: pendingTaskId,
    kind: "text",
    text: "提交这项操作",
    scope: { mode: "ask_before_commit", allowCommit: true },
  } });
  assert.equal(widened.status, 409);
  assert.equal((widened.body as { error: { code: string } }).error.code, "TASK_SCOPE_CONFLICT");
  assert.equal(createdScope, undefined);

  const first = await api.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: {
    commandId: "pending-scope-read",
    taskId: pendingTaskId,
    kind: "text",
    text: "继续查询公开信息",
    scope: { mode: "read", allowCommit: false },
  } });
  assert.equal(first.status, 200);
  assert.deepEqual(createdScope, { mode: "read", allowCommit: false, explicit: true });
  await voice.close();
});

test("a pending reservation rechecks the latest write guard before first materialization", async () => {
  const pairing = new PairingService({ randomToken: () => "pending-late-guard-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  let blocked = false;
  let created = 0;
  const api = new PhoneApi({
    pairing,
    voice,
    createTask: async () => ({ taskId: "pending-late-guard-slot" }),
    canStartNewTask: async () => blocked ? { allowed: false, reason: "latest write is still unresolved" } : { allowed: true },
    createTaskFromText: async () => { created += 1; return { taskId: "should-not-materialize" }; },
  });
  const session = await pairPhone(api, "pending-late-guard-phone");
  const auth = phoneAuth(session);
  const reservation = await api.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "read", allowCommit: false } } });
  assert.equal(reservation.status, 201);
  const pendingTaskId = (reservation.body as { taskId: string }).taskId;
  assert.equal(api.claimTask(pendingTaskId, session.deviceId), true);
  blocked = true;
  const first = await api.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "pending-late-guard-first", taskId: pendingTaskId, kind: "text", text: "继续查询" } });
  assert.equal(first.status, 409);
  assert.equal(created, 0);
  await voice.close();
});

test("concurrent new-task reservations are serialized and retry the same pending id", async () => {
  const pairing = new PairingService({ randomToken: () => "concurrent-reservation-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  let api!: PhoneApi;
  let session!: TestPhoneSession;
  let createStarted!: () => void;
  let releaseCreate!: () => void;
  const started = new Promise<void>((resolve) => { createStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  let createCalls = 0;
  api = new PhoneApi({
    pairing,
    voice,
    canStartNewTask: async () => ({ allowed: true }),
    createTask: async () => {
      createCalls += 1;
      createStarted();
      await gate;
      const taskId = `pending-concurrent-${String(createCalls)}`;
      api.claimTask(taskId, session.deviceId);
      return { taskId };
    },
  });
  session = await pairPhone(api, "concurrent-reservation-phone");
  const auth = phoneAuth(session);
  const firstPromise = api.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "read", allowCommit: false } } });
  await started;
  const secondPromise = api.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "read", allowCommit: false } } });
  releaseCreate();
  const first = await firstPromise;
  const second = await secondPromise;
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.equal((second.body as { taskId: string }).taskId, (first.body as { taskId: string }).taskId);
  assert.equal(createCalls, 1);
  await voice.close();
});

test("default materialization and new-task reservation share one device creation lock", async () => {
  const pairing = new PairingService({ randomToken: () => "default-create-lock-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  let api!: PhoneApi;
  let session!: TestPhoneSession;
  let createStarted!: () => void;
  let releaseCreate!: () => void;
  const started = new Promise<void>((resolve) => { createStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseCreate = resolve; });
  let busy = false;
  let durableCreates = 0;
  let reservationCreates = 0;
  const controllers = new Map<string, InteractionController>();
  api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => controllers.get(taskId),
    canStartNewTask: async () => ({ allowed: !busy }),
    createTask: async () => { reservationCreates += 1; return { taskId: "pending-after-default" }; },
    createTaskFromText: async () => {
      durableCreates += 1;
      createStarted();
      await gate;
      busy = true;
      const controller = new InteractionController("default-materialized", { onUserText: () => ({ initial: true }) });
      controllers.set(controller.taskId, controller);
      return { taskId: controller.taskId };
    },
  });
  session = await pairPhone(api, "default-create-lock-phone");
  const auth = phoneAuth(session);
  const firstPromise = api.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "default-first", taskId: "default", kind: "text", text: "先查公开信息" } });
  await started;
  const reservationPromise = api.handle({ method: "POST", path: "/api/phone/tasks/new", headers: auth, body: { scope: { mode: "read", allowCommit: false } } });
  releaseCreate();
  const first = await firstPromise;
  const reservation = await reservationPromise;
  assert.equal(first.status, 200);
  assert.equal(reservation.status, 409);
  assert.equal((reservation.body as { error: { code: string } }).error.code, "TASK_RESULT_UNVERIFIED");
  assert.equal(durableCreates, 1);
  assert.equal(reservationCreates, 0);
  await voice.close();
});

test("a published non-default controller without an owner is private while default remains the start slot", async () => {
  const pairing = new PairingService({ randomToken: () => "orphan-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const defaultController = new InteractionController("default");
  const orphanController = new InteractionController("published-without-owner");
  const controllers = new Map([[defaultController.taskId, defaultController], [orphanController.taskId, orphanController]]);
  const api = new PhoneApi({ pairing, voice, getInteraction: (_session, taskId) => controllers.get(taskId) });
  const session = await pairPhone(api, "owner-check");
  const auth = phoneAuth(session);
  const defaultState = await api.handle({ method: "GET", path: "/api/phone/state?taskId=default", headers: auth });
  const orphanState = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${orphanController.taskId}`, headers: auth });
  const orphanCommand = await api.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "orphan-command", taskId: orphanController.taskId, kind: "text", text: "private" } });
  assert.equal(defaultState.status, 200);
  assert.equal(orphanState.status, 403);
  assert.equal(orphanCommand.status, 403);
  assert.equal(api.claimTask(orphanController.taskId, session.deviceId), true);
  const claimedState = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${orphanController.taskId}`, headers: auth });
  assert.equal(claimedState.status, 200);
  await voice.close();
});

test("terminal continuation rechecks the session after an awaited continuation and stops after revoke", async () => {
  const pairing = new PairingService({ randomToken: () => "deferred-continuation-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const oldTask = new InteractionController("deferred-old-task");
  oldTask.setResult({ outcome: "succeeded", text: "old result", checkedAt: 1_000, verified: true });
  const controllers = new Map<string, InteractionController>([[oldTask.taskId, oldTask]]);
  let continuationStarted!: () => void;
  let releaseContinuation!: (value: undefined) => void;
  const continuationStartedPromise = new Promise<void>((resolve) => { continuationStarted = resolve; });
  const continuationPromise = new Promise<undefined>((resolve) => { releaseContinuation = resolve; });
  let created = 0;
  const api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => controllers.get(taskId),
    getTaskContinuation: async () => {
      continuationStarted();
      return continuationPromise;
    },
    createTaskFromText: async () => {
      created += 1;
      return { taskId: "late-created-task" };
    },
  });
  const session = await pairPhone(api, "deferred-phone");
  const auth = phoneAuth(session);
  assert.equal(api.claimTask(oldTask.taskId, session.deviceId), true);
  const commandPromise = api.handle({ method: "POST", path: "/api/phone/commands", headers: auth, body: { commandId: "deferred-followup", taskId: oldTask.taskId, kind: "text", text: "ask the old source" } });
  await continuationStartedPromise;
  const revoked = await api.handle({ method: "POST", path: `/api/pairing/sessions/${session.sessionId}`, local: true, body: { action: "revoke" } });
  assert.equal(revoked.status, 200);
  releaseContinuation(undefined);
  const response = await commandPromise;
  assert.equal(response.status, 401);
  assert.equal((response.body as { error: { code: string } }).error.code, "SESSION_INVALID");
  assert.equal(created, 0);
  await voice.close();
});

test("control lease expiry keeps the same device owner so a reconnect can continue the task", async () => {
  let now = 10_000;
  const pairing = new PairingService({ now: () => now, randomToken: () => "lease-owner-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const controller = new InteractionController("lease-owned-task", { onUserText: () => ({ initial: true }) });
  const api = new PhoneApi({ pairing, voice, controlLeaseMs: 1_000, now: () => now, interaction: controller });
  const session = await pairPhone(api, "same-phone");
  const auth = phoneAuth(session);
  assert.equal(api.claimTask(controller.taskId, session.deviceId), true);
  const initial = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${controller.taskId}`, headers: auth });
  assert.equal(initial.status, 200);
  now += 1_001;
  const afterLease = await api.handle({ method: "GET", path: `/api/phone/state?taskId=${controller.taskId}`, headers: auth });
  assert.equal(afterLease.status, 200);
  await voice.close();
});

test("control lease expiry revokes the phone session and notifies the interaction layer", async () => {
  let now = 1_000;
  let expired = false;
  let expiryReason = "";
  let tokenCounter = 0;
  const pairing = new PairingService({ now: () => now, randomToken: () => `token-${String(++tokenCounter).padStart(2, "0")}-abcdefghijklmnopqrstuvwxyz` });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const api = new PhoneApi({ pairing, voice, controlLeaseMs: 2_000, now: () => now, onSessionExpired: (_session, reason) => { expired = true; expiryReason = reason; } });
  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "lease-test" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string } }).session;
  await api.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  now += 2_001;
  const expiredResponse = await api.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal(expiredResponse.status, 200);
  assert.equal((expiredResponse.body as { pairingRequired: boolean }).pairingRequired, false);
  assert.equal(expired, true);
  assert.equal(expiryReason, "control_lease_expired");
  await voice.close();
});

test("local management can revoke a device separately from a short control lease", async () => {
  const pairing = new PairingService({ randomToken: () => "revoke-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  let expiryReason = "";
  const api = new PhoneApi({ pairing, voice, onSessionExpired: (_session, reason) => { expiryReason = reason; } });
  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "revoke-test" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionId: string; sessionToken: string } }).session;
  const revoked = await api.handle({ method: "POST", path: `/api/pairing/sessions/${session.sessionId}`, local: true, body: { action: "revoke" } });
  assert.equal(revoked.status, 200);
  assert.equal(expiryReason, "session_revoked");
  const bootstrap = await api.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal((bootstrap.body as { pairingRequired: boolean }).pairingRequired, true);
  await voice.close();
});

test("long-lived pairing expiry is distinct from a short control lease", async () => {
  let now = 1_000;
  let expiryReason = "";
  const pairing = new PairingService({
    now: () => now,
    sessionTtlMs: 2_000,
    randomToken: () => "long-expiry-token-abcdefghijklmnopqrstuvwxyz",
  });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const api = new PhoneApi({
    pairing,
    voice,
    controlLeaseMs: 30_000,
    now: () => now,
    onSessionExpired: (_session, reason) => { expiryReason = reason; },
  });
  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "long-expiry" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string } }).session;
  now += 2_001;
  await api.handle({ method: "GET", path: "/api/pairing/sessions", local: true });
  assert.equal(expiryReason, "session_expired");
  const bootstrap = await api.handle({ method: "GET", path: "/api/phone/bootstrap", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal((bootstrap.body as { pairingRequired: boolean }).pairingRequired, true);
  await voice.close();
});

test("text sent to a terminal task starts a fresh read-only task instead of revising history", async () => {
  const pairing = new PairingService({ randomToken: () => "terminal-followup-token-abcdefghijklmnopqrstuvwxyz" });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const oldController = new InteractionController("old-task");
  oldController.setResult({ outcome: "succeeded", text: "上一项已核验", checkedAt: 1_000, verified: true });
  const controllers = new Map<string, InteractionController>([[oldController.taskId, oldController]]);
  let createdScope: TaskScopeSelection | undefined;
  const api = new PhoneApi({
    pairing,
    voice,
    getInteraction: (_session, taskId) => controllers.get(taskId),
    createTaskFromText: async (_session, _text, scope) => {
      createdScope = scope;
      const next = new InteractionController("new-task", { onUserText: () => ({ initial: true }) });
      controllers.set(next.taskId, next);
      return { taskId: next.taskId };
    },
  });
  const challenge = await api.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4123" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await api.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "terminal-followup" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await api.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const status = await api.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (status.body as { session: { sessionToken: string; csrfToken: string; deviceId: string } }).session;
  api.claimTask("old-task", session.deviceId);

  const response = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken },
    body: { commandId: "terminal-followup-command", taskId: "old-task", kind: "text", text: "查询下一项公开安排" },
  });
  assert.equal(response.status, 200);
  const payload = response.body as { snapshot: { taskId: string } };
  assert.equal(payload.snapshot.taskId, "new-task");
  assert.equal(createdScope?.mode, "read");
  assert.equal(oldController.snapshot().result?.text, "上一项已核验");
  await voice.close();
});
