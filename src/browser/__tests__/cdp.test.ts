import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertLoopbackWebSocket, readDevToolsActivePort } from "../cdp.js";
import { buildIsolatedBrowserLaunchArgs } from "../managed-browser-host.js";

test("reads only a valid profile-local DevToolsActivePort", async () => {
  const profile = await mkdtemp(join(tmpdir(), "lightspeaker-cdp-test-"));
  try {
    await writeFile(join(profile, "DevToolsActivePort"), "43123\n/devtools/browser/test-endpoint\n", "utf8");
    assert.deepEqual(await readDevToolsActivePort(profile), {
      port: 43123,
      browserPath: "/devtools/browser/test-endpoint",
      browserWebSocketUrl: "ws://127.0.0.1:43123/devtools/browser/test-endpoint",
    });
    await writeFile(join(profile, "DevToolsActivePort"), "43123\n/devtools/page/not-a-browser\n", "utf8");
    assert.equal(await readDevToolsActivePort(profile), undefined);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("headless and visible launch modes share the isolated profile flags", () => {
  const headless = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-profile", false, "about:blank");
  const visible = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-profile", true, "about:blank");
  assert.ok(headless.includes("--headless=new"));
  assert.ok(!visible.includes("--headless=new"));
  for (const args of [headless, visible]) {
    assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
    assert.ok(args.includes("--remote-debugging-port=0"));
    assert.ok(args.includes("--user-data-dir=C:/temp/lightspeaker-profile"));
  }
});

test("public-web launch routes browser network and disables non-proxied WebRTC UDP", () => {
  const args = buildIsolatedBrowserLaunchArgs("C:/temp/lightspeaker-public-profile", false, "about:blank", "http://127.0.0.1:43123");
  assert.ok(args.includes("--proxy-server=http://127.0.0.1:43123"));
  assert.ok(args.includes("--disable-quic"));
  assert.ok(args.includes("--force-webrtc-ip-handling-policy=disable_non_proxied_udp"));
});

test("CDP page sockets cannot leave loopback", () => {
  assert.doesNotThrow(() => assertLoopbackWebSocket("ws://127.0.0.1:9222/devtools/page/x"));
  assert.throws(() => assertLoopbackWebSocket("ws://192.0.2.1:9222/devtools/page/x"), /loopback/u);
});

