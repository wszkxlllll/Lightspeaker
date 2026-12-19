import { strict as assert } from "node:assert";
import { test } from "node:test";
import { BROWSER_NAMED_KEYS } from "../types.js";
import { browserKeyInfo } from "../page.js";

test("browser key table supports the named navigation keys exposed to the model", () => {
  assert.deepEqual(BROWSER_NAMED_KEYS.slice(-4), ["HOME", "END", "PAGEUP", "PAGEDOWN"]);
  assert.deepEqual(browserKeyInfo("Home"), { key: "Home", code: "Home", keyCode: 36 });
  assert.deepEqual(browserKeyInfo("End"), { key: "End", code: "End", keyCode: 35 });
  assert.deepEqual(browserKeyInfo("PageUp"), { key: "PageUp", code: "PageUp", keyCode: 33 });
  assert.deepEqual(browserKeyInfo("PageDown"), { key: "PageDown", code: "PageDown", keyCode: 34 });
});

test("browser key table keeps modifier combinations unavailable", () => {
  assert.deepEqual(browserKeyInfo("A"), { key: "a", code: "KeyA", keyCode: 65 });
  assert.deepEqual(browserKeyInfo("7"), { key: "7", code: "Digit7", keyCode: 55 });
  assert.throws(() => browserKeyInfo("Ctrl+End"), /unsupported browser key/u);
  assert.throws(() => browserKeyInfo("Alt+PageDown"), /unsupported browser key/u);
  assert.throws(() => browserKeyInfo("Page Down"), /unsupported browser key/u);
});
