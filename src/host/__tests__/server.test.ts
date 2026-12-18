import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { AddressInfo } from "node:net";
import { join } from "node:path";
import { request as httpsRequest } from "node:https";
import { test } from "node:test";
import { createInteractionPort } from "../../interaction/port.js";
import type { HostConfig } from "../config.js";
import type { HostRuntime } from "../runtime.js";
import { createSecureEntry, isPrivateNetworkAddress } from "../secure-entry.js";
import { startHostServer } from "../server.js";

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

    const port = await reservePortPair(bindHost);
    const secureEntry = createSecureEntry({
      mode: "lan-https",
      port,
      bindHost,
      publicOrigin: `https://${bindHost}:${port}`,
      tls: { certPath, keyPath },
    });
    const runtime = {
      async health() { return { ready: true, url: "https://private.invalid/secret", pageId: "private-page" }; },
      events() { return [{ sequence: 1, at: Date.now(), type: "private.event" }]; },
    } as unknown as HostRuntime;
    const config = {
      host: bindHost,
      port,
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
    assert.equal(host.managementOrigin, `http://127.0.0.1:${port + 1}`);

    const managementOrigin = host.managementOrigin!;
    const managePage = await requestText(`${managementOrigin}/manage`, { headers: { Origin: managementOrigin } });
    assert.equal(managePage.status, 200);
    assert.match(managePage.body, /local manage/u);

    const challengeResponse = await requestJson(`${managementOrigin}/api/pairing/challenge`, {
      headers: { Origin: managementOrigin },
    });
    assert.equal(challengeResponse.status, 200);
    const challenge = challengeResponse.body as { pairingUrl: string; code: string };
    assert.match(challenge.pairingUrl, new RegExp(`^https://${escapeRegExp(bindHost)}:${port}/\\?pair=`, "u"));
    const pairingToken = new URL(challenge.pairingUrl).searchParams.get("pair");
    assert.ok(pairingToken);

    const ca = readFileSync(certPath);
    const phonePage = await requestText(`${secureEntry.origin}/?pair=${encodeURIComponent(pairingToken!)}`, { ca });
    assert.equal(phonePage.status, 200);
    assert.match(phonePage.body, /光语者|Lightspeaker/u);

    const remoteManagePage = await requestText(`${secureEntry.origin}/manage`, { ca, headers: { Origin: secureEntry.origin } });
    assert.equal(remoteManagePage.status, 403);

    const pairingRequest = await requestJson(`${secureEntry.origin}/api/pairing/request`, {
      method: "POST",
      ca,
      headers: { Origin: secureEntry.origin },
      body: { token: pairingToken, deviceName: "isolated-client" },
    });
    assert.equal(pairingRequest.status, 202);
    const requestId = String((pairingRequest.body as { requestId: string }).requestId);

    const pending = await requestJson(`${managementOrigin}/api/pairing/sessions`, { headers: { Origin: managementOrigin } });
    assert.equal(pending.status, 200);
    assert.equal((pending.body as { pending: readonly unknown[] }).pending.length, 1);

    const remoteApproval = await requestText(`${secureEntry.origin}/api/pairing/requests/${encodeURIComponent(requestId)}`, {
      method: "POST",
      ca,
      headers: { Origin: secureEntry.origin },
      body: { action: "approve" },
    });
    assert.equal(remoteApproval.status, 403);

    const approval = await requestJson(`${managementOrigin}/api/pairing/requests/${encodeURIComponent(requestId)}`, {
      method: "POST",
      headers: { Origin: managementOrigin },
      body: { action: "approve" },
    });
    assert.equal(approval.status, 200);

    const status = await requestJson(`${secureEntry.origin}/api/pairing/requests/${encodeURIComponent(requestId)}?token=${encodeURIComponent(pairingToken!)}`, { ca });
    assert.equal(status.status, 200);
    assert.ok((status.body as { session?: { sessionToken: string } }).session?.sessionToken);

    const health = await requestJson(`${secureEntry.origin}/api/health`, { ca });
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

test("default loopback Host still serves the local phone page and sanitized health", async () => {
  const port = await unusedPort("127.0.0.1");
  const secureEntry = createSecureEntry({ mode: "loopback", bindHost: "127.0.0.1", port, publicOrigin: `http://127.0.0.1:${port}` });
  const interaction = createInteractionPort({ config: { phoneOrigin: secureEntry.origin, port } });
  const runtime = { async health() { return { ready: true, pageId: "local-private-page" }; }, events() { return []; } } as unknown as HostRuntime;
  const config = {
    host: "127.0.0.1",
    port,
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
    const page = await requestText(`${secureEntry.origin}/phone`);
    assert.equal(page.status, 200);
    const health = await requestJson(`${secureEntry.origin}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((health.body as { capabilities: { phoneHttps: boolean } }).capabilities.phoneHttps, false);
    assert.equal(JSON.stringify(health.body).includes("local-private-page"), false);
    assert.equal(JSON.stringify(health.body).includes("local-private-model"), false);
  } finally {
    await host?.close().catch(() => undefined);
    interaction.close();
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

async function reservePortPair(host: string): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = await unusedPort(host);
    if (await canListen(candidate + 1, "127.0.0.1")) return candidate;
  }
  throw new Error("could not reserve a phone and management port pair");
}

async function unusedPort(host: string): Promise<number> {
  const server = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => { server.off("error", reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function canListen(port: number, host: string): Promise<boolean> {
  const server = createHttpServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => { server.off("error", reject); resolve(); });
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface RequestOptions {
  readonly method?: string;
  readonly ca?: Buffer;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

async function requestText(url: string, options: RequestOptions = {}): Promise<{ status: number; body: string }> {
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
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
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
