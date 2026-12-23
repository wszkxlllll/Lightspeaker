const assert = require("node:assert/strict");
const test = require("node:test");
const { applyNodeProxyEnv } = require("./proxy-env.cjs");

test("does not invent proxy or loopback settings for a non-proxy process", () => {
  assert.deepEqual(applyNodeProxyEnv({ PATH: "fixture" }), { PATH: "fixture" });
});

test("inherits an explicit HTTPS proxy and appends loopback bypasses without changing its value", () => {
  const result = applyNodeProxyEnv({ HTTPS_PROXY: "http://user-supplied.invalid:1234", NO_PROXY: "example.test", NODE_USE_ENV_PROXY: "1" });
  assert.equal(result.HTTPS_PROXY, "http://user-supplied.invalid:1234");
  assert.equal(result.NODE_USE_ENV_PROXY, "1");
  assert.match(result.NO_PROXY, /example\.test/u);
  assert.match(result.NO_PROXY, /localhost/u);
  assert.match(result.NO_PROXY, /127\.0\.0\.1/u);
  assert.match(result.NO_PROXY, /::1/u);
  assert.equal(result.no_proxy, "localhost,127.0.0.1,::1");
});

test("preserves an explicit NODE_USE_ENV_PROXY choice", () => {
  const result = applyNodeProxyEnv({ HTTP_PROXY: "http://proxy.invalid:1", NODE_USE_ENV_PROXY: "0" });
  assert.equal(result.NODE_USE_ENV_PROXY, "0");
  assert.match(result.NO_PROXY, /localhost/u);
});
