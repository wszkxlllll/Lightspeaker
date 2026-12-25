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

function invokePowerShellFile(powershell, script, fixtureRoot) {
  return spawnSync(powershell, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-CheckOnly", "-NoStart",
  ], { cwd: fixtureRoot, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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
