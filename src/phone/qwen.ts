import { createHash, randomBytes, randomUUID } from "node:crypto";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
  VOICE_MAX_CHUNK_BYTES,
  VOICE_MAX_CHUNKS,
  VOICE_RECOMMENDED_CHUNK_BYTES,
  VOICE_SAMPLE_RATE,
  type Pcm16AudioChunk,
  type VoiceCapabilities,
  type VoiceInputState,
  type VoiceProvider,
  type VoiceProviderEvent,
  type VoiceProviderSession,
  type VoiceTranscriptSegment,
} from "./audio.js";

const PROVIDER_ID = "qwen3-asr-flash-realtime";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_FINISH_TIMEOUT_MS = 20_000;
const SAFE_WORKSPACE = /^[A-Za-z0-9-]{1,63}$/u;

export interface QwenVoiceEnvironment {
  readonly DASHSCOPE_API_KEY?: string;
  readonly DASHSCOPE_WORKSPACE_ID?: string;
  readonly DASHSCOPE_REALTIME_ASR_ENDPOINT?: string;
}

export interface QwenRealtimeConnection {
  readonly ready: Promise<void>;
  send(event: Readonly<Record<string, unknown>>): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onError(listener: () => void): () => void;
  onClose(listener: () => void): () => void;
  close(): void;
}

export type QwenSocketFactory = (url: string, headers: Readonly<Record<string, string>>) => QwenRealtimeConnection;

export interface QwenRealtimeOptions {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly workspaceId?: string;
  readonly language?: string;
  readonly handshakeTimeoutMs?: number;
  readonly finishTimeoutMs?: number;
  readonly createConnection?: QwenSocketFactory;
}

export class QwenRealtimeProvider implements VoiceProvider {
  public readonly providerId = PROVIDER_ID;
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly workspaceId?: string;
  private readonly language: string;
  private readonly handshakeTimeoutMs: number;
  private readonly finishTimeoutMs: number;
  private readonly createConnection: QwenSocketFactory;

  public constructor(options: QwenRealtimeOptions) {
    this.endpoint = validateEndpoint(options.endpoint);
    this.apiKey = requireValue(options.apiKey, "Qwen realtime ASR requires an API key.");
    if (options.workspaceId !== undefined && options.workspaceId.trim() !== "" && !SAFE_WORKSPACE.test(options.workspaceId.trim())) throw new Error("Qwen workspace ID is invalid.");
    this.workspaceId = options.workspaceId?.trim() || undefined;
    this.language = options.language?.trim() || "zh";
    this.handshakeTimeoutMs = timeout(options.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.finishTimeoutMs = timeout(options.finishTimeoutMs, DEFAULT_FINISH_TIMEOUT_MS);
    this.createConnection = options.createConnection ?? createWebSocketConnection;
  }

  public capabilities(): VoiceCapabilities {
    return { available: true, provider: this.providerId, sampleRate: VOICE_SAMPLE_RATE, channels: 1, chunkBytes: VOICE_RECOMMENDED_CHUNK_BYTES, maxDurationMs: 60_000 };
  }

  public async start(options: { readonly signal?: AbortSignal } = {}): Promise<VoiceProviderSession> {
    if (options.signal?.aborted) throw new Error("voice_start_aborted");
    const endpoint = new URL(this.endpoint);
    endpoint.searchParams.set("model", PROVIDER_ID);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "OpenAI-Beta": "realtime=v1",
    };
    if (this.workspaceId) headers["X-DashScope-WorkSpace"] = this.workspaceId;
    let connection: QwenRealtimeConnection | undefined;
    try {
      connection = this.createConnection(endpoint.toString(), headers);
      await withTimeout(connection.ready, this.handshakeTimeoutMs, options.signal);
      const session = new QwenRealtimeSession(connection, this.language, this.finishTimeoutMs);
      await session.initialize(this.handshakeTimeoutMs, options.signal);
      return session;
    } catch (error) {
      try { connection?.close(); } catch { /* preserve safe provider error */ }
      throw safeProviderError(error);
    }
  }
}

export function resolveQwenRealtimeEndpoint(endpoint?: string, workspaceId?: string): string | undefined {
  const explicit = endpoint?.trim();
  if (explicit) return explicit;
  const workspace = workspaceId?.trim();
  return workspace && SAFE_WORKSPACE.test(workspace) ? `wss://${workspace}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime` : undefined;
}

export function createQwenRealtimeVoiceProvider(environment: QwenVoiceEnvironment = process.env as QwenVoiceEnvironment, options: Omit< QwenRealtimeOptions, "endpoint" | "apiKey" | "workspaceId"> = {}): VoiceProvider | undefined {
  const apiKey = environment.DASHSCOPE_API_KEY?.trim();
  const workspace = environment.DASHSCOPE_WORKSPACE_ID?.trim();
  const endpoint = resolveQwenRealtimeEndpoint(environment.DASHSCOPE_REALTIME_ASR_ENDPOINT, workspace);
  if (!apiKey || !endpoint) return undefined;
  return new QwenRealtimeProvider({ ...options, apiKey, endpoint, ...(workspace ? { workspaceId: workspace } : {}) });
}

class QwenRealtimeSession implements VoiceProviderSession {
  public readonly sessionId = randomUUID();
  public readonly events: AsyncIterable<VoiceProviderEvent>;
  private readonly channel = new AsyncEventChannel<VoiceProviderEvent>();
  private readonly cleanups: Array<() => void> = [];
  private readonly segmentIndexes = new Map<string, number>();
  private readonly segmentRevisions = new Map<string, number>();
  private readonly chunkDigests = new Map<number, string>();
  private readonly finishTimeoutMs: number;
  private state: VoiceInputState = "starting";
  private nextChunkSequence = 0;
  private nextSegmentIndex = 0;
  private initializedResolve?: () => void;
  private initializedReject?: (error: Error) => void;
  private terminalResolve?: () => void;
  private terminalReject?: (error: Error) => void;
  private terminalPromise?: Promise<void>;
  private closed = false;

  public constructor(private readonly connection: QwenRealtimeConnection, private readonly language: string, finishTimeoutMs: number) {
    this.finishTimeoutMs = finishTimeoutMs;
    this.events = this.channel;
    this.emitState("starting");
    this.cleanups.push(connection.onMessage((message) => this.handleMessage(message)));
    this.cleanups.push(connection.onError(() => this.fail("provider_unavailable")));
    this.cleanups.push(connection.onClose(() => { if (!this.closed && !isTerminal(this.state)) this.fail("provider_unavailable"); }));
  }

  public async initialize(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const initialized = new Promise<void>((resolve, reject) => { this.initializedResolve = resolve; this.initializedReject = reject; });
    this.connection.send({ event_id: randomUUID(), type: "session.update", session: { modalities: ["text"], input_audio_format: "pcm", sample_rate: VOICE_SAMPLE_RATE, input_audio_transcription: { language: this.language }, turn_detection: null } });
    await withTimeout(initialized, timeoutMs, signal);
    if (this.state !== "starting") throw new Error("provider_protocol_error");
    this.transition("recording");
  }

  public async appendAudioChunk(chunk: Pcm16AudioChunk): Promise<void> {
    if (this.state !== "recording") throw new Error("provider_protocol_error");
    if (!Number.isSafeInteger(chunk.sequence) || chunk.sequence < 0 || chunk.sequence >= VOICE_MAX_CHUNKS || chunk.data.byteLength === 0 || chunk.data.byteLength > VOICE_MAX_CHUNK_BYTES || chunk.data.byteLength % 2 !== 0) throw new Error("provider_protocol_error");
    const digest = bytesDigest(chunk.data);
    const prior = this.chunkDigests.get(chunk.sequence);
    if (prior !== undefined) {
      if (prior !== digest) throw new Error("provider_protocol_error");
      return;
    }
    if (chunk.sequence !== this.nextChunkSequence) throw new Error("provider_protocol_error");
    this.connection.send({ event_id: randomUUID(), type: "input_audio_buffer.append", audio: bytesToBase64(chunk.data) });
    this.chunkDigests.set(chunk.sequence, digest);
    this.nextChunkSequence += 1;
  }

  public finish(): Promise<void> {
    if (this.state === "finished") return Promise.resolve();
    if (this.state !== "recording") return Promise.reject(new Error("provider_protocol_error"));
    this.transition("finalizing");
    this.terminalPromise = new Promise<void>((resolve, reject) => { this.terminalResolve = resolve; this.terminalReject = reject; });
    this.connection.send({ event_id: randomUUID(), type: "input_audio_buffer.commit" });
    this.connection.send({ event_id: randomUUID(), type: "session.finish" });
    return withTimeout(this.terminalPromise, this.finishTimeoutMs).catch((error) => {
      if (!isTerminal(this.state)) this.fail("provider_timeout");
      throw safeProviderError(error, "provider_timeout");
    });
  }

  public async cancel(): Promise<void> {
    if (isTerminal(this.state)) return;
    this.transition("cancelled");
    this.closed = true;
    this.terminalResolve?.();
    this.dispose();
    try { this.connection.close(); } catch { /* best effort */ }
  }

  private handleMessage(raw: unknown): void {
    const message = parseObject(raw);
    if (!message) return this.fail("provider_protocol_error");
    const type = typeof message.type === "string" ? message.type : "";
    if (type === "session.updated") { this.initializedResolve?.(); this.initializedResolve = undefined; return; }
    if (type === "error") return this.fail("provider_unavailable");
    if (type === "session.finished") {
      this.transition("finished");
      this.terminalResolve?.();
      this.terminalResolve = undefined;
      return;
    }
    if (type === "conversation.item.input_audio_transcription.text") {
      const segment = this.segmentFromPartial(message);
      if (segment) this.channel.push({ type: "transcript_updated", segment });
      return;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const segment = this.segmentFromFinal(message);
      if (segment) this.channel.push({ type: "transcript_updated", segment });
    }
  }

  private segmentFromPartial(message: Record<string, unknown>): VoiceTranscriptSegment | undefined {
    const itemId = typeof message.item_id === "string" && message.item_id.length > 0 ? message.item_id : "item-default";
    const contentIndex = Number.isSafeInteger(message.content_index) ? Number(message.content_index) : 0;
    if (contentIndex < 0 || contentIndex > 255) return undefined;
    const id = `${itemId}:${contentIndex}`;
    const index = this.segmentIndexes.get(id) ?? this.nextSegmentIndex++;
    this.segmentIndexes.set(id, index);
    const revision = (this.segmentRevisions.get(id) ?? -1) + 1;
    this.segmentRevisions.set(id, revision);
    const text = `${typeof message.text === "string" ? message.text : ""}${typeof message.stash === "string" ? message.stash : ""}`;
    return { segmentId: id, index, revision, text, state: "partial" };
  }

  private segmentFromFinal(message: Record<string, unknown>): VoiceTranscriptSegment | undefined {
    const itemId = typeof message.item_id === "string" && message.item_id.length > 0 ? message.item_id : "item-default";
    const contentIndex = Number.isSafeInteger(message.content_index) ? Number(message.content_index) : 0;
    const transcript = typeof message.transcript === "string" ? message.transcript : undefined;
    if (contentIndex < 0 || contentIndex > 255 || transcript === undefined) return undefined;
    const id = `${itemId}:${contentIndex}`;
    const index = this.segmentIndexes.get(id) ?? this.nextSegmentIndex++;
    this.segmentIndexes.set(id, index);
    const revision = (this.segmentRevisions.get(id) ?? -1) + 1;
    this.segmentRevisions.set(id, revision);
    return { segmentId: id, index, revision, text: transcript, state: "final" };
  }

  private emitState(state: VoiceInputState, errorCode?: string): void { this.channel.push({ type: "state_changed", state, ...(errorCode ? { errorCode } : {}) }); }
  private transition(state: VoiceInputState): void {
    this.state = state;
    this.emitState(state);
    if (isTerminal(state)) {
      this.closed = true;
      this.dispose();
      this.channel.close();
      try { this.connection.close(); } catch { /* best effort */ }
    }
  }
  private fail(errorCode: string): void { if (isTerminal(this.state)) return; this.state = "failed"; this.emitState("failed", errorCode); this.initializedReject?.(new Error(errorCode)); this.terminalReject?.(new Error(errorCode)); this.closed = true; this.dispose(); this.channel.close(); try { this.connection.close(); } catch { /* best effort */ } }
  private dispose(): void { while (this.cleanups.length) this.cleanups.pop()!(); this.chunkDigests.clear(); }
}

class AsyncEventChannel<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;
  public push(value: T): void { if (this.ended) return; const waiter = this.waiters.shift(); if (waiter) waiter({ done: false, value }); else this.values.push(value); }
  public close(): void { if (this.ended) return; this.ended = true; while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined as never }); }
  public [Symbol.asyncIterator](): AsyncIterator<T> { return { next: () => this.values.length ? Promise.resolve({ done: false, value: this.values.shift()! }) : this.ended ? Promise.resolve({ done: true, value: undefined as never }) : new Promise((resolve) => this.waiters.push(resolve)) }; }
}

function createWebSocketConnection(rawUrl: string, headers: Readonly<Record<string, string>>): QwenRealtimeConnection {
  const url = new URL(rawUrl);
  if (url.protocol !== "wss:") throw new Error("Qwen realtime endpoint must use wss");
  return new RawTlsWebSocket(url, headers);
}

class RawTlsWebSocket implements QwenRealtimeConnection {
  public readonly ready: Promise<void>;
  private readonly messages = new Set<(message: unknown) => void>();
  private readonly errors = new Set<() => void>();
  private readonly closes = new Set<() => void>();
  private readonly key = randomBytes(16).toString("base64");
  private socket?: TLSSocket;
  private buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private closed = false;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;

  public constructor(private readonly url: URL, private readonly headers: Readonly<Record<string, string>>) {
    this.ready = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.open();
  }
  public send(event: Readonly<Record<string, unknown>>): void { if (!this.handshakeDone || !this.socket) throw new Error("websocket_not_ready"); this.socket.write(frame(Buffer.from(JSON.stringify(event), "utf8"), 1)); }
  public onMessage(listener: (message: unknown) => void): () => void { this.messages.add(listener); return () => this.messages.delete(listener); }
  public onError(listener: () => void): () => void { this.errors.add(listener); return () => this.errors.delete(listener); }
  public onClose(listener: () => void): () => void { this.closes.add(listener); return () => this.closes.delete(listener); }
  public close(): void { if (this.closed) return; this.closed = true; try { if (this.handshakeDone && this.socket) this.socket.write(frame(Buffer.alloc(0), 8)); } catch { /* best effort */ } this.socket?.end(); this.socket?.destroy(); for (const listener of [...this.closes]) listener(); }

  private open(): void {
    const port = Number(this.url.port || 443);
    const socket = tlsConnect({ host: this.url.hostname, port, servername: this.url.hostname });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(15_000, () => this.fail(new Error("websocket_timeout")));
    socket.once("secureConnect", () => {
      const path = `${this.url.pathname || "/"}${this.url.search}`;
      const request = [`GET ${path} HTTP/1.1`, `Host: ${this.url.host}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${this.key}`, "Sec-WebSocket-Version: 13", ...Object.entries(this.headers).map(([key, value]) => `${key}: ${value}`), "", ""].join("\r\n");
      socket.write(request, "ascii");
    });
    socket.on("data", (chunk) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.handshakeDone ? this.readFrames() : this.readHandshake(); });
    socket.once("error", (error) => this.fail(error));
    socket.once("close", () => { if (!this.closed) { this.closed = true; for (const listener of [...this.closes]) listener(); } });
  }

  private readHandshake(): void {
    const end = this.buffer.indexOf(Buffer.from("\r\n\r\n"));
    if (end < 0) return;
    const headerText = this.buffer.subarray(0, end + 4).toString("ascii");
    this.buffer = this.buffer.subarray(end + 4);
    const lines = headerText.split("\r\n");
    if (!/^HTTP\/1\.1 101\b/u.test(lines[0] ?? "")) return this.fail(new Error("websocket_handshake_rejected"));
    const accept = lines.find((line) => /^sec-websocket-accept:/iu.test(line))?.split(":", 2)[1]?.trim();
    const expected = createHash("sha1").update(`${this.key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    if (accept !== expected) return this.fail(new Error("websocket_handshake_invalid"));
    this.handshakeDone = true;
    this.socket?.setTimeout(0);
    this.resolveReady();
    this.readFrames();
  }

  private readFrames(): void {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0]!;
      const second = this.buffer[1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (this.buffer.length < 10) return; const high = this.buffer.readUInt32BE(2); const low = this.buffer.readUInt32BE(6); if (high > 0 || low > 8_000_000) return this.fail(new Error("websocket_frame_too_large")); length = low; offset = 10; }
      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + length) return;
      const mask = masked ? this.buffer.subarray(offset, offset + 4) : undefined;
      offset += maskBytes;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]!;
      if (opcode === 8) { this.close(); return; }
      if (opcode === 9) { this.socket?.write(frame(payload, 10)); continue; }
      if (opcode === 0) this.fragments.push(payload);
      else if ((first & 0x80) === 0) { this.fragmentOpcode = opcode; this.fragments = [payload]; continue; }
      else this.fragments = [payload];
      if ((first & 0x80) === 0) continue;
      const message = Buffer.concat(this.fragments);
      this.fragments = [];
      if (opcode === 1 || this.fragmentOpcode === 1) for (const listener of [...this.messages]) listener(message.toString("utf8"));
    }
  }

  private fail(_error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectReady(new Error("provider_unavailable"));
    for (const listener of [...this.errors]) listener();
    try { this.socket?.destroy(); } catch { /* best effort */ }
  }
}

function frame(payload: Buffer, opcode: number): Buffer {
  const first = 0x80 | opcode;
  const length = payload.length;
  let header: Buffer;
  if (length < 126) header = Buffer.from([first, 0x80 | length]);
  else if (length <= 65_535) { header = Buffer.alloc(4); header[0] = first; header[1] = 0x80 | 126; header.writeUInt16BE(length, 2); }
  else { header = Buffer.alloc(10); header[0] = first; header[1] = 0x80 | 127; header.writeUInt32BE(0, 2); header.writeUInt32BE(length, 6); }
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]!;
  return Buffer.concat([header, mask, masked]);
}

function validateEndpoint(endpoint: string): string { const url = new URL(endpoint); if (url.protocol !== "wss:") throw new Error("Qwen realtime endpoint must use wss"); return url.toString(); }
function requireValue(value: string, message: string): string { if (!value.trim()) throw new Error(message); return value; }
function timeout(value: number | undefined, fallback: number): number { return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback; }
function isTerminal(state: VoiceInputState): boolean { return state === "finished" || state === "cancelled" || state === "failed"; }
function parseObject(raw: unknown): Record<string, unknown> | undefined { if (typeof raw === "string") { try { const value: unknown = JSON.parse(raw); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; } } return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined; }
function bytesToBase64(data: Uint8Array): string { let binary = ""; for (const value of data) binary += String.fromCharCode(value); return Buffer.from(binary, "binary").toString("base64"); }
function bytesDigest(data: Uint8Array): string { return createHash("sha256").update(data).digest("hex"); }
function safeProviderError(error: unknown, fallback = "provider_unavailable"): Error {
  const message = error instanceof Error ? error.message : "";
  return new Error(message === "provider_timeout" || message === "provider_unavailable" || message === "provider_protocol_error" ? message : fallback);
}
async function withTimeout<T>(promise: Promise<T>, milliseconds: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new Error("provider_unavailable");
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("provider_timeout")), milliseconds);
    const abort = () => { clearTimeout(timer); reject(new Error("provider_unavailable")); };
    signal?.addEventListener("abort", abort, { once: true });
    promise.then((value) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(value); }, (error) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); });
  });
}
