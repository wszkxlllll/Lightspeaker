import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHostConfig } from "../config.js";

test("the selected env file supplies E2B settings without copying unrelated keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-e2b-config-"));
  const envFile = join(root, "user.env");
  await writeFile(envFile, [
    "E2B_API_KEY=fixture-e2b-secret",
    "LIGHTSPEAKER_E2B_TEMPLATE=desktop",
    "LIGHTSPEAKER_E2B_SANDBOX_TIMEOUT_MS=600000",
    "LIGHTSPEAKER_E2B_OPERATION_TIMEOUT_MS=30000",
    "LIGHTSPEAKER_E2B_RESOLUTION=1280x800",
    "LIGHTSPEAKER_E2B_INITIAL_APPLICATION=libreoffice-writer",
    "LIGHTSPEAKER_E2B_ALLOW_COORDINATE_INPUT=true",
    "UNRELATED_SECRET=must-not-be-selected",
  ].join("\n"), "utf8");

  const config = loadHostConfig(["--backend", "e2b", "--env-file", envFile, "--data-dir", root], root);
  assert.equal(config.backend, "e2b");
  assert.equal(config.e2bApiKey, "fixture-e2b-secret");
  assert.equal(config.e2bTemplate, "desktop");
  assert.equal(config.e2bSandboxTimeoutMs, 600_000);
  assert.equal(config.e2bOperationTimeoutMs, 30_000);
  assert.deepEqual(config.e2bResolution, [1280, 800]);
  assert.equal(config.e2bInitialApplication, "libreoffice-writer");
  assert.equal(config.e2bAllowCoordinateInput, true);
  assert.equal("unrelatedSecret" in config, false);
});

test("E2B coordinate input stays denied unless the explicit Host flag is true", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-e2b-coordinate-config-"));
  const denied = loadHostConfig(["--backend", "e2b", "--data-dir", root], root);
  assert.equal(denied.e2bAllowCoordinateInput, undefined);
  const allowed = loadHostConfig(["--backend", "e2b", "--e2b-allow-coordinate", "true", "--data-dir", root], root);
  assert.equal(allowed.e2bAllowCoordinateInput, true);
  const explicitDenied = loadHostConfig(["--backend", "e2b", "--e2b-allow-coordinate", "false", "--data-dir", root], root);
  assert.equal(explicitDenied.e2bAllowCoordinateInput, false);
});

test("invalid E2B timeout and resolution values fail before backend startup", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-e2b-config-invalid-"));
  const envFile = join(root, "user.env");
  await writeFile(envFile, "LIGHTSPEAKER_E2B_SANDBOX_TIMEOUT_MS=1\n", "utf8");
  assert.throws(() => loadHostConfig(["--env-file", envFile], root), /Invalid E2B timeout/u);

  await writeFile(envFile, "LIGHTSPEAKER_E2B_RESOLUTION=bad\n", "utf8");
  assert.throws(() => loadHostConfig(["--env-file", envFile], root), /Invalid E2B resolution/u);
});

test("public reverse config keeps the fixed pairing path in phoneOrigin", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-public-reverse-config-"));
  const config = loadHostConfig([
    "--phone-mode", "public-reverse",
    "--phone-origin", "https://phone.example.invalid/lightspeaker-phone/",
    "--data-dir", root,
  ], root);
  assert.equal(config.phoneOrigin, "https://phone.example.invalid/lightspeaker-phone");
  assert.equal(config.secureEntry?.pairingOrigin(), "https://phone.example.invalid/lightspeaker-phone");
});

test("CUA coordinate input stays denied unless the explicit Host flag is true", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-cua-coordinate-config-"));
  const denied = loadHostConfig(["--backend", "cua", "--data-dir", root], root);
  assert.equal(denied.cuaAllowCoordinateInput, undefined);
  const allowed = loadHostConfig(["--backend", "cua", "--cua-allow-coordinate", "true", "--data-dir", root], root);
  assert.equal(allowed.cuaAllowCoordinateInput, true);
  const explicitDenied = loadHostConfig(["--backend", "cua", "--cua-allow-coordinate", "false", "--data-dir", root], root);
  assert.equal(explicitDenied.cuaAllowCoordinateInput, false);
});

test("backend auto-start and public-web policy stay disabled unless explicitly configured", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-backend-policy-config-"));
  const defaults = loadHostConfig(["--data-dir", root], root);
  assert.equal(defaults.autoStartBackend, undefined);
  assert.equal(defaults.publicWeb, undefined);
  assert.deepEqual(defaults.approvedOrigins, []);

  const enabled = loadHostConfig([
    "--auto-start-backend", "true",
    "--public-web", "true",
    "--approved-origin", "https://search.example.invalid",
    "--data-dir", root,
  ], root);
  assert.equal(enabled.autoStartBackend, true);
  assert.equal(enabled.publicWeb, true);
  assert.deepEqual(enabled.approvedOrigins, ["https://search.example.invalid"]);

  const disabled = loadHostConfig(["--auto-start-backend", "false", "--public-web", "false", "--data-dir", root], root);
  assert.equal(disabled.autoStartBackend, false);
  assert.equal(disabled.publicWeb, false);
});

test("backend auto-start and public-web env settings reject invalid values without widening origins", async () => {
  const root = await mkdtemp(join(tmpdir(), "lightspeaker-backend-policy-env-"));
  const envFile = join(root, "user.env");
  await writeFile(envFile, [
    "LIGHTSPEAKER_AUTO_START_BACKEND=true",
    "LIGHTSPEAKER_PUBLIC_WEB=true",
    "LIGHTSPEAKER_APPROVED_ORIGINS=https://search.example.invalid",
  ].join("\n"), "utf8");
  const config = loadHostConfig(["--env-file", envFile, "--data-dir", root], root);
  assert.equal(config.autoStartBackend, true);
  assert.equal(config.publicWeb, true);
  assert.deepEqual(config.approvedOrigins, ["https://search.example.invalid"]);

  await writeFile(envFile, "LIGHTSPEAKER_PUBLIC_WEB=maybe\n", "utf8");
  assert.throws(() => loadHostConfig(["--env-file", envFile, "--data-dir", root], root), /Invalid LIGHTSPEAKER_PUBLIC_WEB/u);
});
