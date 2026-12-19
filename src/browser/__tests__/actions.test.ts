import { strict as assert } from "node:assert";
import { test } from "node:test";
import { clampScrollDelta, normalizeClickOptions, normalizeModifiers, normalizeTextMode } from "../actions.js";

test("browser action normalizers preserve old defaults and bound scroll", () => {
  assert.deepEqual(normalizeClickOptions(), { button: "left", clickCount: 1 });
  assert.deepEqual(normalizeClickOptions({ button: "right", clickCount: 2 }), { button: "right", clickCount: 2 });
  assert.equal(normalizeTextMode(undefined), "replace");
  assert.equal(normalizeTextMode("append"), "append");
  assert.deepEqual(normalizeModifiers(["CTRL", "SHIFT", "CTRL"]), ["CTRL", "SHIFT"]);
  assert.equal(clampScrollDelta(25_001), 20_000);
  assert.equal(clampScrollDelta(-25_001), -20_000);
  assert.equal(clampScrollDelta(undefined), undefined);
});

test("browser action normalizers reject unsafe variants", () => {
  assert.throws(() => normalizeClickOptions({ button: "middle", clickCount: 3 as 1 }), /click count/u);
  assert.throws(() => normalizeModifiers(["WIN" as "CTRL"]), /key modifier/u);
});
