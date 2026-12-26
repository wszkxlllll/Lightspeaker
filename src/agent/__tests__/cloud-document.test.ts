import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProviderRequest } from "../context.js";
import type { AgentTaskInput } from "../contracts.js";

function input(overrides: Partial<AgentTaskInput> = {}): AgentTaskInput {
  return {
    taskId: "cloud-envelope-task",
    revision: 0,
    controlGeneration: 0,
    userRequest: "Prepare the requested Writer document",
    facts: [],
    observations: [],
    capabilities: {
      backendId: "lightspeaker-e2b-desktop",
      version: "test",
      observe: { scopes: ["workspace"], supportsText: false, supportsStructured: false, supportsScreenshot: true },
      actions: [],
    },
    ...overrides,
  };
}

test("cloud document marker and reference material reach the actual provider request envelope", () => {
  const request = buildProviderRequest(input({
    cloudDocument: true,
    referenceMaterial: { filename: "notes.txt", mimeType: "text/plain; charset=utf-8", text: "Writer source material" },
  }), [], "request-cloud-envelope");
  assert.match(request.instructions, /fresh, task-owned Writer draft/u);
  assert.match(request.instructions, /reference material attachment/u);
  const current = request.input.at(-1);
  assert.ok(current);
  const content = current.content?.find((item) => item.type === "text");
  assert.ok(content && content.type === "text");
  const envelope = JSON.parse(content.text) as Record<string, unknown>;
  assert.equal(envelope.cloudDocument, true);
  assert.deepEqual(envelope.referenceMaterial, {
    filename: "notes.txt",
    mimeType: "text/plain; charset=utf-8",
    text: "Writer source material",
  });
});

test("ordinary tasks do not receive cloud Writer instructions or attachment markers", () => {
  const request = buildProviderRequest(input(), [], "request-ordinary-envelope");
  assert.doesNotMatch(request.instructions, /fresh, task-owned Writer draft/u);
  const current = request.input.at(-1);
  assert.ok(current);
  const content = current.content?.find((item) => item.type === "text");
  assert.ok(content && content.type === "text");
  const envelope = JSON.parse(content.text) as Record<string, unknown>;
  assert.equal("cloudDocument" in envelope, false);
  assert.equal("referenceMaterial" in envelope, false);
});
