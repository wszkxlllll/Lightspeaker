"use strict";

const assert = require("node:assert/strict");
const { applyLaunchOptions, chooseBrowserMode, parseLaunchOptions } = require("./portable-launch-options.cjs");

assert.equal(parseLaunchOptions([]).headless, false);
assert.equal(parseLaunchOptions(["--headless"]).headless, true);
assert.throws(() => parseLaunchOptions(["--open"]), /未知便携启动选项/);
const original = { browserMode: "visible", openBrowser: true, allowCommit: false };
const effective = applyLaunchOptions(original, { headless: true });
assert.equal(effective.browserMode, "headless");
assert.equal(effective.openBrowser, false);
assert.equal(effective.allowCommit, false);
assert.equal(original.browserMode, "visible");
assert.equal(original.openBrowser, true);
assert.equal(chooseBrowserMode(""), "visible");
assert.equal(chooseBrowserMode("visible"), "visible");
assert.equal(chooseBrowserMode("headless"), "headless");
assert.equal(chooseBrowserMode("HEADLESS"), "headless");
const publicReverse = parseLaunchOptions(["--backend", "cua", "--env-file", "C:/fixture.env", "--phone-mode", "public-reverse", "--phone-origin", "https://phone.example/lightspeaker", "--bind-host", "127.0.0.1", "--port", "4790"]);
assert.equal(publicReverse.backend, "cua");
assert.equal(publicReverse.phoneMode, "public-reverse");
assert.equal(applyLaunchOptions({}, publicReverse).port, 4790);
const e2b = parseLaunchOptions(["--backend", "e2b", "--e2b-template", "private-template", "--e2b-initial-application", "libreoffice-writer"]);
assert.equal(applyLaunchOptions({}, e2b).e2bTemplate, "private-template");
assert.equal(applyLaunchOptions({}, e2b).e2bInitialApplication, "libreoffice-writer");
assert.throws(() => parseLaunchOptions(["--e2b-initial-application", "xterm"]), /--e2b-initial-application/);
assert.throws(() => parseLaunchOptions(["--backend", "unknown"]), /--backend/);
console.log("portable-launch-options mock: headless override is per-run and config remains unchanged");
