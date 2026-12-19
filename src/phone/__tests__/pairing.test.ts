import assert from "node:assert/strict";
import { test } from "node:test";
import { PairingError, PairingService } from "../pairing.js";

test("pairing requires local approval and stores no raw token digest in public session", () => {
  let now = 1_000;
  let counter = 0;
  const service = new PairingService({
    now: () => now,
    randomToken: () => `token-${String(++counter).padStart(2, "0")}-abcdefghijklmnopqrstuvwxyz`,
  });
  const challenge = service.createChallenge("https://phone.example.test");
  assert.ok(/^https:\/\/phone\.example\.test\/\?pair=/u.test(challenge.pairingUrl));
  assert.equal(challenge.code.length, 8);
  const request = service.requestPairing(challenge.pairingUrl.split("pair=")[1]!, "展台手机");
  assert.equal(request.status, "pending");
  assert.equal(service.pendingRequests().length, 1);
  const session = service.approve(request.requestId);
  assert.equal(session.deviceName, "展台手机");
  assert.equal("tokenHash" in (session as unknown as Record<string, unknown>), false);
  assert.equal(service.authorize(session.sessionToken).deviceId, session.deviceId);
  assert.equal(service.claimApprovedSession(request.requestId, challenge.pairingUrl.split("pair=")[1]!).sessionToken, session.sessionToken);
  assert.throws(() => service.requestPairing(challenge.pairingUrl.split("pair=")[1]!), (error: unknown) => error instanceof PairingError && error.code === "PAIRING_TOKEN_INVALID");
  now += 24 * 60 * 60_000 + 1;
  assert.throws(() => service.authorize(session.sessionToken), (error: unknown) => error instanceof PairingError && error.code === "SESSION_INVALID");
});

test("pairing request is idempotent for the same pending device and local origins stay development-only", () => {
  let counter = 0;
  const service = new PairingService({ randomToken: () => `token-${String(++counter).padStart(2, "0")}-abcdefghijklmnopqrstuvwxyz` });
  const challenge = service.createChallenge("http://localhost:4123");
  const token = challenge.pairingUrl.split("pair=")[1]!;
  const first = service.requestPairing(token, "测试机");
  const second = service.requestPairing(token, "测试机");
  assert.equal(first.requestId, second.requestId);
  assert.throws(() => service.createChallenge("http://192.168.1.2:4123"), /HTTPS/u);
});

test("phone pairing preserves a fixed public path prefix without accepting traversal", () => {
  const service = new PairingService({ randomToken: () => "prefix-token-abcdefghijklmnopqrstuvwxyz" });
  const challenge = service.createChallenge("https://phone.example.test/lightspeaker-phone/");
  assert.match(challenge.pairingUrl, /^https:\/\/phone\.example\.test\/lightspeaker-phone\/\?pair=/u);
  assert.throws(() => service.createChallenge("https://phone.example.test/lightspeaker-phone/%2e%2e"), /origin|path|encoded/u);
});
