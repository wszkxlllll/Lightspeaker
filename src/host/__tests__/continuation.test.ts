import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHostAgentPort } from "../../agent/host-port.js";
import type { GuiBackendCapabilities, ModelProvider, ProviderRequest, ProviderResponse } from "../../provider/contracts.js";
import { createTaskPort } from "../../task/index.js";

const capabilities: GuiBackendCapabilities = {
  observe: { scopes: ["page"], supportsText: true, supportsStructured: true, supportsScreenshot: false },
  actions: [{ name: "click", description: "click", inputSchema: { type: "object" }, effects: ["read"], target: "reference" }],
};

test("real Task facts reach HostAgentPort as one continuation memory without authority", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-host-continuation-"));
  const taskPort = createTaskPort({ config: { dataDir: directory } });
  let request: ProviderRequest | undefined;
  const provider: ModelProvider = {
    id: "continuation-test",
    async decide(input) {
      request = input;
      return { responseId: "continuation-response", decision: { kind: "finish", status: "success", summary: "已复用上一轮公开来源。" } } as ProviderResponse;
    },
    async close() {},
  };
  const browser = {
    capabilities: () => capabilities,
    async observeForAgent() {
      return { id: "followup-observation", summary: "follow-up page", complete: true, fields: { "page:text": { value: "公开正文" } } };
    },
  };
  const agent = createHostAgentPort({ provider, browser });
  try {
    const created = await taskPort.create({
      text: "刚才来源呢",
      pairingId: "pair-host-continuation",
      continuation: {
        parentTaskId: "task-finished",
        originalRequest: "查周一开放时间",
        latestAnswer: { status: "success", summary: "周一 10:00 开放。", revision: 2, sourceUrl: "https://example.test", sourceKind: "body" },
        latestProgress: "上一项结果已保留。",
      },
    });
    const view = await taskPort.view(created.taskId, "pair-host-continuation");
    assert.ok(view);
    assert.equal(view.continuation?.latestAnswer?.summary, "周一 10:00 开放。");
    assert.equal(view.facts?.some((fact) => fact.key === "task.continuation"), false);
    const turn = await agent.next({ task: view!, signal: new AbortController().signal });
    assert.equal(turn.proposal.kind, "finish");
    const serialized = JSON.stringify(request?.input ?? []);
    assert.match(serialized, /周一 10:00 开放/u);
    assert.match(serialized, /https:\/\/example\.test/u);
    assert.doesNotMatch(serialized, /approval|allowCommit|control:|private/u);
  } finally {
    await agent.close();
    taskPort.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
