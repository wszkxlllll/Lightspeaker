import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractionController } from "../../interaction/protocol.js";
import type { TaskScopeSelection } from "../../interaction/protocol.js";
import { PhoneApi } from "../api.js";
import { UnavailableVoiceProvider, VoiceSessionManager } from "../audio.js";
import { PairingService } from "../pairing.js";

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
