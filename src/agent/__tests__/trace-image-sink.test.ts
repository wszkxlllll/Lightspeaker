import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { test } from "node:test";
import { createHostAgentPort } from "../host-port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderRequest, ProviderResponse } from "../../provider/contracts.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["workspace"], supportsText: true, supportsStructured: true, supportsScreenshot: true },
  actions: [{ name: "click", description: "click", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
};

test("opt-in trace registers the exact attached frame as one bounded thumbnail and reuses it", async () => {
  const root = mkdtempSync(join("E:\\Lightspeaker-Acceptance-20261223", "effects-image-evidence-"));
  try {
    const traceFile = join(root, "agent-trace.jsonl");
    const imageDir = join(root, "model-image-evidence");
    const image = rgbaPng(1_400, 900);
    let observations = 0;
    const browser = {
      capabilities: () => capabilities,
      async observeForAgent() {
        observations += 1;
        return {
          id: observations < 3 ? "frame-1" : "frame-2",
          summary: "synthetic local frame",
          complete: true,
          fields: {},
          image: { mediaType: "image/png", dataBase64: image, width: 1_400, height: 900 },
        };
      },
    };
    const provider = new QueueProvider([
      response("first", { kind: "act", steps: [{ id: "read", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } }] }),
      response("second", { kind: "act", steps: [{ id: "read-again", action: "click", arguments: {}, effect: "read", target: { reference: "control:1" } }] }),
      response("finish", { kind: "finish", status: "success", summary: "done" }),
    ]);
    const port = createHostAgentPort({
      provider,
      browser,
      config: { agentTraceFile: traceFile, agentTraceImageDir: imageDir },
    });
    const task = { taskId: "trace-image-task", revision: 0, controlGeneration: 0, userRequest: "read", facts: [] };
    await port.next({ task, signal: new AbortController().signal });
    assert.equal(provider.requests[0]?.input.at(-1)?.content?.some((content) => content.type === "image" && content.dataBase64 === image), true, "first provider request must carry the source frame");
    port.record(task.taskId, { kind: "act", status: "performed" });
    await port.next({ task, signal: new AbortController().signal });
    assert.equal(provider.requests[1]?.input.at(-1)?.content?.some((content) => content.type === "image"), false, "identical observation is not reattached");
    port.record(task.taskId, { kind: "act", status: "performed" });
    await port.next({ task, signal: new AbortController().signal });
    assert.equal(provider.requests[2]?.input.at(-1)?.content?.some((content) => content.type === "image" && content.dataBase64 === image), true, "new observation id carries the same source frame");

    await waitForImageEvidence(traceFile, 2);
    const records = readFileSync(traceFile, "utf8").trim().split(/\r?\n/u).map((line) => JSON.parse(line) as Record<string, unknown>);
    const requests = records.filter((entry) => entry.type === "model.request");
    assert.equal(requests.length, 3);
    const pendingEvidence = ((requests[0]?.observation as Record<string, unknown> | undefined)?.imageEvidence ?? {}) as Record<string, unknown>;
    const repeatedEvidence = ((requests[1]?.observation as Record<string, unknown> | undefined)?.imageEvidence ?? {}) as Record<string, unknown>;
    const imageEvents = records.filter((entry) => entry.type === "model.image_evidence");
    assert.equal(imageEvents.length, 2);
    const firstEvidence = imageEvents[0]!.imageEvidence as Record<string, unknown>;
    const reusedEvidence = imageEvents[1]!.imageEvidence as Record<string, unknown>;
    assert.equal(pendingEvidence.registered, false, JSON.stringify(pendingEvidence));
    assert.equal(pendingEvidence.reason, "registration_pending");
    assert.equal(firstEvidence.captured, true);
    assert.equal(firstEvidence.attached, true);
    assert.equal(firstEvidence.registered, true, JSON.stringify(firstEvidence));
    assert.equal(firstEvidence.captureTimeKnown, false);
    assert.equal("capturedAt" in firstEvidence, false);
    assert.equal(repeatedEvidence.captured, true);
    assert.equal(repeatedEvidence.attached, false);
    assert.equal(repeatedEvidence.registered, false);
    assert.equal(repeatedEvidence.reason, "not_attached_to_model_request");
    assert.equal(reusedEvidence.attached, true);
    assert.equal(reusedEvidence.registered, true);
    const thumbnail = firstEvidence.thumbnail as Record<string, unknown>;
    const reusedThumbnail = reusedEvidence.thumbnail as Record<string, unknown>;
    assert.equal(thumbnail.mediaType, "image/jpeg");
    assert.equal(thumbnail.width, 900);
    assert.equal(thumbnail.height, 578);
    assert.equal(thumbnail.digest, reusedThumbnail.digest);
    assert.equal(reusedThumbnail.reused, true);
    assert.match(String(thumbnail.relativePath), /^model-image-evidence\/[0-9a-f]{64}\.jpg$/u);
    assert.equal(readdirSync(imageDir).length, 1, "same thumbnail digest must not create another file");
    const saved = readFileSync(join(root, String(thumbnail.relativePath).replaceAll("/", "\\")));
    assert.equal(saved.byteLength, Number(thumbnail.bytes));
    assert.ok(saved.byteLength < Buffer.from(image, "base64").byteLength, "trace stores the bounded thumbnail, not the source frame");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trace image storage remains disabled without the explicit image directory", async () => {
  const root = mkdtempSync(join("E:\\Lightspeaker-Acceptance-20261223", "effects-image-disabled-"));
  try {
    const traceFile = join(root, "agent-trace.jsonl");
    const image = rgbaPng(20, 10);
    const browser = {
      capabilities: () => capabilities,
      async observeForAgent() {
        return { id: "frame-disabled", summary: "synthetic local frame", complete: true, fields: {}, image: { mediaType: "image/png", dataBase64: image, width: 20, height: 10 } };
      },
    };
    const provider = new QueueProvider([response("finish", { kind: "finish", status: "success", summary: "done" })]);
    const port = createHostAgentPort({ provider, browser, config: { agentTraceFile: traceFile } });
    await port.next({ task: { taskId: "trace-image-disabled", revision: 0, controlGeneration: 0, userRequest: "read", facts: [] }, signal: new AbortController().signal });
    const records = readFileSync(traceFile, "utf8").trim().split(/\r?\n/u).map((line) => JSON.parse(line) as Record<string, unknown>);
    const request = records.find((entry) => entry.type === "model.request")!;
    const observation = request.observation as Record<string, unknown>;
    assert.equal(observation.imageAttached, true);
    assert.equal("imageEvidence" in observation, false, "default trace remains metadata-only");
    assert.equal(readdirSync(root).some((name) => name === "model-image-evidence"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

class QueueProvider implements ModelProvider {
  public readonly id = "trace-fixture";
  public readonly requests: ProviderRequest[] = [];
  public constructor(private readonly responses: ProviderResponse[]) {}
  public async decide(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (response === undefined) throw new Error("trace fixture response queue exhausted");
    return response;
  }
}

function response(id: string, decision: ProviderResponse["decision"]): ProviderResponse {
  return { responseId: id, decision, toolCall: { id: `call-${id}`, name: "act", arguments: { steps: [] } }, rawResponse: { id } };
}

function rgbaPng(width: number, height: number): string {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      rgba[offset] = x % 256;
      rgba[offset + 1] = y % 256;
      rgba[offset + 2] = (x + y) % 256;
      rgba[offset + 3] = 255;
    }
  }
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    rgba.copy(scanlines, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return chunk;
}

function crc32(value: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of value) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function waitForImageEvidence(traceFile: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const records = readFileSync(traceFile, "utf8").trim().split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
      if (records.filter((entry) => entry.type === "model.image_evidence").length >= count) return;
    } catch { /* trace may not have flushed its first line yet */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`image evidence timeout: ${traceFile}`);
}
