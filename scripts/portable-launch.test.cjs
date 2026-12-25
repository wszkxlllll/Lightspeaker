"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { buildSetupConfig, collectSetupConfig } = require("./portable-launch.cjs");

function scriptedInput(answers) {
  let index = 0;
  const prompts = [];
  return {
    prompts,
    async question(prompt) {
      prompts.push(prompt);
      const answer = answers[index++];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error(`unexpected prompt ${index}: ${prompt}`);
      return answer;
    },
  };
}

void (async () => {
const current = {
  backend: "edge",
  envFile: __filename,
  browserUrl: "https://old.example.invalid/",
  model: "old-model",
  port: 4780,
  browserMode: "visible",
  dataDir: "private-data",
  e2bTemplate: "old-template",
  e2bInitialApplication: "libreoffice-writer",
  privateMarker: "keep-this-setting",
  autoStartBackend: true,
  publicWeb: true,
};

const e2bInput = scriptedInput([
  "",
  "e2b",
  "new-template",
  "libreoffice-calc",
  "y",
  "https://new.example.invalid/docs",
  "new-model",
  "4791",
  "headless",
]);
const e2bConfig = await collectSetupConfig(e2bInput, current);
assert.match(e2bInput.prompts[2], /E2B 私有 prepared template/u);
assert.match(e2bInput.prompts[3], /E2B 初始应用/u);
assert.match(e2bInput.prompts[4], /启用云桌面坐标点击/u);
assert.match(e2bInput.prompts[5], /目标页面 URL/u);
assert.equal(e2bConfig.backend, "e2b");
assert.equal(e2bConfig.e2bTemplate, "new-template");
assert.equal(e2bConfig.e2bInitialApplication, "libreoffice-calc");
assert.equal(e2bConfig.e2bAllowCoordinateInput, true);
assert.equal(e2bConfig.browserUrl, "https://new.example.invalid/docs");
assert.deepEqual(e2bConfig.approvedOrigins, ["https://new.example.invalid"]);
assert.equal(e2bConfig.model, "new-model");
assert.equal(e2bConfig.port, 4791);
assert.equal(e2bConfig.browserMode, "headless");
assert.equal(e2bConfig.dataDir, "private-data");
assert.equal(e2bConfig.privateMarker, "keep-this-setting");
assert.equal(e2bConfig.allowCommit, false);
assert.equal(e2bConfig.autoStartBackend, true);
assert.equal(e2bConfig.publicWeb, true);

const cuaInput = scriptedInput(["", "cua", "", "", "4782", "visible"]);
const cuaConfig = await collectSetupConfig(cuaInput, e2bConfig);
assert.equal(cuaConfig.backend, "cua");
assert.equal(cuaConfig.privateMarker, "keep-this-setting");
assert.equal(cuaConfig.e2bTemplate, "new-template");
assert.equal(cuaConfig.e2bInitialApplication, "libreoffice-calc");
assert.equal(cuaConfig.port, 4782);

const edgeInput = scriptedInput(["", "edge", "", "", "4783", ""]);
const edgeConfig = await collectSetupConfig(edgeInput, cuaConfig);
assert.equal(edgeConfig.backend, "edge");
assert.equal(edgeConfig.browserMode, "visible");
assert.equal(edgeConfig.privateMarker, "keep-this-setting");
assert.equal(edgeConfig.e2bTemplate, "new-template");
assert.equal(edgeConfig.e2bInitialApplication, "libreoffice-calc");
assert.equal(edgeConfig.port, 4783);
assert.equal(edgeConfig.cuaDesktopMode, false);
assert.equal(edgeConfig.autoStartBackend, true);
assert.equal(edgeConfig.publicWeb, true);

const beforeCancel = JSON.stringify(current);
const cancelInput = scriptedInput(["", new Error("cancelled by test")]);
await assert.rejects(() => collectSetupConfig(cancelInput, current), /cancelled by test/);
assert.equal(JSON.stringify(current), beforeCancel, "cancelled setup must not mutate the stored config object");

const clearedApplication = buildSetupConfig({
  current,
  envFile: current.envFile,
  backend: "e2b",
  browserUrl: current.browserUrl,
  model: undefined,
  port: 4784,
  browserMode: "visible",
  e2bSettings: {},
});
assert.equal("model" in clearedApplication, false);
assert.equal("e2bInitialApplication" in clearedApplication, false);

const launcherSource = fs.readFileSync(require.resolve("./portable-launch.cjs"), "utf8");
assert.match(launcherSource, /--auto-start-backend/u);
assert.match(launcherSource, /--public-web/u);

console.log("portable-launch setup mock: ordered E2B prompts, preservation, backend switching, and cancellation passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
