import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";
import type { ExperiencePort, ExperienceScopeKey, ExperienceStageEvidence } from "../experience-port.js";

const scope: ExperienceScopeKey = {
  authorizationSubject: "profile-post-action",
  backendId: "edge-private",
  sourceId: "https://museum.example",
};

test("Host learns a navigate plus verified post-action observation without asking for an extra observe turn", async () => {
  let current: TaskView = {
    taskId: "post-action-task",
    status: "active",
    revision: 0,
    controlGeneration: 0,
    userRequest: "查官网开放时间",
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
  };
  let modelCalls = 0;
  let recordedStages: readonly ExperienceStageEvidence[] | undefined;
  const experience: ExperiencePort = {
    enabled: true,
    resolveScope: () => scope,
    bindTask() {},
    hintsForTask: async () => [],
    recordSuccess: async ({ stages }) => {
      recordedStages = stages;
      return { status: "stored" as const };
    },
  };
  const services = {
    task: {
      async create() { return current; },
      async view() { return current; },
      async finish(_taskId: string, result: { status?: string; summary?: string; evidence?: { sourceUrl?: string } }) {
        current = {
          ...current,
          status: result.status === "success" ? "succeeded" : "failed",
          lastResult: { outcome: result.status === "success" ? "succeeded" : "failed", text: result.summary ?? "", checkedAt: Date.now(), source: "agent", sourceUrl: result.evidence?.sourceUrl },
        };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView }) {
        modelCalls += 1;
        if (modelCalls === 1) {
          return {
            requestId: "post-action-act",
            proposal: {
              kind: "act" as const,
              taskId: input.task.taskId,
              revision: input.task.revision,
              generation: input.task.controlGeneration,
              action: { steps: [{ id: "navigate", action: "navigate", effect: "read", target: { reference: "role:link|Hours" } }] },
            },
          };
        }
        return {
          requestId: "post-action-finish",
          proposal: {
            kind: "finish" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            result: { status: "success" as const, summary: "hours", evidence: { sourceUrl: "https://museum.example/visit" } },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: {} }; } },
    execution: {
      async execute() {
        return {
          status: "executed" as const,
          receipt: {
            receipts: [{
              actionKind: "navigate",
              status: "performed",
              dispatched: true,
              browser: { after: { observationId: "post-action-observation", elements: [{ index: 1, visible: true }] } },
            }],
          },
        };
      },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
    experience,
  } as unknown as HostServices;
  const runtime = new HostRuntime(services, { maxTurns: 2 });
  await runtime.createTask({ text: "查官网开放时间", pairingId: "pair-post-action" });
  for (let attempt = 0; attempt < 40 && recordedStages === undefined; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(modelCalls, 2);
  assert.deepEqual(recordedStages?.map((stage) => stage.action), ["navigate", "read"]);
  assert.equal(runtime.events().some((event) => event.type === "experience.recorded"), true);
  await runtime.close();
});
