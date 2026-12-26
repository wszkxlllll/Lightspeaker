import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/** The browser backend deliberately speaks only the loopback CDP endpoint. */
export interface CdpSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { readonly data?: unknown; readonly error?: unknown }) => void, options?: { readonly once?: boolean }): void;
  removeEventListener?(type: string, listener: (event: { readonly data?: unknown; readonly error?: unknown }) => void): void;
}

export interface CdpOptions {
  readonly timeoutMs?: number;
}

export interface CdpEvent {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

type Pending = {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorText(value: unknown): string {
  if (record(value)) {
    const description = typeof value.description === "string" ? value.description : undefined;
    const message = typeof value.message === "string" ? value.message : undefined;
    const text = typeof value.text === "string" ? value.text : undefined;
    return description ?? message ?? text ?? "unknown CDP error";
  }
  return "unknown CDP error";
}

function assertLoopback(url: string, purpose: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(parsed.hostname)) {
    throw new Error(`${purpose} must be a loopback ws:// endpoint`);
  }
  return parsed;
}

/** A small CDP client with per-command cancellation and event subscriptions. */
export class CdpClient {
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: CdpEvent) => void>();
  private closed = false;
  private evaluationTimedOut = false;

  private constructor(private readonly socket: CdpSocket, private readonly defaultTimeoutMs: number) {
    socket.addEventListener("message", (event) => this.onMessage(event.data));
    socket.addEventListener("close", () => this.fail(new Error("CDP socket closed")));
    socket.addEventListener("error", (event) => this.fail(new Error(`CDP socket error: ${String(event.error ?? "unknown")}`)));
  }

  /** True after the websocket has failed or this client was explicitly closed. */
  public get isClosed(): boolean { return this.closed; }
  /** A lost renderer requires a new observation, never an input retry. */
  public get needsReconnect(): boolean { return this.closed || this.evaluationTimedOut; }

  public static async connect(url: string, signal?: AbortSignal, options: CdpOptions = {}): Promise<CdpClient> {
    assertLoopback(url, "CDP endpoint");
    const WebSocketConstructor = (globalThis as unknown as { WebSocket?: new (address: string) => CdpSocket }).WebSocket;
    if (WebSocketConstructor === undefined) {
      throw new Error("global WebSocket is unavailable; use the Node 24 runtime");
    }
    signal?.throwIfAborted();
    const socket = new WebSocketConstructor(url);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.close();
        reject(new Error("CDP connection timed out"));
      }, options.timeoutMs ?? 10_000);
      const onAbort = () => {
        clearTimeout(timeout);
        socket.close();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("CDP connection aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const done = (handler: () => void) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        handler();
      };
      socket.addEventListener("open", () => done(resolve), { once: true });
      socket.addEventListener("error", () => done(() => reject(new Error("CDP connection failed"))), { once: true });
      socket.addEventListener("close", () => done(() => reject(new Error("CDP connection closed before opening"))), { once: true });
    });
    return new CdpClient(socket, options.timeoutMs ?? 10_000);
  }

  public command(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs?: number): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("CDP client is closed"));
    signal?.throwIfAborted();
    const id = ++this.sequence;
    const commandTimeoutMs = timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        if (method === "Runtime.evaluate") this.evaluationTimedOut = true;
        reject(new Error(`CDP command timed out: ${method}`));
      }, commandTimeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(signal?.reason instanceof Error ? signal.reason : new Error(`CDP command aborted: ${method}`));
      };
      const pending: Pending = { resolve, reject, timer, signal, onAbort };
      this.pending.set(id, pending);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  public async evaluate<T>(expression: string, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    const response = await this.command("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, signal, timeoutMs);
    // A concurrent lightweight read can still finish after another one
    // timed out. It does not restore the lost operation's binding.
    const exception = response.exceptionDetails;
    if (exception !== undefined) throw new Error(`page evaluation failed: ${errorText(exception)}`);
    const result = response.result;
    if (!record(result)) return undefined as T;
    if (result.subtype === "error") throw new Error(`page evaluation failed: ${errorText(result.description ?? result.value)}`);
    return result.value as T;
  }

  public onEvent(listener: (event: CdpEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public close(): void {
    this.fail(new Error("CDP client closed"));
  }

  private onMessage(data: unknown): void {
    let message: { readonly id?: number; readonly method?: string; readonly params?: Record<string, unknown>; readonly result?: Record<string, unknown>; readonly error?: unknown };
    try { message = JSON.parse(String(data)) as typeof message; }
    catch {
      this.fail(new Error("CDP returned invalid JSON"));
      return;
    }
    if (message.id === undefined) {
      if (typeof message.method === "string") {
        const event = { method: message.method, params: message.params ?? {} };
        for (const listener of this.listeners) listener(event);
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (pending.signal !== undefined && pending.onAbort !== undefined) pending.signal.removeEventListener("abort", pending.onAbort);
    if (message.error !== undefined) pending.reject(new Error(`CDP command failed: ${errorText(message.error)}`));
    else pending.resolve(message.result ?? {});
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    try { this.socket.close(); } catch { /* already closed */ }
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      if (pending.signal !== undefined && pending.onAbort !== undefined) pending.signal.removeEventListener("abort", pending.onAbort);
      this.pending.delete(id);
      pending.reject(error);
    }
  }
}

export interface DevToolsEndpoint {
  readonly port: number;
  readonly browserWebSocketUrl: string;
  readonly browserPath: string;
}

/** Read the per-profile DevToolsActivePort, never a system-wide port file. */
export async function readDevToolsActivePort(profileRoot: string): Promise<DevToolsEndpoint | undefined> {
  const path = `${profileRoot.replace(/[\\/]$/u, "")}/DevToolsActivePort`;
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch { return undefined; }
  const lines = text.trim().split(/\r?\n/u);
  const port = Number(lines[0]);
  const browserPath = lines[1] ?? "";
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !/^\/devtools\/browser\/[A-Za-z0-9._-]+$/u.test(browserPath)) return undefined;
  return { port, browserPath, browserWebSocketUrl: `ws://127.0.0.1:${port}${browserPath}` };
}

export async function waitForDevToolsActivePort(profileRoot: string, signal?: AbortSignal, timeoutMs = 15_000): Promise<DevToolsEndpoint> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const endpoint = await readDevToolsActivePort(profileRoot);
    if (endpoint !== undefined) {
      try {
        const response = await fetch(`http://127.0.0.1:${endpoint.port}/json/version`, { signal: AbortSignal.timeout(500) });
        if (response.ok) {
          const value = await response.json() as { readonly webSocketDebuggerUrl?: unknown };
          if (value.webSocketDebuggerUrl === endpoint.browserWebSocketUrl) return endpoint;
        }
      } catch { /* startup race; retry */ }
    }
    await delay(50, undefined, { signal }).catch((error: unknown) => {
      if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      throw error;
    });
  }
  throw new Error("browser DevTools endpoint did not become ready");
}

export async function listDevToolsPages(port: number, signal?: AbortSignal): Promise<readonly Record<string, unknown>[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal });
  if (!response.ok) throw new Error(`browser target listing failed with HTTP ${response.status}`);
  const value = await response.json() as unknown;
  return Array.isArray(value) ? value.filter(record) : [];
}

export function assertLoopbackWebSocket(url: string): void {
  assertLoopback(url, "browser websocket");
}

