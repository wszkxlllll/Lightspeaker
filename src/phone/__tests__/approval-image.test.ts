import assert from "node:assert/strict";
import test from "node:test";
import { InteractionController } from "../../interaction/protocol.js";
import { PhoneApi } from "../api.js";
import { UnavailableVoiceProvider, VoiceSessionManager } from "../audio.js";
import { PairingService } from "../pairing.js";

test("approval image requires the paired owner and the current, unexpired approval", async () => {
  let now = 10_000;
  const pairing = new PairingService({ now: () => now });
  const session = pair(pairing);
  const taskId = "image-task";
  const controller = new InteractionController(taskId, { now: () => now });
  const image = { mediaType: "image/jpeg" as const, dataBase64: "/9j/AA==", width: 800, height: 450 };
  let resolverCalls = 0;
  const api = new PhoneApi({
    pairing,
    voice: new VoiceSessionManager(new UnavailableVoiceProvider()),
    getInteraction: (_session, requestedTaskId) => requestedTaskId === taskId ? controller : undefined,
    getApprovalImage: async () => { resolverCalls += 1; return image; },
    now: () => now,
  });
  api.claimTask(taskId, session.deviceId);
  present(controller, now + 10_000);
  const headers = { authorization: `Bearer ${session.sessionToken}` };
  const unauthorized = await api.handle({ method: "GET", path: `/api/phone/approval-image?taskId=${taskId}&approvalId=approval-image&revision=0&controlGeneration=0` });
  assert.equal(unauthorized.status, 401);
  const current = await api.handle({ method: "GET", path: `/api/phone/approval-image?taskId=${taskId}&approvalId=approval-image&revision=0&controlGeneration=0`, headers });
  assert.equal(current.status, 200);
  assert.deepEqual(current.body, image);
  assert.equal(resolverCalls, 1);

  now += 20_001;
  const expired = await api.handle({ method: "GET", path: `/api/phone/approval-image?taskId=${taskId}&approvalId=approval-image&revision=0&controlGeneration=0`, headers });
  assert.equal(expired.status, 410);
  assert.equal(resolverCalls, 1);
  api.close();
});

test("approval image is discarded if the task changes while the resize is resolving", async () => {
  const pairing = new PairingService();
  const session = pair(pairing);
  const taskId = "image-race-task";
  const controller = new InteractionController(taskId);
  const api = new PhoneApi({
    pairing,
    voice: new VoiceSessionManager(new UnavailableVoiceProvider()),
    getInteraction: (_session, requestedTaskId) => requestedTaskId === taskId ? controller : undefined,
    getApprovalImage: async () => {
      controller.syncTaskView({ taskId, status: "active", revision: 1, controlGeneration: 1 });
      return { mediaType: "image/jpeg", dataBase64: "/9j/AA==", width: 800, height: 450 };
    },
  });
  api.claimTask(taskId, session.deviceId);
  present(controller, Date.now() + 60_000);
  const response = await api.handle({
    method: "GET",
    path: `/api/phone/approval-image?taskId=${taskId}&approvalId=approval-image&revision=0&controlGeneration=0`,
    headers: { authorization: `Bearer ${session.sessionToken}` },
  });
  assert.equal(response.status, 404);
  api.close();
});

function pair(pairing: PairingService) {
  const challenge = pairing.createChallenge("https://localhost:4780");
  const token = new URL(challenge.pairingUrl).searchParams.get("pair");
  assert.ok(token);
  const request = pairing.requestPairing(token, "test-phone");
  return pairing.approve(request.requestId);
}

function present(controller: InteractionController, expiresAt: number): void {
  controller.syncTaskView({
    taskId: controller.taskId,
    status: "waiting_user",
    revision: 0,
    controlGeneration: 0,
    pendingApproval: {
      approvalId: "approval-image",
      operationId: "operation-image",
      summary: "当前操作需要确认",
      expiresAt,
      confirmation: {
        screenImage: { available: true, label: "请求确认时的画面" },
      },
    },
  });
}
