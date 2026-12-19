import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createInteractionPort } from "../../interaction/port.js";
import { loadHostConfig } from "../config.js";
import { createProductionExperience } from "../experience-production.js";
import type { HostRuntime } from "../runtime.js";
import type { ExperienceRecordResult } from "../experience-port.js";
import { createSecureEntry } from "../secure-entry.js";
import { startHostServer } from "../server.js";

function task(taskId: string) {
  return {
    taskId,
    status: "active",
    revision: 0,
    controlGeneration: 0,
    userRequest: "查官网开放时间",
    scope: { maxEffect: "read" as const, allowCommit: false, explicit: true },
  };
}

test("production experience is connected to local management and requires a live explicit pairing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-production-"));
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const production = await createProductionExperience(config);
    const activePairings = new Set<string>();
    production.setPairingResolver((pairingId) => activePairings.has(pairingId));

    const initial = await production.management.handle({ method: "GET", path: "/api/management/experience", local: true });
    assert.equal(initial.status, 200);
    assert.equal((initial.body as { enabled: boolean }).enabled, false);
    assert.match(JSON.stringify(initial.body), /未授权任何当前配对设备/u);

    const rejected = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "expired-pairing" } });
    assert.equal(rejected.status, 409);
    assert.equal((await production.snapshot()).enabled, false);

    activePairings.add("pair-owner");
    const enabled = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-owner" } });
    assert.equal(enabled.status, 200);
    assert.equal((enabled.body as { enabled: boolean }).enabled, true);
    const ownerScope = await production.port.resolveScope?.({ taskId: "task-owner", pairingId: "pair-owner", task: task("task-owner") });
    assert.equal(ownerScope?.backendId, "edge");
    assert.equal(ownerScope?.sourceId, "https://museum.example");
    assert.equal(typeof ownerScope?.authorizationSubject, "string");
    assert.equal(await production.port.resolveScope?.({ taskId: "task-visitor", pairingId: "pair-visitor", task: task("task-visitor") }), undefined);

    activePairings.delete("pair-owner");
    assert.equal(await production.port.resolveScope?.({ taskId: "task-expired", pairingId: "pair-owner", task: task("task-expired") }), undefined);

    const profile = readFileSync(join(directory, "experience", "experience-profile.json"), "utf8");
    assert.equal(profile.includes("pair-owner"), false);
    assert.equal(profile.endsWith("\n"), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("production experience restart keeps the profile but not an old pairing authority", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-restart-"));
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const first = await createProductionExperience(config);
    const active = new Set(["pair-first"]);
    first.setPairingResolver((pairingId) => active.has(pairingId));
    const enabled = await first.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-first" } });
    assert.equal(enabled.status, 200);
    const firstScope = await first.port.resolveScope?.({ taskId: "learned-before-restart", pairingId: "pair-first", task: task("learned-before-restart") });
    assert.ok(firstScope);
    await first.port.bindTask?.({ taskId: "learned-before-restart", pairingId: "pair-first", subjectKey: firstScope!.authorizationSubject, scope: firstScope });
    const learned = await first.port.recordSuccess?.({
      task: { ...task("learned-before-restart"), status: "succeeded", lastResult: { outcome: "succeeded", sourceUrl: "https://museum.example/visit" } },
      pairingId: "pair-first",
      sourceOrigin: "https://museum.example",
      scope: firstScope,
      stages: [
        { action: "find", effect: "read", status: "executed", dispatched: true, verified: true },
        { action: "read", effect: "read", status: "executed", dispatched: true, verified: true },
      ],
    });
    assert.equal(learned?.status, "stored");
    const profilePath = join(directory, "experience", "experience-profile.json");
    const profile = readFileSync(profilePath, "utf8");
    assert.equal(profile.includes("pairingHashes"), false);
    // A profile left by the earlier implementation may still contain stale
    // pairing hashes; startup must ignore them rather than revive authority.
    writeFileSync(profilePath, `${JSON.stringify({ ...JSON.parse(profile), pairingHashes: ["0".repeat(64)] })}\n`, "utf8");

    const second = await createProductionExperience(config);
    assert.equal(readFileSync(profilePath, "utf8").includes("pairingHashes"), false);
    const nextActive = new Set(["pair-second"]);
    second.setPairingResolver((pairingId) => nextActive.has(pairingId));
    assert.equal(await second.port.resolveScope?.({ taskId: "old", pairingId: "pair-first", task: task("old") }), undefined);

    const rebound = await second.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-second" } });
    assert.equal(rebound.status, 200);
    const reboundScope = await second.port.resolveScope?.({ taskId: "new", pairingId: "pair-second", task: task("new") });
    assert.ok(reboundScope);
    await second.port.bindTask?.({ taskId: "new", pairingId: "pair-second", subjectKey: reboundScope!.authorizationSubject, scope: reboundScope });
    const restored = await second.port.hintsForTask?.({ task: { ...task("new",), userRequest: "查官网开放时间" }, pairingId: "pair-second", scope: reboundScope, signal: new AbortController().signal });
    assert.equal(restored?.length, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a startup source change never retrieves a method learned for the old source", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-source-change-"));
  try {
    const firstConfig = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const first = await createProductionExperience(firstConfig);
    first.setPairingResolver((pairingId) => pairingId === "pair-museum");
    assert.equal((await first.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-museum" } })).status, 200);
    const firstScope = await first.port.resolveScope?.({ taskId: "museum-method", pairingId: "pair-museum", task: task("museum-method") });
    assert.ok(firstScope);
    await first.port.bindTask?.({ taskId: "museum-method", pairingId: "pair-museum", subjectKey: firstScope!.authorizationSubject, scope: firstScope });
    const stored = await first.port.recordSuccess?.({
      task: { ...task("museum-method"), status: "succeeded", lastResult: { outcome: "succeeded", sourceUrl: "https://museum.example/visit" } },
      pairingId: "pair-museum",
      sourceOrigin: "https://museum.example",
      scope: firstScope,
      stages: [
        { action: "find", effect: "read", status: "executed", dispatched: true, verified: true },
        { action: "read", effect: "read", status: "executed", dispatched: true, verified: true },
      ],
    });
    assert.equal(stored?.status, "stored");

    const secondConfig = loadHostConfig(["--data-dir", directory, "--browser-url", "https://other.example/visit"], directory);
    const second = await createProductionExperience(secondConfig);
    second.setPairingResolver((pairingId) => pairingId === "pair-other");
    assert.equal((await second.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-other" } })).status, 200);
    const secondScope = await second.port.resolveScope?.({ taskId: "other-task", pairingId: "pair-other", task: task("other-task") });
    assert.equal(secondScope?.sourceId, "https://other.example");
    assert.ok(secondScope);
    await second.port.bindTask?.({ taskId: "other-task", pairingId: "pair-other", subjectKey: secondScope!.authorizationSubject, scope: secondScope });
    const hints = await second.port.hintsForTask?.({ task: { ...task("other-task"), userRequest: "查官网开放时间" }, pairingId: "pair-other", scope: secondScope, signal: new AbortController().signal });
    assert.deepEqual(hints, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("queued learning rechecks sessionId after pairing revocation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-revoke-race-"));
  let releaseGate: () => void = () => undefined;
  let writing: Promise<ExperienceRecordResult | void> | undefined;
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    let active = true;
    let gateArmed = false;
    let writeChecks = 0;
    let gateEntered = false;
    let startGate!: () => void;
    const gateStarted = new Promise<void>((resolve) => { startGate = resolve; });
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const production = await createProductionExperience(config);
    production.setPairingResolver(async () => {
      // Setup calls are deliberately outside the barrier. Once the write
      // phase is armed, the adapter's two pre-write authority checks pass;
      // the manager's queued learn check is the first gated check. This keeps
      // the test aligned to the write phase rather than setup call counts.
      if (gateArmed && writeChecks < 2) {
        writeChecks += 1;
        return active;
      }
      if (gateArmed && !gateEntered) {
        gateEntered = true;
        startGate();
        await gate;
      }
      return active;
    });
    assert.equal((await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-owner" } })).status, 200);
    const scope = await production.port.resolveScope?.({ taskId: "race-task", pairingId: "pair-owner", task: task("race-task") });
    assert.ok(scope);
    await production.port.bindTask?.({ taskId: "race-task", pairingId: "pair-owner", subjectKey: scope!.authorizationSubject, scope });
    gateArmed = true;
    writing = Promise.resolve(production.port.recordSuccess?.({
      task: { ...task("race-task"), status: "succeeded", lastResult: { outcome: "succeeded", sourceUrl: "https://museum.example/visit" } },
      pairingId: "pair-owner",
      sourceOrigin: "https://museum.example",
      scope,
      stages: [
        { action: "find", effect: "read", status: "executed", dispatched: true, verified: true },
        { action: "read", effect: "read", status: "executed", dispatched: true, verified: true },
      ],
    }));
    const gateReached = await Promise.race([
      gateStarted.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    assert.equal(gateReached, true, "write-phase pairing check did not reach the revoke barrier");
    active = false;
    releaseGate();
    const result = await writing;
    assert.equal(result?.status, "rejected");
    assert.equal(result?.reason, "pairing_not_active");
    assert.equal((await production.snapshot()).items.length, 0);
  } finally {
    releaseGate();
    await writing?.catch(() => undefined);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the real Host HTTP entry serves the same local experience management instance", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-live-"));
  const secureEntry = createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" });
  const interaction = createInteractionPort({ config: { phoneOrigin: secureEntry.origin, port: 0 } });
  const runtime = { async health() { return { ready: true }; }, events() { return []; } } as unknown as HostRuntime;
  let host: Awaited<ReturnType<typeof startHostServer>> | undefined;
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const production = await createProductionExperience({ ...config, secureEntry, port: 0, phoneOrigin: secureEntry.origin });
    production.setPairingResolver((pairingId) => (interaction.pairing?.sessionsList?.() ?? []).some((item) => isSession(item) && item.deviceId === pairingId));
    host = await startHostServer(runtime, { ...config, secureEntry, port: 0, phoneOrigin: secureEntry.origin }, interaction, () => undefined, production.management);

    const origin = host.secureEntry.origin;
    const initial = await requestJson(`${origin}/api/management/experience`);
    assert.equal(initial.status, 200);
    assert.equal((initial.body as { enabled: boolean }).enabled, false);

    const challenge = await requestJson(`${origin}/api/pairing/challenge`);
    const pairingUrl = String((challenge.body as { pairingUrl: string }).pairingUrl);
    const token = new URL(pairingUrl).searchParams.get("pair");
    assert.ok(token);
    const requested = await requestJson(`${origin}/api/pairing/request`, { method: "POST", body: { token, deviceName: "live-test" } });
    const requestId = String((requested.body as { requestId: string }).requestId);
    assert.equal((await requestJson(`${origin}/api/pairing/requests/${encodeURIComponent(requestId)}`, { method: "POST", body: { action: "approve" } })).status, 200);
    const status = await requestJson(`${origin}/api/pairing/requests/${encodeURIComponent(requestId)}?token=${encodeURIComponent(token!)}`);
    const deviceId = String((status.body as { session?: { deviceId: string } }).session?.deviceId);
    assert.ok(deviceId);

    const enabled = await requestJson(`${origin}/api/management/experience`, { method: "POST", body: { action: "enable", pairingId: deviceId } });
    assert.equal(enabled.status, 200);
    assert.equal((enabled.body as { enabled: boolean }).enabled, true);
    const deleted = await requestJson(`${origin}/api/management/experience`, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.equal((deleted.body as { enabled: boolean }).enabled, false);
  } finally {
    await host?.close().catch(() => undefined);
    interaction.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("delete shares a lifecycle barrier with an in-flight learning write", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-barrier-"));
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const production = await createProductionExperience(config);
    production.setPairingResolver((pairingId) => pairingId === "pair-owner");
    const enabled = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-owner" } });
    assert.equal(enabled.status, 200);
    const scope = await production.port.resolveScope?.({ taskId: "barrier-task", pairingId: "pair-owner", task: task("barrier-task") });
    assert.ok(scope);
    await production.port.bindTask?.({ taskId: "barrier-task", pairingId: "pair-owner", subjectKey: scope!.authorizationSubject, scope });
    const write = production.port.recordSuccess?.({
      task: { ...task("barrier-task"), status: "succeeded", lastResult: { outcome: "succeeded", sourceUrl: "https://museum.example/visit" } },
      pairingId: "pair-owner",
      sourceOrigin: "https://museum.example",
      scope,
      stages: [
        { action: "find", effect: "read", status: "executed", dispatched: true, verified: true },
        { action: "read", effect: "read", status: "executed", dispatched: true, verified: true },
      ],
    });
    const deletion = production.management.handle({ method: "DELETE", path: "/api/management/experience", local: true });
    await Promise.all([write, deletion]);
    const after = await production.snapshot();
    assert.equal(after.enabled, false);
    assert.equal(after.items.length, 0);
    const hints = await production.port.hintsForTask?.({ task: task("barrier-follow-up"), pairingId: "pair-owner", scope, signal: new AbortController().signal });
    assert.deepEqual(hints, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("binding snapshot follows live revocation: non-selected devices do not disturb the selected one", async () => {
  const directory = mkdtempSync(join(tmpdir(), "lightspeaker-experience-binding-state-"));
  try {
    const config = loadHostConfig(["--data-dir", directory, "--browser-url", "https://museum.example/visit"], directory);
    const active = new Set(["pair-selected", "pair-other"]);
    const production = await createProductionExperience(config);
    production.setPairingResolver((pairingId) => active.has(pairingId));
    assert.equal((await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-selected" } })).status, 200);

    active.delete("pair-other");
    const nonSelectedRevoke = await production.snapshot();
    assert.equal(nonSelectedRevoke.binding?.authorized, true);
    const selectedScope = await production.port.resolveScope?.({ taskId: "selected-still-live", pairingId: "pair-selected", task: task("selected-still-live") });
    assert.equal(selectedScope?.sourceId, "https://museum.example");

    active.delete("pair-selected");
    active.add("pair-other");
    const selectedExpired = await production.snapshot();
    assert.equal(selectedExpired.binding?.authorized, false);
    assert.match(selectedExpired.binding?.message ?? "", /未授权|重新绑定/u);
    assert.equal(await production.port.resolveScope?.({ taskId: "selected-revoked", pairingId: "pair-selected", task: task("selected-revoked") }), undefined);

    const rebound = await production.management.handle({ method: "POST", path: "/api/management/experience", local: true, body: { action: "enable", pairingId: "pair-other" } });
    assert.equal(rebound.status, 200);
    assert.equal((await production.snapshot()).binding?.authorized, true);
    active.delete("pair-other");
    assert.equal((await production.snapshot()).binding?.authorized, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function isSession(value: unknown): value is { readonly deviceId: string } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as { deviceId?: unknown }).deviceId === "string";
}

async function requestJson(url: string, options: { readonly method?: string; readonly body?: unknown } = {}): Promise<{ readonly status: number; readonly body: unknown }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: parsed.hostname, port: Number(parsed.port), path: `${parsed.pathname}${parsed.search}`, method: options.method ?? "GET", headers: { Origin: parsed.origin, ...(options.body === undefined ? {} : { "content-type": "application/json" }) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown = text || undefined;
        try { body = text ? JSON.parse(text) as unknown : undefined; } catch { /* the assertion reports the plain Host denial */ }
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.on("error", reject);
    if (options.body !== undefined) request.end(JSON.stringify(options.body));
    else request.end();
  });
}
