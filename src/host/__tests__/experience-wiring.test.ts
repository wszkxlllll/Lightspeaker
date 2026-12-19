import assert from "node:assert/strict";
import { test } from "node:test";
import { HostRuntime } from "../runtime.js";
import type { HostServices, TaskView } from "../contracts.js";
import type { ExperiencePort, ExperienceScopeKey } from "../experience-port.js";

const scope: ExperienceScopeKey = {
  authorizationSubject: "profile-anna",
  backendId: "edge-private",
  sourceId: "https://museum.example",
};

function makeServices(experience: ExperiencePort, taskId: string, received: Array<readonly unknown[]>): HostServices {
  let current: TaskView = {
    taskId,
    status: "active",
    revision: 0,
    controlGeneration: 0,
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
    facts: [{ key: "read.observation", source: "browser", value: { text: "public hours" } }],
  };
  let turns = 0;
  return {
    task: {
      async create(input: Parameters<HostServices["task"]["create"]>[0]) {
        current = { ...current, userRequest: input.text };
        return current;
      },
      async view() { return current; },
      async finish(_id: string, result: { status?: string; summary?: string; evidence?: { sourceUrl?: string } }) {
        current = {
          ...current,
          status: result.status === "success" ? "succeeded" : "failed",
          lastResult: {
            outcome: result.status === "success" ? "succeeded" : "failed",
            text: result.summary ?? "",
            checkedAt: Date.now(),
            source: "agent",
            ...(result.evidence?.sourceUrl === undefined ? {} : { sourceUrl: result.evidence.sourceUrl }),
          },
        };
      },
      async close() {},
    },
    agent: {
      async next(input: { task: TaskView; experienceHints?: readonly unknown[] }) {
        received.push(input.experienceHints ?? []);
        turns += 1;
        if (turns === 1) {
          return {
            requestId: `observe-${taskId}`,
            proposal: { kind: "observe" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, request: { scope: "page" } },
          };
        }
        if (turns === 2) {
          return {
            requestId: `navigate-${taskId}`,
            proposal: {
              kind: "act" as const,
              taskId: input.task.taskId,
              revision: input.task.revision,
              generation: input.task.controlGeneration,
              action: { steps: [{ id: "navigate", action: "navigate", effect: "read", target: { reference: "role:link|Hours" } }] },
            },
          };
        }
        if (turns === 3) {
          return {
            requestId: `final-observe-${taskId}`,
            proposal: { kind: "observe" as const, taskId: input.task.taskId, revision: input.task.revision, generation: input.task.controlGeneration, request: { scope: "page" } },
          };
        }
        return {
          requestId: `response-${taskId}`,
          proposal: {
            kind: "finish" as const,
            taskId: input.task.taskId,
            revision: input.task.revision,
            generation: input.task.controlGeneration,
            result: { status: "success" as const, summary: "public hours", evidence: { sourceUrl: "https://museum.example/private?token=drop" } },
          },
        };
      },
      cancel() {},
      async close() {},
    },
    review: { async evaluate() { return { kind: "allow" as const, permit: {} }; } },
    execution: {
      async observe() { return { status: "executed" as const, observation: { observationId: "obs-experience", text: "public hours" } }; },
      async execute() { return { status: "executed" as const }; },
      async stop() { return { confirmed: true }; },
      async health() { return {}; },
      async close() {},
    },
    verifier: { async verify() { return { status: "confirmed" as const }; } },
    interaction: { async publish() {}, async close() {} },
    experience,
  } as unknown as HostServices;
}

test("Host records one verified read-only success and injects only a later advisory hint for the same durable profile", async () => {
  let learned = false;
  const bound: Array<{ taskId: string; pairingId?: string; subjectKey: string; scope?: ExperienceScopeKey }> = [];
  const completions: TaskView[] = [];
  const retrievedScopes: Array<ExperienceScopeKey | undefined> = [];
  const experience: ExperiencePort = {
    enabled: true,
    resolveScope: ({ pairingId }) => pairingId === "pair-personal" ? scope : undefined,
    bindTask: (input) => { bound.push(input); },
    hintsForTask: async ({ scope: receivedScope }) => {
      retrievedScopes.push(receivedScope);
      return learned ? [{ intent: "find opening hours", method: "observe the current public page and read its visible hours section", sourceOrigin: "https://museum.example" }] : [];
    },
    recordSuccess: ({ task }) => { learned = true; completions.push(task); return { status: "stored" as const }; },
  };

  const firstHints: Array<readonly unknown[]> = [];
  const first = new HostRuntime(makeServices(experience, "experience-first", firstHints), { maxTurns: 4 });
  await first.createTask({ text: "find opening hours", pairingId: "pair-personal" });
  for (let attempt = 0; attempt < 30 && completions.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(completions.length, 1);
  for (let attempt = 0; attempt < 30 && !first.events().some((event) => event.type === "experience.recorded"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  const recorded = first.events().find((event) => event.type === "experience.recorded");
  assert.equal((recorded?.data as { status?: string } | undefined)?.status, "stored");
  assert.deepEqual(bound[0], { taskId: "experience-first", pairingId: "pair-personal", subjectKey: "profile-anna", scope });
  assert.deepEqual(firstHints, [[], [], [], []]);
  await first.close();

  const secondHints: Array<readonly unknown[]> = [];
  const second = new HostRuntime(makeServices(experience, "experience-second", secondHints), { maxTurns: 4 });
  await second.createTask({ text: "look up opening hours", pairingId: "pair-personal" });
  for (let attempt = 0; attempt < 30 && secondHints.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(secondHints.length, 4);
  assert.deepEqual(secondHints[0], [{ intent: "find opening hours", method: "observe the current public page and read its visible hours section", sourceOrigin: "https://museum.example" }]);
  assert.deepEqual(secondHints[1], secondHints[0]);
  assert.deepEqual(secondHints[2], secondHints[0]);
  assert.deepEqual(secondHints[3], secondHints[0]);
  assert.deepEqual(retrievedScopes.at(-1), scope);
  await second.close();
});

test("Host leaves experience unbound for a different or unprofiled subject", async () => {
  let recorded = 0;
  let hintRequests = 0;
  const experience: ExperiencePort = {
    enabled: true,
    resolveScope: ({ pairingId }) => pairingId === "pair-personal" ? scope : undefined,
    bindTask() {},
    hintsForTask: async () => { hintRequests += 1; return []; },
    recordSuccess: async () => { recorded += 1; },
  };
  const hints: Array<readonly unknown[]> = [];
  const runtime = new HostRuntime(makeServices(experience, "experience-booth", hints), { maxTurns: 4 });
  await runtime.createTask({ text: "find opening hours", pairingId: "pair-booth" });
  for (let attempt = 0; attempt < 30 && hints.length === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(hints, [[], [], [], []]);
  assert.equal(hintRequests, 0);
  assert.equal(recorded, 0);
  await runtime.close();
});

test("experience retrieval or persistence failures do not fail the real task path", async () => {
  const experience: ExperiencePort = {
    enabled: true,
    resolveScope: () => scope,
    bindTask() {},
    hintsForTask: async () => { throw new Error("local experience unavailable"); },
    recordSuccess: async () => { throw new Error("local experience write failed"); },
  };
  const hints: Array<readonly unknown[]> = [];
  const runtime = new HostRuntime(makeServices(experience, "experience-failure", hints), { maxTurns: 4 });
  await runtime.createTask({ text: "find opening hours", pairingId: "pair-personal" });
  for (let attempt = 0; attempt < 40 && !runtime.events().some((event) => event.type === "experience.record.failed"); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  const types = runtime.events().map((event) => event.type);
  assert.equal(types.includes("experience.hints.failed"), true);
  assert.equal(types.includes("experience.record.failed"), true);
  assert.equal(types.includes("experience.recorded"), false);
  assert.equal(types.includes("agent.failed"), false);
  await runtime.close();
});
