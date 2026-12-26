import { strict as assert } from "node:assert";
import { connect, createServer, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { canUsePublicWebDirectFallback, PublicWebProxy } from "../public-web-proxy.js";

test("public-web direct fallback requires explicit opt-in and a local transport failure", () => {
  const timeout = Object.assign(new Error("timeout"), { code: "UPSTREAM_PROXY_CONNECT_TIMEOUT" });
  assert.equal(canUsePublicWebDirectFallback("127.0.0.1", timeout, true), true);
  assert.equal(canUsePublicWebDirectFallback("127.0.0.1", timeout, false), false);
  assert.equal(canUsePublicWebDirectFallback("proxy.corp.example", timeout, true), false);
  assert.equal(canUsePublicWebDirectFallback("127.0.0.1", Object.assign(new Error("rejected"), { code: "UPSTREAM_PROXY_REJECTED" }), true), false);
  assert.equal(canUsePublicWebDirectFallback("127.0.0.1", Object.assign(new Error("certificate"), { code: "CERT_HAS_EXPIRED" }), true), false);
});

test("public-web proxy rejects a DNS answer that points at a private address before connecting", async () => {
  const proxy = await PublicWebProxy.start({ resolver: async () => [{ address: "10.0.0.8", family: 4 }] });
  try {
    const endpoint = new URL(proxy.endpoint);
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(endpoint.port), endpoint.hostname);
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("proxy did not reject private DNS")); }, 2_000);
      socket.once("connect", () => socket.write("GET http://public.example.com/ HTTP/1.1\r\nHost: public.example.com\r\n\r\n"));
      socket.once("close", () => { clearTimeout(timer); resolve(); });
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
  } finally {
    await proxy.close();
  }
  assert.ok(true);
});

test("public-web proxy retries a validated IPv6 address after an IPv4 tunnel closes before handoff", async () => {
  await withCleanProxyEnvironment(async (upstream) => {
    const attempts: string[] = [];
    fakeConnectProxy(upstream, (socket, firstLine, index) => {
      attempts.push(firstLine);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (index === 0) setTimeout(() => socket.destroy(), 5);
    });
    const proxy = await PublicWebProxy.start({ resolver: dualStackResolver() });
    try {
      const response = await proxyConnect(proxy.endpoint, "www.example.com:443");
      assert.match(response, /^HTTP\/1\.1 200 Connection Established\r\n/u);
      assert.deepEqual(attempts, [
        "CONNECT 93.184.216.34:443 HTTP/1.1",
        "CONNECT [2402:1f00:8001:320::80]:443 HTTP/1.1",
      ]);
    } finally {
      await proxy.close();
    }
  });
});

test("public-web proxy does not retry an explicit upstream CONNECT rejection", async () => {
  await withCleanProxyEnvironment(async (upstream) => {
    const attempts: string[] = [];
    fakeConnectProxy(upstream, (socket, firstLine) => {
      attempts.push(firstLine);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    });
    const proxy = await PublicWebProxy.start({ resolver: dualStackResolver() });
    try {
      await assert.rejects(() => proxyConnect(proxy.endpoint, "www.example.com:443"));
      assert.deepEqual(attempts, ["CONNECT 93.184.216.34:443 HTTP/1.1"]);
    } finally {
      await proxy.close();
    }
  });
});

test("public-web proxy never replays a browser tunnel after local CONNECT success", async () => {
  await withCleanProxyEnvironment(async (upstream) => {
    const attempts: string[] = [];
    fakeConnectProxy(upstream, (socket, firstLine) => {
      attempts.push(firstLine);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.on("data", () => setTimeout(() => socket.destroy(), 5));
    });
    const proxy = await PublicWebProxy.start({ resolver: dualStackResolver() });
    try {
      const result = await proxyConnectAndWrite(proxy.endpoint, "www.example.com:443", "TLS bytes are browser-owned");
      assert.match(result.response, /^HTTP\/1\.1 200 Connection Established\r\n/u);
      await result.closed;
      assert.deepEqual(attempts, ["CONNECT 93.184.216.34:443 HTTP/1.1"]);
    } finally {
      await proxy.close();
    }
  });
});

test("public-web proxy uses the next validated address after a connect timeout", async () => {
  await withCleanProxyEnvironment(async (upstream) => {
    const attempts: string[] = [];
    fakeConnectProxy(upstream, (socket, firstLine, index) => {
      attempts.push(firstLine);
      if (index > 0) socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    });
    const proxy = await PublicWebProxy.start({ resolver: dualStackResolver() });
    try {
      const response = await proxyConnect(proxy.endpoint, "www.example.com:443");
      assert.match(response, /^HTTP\/1\.1 200 Connection Established\r\n/u);
      assert.deepEqual(attempts, [
        "CONNECT 93.184.216.34:443 HTTP/1.1",
        "CONNECT [2402:1f00:8001:320::80]:443 HTTP/1.1",
      ]);
    } finally {
      await proxy.close();
    }
  });
});

test("an opted-in loopback proxy cannot consume the last direct connection window", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  await withCleanProxyEnvironment(async (upstream) => {
    let attempts = 0;
    fakeConnectProxy(upstream, (socket) => {
      attempts++;
      t.mock.timers.tick(7_000);
      socket.destroy();
    });
    const proxy = await PublicWebProxy.start({ resolver: dualStackResolver(), allowDirectFallback: true });
    let timeLeft = 0;
    // Exercise the actual local CONNECT transport. Never open an external
    // test connection when the proxy switches to its validated direct route.
    Object.assign(proxy, {
      async connectDirectCandidates(_addresses: unknown, _port: number, _client: Socket, deadline: number) {
        timeLeft = deadline - Date.now();
        throw new Error("direct connection intentionally suppressed");
      },
    });
    try {
      await assert.rejects(proxyConnect(proxy.endpoint, "www.example.com:443"), /closed|ECONNRESET/);
      assert.equal(attempts, 1);
      assert.equal(timeLeft, 3_000);
    } finally {
      await proxy.close();
    }
  });
});

function dualStackResolver() {
  return async () => [
    { address: "2402:1f00:8001:320::80", family: 6 as const },
    { address: "93.184.216.34", family: 4 as const },
    { address: "2402:1f00:8001:320::90", family: 6 as const },
    { address: "93.184.216.35", family: 4 as const },
  ];
}

async function withCleanProxyEnvironment(run: (upstream: Server) => Promise<void>): Promise<void> {
  const keys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const upstreamServer = createServer();
    const address = await listen(upstreamServer, "127.0.0.1");
    process.env.HTTPS_PROXY = `http://127.0.0.1:${address}`;
    try { await run(upstreamServer); }
    finally { await closeServer(upstreamServer); }
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function fakeConnectProxy(server: Server, onConnect: (socket: Socket, firstLine: string, index: number) => void): void {
  let index = 0;
  server.on("connection", (socket) => {
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const boundary = buffered.indexOf("\r\n\r\n");
      if (boundary < 0) return;
      socket.removeAllListeners("data");
      const firstLine = buffered.subarray(0, boundary).toString("latin1").split("\r\n")[0] ?? "";
      onConnect(socket, firstLine, index++);
    });
  });
}

async function proxyConnect(endpoint: string, authority: string): Promise<string> {
  const result = await proxyConnectAndWrite(endpoint, authority);
  result.socket.destroy();
  return result.response;
}

async function proxyConnectAndWrite(endpoint: string, authority: string, payload?: string): Promise<{ response: string; socket: Socket; closed: Promise<void> }> {
  const parsed = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(parsed.port), parsed.hostname);
    let response = "";
    let settled = false;
    let resolveClosed: () => void = () => undefined;
    const closed = new Promise<void>((done) => { resolveClosed = done; });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("proxy CONNECT timed out")); }, 5_000);
    socket.on("data", (chunk) => {
      response += chunk.toString("latin1");
      if (!settled && response.includes("\r\n\r\n")) {
        settled = true;
        clearTimeout(timer);
        resolve({ response, socket, closed });
        if (payload !== undefined) socket.write(payload);
      }
    });
    socket.once("close", () => { clearTimeout(timer); resolveClosed(); if (!settled) reject(new Error("proxy CONNECT closed")); });
    socket.once("error", (error) => { clearTimeout(timer); if (!settled) reject(error); });
    socket.once("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
  });
}

async function listen(server: Server, host: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("test server did not expose a port");
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
  });
}
