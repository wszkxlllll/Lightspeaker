import { strict as assert } from "node:assert";
import { test } from "node:test";
import { BROWSER_NAMED_KEYS } from "../types.js";
import { browserKeyChordInfo, browserKeyInfo, isBrowserPageReady, isScreenshotSensitiveVisible } from "../page.js";

test("browser key table supports the named navigation keys exposed to the model", () => {
  assert.deepEqual(BROWSER_NAMED_KEYS.slice(-4), ["HOME", "END", "PAGEUP", "PAGEDOWN"]);
  assert.deepEqual(browserKeyInfo("Home"), { key: "Home", code: "Home", keyCode: 36 });
  assert.deepEqual(browserKeyInfo("End"), { key: "End", code: "End", keyCode: 35 });
  assert.deepEqual(browserKeyInfo("PageUp"), { key: "PageUp", code: "PageUp", keyCode: 33 });
  assert.deepEqual(browserKeyInfo("PageDown"), { key: "PageDown", code: "PageDown", keyCode: 34 });
});

test("browser key table keeps bare key validation and parses safe modifier combinations", () => {
  assert.deepEqual(browserKeyInfo("A"), { key: "a", code: "KeyA", keyCode: 65 });
  assert.deepEqual(browserKeyInfo("7"), { key: "7", code: "Digit7", keyCode: 55 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+End"), { info: { key: "End", code: "End", keyCode: 35 }, mask: 2 });
  assert.deepEqual(browserKeyChordInfo("Shift+Tab"), { info: { key: "Tab", code: "Tab", keyCode: 9 }, mask: 8 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+Shift+ArrowLeft"), { info: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }, mask: 10 });
  assert.deepEqual(browserKeyChordInfo("Home", ["CTRL"]), { info: { key: "Home", code: "Home", keyCode: 36 }, mask: 2 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+A"), { info: { key: "a", code: "KeyA", keyCode: 65 }, mask: 2 });
  assert.deepEqual(browserKeyChordInfo("Ctrl+F"), { info: { key: "f", code: "KeyF", keyCode: 70 }, mask: 2 });
  assert.throws(() => browserKeyChordInfo("Alt+PageDown+Unknown"), /unsupported browser key modifier/u);
  assert.throws(() => browserKeyChordInfo("Ctrl+Enter"), /unsupported browser key chord/u);
  assert.throws(() => browserKeyChordInfo("Ctrl+S"), /unsupported browser key chord/u);
  assert.throws(() => browserKeyChordInfo("Alt+ArrowLeft"), /unsupported browser key chord/u);
  assert.throws(() => browserKeyInfo("Page Down"), /unsupported browser key/u);
});

test("screenshot safety uses viewport intersection instead of CSS visibility alone", () => {
  const viewport = { width: 800, height: 600 };
  const base = { sensitive: true, type: "text", visible: true, rect: { x: 10, y: 10, width: 100, height: 20 } } as const;
  assert.equal(isScreenshotSensitiveVisible({ ...base, inViewport: true }, viewport), true);
  assert.equal(isScreenshotSensitiveVisible({ ...base, inViewport: false, rect: { x: 10, y: 700, width: 100, height: 20 } }, viewport), false);
  assert.equal(isScreenshotSensitiveVisible({ ...base, rect: { x: -200, y: 10, width: 100, height: 20 } }, viewport), false);
  assert.equal(isScreenshotSensitiveVisible({ ...base, type: "password" }, viewport), false);
  assert.equal(isScreenshotSensitiveVisible({ ...base, visible: false }, viewport), false);
  // Older observations may omit inViewport; geometry remains the conservative fallback.
  assert.equal(isScreenshotSensitiveVisible({ ...base }, viewport), true);
});

test("page readiness uses DOM readyState while capture completeness remains independent", () => {
  assert.equal(isBrowserPageReady({ readyState: "interactive" }), true);
  assert.equal(isBrowserPageReady({ readyState: "complete" }), true);
  assert.equal(isBrowserPageReady({ readyState: "loading" }), false);
});
