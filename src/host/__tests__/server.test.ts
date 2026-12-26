import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { request as httpsRequest } from "node:https";
import { test } from "node:test";
import { createInteractionPort } from "../../interaction/port.js";
import type { HostConfig } from "../config.js";
import type { HostRuntime } from "../runtime.js";
import { createSecureEntry, isPrivateNetworkAddress } from "../secure-entry.js";
import { hostErrorPayload, startHostServer } from "../server.js";

test("public reverse errors expose a stable generic payload", () => {
  assert.deepEqual(hostErrorPayload("public-reverse", new Error("private file path")), { error: "HOST_INTERNAL_ERROR" });
  assert.deepEqual(hostErrorPayload("loopback", new Error("local diagnostic")), { error: "HOST_INTERNAL_ERROR", message: "local diagnostic" });
});

/**
 * This is a local TLS/client regression, not an entity-phone or microphone
 * test.  It exercises the same product HTTP routes and PairingService while
 * keeping the certificate and all traffic inside a temporary directory.
 */
test("LAN HTTPS phone pairing uses the shared PairingService while /manage stays loopback-only", async (context) => {
  const bindHost = findPrivateIpv4();
  if (bindHost === undefined) {
    context.skip("No private IPv4 interface is available for the isolated LAN listener.");
    return;
  }
  if (spawnSync("openssl", ["version"], { stdio: "ignore" }).status !== 0) {
    context.skip("OpenSSL is not available for the temporary certificate.");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "lightspeaker-server-pairing-"));
  const keyPath = join(root, "phone-key.pem");
  const certPath = join(root, "phone-cert.pem");
  const opensslConfigPath = join(root, "openssl.cnf");
  let host: Awaited<ReturnType<typeof startHostServer>> | undefined;
  const interaction = createInteractionPort({ controlLeaseMs: 30_000 });
  try {
    writeFileSync(opensslConfigPath, `[req]\ndistinguished_name = distinguished_name\nprompt = no\nx509_extensions = extensions\n[distinguished_name]\nCN = ${bindHost}\n[extensions]\nsubjectAltName = IP:${bindHost}\n`, "utf8");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-config", opensslConfigPath,
    ], { stdio: "ignore" });

    const secureEntry = createSecureEntry({
      mode: "lan-https",
      port: 0,
      bindHost,
      publicOrigin: `https://${bindHost}:0`,
      tls: { certPath, keyPath },
    });
    const runtime = {
      async health() { return { ready: true, url: "https://private.invalid/secret", pageId: "private-page" }; },
      events() { return [{ sequence: 1, at: Date.now(), type: "private.event" }]; },
    } as unknown as HostRuntime;
    const config = {
      host: bindHost,
      port: 0,
      model: "private-model-name",
      dataDir: root,
      browserMode: "headless" as const,
      maxTurns: 4,
      openBrowser: false,
      checkOnly: false,
      approvedOrigins: [],
      phoneAllowedOrigins: [],
      phoneOrigin: secureEntry.origin,
      allowCommit: false,
      secureEntry,
    } as HostConfig;
    host = await startHostServer(runtime, config, interaction, (pathname) => {
      if (pathname === "/manage") return { contentType: "text/html; charset=utf-8", body: "<title>local manage</title>" };
      if (pathname === "/manage.js") return { contentType: "text/javascript; charset=utf-8", body: "export {};" };
      return undefined;
    });
    const phoneOrigin = host.secureEntry.origin;
    const phonePort = new URL(phoneOrigin).port;
    assert.match(host.managementOrigin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/u);

    const managementOrigin = host.managementOrigin!;
    const managePage = await requestText(`${managementOrigin}/manage`, { headers: { Origin: managementOrigin } });
    assert.equal(managePage.status, 200);
    assert.match(managePage.body, /local manage/u);

    const challengeResponse = await requestJson(`${managementOrigin}/api/pairing/challenge`, {
      headers: { Origin: managementOrigin },
    });
    assert.equal(challengeResponse.status, 200);
    const challenge = challengeResponse.body as { pairingUrl: string; code: string };
    assert.match(challenge.pairingUrl, new RegExp(`^https://${escapeRegExp(bindHost)}:${phonePort}/\\?pair=`, "u"));
    const pairingToken = new URL(challenge.pairingUrl).searchParams.get("pair");
    assert.ok(pairingToken);

    const ca = readFileSync(certPath);
    const phonePage = await requestText(`${phoneOrigin}/?pair=${encodeURIComponent(pairingToken!)}`, { ca });
    assert.equal(phonePage.status, 200);
    assert.match(phonePage.body, /光语者|Lightspeaker/u);
    assert.match(String(phonePage.headers["content-security-policy"] ?? ""), /script-src 'self'/u);
    for (const asset of ["/mobile-feedback.js", "/mobile-feedback-presenter.js", "/voice-confirmation.js", "/mobile-recap.js", "/result-handoff.js", "/phone/mobile-recap.js", "/phone/result-handoff.js", "/saved-methods.js", "/phone/saved-methods.js"] as const) {
      const module = await requestText(`${phoneOrigin}${asset}`, { ca });
      if (asset.includes("saved-methods") && module.status === 404) continue;
      assert.equal(module.status, 200);
      assert.match(String(module.headers["content-type"] ?? ""), /javascript/u);
      assert.match(module.body, /export/u);
    }

    const remoteManagePage = await requestText(`${phoneOrigin}/manage`, { ca, headers: { Origin: phoneOrigin } });
    assert.equal(remoteManagePage.status, 403);

    const pairingRequest = await requestJson(`${phoneOrigin}/api/pairing/request`, {
      method: "POST",
      ca,
      headers: { Origin: phoneOrigin },
      body: { token: pairingToken, deviceName: "isolated-client" },
    });
    assert.equal(pairingRequest.status, 202);
    const requestId = String((pairingRequest.body as { requestId: string }).requestId);

    const pending = await requestJson(`${managementOrigin}/api/pairing/sessions`, { headers: { Origin: managementOrigin } });
    assert.equal(pending.status, 200);
    assert.equal((pending.body as { pending: readonly unknown[] }).pending.length, 1);

    const remoteApproval = await requestText(`${phoneOrigin}/api/pairing/requests/${encodeURIComponent(requestId)}`, {
      method: "POST",
      ca,
      headers: { Origin: phoneOrigin },
      body: { action: "approve" },
    });
    assert.equal(remoteApproval.status, 403);

    const approval = await requestJson(`${managementOrigin}/api/pairing/requests/${encodeURIComponent(requestId)}`, {
      method: "POST",
      headers: { Origin: managementOrigin },
      body: { action: "approve" },
    });
    assert.equal(approval.status, 200);

    const status = await requestJson(`${phoneOrigin}/api/pairing/requests/${encodeURIComponent(requestId)}?token=${encodeURIComponent(pairingToken!)}`, { ca });
    assert.equal(status.status, 200);
    assert.ok((status.body as { session?: { sessionToken: string } }).session?.sessionToken);

    const health = await requestJson(`${phoneOrigin}/api/health`, { ca });
    assert.equal(health.status, 200);
    assert.deepEqual(Object.keys(health.body as Record<string, unknown>).sort(), ["capabilities", "ok", "ready"]);
    assert.equal((health.body as { capabilities: { phoneHttps: boolean } }).capabilities.phoneHttps, true);
    assert.equal(JSON.stringify(health.body).includes("private-page"), false);
    assert.equal(JSON.stringify(health.body).includes("private.invalid"), false);
    assert.equal(JSON.stringify(health.body).includes("private-model-name"), false);
  } finally {
    await host?.close().catch(() => undefined);
    interaction.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("public reverse phone listener exposes only the phone surface and keeps pairing management local", async () => {
  const secureEntry = createSecureEntry({
    mode: "public-reverse",
    bindHost: "127.0.0.1",
    port: 0,
    publicOrigin: "https://phone.example.invalid/lightspeaker-phone",
  });
  const interaction = createInteractionPort({ config: { phoneOrigin: secureEntry.pairingOrigin(), port: 0 } });
  const runtime = {
    async health() { return { ready: true, url: "https://private.invalid", pageId: "private" }; },
    events() { return []; },
  } as unknown as HostRuntime;
  const config = {
    host: "127.0.0.1",
    port: 0,
    model: "private-model",
    dataDir: "test-data",
    browserMode: "headless" as const,
    maxTurns: 1,
    openBrowser: false,
    checkOnly: false,
    approvedOrigins: [],
    phoneAllowedOrigins: [],
    phoneOrigin: secureEntry.pairingOrigin(),
    allowCommit: false,
    secureEntry,
  } as HostConfig;
  let host: Awaited<ReturnType<typeof startHostServer>> | undefined;
  try {
    host = await startHostServer(runtime, config, interaction, (pathname) => {
      if (pathname === "/manage") return { contentType: "text/html; charset=utf-8", body: "<title>local manage</title>" };
      return undefined;
    });
    const phonePort = (host.server.address() as AddressInfo).port;
    const phoneOrigin = `http://127.0.0.1:${phonePort}`;
    const publicHeaders = { Host: "phone.example.invalid", Origin: "https://phone.example.invalid" };
    const page = await requestText(`${phoneOrigin}/?pair=abcdefghijklmnopqrstuvwxyz0123456789`, { headers: publicHeaders });
    assert.equal(page.status, 200);
    assert.match(page.body, /apiBase.*lightspeaker-phone/u);
    const management = await requestText(`${phoneOrigin}/manage`, { headers: publicHeaders });
    assert.equal(management.status, 403);
    const health = await requestText(`${phoneOrigin}/api/health`, { headers: publicHeaders });
    assert.equal(health.status, 404);
    // The reverse listener may expose only phone routes; the document path is
    // admitted to the same surface and then fails closed at phone auth, rather
    // than being hidden behind a generic public 404.
    const document = await requestText(`${phoneOrigin}/api/phone/tasks/task-id/document`, { headers: publicHeaders });
    assert.equal(document.status, 401);
    const challenge = await requestText(`${phoneOrigin}/api/pairing/challenge`, { headers: publicHeaders });
    assert.equal(challenge.status, 403);
    const invalidPair = await requestText(`${phoneOrigin}/api/pairing/request`, {
      method: "POST",
      headers: { ...publicHeaders, "Content-Type": "application/json" },
      body: { token: "bad" },
    });
    assert.equal(invalidPair.status, 400);
    const localChallenge = await requestJson(`${host.managementOrigin!}/api/pairing/challenge`, { headers: { Origin: host.managementOrigin! } });
    assert.equal(localChallenge.status, 200);
    assert.match(String((localChallenge.body as { pairingUrl: string }).pairingUrl), /^https:\/\/phone\.example\.invalid\/lightspeaker-phone\//u);
  } finally {
    await host?.close().catch(() => undefined);
    interaction.close();
  }
});

test("default loopback Host still serves the local phone page and sanitized health", async () => {
  const secureEntry = createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port: 0, publicOrigin: "http://127.0.0.1:0" });
  const interaction = createInteractionPort({ config: { phoneOrigin: secureEntry.origin, port: 0 } });
  const runtime = { async health() { return { ready: true, pageId: "local-private-page" }; }, events() { return []; } } as unknown as HostRuntime;
  const config = {
    host: "127.0.0.1",
    port: 0,
    model: "local-private-model",
    dataDir: "test-data",
    browserMode: "headless" as const,
    maxTurns: 4,
    openBrowser: false,
    checkOnly: false,
    approvedOrigins: [],
    phoneAllowedOrigins: [],
    phoneOrigin: secureEntry.origin,
    allowCommit: false,
    secureEntry,
  } as HostConfig;
  let host: Awaited<ReturnType<typeof startHostServer>> | undefined;
  try {
    host = await startHostServer(runtime, config, interaction);
    const page = await requestText(`${host.secureEntry.origin}/phone`);
    assert.equal(page.status, 200);
    const health = await requestJson(`${host.secureEntry.origin}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((health.body as { capabilities: { phoneHttps: boolean } }).capabilities.phoneHttps, false);
    assert.equal(JSON.stringify(health.body).includes("local-private-page"), false);
    assert.equal(JSON.stringify(health.body).includes("local-private-model"), false);
  } finally {
    await host?.close().catch(() => undefined);
    interaction.close();
  }
});

test("a specified occupied phone port fails with actionable guidance and does not alter TLS policy", async () => {
  const occupied = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => { occupied.off("error", reject); resolve(); });
  });
  const port = (occupied.address() as AddressInfo).port;
  const secureEntry = createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port, publicOrigin: `http://127.0.0.1:${port}` });
  const interaction = createInteractionPort({ config: { phoneOrigin: secureEntry.origin, port } });
  const runtime = { async health() { return { ready: true }; }, events() { return []; } } as unknown as HostRuntime;
  const config = {
    host: "127.0.0.1", port, model: "test", dataDir: "test-data", browserMode: "headless" as const,
    maxTurns: 1, openBrowser: false, checkOnly: false, approvedOrigins: [], phoneOrigin: secureEntry.origin,
    allowCommit: false, secureEntry,
  } as HostConfig;
  try {
    await assert.rejects(startHostServer(runtime, config, interaction), /phone listener could not bind 127\.0\.0\.1:\d+: the port is already in use/u);
  } finally {
    interaction.close();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
});

function findPrivateIpv4(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && isPrivateNetworkAddress(entry.address)) return entry.address;
    }
  }
  return undefined;
}

interface RequestOptions {
  readonly method?: string;
  readonly ca?: Buffer;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

async function requestText(url: string, options: RequestOptions = {}): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  const target = new URL(url);
  const headers = { ...(options.headers ?? {}) };
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return await new Promise((resolve, reject) => {
    const client = request(target, {
      method: options.method ?? "GET",
      headers,
      ...(target.protocol === "https:" ? { ca: options.ca, rejectUnauthorized: true } : {}),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: response.headers }));
    });
    client.once("error", reject);
    if (body !== undefined) client.write(body);
    client.end();
  });
}

async function requestJson(url: string, options: RequestOptions = {}): Promise<{ status: number; body: unknown }> {
  const response = await requestText(url, options);
  let body: unknown;
  try { body = JSON.parse(response.body); } catch { body = {}; }
  return { status: response.status, body };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
