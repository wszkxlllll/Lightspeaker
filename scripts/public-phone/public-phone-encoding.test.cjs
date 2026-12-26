const { spawnSync } = require("node:child_process");
const {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const root = path.resolve(__dirname, "../..");
const sourceScript = path.join(root, "scripts", "public-phone", "public-phone.ps1");
const sourceCommand = path.join(root, "scripts", "public-phone", "public-phone.cmd");
const writerScript = path.join(root, "scripts", "package-preview-public-phone.ps1");

function hasUtf8Bom(file) {
  const bytes = readFileSync(file);
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function powershell51Path() {
  if (process.platform !== "win32") return undefined;
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const candidate = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(candidate) ? candidate : "powershell.exe";
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/gu, "''")}'`;
}

function makeFixture() {
  const fixtureRoot = mkdtempSync(path.join(root, ".tmp-public-phone-encoding-"));
  const scriptDirectory = path.join(fixtureRoot, "scripts", "public-phone");
  const configDirectory = path.join(fixtureRoot, "config");
  mkdirSync(scriptDirectory, { recursive: true });
  mkdirSync(configDirectory, { recursive: true });
  copyFileSync(sourceScript, path.join(scriptDirectory, "public-phone.ps1"));
  copyFileSync(sourceCommand, path.join(scriptDirectory, "public-phone.cmd"));
  mkdirSync(path.join(fixtureRoot, "runtime", "node"), { recursive: true });
  writeFileSync(path.join(fixtureRoot, "runtime", "node", "node.exe"), "fixture\n", "utf8");
  mkdirSync(path.join(fixtureRoot, "scripts"), { recursive: true });
  writeFileSync(path.join(fixtureRoot, "scripts", "portable-launch.cjs"), "// encoding fixture\n", "utf8");
  writeFileSync(path.join(configDirectory, "identity"), "fixture identity\n", "utf8");
  writeFileSync(path.join(configDirectory, "known_hosts"), "fixture known host\n", "utf8");
  writeFileSync(path.join(configDirectory, "user.json"), JSON.stringify({ backend: "edge" }) + "\n", "utf8");
  writeFileSync(path.join(configDirectory, "public-phone.json"), JSON.stringify({
    server: "example.test",
    user: "fixture",
    remotePort: 24001,
    localPort: 24002,
    publicOrigin: "https://example.test/lightspeaker-phone",
    identityFile: "config/identity",
    knownHostsFile: "config/known_hosts",
  }) + "\n", "utf8");
  return fixtureRoot;
}

function addE2bRuntimeFixture(fixtureRoot) {
  const e2bRoot = path.join(fixtureRoot, "runtime", "optional", "e2b");
  for (const relative of [
    "node_modules/@e2b/desktop/dist/index.js",
    "node_modules/@e2b/desktop/package.json",
    "node_modules/e2b/package.json",
  ]) {
    const target = path.join(e2bRoot, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "fixture\n", "utf8");
  }
}

function invokePowerShellFile(powershell, script, fixtureRoot, environment = process.env, requireE2b = false) {
  const argumentsList = [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-CheckOnly", "-NoStart",
  ];
  if (requireE2b) argumentsList.push("-RequireE2b");
  return spawnSync(powershell, argumentsList, { cwd: fixtureRoot, env: environment, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function invokePowerShellWithUtf8Output(powershell, script, fixtureRoot) {
  const command = `[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); & ${quotePowerShell(script)} -CheckOnly -NoStart`;
  return spawnSync(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command,
  ], { cwd: fixtureRoot, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function invokeCommandWrapper(fixtureRoot) {
  const command = "scripts\\public-phone\\public-phone.cmd -CheckOnly -NoStart";
  return spawnSync("cmd.exe", ["/d", "/s", "/c", command], {
    cwd: fixtureRoot,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function invokeWriter(powershell, fixtureRoot) {
  const target = path.join(fixtureRoot, "scripts", "public-phone", "public-phone.ps1");
  const runner = path.join(fixtureRoot, "run-writer.ps1");
  const runnerText = [
    `. ${quotePowerShell(writerScript)}`,
    `Write-DailyPublicPhoneScript -Path ${quotePowerShell(target)}`,
  ].join("\n") + "\n";
  writeFileSync(runner, runnerText, "utf8");
  return spawnSync(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner,
  ], { cwd: fixtureRoot, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

test("daily packager injection writes a BOM-bearing script that WinPS 5.1 can run", (t) => {
  const powershell = powershell51Path();
  if (!powershell) {
    t.skip("Windows PowerShell 5.1 is not available");
    return;
  }
  assert.equal(hasUtf8Bom(sourceScript), true, "source public-phone.ps1 must be BOM-bearing");
  const fixtureRoot = makeFixture();
  const script = path.join(fixtureRoot, "scripts", "public-phone", "public-phone.ps1");
  try {
    const writerResult = invokeWriter(powershell, fixtureRoot);
    assert.equal(writerResult.error, undefined, writerResult.error?.message);
    assert.equal(writerResult.status, 0, `daily injection failed:\n${writerResult.stderr || writerResult.stdout}`);
    assert.equal(hasUtf8Bom(script), true, "daily injection must retain a UTF-8 BOM");
    assert.equal(readFileSync(script, "utf8").includes("LIGHTSPEAKER_PUBLIC_WEB_DIRECT_FALLBACK"), true, "daily injection must update the script");

    const directResult = invokePowerShellFile(powershell, script, fixtureRoot);
    assert.equal(directResult.error, undefined, directResult.error?.message);
    assert.equal(directResult.status, 0, `WinPS -File failed:\n${directResult.stderr || directResult.stdout}`);
    assert.doesNotMatch(`${directResult.stdout || ""}\n${directResult.stderr || ""}`, /ParserError|UnexpectedToken|\uFFFD/u);

    const commandResult = invokeCommandWrapper(fixtureRoot);
    assert.equal(commandResult.error, undefined, commandResult.error?.message);
    assert.equal(commandResult.status, 0, `.cmd -> .ps1 failed:\n${commandResult.stderr || commandResult.stdout}`);
    assert.doesNotMatch(`${commandResult.stdout || ""}\n${commandResult.stderr || ""}`, /ParserError|UnexpectedToken/u);

    const transformed = readFileSync(script);
    writeFileSync(script, transformed.subarray(3));
    assert.equal(hasUtf8Bom(script), false, "control fixture must remove the BOM");
    const falseDirectResult = invokePowerShellFile(powershell, script, fixtureRoot);
    const falseUtf8Result = invokePowerShellWithUtf8Output(powershell, script, fixtureRoot);
    const falseOutput = `${falseUtf8Result.stdout || ""}\n${falseUtf8Result.stderr || ""}`;
    const falseEncodingFailed = falseDirectResult.status !== 0 || falseUtf8Result.status !== 0 || !falseOutput.includes("公网入口后端");
    assert.equal(
      falseEncodingFailed,
      true,
      `BOM=false control must fail or visibly corrupt the Chinese script (direct=${falseDirectResult.status}, utf8=${falseUtf8Result.status}, marker=${falseOutput.includes("公网入口后端")})`,
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("RequireE2b preflight follows inherited env sources and rejects a config-only template", (t) => {
  const powershell = powershell51Path();
  if (!powershell) {
    t.skip("Windows PowerShell 5.1 is not available");
    return;
  }
  const fixtureRoot = makeFixture();
  const script = path.join(fixtureRoot, "scripts", "public-phone", "public-phone.ps1");
  try {
    addE2bRuntimeFixture(fixtureRoot);
    const configPath = path.join(fixtureRoot, "config", "public-phone.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.e2bTemplate = "config-only-template";
    writeFileSync(configPath, `${JSON.stringify(config)}\n`, "utf8");

    const keyOnlyEnv = { ...process.env };
    delete keyOnlyEnv.LIGHTSPEAKER_E2B_API_KEY;
    delete keyOnlyEnv.E2B_API_KEY;
    delete keyOnlyEnv.LIGHTSPEAKER_E2B_TEMPLATE;
    keyOnlyEnv.E2B_API_KEY = "fixture-e2b-key";
    const missingTemplate = invokePowerShellFile(powershell, script, fixtureRoot, keyOnlyEnv, true);
    assert.notEqual(missingTemplate.status, 0, "a template present only in public-phone.json must not satisfy the actual Host env contract");
    const missingOutput = `${missingTemplate.stdout || ""}\n${missingTemplate.stderr || ""}`;
    assert.match(missingOutput, /E2B/u);
    assert.equal(missingOutput.includes("fixture-e2b-key"), false, "preflight errors must not print the API key");

    const userConfigPath = path.join(fixtureRoot, "config", "user.json");
    const userConfig = JSON.parse(readFileSync(userConfigPath, "utf8"));
    userConfig.e2bTemplate = "user-config-template";
    writeFileSync(userConfigPath, `${JSON.stringify(userConfig)}\n`, "utf8");
    const userConfigReady = invokePowerShellFile(powershell, script, fixtureRoot, keyOnlyEnv, true);
    assert.equal(userConfigReady.status, 0, `user config template was not accepted:\n${userConfigReady.stderr || userConfigReady.stdout}`);

    delete userConfig.e2bTemplate;
    writeFileSync(userConfigPath, `${JSON.stringify(userConfig)}\n`, "utf8");
    const readyEnv = { ...keyOnlyEnv, LIGHTSPEAKER_E2B_TEMPLATE: "fixture-env-template" };
    const ready = invokePowerShellFile(powershell, script, fixtureRoot, readyEnv, true);
    assert.equal(ready.error, undefined, ready.error?.message);
    assert.equal(ready.status, 0, `RequireE2b preflight failed:\n${ready.stderr || ready.stdout}`);
    const jsonStart = String(ready.stdout || "").indexOf("{");
    assert.ok(jsonStart >= 0, `RequireE2b preflight did not return JSON:\n${ready.stdout || ready.stderr}`);
    const payload = JSON.parse(String(ready.stdout).slice(jsonStart));
    assert.equal(payload.requireE2b, true);
    assert.equal(payload.e2bRuntimeComplete, true);
    assert.equal(payload.e2bApiKeyConfigured, true);
    assert.equal(payload.e2bTemplateConfigured, true);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
