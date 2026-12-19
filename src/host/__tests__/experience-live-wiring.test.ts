import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadHostConfig } from "../config.js";
import { createProductionExperience } from "../experience-production.js";
import type { TaskView } from "../contracts.js";
import type { ExperienceScopeKey } from "../experience-port.js";

function task(taskId: string, userRequest: string, status: "active" | "succeeded" = "succeeded"): TaskView {
  return {
    taskId,
    status,
    revision: 0,
    controlGeneration: 0,
    userRequest,
    scope: { maxEffect: "read", allowCommit: false, explicit: true },
    ...(status === "succeeded" ? { lastResult: { outcome: "succeeded", text: "public result", checkedAt: Date.now(), source: "agent", sourceUrl: "https://museum.example/visit?private=drop" } } : {}),
  };
}

const stages = [
  { action: "navigate", effect: "read", status: "executed", dispatched: true, verified: true },
  { action: "observe", effect: "read", status: "executed", dispatched: true, verified: true },
] as const;

test("production wiring learns one public method, matches a near intent, rejects an unrelated intent, then clears", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-live-"));
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const production = await createProductionExperience(config);
    const activePairings = new Set(["pair-owner"]);
    production.setPairingResolver((pairingId) => activePairings.has(pairingId));
    const enabled = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-owner" } });
    assert.equal(enabled.status, 200);

    const first = task("live-first", "请帮我查官网开放时间以及周末是否安排调整");
    const firstScope = await production.port.resolveScope?.({ taskId: first.taskId, pairingId: "pair-owner", task: first });
    assert.ok(firstScope);
    await production.port.bindTask?.({ taskId: first.taskId, pairingId: "pair-owner", subjectKey: firstScope.authorizationSubject, scope: firstScope });
    const stored = await production.port.recordSuccess?.({ task: first, pairingId: "pair-owner", scope: firstScope, sourceOrigin: "https://museum.example", stages });
    assert.equal(stored?.status, "stored");

    const near = task("live-near", "查官网周末开放时间", "active");
    await production.port.bindTask?.({ taskId: near.taskId, pairingId: "pair-owner", subjectKey: firstScope.authorizationSubject, scope: firstScope });
    const nearHints = await production.port.hintsForTask?.({ task: near, pairingId: "pair-owner", scope: firstScope, signal: new AbortController().signal });
    assert.equal(nearHints?.length, 1);
    assert.match(nearHints?.[0]?.method ?? "", /现场复查/u);

    const unrelated = task("live-unrelated", "查官网联系邮箱", "active");
    await production.port.bindTask?.({ taskId: unrelated.taskId, pairingId: "pair-owner", subjectKey: firstScope.authorizationSubject, scope: firstScope });
    const unrelatedHints = await production.port.hintsForTask?.({ task: unrelated, pairingId: "pair-owner", scope: firstScope, signal: new AbortController().signal });
    assert.deepEqual(unrelatedHints, []);

    activePairings.delete("pair-owner");
    const revoked = task("live-revoked", "查官网开放时间");
    const revokedResult = await production.port.recordSuccess?.({ task: revoked, pairingId: "pair-owner", scope: firstScope, sourceOrigin: "https://museum.example", stages });
    assert.equal(revokedResult?.status, "skipped");
    const revokedHints = await production.port.hintsForTask?.({ task: unrelated, pairingId: "pair-owner", scope: firstScope, signal: new AbortController().signal });
    assert.deepEqual(revokedHints, []);

    const cleared = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "clear" } });
    assert.equal(cleared.status, 200);
    assert.equal(production.port.enabled, false);
    const afterClear = await production.port.hintsForTask?.({ task: near, pairingId: "pair-owner", scope: firstScope, signal: new AbortController().signal });
    assert.deepEqual(afterClear, []);

    activePairings.add("pair-owner");
    const reenabled = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-owner" } });
    assert.equal(reenabled.status, 200);
    const afterReenable = task("live-reenabled", "查官网开放时间");
    const reScope = await production.port.resolveScope?.({ taskId: afterReenable.taskId, pairingId: "pair-owner", task: afterReenable });
    assert.ok(reScope);
    await production.port.bindTask?.({ taskId: afterReenable.taskId, pairingId: "pair-owner", subjectKey: reScope.authorizationSubject, scope: reScope });
    const restored = await production.port.recordSuccess?.({ task: afterReenable, pairingId: "pair-owner", scope: reScope, sourceOrigin: "https://museum.example", stages });
    assert.equal(restored?.status, "stored");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
