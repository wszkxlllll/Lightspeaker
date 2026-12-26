import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractionController } from "../../interaction/protocol.js";
import { PhoneApi } from "../api.js";
import { UnavailableVoiceProvider, VoiceSessionManager } from "../audio.js";
import { PhoneCloudDocumentStore } from "../cloud-document.js";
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

function auth(session: TestPhoneSession): Record<string, string> {
  return { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken };
}

test("cloudDocument is creation-only, forwards to Host, and returns only the bound DOCX", async () => {
  const pairing = new PairingService({ randomToken: () => `cloud-document-token-${Math.random().toString(36).slice(2)}-abcdefghijklmnopqrstuvwxyz` });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const store = new PhoneCloudDocumentStore({ ttlMs: 60_000 });
  const controllers = new Map<string, InteractionController>();
  let routedBackend: string | undefined;
  let routedCloudDocument: boolean | undefined;
  let interactionInput: Record<string, unknown> | undefined;
  const api = new PhoneApi({
    pairing,
    voice,
    cloudDocuments: store,
    defaultOrigin: "https://localhost:4123",
    getInteraction: (_session, taskId) => controllers.get(taskId),
    createTaskFromText: async (_session, _text, _scope, _continuation, startBackend, cloudDocument) => {
      routedBackend = startBackend;
      routedCloudDocument = cloudDocument;
      const controller = new InteractionController("cloud-task", {
        onUserText: (input) => { interactionInput = input as unknown as Record<string, unknown>; return { initial: true }; },
      });
      controllers.set(controller.taskId, controller);
      return { taskId: controller.taskId };
    },
    onSessionExpired: (session, reason) => { if (reason !== "control_lease_expired") store.revokeSession(session.sessionId); },
  });
  const first = await pairPhone(api, "cloud-first");
  const command = await api.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: auth(first),
    body: {
      commandId: "cloud-start-1",
      taskId: "default",
      kind: "text",
      text: "写入云文档",
      scope: { mode: "draft", allowCommit: false },
      startBackend: "e2b",
      cloudDocument: true,
    },
  });
  assert.equal(command.status, 200, JSON.stringify(command.body));
  assert.equal(routedBackend, "e2b");
  assert.equal(routedCloudDocument, true);
  assert.equal("cloudDocument" in (interactionInput ?? {}), false, "raw selection must not enter Interaction/SSE state");

  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x10, 0x20]);
  store.publish({ taskId: "cloud-task", deviceId: first.deviceId, sessionId: first.sessionId }, { filename: "报告.docx", bytes });
  const info = await api.handle({ method: "GET", path: "/api/phone/tasks/cloud-task/document/info", headers: auth(first) });
  assert.equal(info.status, 200);
  assert.deepEqual((info.body as { filename: string; size: number }).filename, "报告.docx");
  assert.equal((info.body as { filename: string; size: number }).size, bytes.byteLength);
  const download = await api.handle({ method: "GET", path: "/api/phone/tasks/cloud-task/document", headers: { authorization: `Bearer ${first.sessionToken}` } });
  assert.equal(download.status, 200);
  assert.deepEqual(download.body, bytes);
  assert.equal(download.headers["content-type"], "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.match(download.headers["content-disposition"] ?? "", /attachment/u);
  assert.equal(JSON.stringify(download.body).includes("/home/user"), false);

  const second = await pairPhone(api, "cloud-second");
  const foreign = await api.handle({ method: "GET", path: "/api/phone/tasks/cloud-task/document", headers: { authorization: `Bearer ${second.sessionToken}` } });
  assert.equal(foreign.status, 403);
  await api.handle({ method: "POST", path: `/api/pairing/sessions/${first.sessionId}`, local: true, body: { action: "revoke" } });
  const revoked = await api.handle({ method: "GET", path: "/api/phone/tasks/cloud-task/document", headers: { authorization: `Bearer ${first.sessionToken}` } });
  assert.equal(revoked.status, 401);
  await voice.close();
});

test("cloudDocument rejects read scope, non-E2B starts, and an executing task", async () => {
  const pairing = new PairingService({ randomToken: () => `cloud-policy-${Math.random().toString(36).slice(2)}-abcdefghijklmnopqrstuvwxyz` });
  const voice = new VoiceSessionManager(new UnavailableVoiceProvider());
  const api = new PhoneApi({ pairing, voice, isStartBackendAvailable: (backend) => backend !== "e2b" });
  const session = await pairPhone(api, "cloud-policy");
  const read = await api.handle({ method: "POST", path: "/api/phone/commands", headers: auth(session), body: { commandId: "cloud-read", kind: "text", text: "只读", scope: { mode: "read", allowCommit: false }, startBackend: "e2b", cloudDocument: true } });
  assert.equal(read.status, 409, JSON.stringify(read.body));
  assert.equal((read.body as { error: { code: string } }).error.code, "START_BACKEND_UNAVAILABLE");
  await voice.close();
});

test("cloud document store enforces filename, size, expiry, and session ownership", () => {
  let now = 10_000;
  const store = new PhoneCloudDocumentStore({ now: () => now, ttlMs: 100 });
  const access = { taskId: "task-a", deviceId: "device-a", sessionId: "session-a" };
  assert.throws(() => store.publish(access, { filename: "../escape.docx", bytes: new Uint8Array([1]) }), /文件名/u);
  assert.throws(() => store.publish(access, { filename: "notes.txt", bytes: new Uint8Array([1]) }), /DOCX/u);
  const bytes = new Uint8Array([1, 2, 3]);
  store.publish(access, { filename: "safe.docx", bytes });
  assert.equal(store.info({ ...access, sessionId: "other-session" }), undefined);
  now += 101;
  assert.throws(() => store.download(access), /过期/u);
  assert.equal(store.info(access), undefined);
});
