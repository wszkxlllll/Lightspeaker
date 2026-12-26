import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPhoneBridge, type PhoneBridgeOptions } from "../phone-bridge.js";
import type { HostServices, TaskView } from "../contracts.js";
import { createTaskPort } from "../../task/index.js";

interface PhoneSession {
  readonly sessionId: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
}

function task(taskId: string, status = "active"): TaskView {
  return { taskId, status, revision: 0, controlGeneration: 0, userRequest: "", facts: [] };
}

test("PhoneBridge resolves Writer bytes after a successful E2B task and keeps them outside the task view", async () => {
  let current = task("bridge-cloud-task");
  let createInput: Record<string, unknown> | undefined;
  let releaseWriter!: () => void;
  let signalWriterStarted!: () => void;
  const writerGate = new Promise<void>((resolve) => { releaseWriter = resolve; });
  const writerStarted = new Promise<void>((resolve) => { signalWriterStarted = resolve; });
  let firstWriterRead = true;
  const fakeTask = {
    async create(input: Record<string, unknown>) { createInput = input; current = { ...current, userRequest: String(input.text ?? "") }; return current; },
    async view() { return current; },
    async command(_command: unknown) { return { accepted: true, view: current }; },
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
      descriptor: { id: "lightspeaker-e2b", version: "test", kind: "desktop", environmentId: "e2b-test" },
      capabilities: { actions: [] },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: Record<string, unknown>) {
      const created = await fakeTask.create(input);
      await services.interaction?.publish(created);
      return created;
    },
    async view() { return current; },
    async command(command: Parameters<HostServices["task"]["command"]>[0]) { return fakeTask.command(command); },
  };
  const bridge = createPhoneBridge({
    runtime: runtime as unknown as PhoneBridgeOptions["runtime"],
    services,
    config: { phoneOrigin: "https://localhost:4780", port: 4780, backend: "e2b" },
    getCloudDocument: async (taskId) => {
      if (taskId !== "bridge-cloud-task") return undefined;
      if (firstWriterRead) {
        firstWriterRead = false;
        signalWriterStarted();
        await writerGate;
      }
      return { filename: "writer-result.docx", bytes: new Uint8Array([0x50, 0x4b, 3, 4]) };
    },
  });
  const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4780" });
  const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
  const pending = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "writer-phone" } });
  const requestId = (pending.body as { requestId: string }).requestId;
  await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
  const approved = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
  const session = (approved.body as { session: PhoneSession & { deviceId: string } }).session;
  const command = await bridge.phoneApi.handle({
    method: "POST",
    path: "/api/phone/commands",
    headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken },
    body: {
      commandId: "bridge-cloud-start",
      taskId: "default",
      kind: "text",
      text: "写云文档",
      scope: { mode: "draft", allowCommit: false },
      startBackend: "e2b",
      cloudDocument: true,
      referenceMaterial: { filename: "材料.txt", mimeType: "text/plain; charset=utf-8", text: "本地参考" },
    },
  });
  assert.equal(command.status, 200, JSON.stringify(command.body));
  assert.equal(createInput?.cloudDocument, true);
  assert.equal(createInput?.startBackend, "e2b");
  assert.deepEqual(createInput?.referenceMaterial, { filename: "材料.txt", mimeType: "text/plain; charset=utf-8", text: "本地参考" });
  current = { ...current, status: "completed" };
  const terminalPublish = bridge.interaction.publish(current);
  await writerStarted;
  assert.notEqual(bridge.interaction.controller("bridge-cloud-task").snapshot().status, "completed", "completed must not reach the phone before Writer readiness");
  releaseWriter();
  await terminalPublish;
  const info = await bridge.phoneApi.handle({ method: "GET", path: "/api/phone/tasks/bridge-cloud-task/document/info", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal(info.status, 200, JSON.stringify(info.body));
  const refreshedInfo = await bridge.phoneApi.handle({ method: "GET", path: "/api/phone/tasks/bridge-cloud-task/document/info", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal(refreshedInfo.status, 200, "a refresh must retain the ready metadata");
  const download = await bridge.phoneApi.handle({ method: "GET", path: "/api/phone/tasks/bridge-cloud-task/document", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal(download.status, 200);
  assert.deepEqual(download.body, new Uint8Array([0x50, 0x4b, 3, 4]));
  assert.equal(JSON.stringify(bridge.interaction.controller("bridge-cloud-task").snapshot()).includes("writer-result.docx"), false);
  const revoked = await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/sessions/${session.sessionId}`, local: true, body: { action: "revoke" } });
  assert.equal(revoked.status, 200);
  const afterRevoke = await bridge.phoneApi.handle({ method: "GET", path: "/api/phone/tasks/bridge-cloud-task/document", headers: { authorization: `Bearer ${session.sessionToken}` } });
  assert.equal(afterRevoke.status, 401);
  await bridge.close();
});

test("PhoneBridge resolves a document through the durable TaskPort and keeps the artifact out of its view", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lightspeaker-cloud-document-port-"));
  const taskPort = createTaskPort({ config: { dataDir } });
  let documentTaskId: string | undefined;
  let interaction: { publish(view: TaskView): Promise<void> } | undefined;
  const services = {
    task: taskPort,
    agent: { cancel() {}, async close() {} },
    review: { async evaluate() { return { kind: "stop" as const, reason: "test" }; }, async decide() { return { accepted: true }; } },
    execution: { async stop() { return { confirmed: true }; }, resume() {}, async execute() { return { status: "blocked" as const }; }, async health() { return {}; }, async close() {} },
    verifier: { async verify() { return { status: "unconfirmed" as const }; } },
    backend: {
      descriptor: { id: "lightspeaker-e2b", version: "test", kind: "desktop", environmentId: "e2b-test" },
      capabilities: { actions: [] },
      async close() {},
    },
  } as unknown as HostServices;
  const runtime = {
    async createTask(input: Record<string, unknown>) {
      const created = await taskPort.create(input as Parameters<typeof taskPort.create>[0]);
      await interaction?.publish(created as unknown as TaskView);
      return created;
    },
    async view(taskId: string) {
      return taskPort.view(taskId);
    },
    async command(command: Parameters<typeof taskPort.command>[0]) {
      return taskPort.command(command);
    },
  };
  const bridge = createPhoneBridge({
    runtime: runtime as unknown as PhoneBridgeOptions["runtime"],
    services,
    config: { phoneOrigin: "https://localhost:4781", port: 4781, backend: "e2b" },
    getCloudDocument: async (taskId) => taskId === documentTaskId
      ? { filename: "durable-writer.docx", bytes: new Uint8Array([0x50, 0x4b, 3, 4]) }
      : undefined,
  });
  interaction = bridge.interaction;
  try {
    const challenge = await bridge.phoneApi.handle({ method: "GET", path: "/api/pairing/challenge", local: true, origin: "https://localhost:4781" });
    const token = new URL((challenge.body as { pairingUrl: string }).pairingUrl).searchParams.get("pair")!;
    const pending = await bridge.phoneApi.handle({ method: "POST", path: "/api/pairing/request", body: { token, deviceName: "durable-writer-phone" } });
    const requestId = (pending.body as { requestId: string }).requestId;
    await bridge.phoneApi.handle({ method: "POST", path: `/api/pairing/requests/${requestId}`, local: true, body: { action: "approve" } });
    const approved = await bridge.phoneApi.handle({ method: "GET", path: `/api/pairing/requests/${requestId}?token=${encodeURIComponent(token)}` });
    const session = (approved.body as { session: PhoneSession & { deviceId: string } }).session;
    const command = await bridge.phoneApi.handle({
      method: "POST",
      path: "/api/phone/commands",
      headers: { authorization: `Bearer ${session.sessionToken}`, "x-csrf-token": session.csrfToken },
      body: {
        commandId: "durable-cloud-start",
        taskId: "default",
        kind: "text",
        text: "写云文档",
        scope: { mode: "draft", allowCommit: false },
        startBackend: "e2b",
        cloudDocument: true,
      },
    });
    assert.equal(command.status, 200, JSON.stringify(command.body));
    const commandBody = command.body as { snapshot?: { taskId?: string }; receipt?: { snapshot?: { taskId?: string } } };
    documentTaskId = commandBody.snapshot?.taskId ?? commandBody.receipt?.snapshot?.taskId;
    assert.ok(documentTaskId);

    const finished = await taskPort.finish(documentTaskId, {
      status: "success",
      summary: "文件已验证可读取",
      evidence: {
        source: "browser-observation",
        taskId: documentTaskId,
        revision: 0,
        generation: 0,
        observationId: "cloud-document-observation",
        complete: true,
        relevant: true,
        sourceKinds: ["body"],
        sourceLocated: true,
        sourceUrl: "https://example.test/cloud-document",
      },
    });
    assert.equal(finished.accepted, true, JSON.stringify(finished));
    const completed = await taskPort.view(documentTaskId);
    assert.ok(completed?.status === "completed" || completed?.status === "succeeded");
    await bridge.interaction.publish(completed!);

    const info = await bridge.phoneApi.handle({ method: "GET", path: `/api/phone/tasks/${documentTaskId}/document/info`, headers: { authorization: `Bearer ${session.sessionToken}` } });
    assert.equal(info.status, 200, JSON.stringify(info.body));
    const download = await bridge.phoneApi.handle({ method: "GET", path: `/api/phone/tasks/${documentTaskId}/document`, headers: { authorization: `Bearer ${session.sessionToken}` } });
    assert.equal(download.status, 200, JSON.stringify(download.body));
    assert.deepEqual(download.body, new Uint8Array([0x50, 0x4b, 3, 4]));
    assert.equal(JSON.stringify(bridge.interaction.controller(documentTaskId).snapshot()).includes("durable-writer.docx"), false);
  } finally {
    await bridge.close();
    taskPort.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
