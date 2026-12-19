"use strict";

const assert = require("node:assert/strict");
const { applyLaunchOptions, parseLaunchOptions } = require("./portable-launch-options.cjs");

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
console.log("portable-launch-options mock: headless override is per-run and config remains unchanged");
