import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CdpClient, assertLoopbackWebSocket, readDevToolsActivePort, type CdpSocket } from "../cdp.js";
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

test("a page socket failure closes the client and later commands fail fast", async () => {
  const original = (globalThis as unknown as { WebSocket?: unknown }).WebSocket;
  const sockets: FakeCdpSocket[] = [];
  (globalThis as unknown as { WebSocket: new (address: string) => CdpSocket }).WebSocket = class extends FakeCdpSocket {
    public constructor(address: string) {
      super(address);
      sockets.push(this);
    }
  };
  try {
    const client = await CdpClient.connect("ws://127.0.0.1:9222/devtools/page/x", undefined, { timeoutMs: 50 });
    const socket = sockets[0]!;
    const pending = client.command("Runtime.evaluate");
    socket.emit("close");
    await assert.rejects(pending, /CDP socket closed/u);
    assert.equal(client.isClosed, true);
    assert.equal(client.needsReconnect, true);
    const sentBefore = socket.sent.length;
    await assert.rejects(() => client.command("Runtime.evaluate"), /CDP client is closed/u);
    assert.equal(socket.sent.length, sentBefore);
  } finally {
    (globalThis as unknown as { WebSocket?: unknown }).WebSocket = original;
  }
});

test("a completed first turn cannot reuse a dead page client for later turns", async () => {
  const original = (globalThis as unknown as { WebSocket?: unknown }).WebSocket;
  const sockets: ResponsiveFakeCdpSocket[] = [];
  (globalThis as unknown as { WebSocket: new (address: string) => CdpSocket }).WebSocket = class extends ResponsiveFakeCdpSocket {
    public constructor(address: string) {
      super(address);
      sockets.push(this);
    }
  };
  try {
    const client = await CdpClient.connect("ws://127.0.0.1:9222/devtools/page/x", undefined, { timeoutMs: 50 });
    const socket = sockets[0]!;
    assert.equal(await client.evaluate<string>("first-turn"), "first-turn");
    socket.emit("close");
    const startedAt = Date.now();
    await assert.rejects(() => client.evaluate("second-turn"), /CDP client is closed/u);
    await assert.rejects(() => client.evaluate("third-turn"), /CDP client is closed/u);
    assert.equal(client.needsReconnect, true);
    assert.ok(Date.now() - startedAt < 1000, "dead page sessions must fail before the command timeout");
    assert.deepEqual(socket.sent.map((value) => JSON.parse(value).params.expression), ["first-turn"]);
  } finally {
    (globalThis as unknown as { WebSocket?: unknown }).WebSocket = original;
  }
});

test("a later lightweight evaluation cannot clear a renderer timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = globalThis as unknown as { WebSocket?: unknown };
  const original = root.WebSocket;
  let socket!: FakeCdpSocket;
  root.WebSocket = class extends FakeCdpSocket {
    constructor(address: string) { super(address); socket = this; }
  };
  try {
    const client = await CdpClient.connect("ws://127.0.0.1:9222/devtools/page/x", undefined, { timeoutMs: 100 });
    const timedOut = assert.rejects(client.evaluate("read-document"), /timed out/);
    t.mock.timers.tick(50);
    const other = client.evaluate("location.href");
    t.mock.timers.tick(50);
    await timedOut;
    socket.emit("message", { data: JSON.stringify({ id: 2, result: { result: { value: "about:blank" } } }) });
    assert.equal(await other, "about:blank");
    assert.equal(client.needsReconnect, true);
    client.close();
  } finally {
    root.WebSocket = original;
  }
});

test("a public navigation command can outlive the old ten-second CDP deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const root = globalThis as unknown as { WebSocket?: unknown };
  const original = root.WebSocket;
  let socket!: FakeCdpSocket;
  root.WebSocket = class extends FakeCdpSocket {
    constructor(address: string) { super(address); socket = this; }
  };
  try {
    const client = await CdpClient.connect("ws://127.0.0.1:9222/devtools/page/x", undefined, { timeoutMs: 100 });
    const pending = client.command("Page.navigate", { url: "https://public.example.test/slow" }, undefined, 30_000);
    let settled = false;
    void pending.catch(() => { settled = true; });
    t.mock.timers.tick(10_000);
    await Promise.resolve();
    assert.equal(settled, false, "the public navigation must not retain the old ten-second command deadline");
    t.mock.timers.tick(20_000);
    await assert.rejects(pending, /CDP command timed out: Page\.navigate/u);
    assert.equal(socket.sent.length, 1);
    client.close();
  } finally {
    root.WebSocket = original;
  }
});

class FakeCdpSocket implements CdpSocket {
  public readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: { readonly data?: unknown; readonly error?: unknown }) => void>>();

  public constructor(_address: string) {
    queueMicrotask(() => this.emit("open"));
  }

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(): void {
    this.emit("close");
  }

  public addEventListener(type: string, listener: (event: { readonly data?: unknown; readonly error?: unknown }) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  public removeEventListener(type: string, listener: (event: { readonly data?: unknown; readonly error?: unknown }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  public emit(type: string, event: { readonly data?: unknown; readonly error?: unknown } = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class ResponsiveFakeCdpSocket extends FakeCdpSocket {
  public override send(data: string): void {
    super.send(data);
    const message = JSON.parse(data) as { readonly id?: number; readonly method?: string; readonly params?: Record<string, unknown> };
    if (message.id === undefined || message.method !== "Runtime.evaluate") return;
    queueMicrotask(() => this.emit("message", {
      data: JSON.stringify({ id: message.id, result: { result: { value: message.params?.expression } } }),
    }));
  }
}

