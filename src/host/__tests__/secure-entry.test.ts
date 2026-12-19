import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";
import { request as httpsRequest, createServer as createHttpsServer } from "node:https";
import { test } from "node:test";
import {
  createSecureEntry,
  isManagementPath,
  isPrivateNetworkAddress,
  isLoopbackAddress,
  type SecureEntry,
} from "../secure-entry.js";

test("the default entry stays loopback-only and keeps a local pairing origin", () => {
  const entry = createSecureEntry({ port: 4780 });
  assert.equal(entry.mode, "loopback");
  assert.equal(entry.origin, "http://127.0.0.1:4780");
  assert.equal(entry.https, false);
  assert.deepEqual(entry.checkRequest({
    remoteAddress: "127.0.0.1",
    hostHeader: "127.0.0.1:4780",
    method: "GET",
    path: "/phone",
  }), { allowed: true });
  assert.deepEqual(entry.checkRequest({
    remoteAddress: "192.168.1.20",
    hostHeader: "127.0.0.1:4780",
    method: "GET",
  }), { allowed: false, code: "LOOPBACK_ONLY", reason: "The loopback entry accepts requests only from this computer." });
  assert.equal(entry.pairingUrl("abcdefghijklmnopqrstuvwxyz0123456789"), "http://127.0.0.1:4780/?pair=abcdefghijklmnopqrstuvwxyz0123456789");
  assert.throws(() => entry.pairingUrl("abcdefghijklmnopqrstuvwxyz0123456789", "//evil.example/pair"), /unsafe shape|changed the configured origin/u);
  assert.equal(entry.responseHeaders("http://127.0.0.1:4780")["access-control-allow-origin"], "http://127.0.0.1:4780");
  assert.notEqual(entry.responseHeaders("http://127.0.0.1:4780")["access-control-allow-origin"], "*");
  assert.equal(JSON.stringify(entry).includes("private"), false);
});

test("public reverse mode keeps the Host listener on loopback while validating the configured HTTPS origin", () => {
  const entry = createSecureEntry({
    mode: "public-reverse",
    bindHost: "127.0.0.1",
    port: 4780,
    publicOrigin: "https://phone.example.invalid",
  });
  assert.equal(entry.https, false);
  assert.equal(entry.origin, "https://phone.example.invalid");
  assert.equal(entry.publicPathPrefix, "/");
  assert.deepEqual(entry.checkRequest({
    remoteAddress: "127.0.0.1",
    hostHeader: "phone.example.invalid",
    originHeader: "https://phone.example.invalid",
    method: "POST",
    path: "/api/phone/commands",
  }), { allowed: true });
  assert.equal(entry.checkRequest({
    remoteAddress: "127.0.0.1",
    hostHeader: "phone.example.invalid",
    originHeader: "https://phone.example.invalid",
    method: "POST",
    path: "/api/pairing/requests/request-1",
  }).code, "LOCAL_MANAGEMENT_ONLY");
  assert.equal(entry.checkRequest({
    remoteAddress: "192.168.1.20",
    hostHeader: "phone.example.invalid",
    originHeader: "https://phone.example.invalid",
    method: "GET",
    path: "/phone",
  }).code, "LOOPBACK_ONLY");
  assert.equal(entry.withPort(4781).origin, "https://phone.example.invalid");
  assert.equal(entry.pairingUrl("abcdefghijklmnopqrstuvwxyz0123456789"), "https://phone.example.invalid/?pair=abcdefghijklmnopqrstuvwxyz0123456789");
});

test("public reverse mode accepts one fixed decoded path prefix and keeps it in pairing URLs", () => {
  const entry = createSecureEntry({ mode: "public-reverse", bindHost: "127.0.0.1", port: 4780, publicOrigin: "https://phone.example.invalid/lightspeaker-phone/" });
  assert.equal(entry.origin, "https://phone.example.invalid");
  assert.equal(entry.publicPathPrefix, "/lightspeaker-phone");
  assert.equal(entry.pairingOrigin(), "https://phone.example.invalid/lightspeaker-phone");
  assert.equal(entry.pairingUrl("abcdefghijklmnopqrstuvwxyz0123456789"), "https://phone.example.invalid/lightspeaker-phone/?pair=abcdefghijklmnopqrstuvwxyz0123456789");
  assert.throws(() => createSecureEntry({ mode: "public-reverse", bindHost: "127.0.0.1", port: 4780, publicOrigin: "https://phone.example.invalid/a/%2e%2e" }), /path|origin/u);
});

test("loopback management routes reject a remote request even when Host and Origin are forged", () => {
  const entry = createSecureEntry({ port: 4780 });
  const decision = entry.checkRequest({
    remoteAddress: "192.168.1.20",
    hostHeader: "127.0.0.1:4780",
    originHeader: "http://127.0.0.1:4780",
    method: "POST",
    path: "/api/pairing/requests/request-1",
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.code, "LOOPBACK_ONLY");
  assert.equal(isManagementPath("/api/pairing/requests/request-1", "POST"), true);
  assert.equal(isManagementPath("/api/pairing/requests/request-1", "GET"), false);
});

test("origins are exact, state-changing requests need Origin, and cross-site metadata is rejected", () => {
  const entry = createSecureEntry({ port: 4780 });
  const base = { remoteAddress: "127.0.0.1", hostHeader: "localhost:4780", method: "POST", path: "/api/phone/commands" } as const;
  assert.equal(entry.checkRequest(base).code, "ORIGIN_REQUIRED");
  assert.equal(entry.checkRequest({ ...base, originHeader: "http://evil.example:4780" }).code, "ORIGIN_NOT_ALLOWED");
  assert.equal(entry.checkRequest({ ...base, originHeader: "http://127.0.0.1:4780" }).code, "ORIGIN_HOST_MISMATCH");
  assert.equal(entry.checkRequest({ ...base, originHeader: "http://localhost:4780", secFetchSite: "cross-site" }).code, "CROSS_SITE_REQUEST");
  assert.deepEqual(entry.checkRequest({ ...base, originHeader: "http://localhost:4780" }), { allowed: true });
});

test("LAN HTTPS cannot be enabled without a private bind address and owned certificate", () => {
  assert.throws(() => createSecureEntry({ mode: "lan-https", port: 4780 }), /explicit bind address/u);
  assert.throws(() => createSecureEntry({ mode: "lan-https", port: 4780, bindHost: "0.0.0.0" }), /private-network bind address/u);
  assert.throws(() => createSecureEntry({ mode: "lan-https", port: 4780, bindHost: "8.8.8.8" }), /private-network bind address/u);
  assert.throws(() => createSecureEntry({ mode: "lan-https", port: 4780, bindHost: "192.168.1.10" }), /explicit certificate and private key/u);
});

test("LAN HTTPS fails closed for an unreadable certificate without exposing file contents", () => {
  const root = mkdtempSync(join(tmpdir(), "lightspeaker-secure-entry-invalid-"));
  const certPath = join(root, "invalid-cert.pem");
  const keyPath = join(root, "invalid-key.pem");
  try {
    writeFileSync(certPath, "NOT A CERTIFICATE\nPRIVATE_MARKER_SHOULD_NOT_LEAK", "utf8");
    writeFileSync(keyPath, "NOT A KEY\nPRIVATE_MARKER_SHOULD_NOT_LEAK", "utf8");
    assert.throws(() => createSecureEntry({
      mode: "lan-https",
      port: 4780,
      bindHost: "192.168.1.10",
      tls: { certPath, keyPath },
    }), (error: unknown) => error instanceof Error && /could not be parsed/u.test(error.message) && !error.message.includes("PRIVATE_MARKER"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("address helpers distinguish loopback/private peers from public peers", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateNetworkAddress("192.168.1.20"), true);
  assert.equal(isPrivateNetworkAddress("10.0.0.2"), true);
  assert.equal(isPrivateNetworkAddress("172.31.0.2"), true);
  assert.equal(isPrivateNetworkAddress("203.0.113.9"), false);
});

test("with a temporary self-owned certificate, LAN HTTPS starts, rejects an untrusted client, and accepts the explicit CA", async (context) => {
  const bindHost = findPrivateIPv4();
  if (bindHost === undefined) {
    context.skip("No private IPv4 interface is available for the local TLS probe.");
    return;
  }
  if (spawnSync("openssl", ["version"], { stdio: "ignore" }).status !== 0) {
    context.skip("OpenSSL is not available for the ephemeral certificate probe.");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "lightspeaker-secure-entry-"));
  const keyPath = join(root, "phone-key.pem");
  const certPath = join(root, "phone-cert.pem");
  const opensslConfigPath = join(root, "openssl.cnf");
  let entry: SecureEntry;
  let server: ReturnType<typeof createHttpsServer> | undefined;
  try {
    writeFileSync(opensslConfigPath, `[req]\ndistinguished_name = distinguished_name\nprompt = no\nx509_extensions = extensions\n[distinguished_name]\nCN = ${bindHost}\n[extensions]\nsubjectAltName = IP:${bindHost}\n`, "utf8");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", keyPath, "-out", certPath, "-days", "1",
      "-config", opensslConfigPath,
    ], { stdio: "ignore" });
    entry = createSecureEntry({
      mode: "lan-https",
      port: 0,
      bindHost,
      publicOrigin: `https://${bindHost}:0`,
      tls: { certPath, keyPath },
    });

    server = createHttpsServer(entry.tlsOptions(), (request, response) => {
      const decision = entry!.checkRequest({
        remoteAddress: request.socket.remoteAddress,
        hostHeader: request.headers.host,
        originHeader: typeof request.headers.origin === "string" ? request.headers.origin : undefined,
        secFetchSite: typeof request.headers["sec-fetch-site"] === "string" ? request.headers["sec-fetch-site"] : undefined,
        method: request.method,
        path: request.url,
      });
      if (!decision.allowed) {
        response.writeHead(403, entry!.responseHeaders(request.headers.origin));
        response.end(decision.code);
        return;
      }
      response.writeHead(200, entry!.responseHeaders(request.headers.origin));
      response.end("<title>Lightspeaker phone pairing</title>");
    });
    const port = await listen(server, 0, bindHost);
    entry = entry.withPort(port);
    assert.equal(entry.https, true);
    assert.match(entry.certificate?.fingerprint256 ?? "", /^[0-9A-F:]{95}$/u);
    assert.equal(JSON.stringify(entry).includes("BEGIN PRIVATE KEY"), false);

    await assert.rejects(requestHttps(`https://${bindHost}:${port}/phone`, { headers: { Origin: entry.origin } }), /SELF_SIGNED|self-signed|certificate/u);
    const trusted = await requestHttps(`https://${bindHost}:${port}/phone`, { ca: readFileSync(certPath), headers: { Origin: entry.origin } });
    assert.equal(trusted.status, 200);
    assert.match(trusted.body, /Lightspeaker phone pairing/u);

    const remoteManagement = entry.checkRequest({
      remoteAddress: "192.168.1.20",
      hostHeader: `${bindHost}:${port}`,
      originHeader: entry.origin,
      method: "POST",
      path: "/api/pairing/requests/one",
    });
    assert.equal(remoteManagement.code, "LOCAL_MANAGEMENT_ONLY");
    assert.equal(entry.checkRequest({
      remoteAddress: "203.0.113.9",
      hostHeader: `${bindHost}:${port}`,
      originHeader: entry.origin,
      method: "GET",
      path: "/phone",
    }).code, "PRIVATE_NETWORK_ONLY");
    assert.equal(entry.checkRequest({
      remoteAddress: "192.168.1.20",
      hostHeader: `192.168.1.21:${port}`,
      originHeader: entry.origin,
      method: "GET",
      path: "/phone",
    }).code, "HOST_NOT_ALLOWED");
  } finally {
    if (server !== undefined) await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

function findPrivateIPv4(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && isPrivateNetworkAddress(entry.address)) return entry.address;
    }
  }
  return undefined;
}

async function listen(server: ReturnType<typeof createHttpsServer>, port: number, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.off("error", reject); resolve(); });
  });
  return (server.address() as AddressInfo).port;
}

async function close(server: ReturnType<typeof createHttpsServer>): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function requestHttps(url: string, options: { readonly ca?: Buffer; readonly headers?: Record<string, string> }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      ca: options.ca,
      headers: options.headers,
      rejectUnauthorized: true,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.once("error", reject);
    request.end();
  });
}
