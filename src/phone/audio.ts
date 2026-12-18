import { randomUUID } from "node:crypto";

export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_CHANNELS = 1;
export const VOICE_RECOMMENDED_CHUNK_BYTES = 3_200;
export const VOICE_MAX_CHUNK_BYTES = 32_000;
export const VOICE_MAX_CHUNKS = 600;
export const VOICE_MAX_AUDIO_BYTES = VOICE_MAX_CHUNK_BYTES * VOICE_MAX_CHUNKS;
export const VOICE_MAX_TRANSCRIPT_CHARS = 20_000;

export type VoiceInputState = "starting" | "recording" | "finalizing" | "finished" | "cancelled" | "failed";

export interface VoiceCapabilities {
  readonly available: boolean;
  readonly provider?: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly chunkBytes: number;
  readonly maxDurationMs: number;
  readonly reason?: "missing_configuration" | "provider_unavailable" | "secure_context_required";
}

export interface Pcm16AudioChunk {
  readonly sequence: number;
  readonly data: Uint8Array;
}

export interface VoiceTranscriptSegment {
  readonly segmentId: string;
  readonly index: number;
  readonly revision: number;
  readonly text: string;
  readonly state: "partial" | "final";
}

export type VoiceProviderEvent =
  | { readonly type: "transcript_updated"; readonly segment: VoiceTranscriptSegment }
  | { readonly type: "state_changed"; readonly state: VoiceInputState; readonly errorCode?: string };

export interface VoiceProviderSession {
  readonly sessionId: string;
  readonly events: AsyncIterable<VoiceProviderEvent>;
  appendAudioChunk(chunk: Pcm16AudioChunk): Promise<void>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
}

export interface VoiceProvider {
  readonly providerId: string;
  capabilities(): VoiceCapabilities;
  start(options?: { readonly signal?: AbortSignal }): Promise<VoiceProviderSession>;
}

export interface VoiceProviderEnvironment {
  readonly DASHSCOPE_API_KEY?: string;
  readonly DASHSCOPE_WORKSPACE_ID?: string;
  readonly DASHSCOPE_REALTIME_ASR_ENDPOINT?: string;
}

export type ConfiguredVoiceProviderFactory = (configuration: {
  readonly apiKey: string;
  readonly workspaceId?: string;
  readonly endpoint?: string;
}) => VoiceProvider | undefined;

export class VoiceAdapterError extends Error {
  public readonly status: number;
  public readonly code: "VOICE_UNAVAILABLE" | "VOICE_SESSION_NOT_FOUND" | "VOICE_SESSION_EXPIRED" | "VOICE_SESSION_TERMINAL" | "VOICE_PROTOCOL_ERROR" | "INVALID_VOICE_CURSOR" | "VOICE_FINISH_TIMEOUT";
  public constructor(
    status: number,
    code: "VOICE_UNAVAILABLE" | "VOICE_SESSION_NOT_FOUND" | "VOICE_SESSION_EXPIRED" | "VOICE_SESSION_TERMINAL" | "VOICE_PROTOCOL_ERROR" | "INVALID_VOICE_CURSOR" | "VOICE_FINISH_TIMEOUT",
    message: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = "VoiceAdapterError";
  }
}

export interface VoiceSessionEventEnvelope {
  readonly sequence: number;
  readonly event: VoiceProviderEvent;
}

export interface VoiceSessionSnapshot {
  readonly sessionId: string;
  readonly state: VoiceInputState;
  readonly events: readonly VoiceSessionEventEnvelope[];
  readonly eventCursor: number;
  readonly acceptedAudioBytes: number;
  readonly transcript: string;
}

interface VoiceSessionRecord {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly requestId: string;
  readonly providerSession: VoiceProviderSession;
  state: VoiceInputState;
  acceptedAudioBytes: number;
  nextChunkSequence: number;
  eventCursor: number;
  readonly events: VoiceSessionEventEnvelope[];
  readonly chunkDigests: Map<number, string>;
  readonly transcriptBySegment: Map<string, string>;
  lastActivityAt: number;
  firstAudioAt?: number;
  terminalAt?: number;
  operationTail: Promise<unknown>;
}

export interface VoiceSessionManagerOptions {
  readonly now?: () => number;
  readonly maxDurationMs?: number;
  readonly idleTtlMs?: number;
  readonly maxSessionsPerDevice?: number;
  readonly maxRetainedSessions?: number;
}

/**
 * Host-side voice session adapter. It owns chunk ordering and provider events,
 * but never stores raw audio. Each accepted chunk is zeroed immediately after
 * forwarding; only bounded transcripts and public state events remain.
 */
export class VoiceSessionManager {
  private readonly provider: VoiceProvider;
  private readonly now: () => number;
  private readonly maxDurationMs: number;
  private readonly idleTtlMs: number;
  private readonly maxSessionsPerDevice: number;
  private readonly maxRetainedSessions: number;
  private readonly sessions = new Map<string, VoiceSessionRecord>();
  private readonly startByRequest = new Map<string, string>();
  private closed = false;

  public constructor(provider: VoiceProvider, options: VoiceSessionManagerOptions = {}) {
    this.provider = provider;
    this.now = options.now ?? Date.now;
    this.maxDurationMs = positive(options.maxDurationMs, 60_000);
    this.idleTtlMs = positive(options.idleTtlMs, 15_000);
    this.maxSessionsPerDevice = positive(options.maxSessionsPerDevice, 2);
    this.maxRetainedSessions = positive(options.maxRetainedSessions, 64);
  }

  public capabilities(): VoiceCapabilities { return this.provider.capabilities(); }

  public async start(deviceId: string, requestId: string): Promise<VoiceSessionSnapshot> {
    this.assertOpen();
    this.sweepExpiredSessions();
    const key = `${deviceId}:${requestId}`;
    const prior = this.startByRequest.get(key);
    if (prior !== undefined) {
      const record = this.sessions.get(prior);
      if (record !== undefined) return this.snapshotRecord(record, 0);
    }
    if (!isIdentifier(deviceId) || !isIdentifier(requestId)) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "Voice identifiers are invalid.");
    const active = [...this.sessions.values()].filter((session) => session.deviceId === deviceId && !isTerminal(session.state));
    if (active.length >= this.maxSessionsPerDevice) throw new VoiceAdapterError(429, "VOICE_UNAVAILABLE", "已有语音会话正在进行，请先结束它。");
    if (!this.provider.capabilities().available) throw new VoiceAdapterError(503, "VOICE_UNAVAILABLE", "电脑端没有配置可用的语音识别；请改用文字输入。");
    let providerSession: VoiceProviderSession;
    try {
      providerSession = await this.provider.start();
    } catch {
      throw new VoiceAdapterError(503, "VOICE_UNAVAILABLE", "语音识别服务暂时不可用；请改用文字输入。");
    }
    const at = this.now();
    const record: VoiceSessionRecord = {
      sessionId: providerSession.sessionId || randomUUID(),
      deviceId,
      requestId,
      providerSession,
      state: "starting",
      acceptedAudioBytes: 0,
      nextChunkSequence: 0,
      eventCursor: 0,
      events: [],
      chunkDigests: new Map(),
      transcriptBySegment: new Map(),
      lastActivityAt: at,
      operationTail: Promise.resolve(),
    };
    this.sessions.set(record.sessionId, record);
    this.startByRequest.set(key, record.sessionId);
    this.emit(record, { type: "state_changed", state: "starting" });
    this.consumeProvider(record);
    record.state = "recording";
    this.emit(record, { type: "state_changed", state: "recording" });
    return this.snapshotRecord(record, 0);
  }

  public append(deviceId: string, sessionId: string, chunk: Pcm16AudioChunk, afterEventSequence: number): Promise<VoiceSessionSnapshot> {
    const record = this.requireOwned(deviceId, sessionId);
    return this.serialize(record, async () => {
      this.validateCursor(record, afterEventSequence);
      this.assertRecording(record);
      validateChunk(chunk);
      const digest = chunkDigest(chunk.data);
      const prior = record.chunkDigests.get(chunk.sequence);
      if (prior !== undefined) {
        if (prior !== digest) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "重复的音频分包内容不一致。");
        return this.snapshotRecord(record, afterEventSequence);
      }
      if (chunk.sequence !== record.nextChunkSequence) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "音频分包顺序无效。");
      if (record.acceptedAudioBytes + chunk.data.byteLength > VOICE_MAX_AUDIO_BYTES) throw new VoiceAdapterError(413, "VOICE_PROTOCOL_ERROR", "录音超过本次会话上限。");
      try {
        await record.providerSession.appendAudioChunk({ sequence: chunk.sequence, data: chunk.data });
        record.chunkDigests.set(chunk.sequence, digest);
        record.nextChunkSequence += 1;
        record.acceptedAudioBytes += chunk.data.byteLength;
        record.firstAudioAt ??= this.now();
        record.lastActivityAt = this.now();
      } catch {
        this.fail(record, "provider_unavailable");
        throw new VoiceAdapterError(503, "VOICE_UNAVAILABLE", "语音识别服务中断；请改用文字输入。");
      } finally {
        chunk.data.fill(0);
      }
      return this.snapshotRecord(record, afterEventSequence);
    });
  }

  public finish(deviceId: string, sessionId: string, afterEventSequence: number): Promise<VoiceSessionSnapshot> {
    const record = this.requireOwned(deviceId, sessionId);
    return this.serialize(record, async () => {
      this.validateCursor(record, afterEventSequence);
      if (isTerminal(record.state)) return this.snapshotRecord(record, afterEventSequence);
      if (record.state !== "recording") throw new VoiceAdapterError(409, "VOICE_SESSION_TERMINAL", "语音会话正在结束。");
      record.state = "finalizing";
      record.lastActivityAt = this.now();
      this.emit(record, { type: "state_changed", state: "finalizing" });
      try {
        await withTimeout(record.providerSession.finish(), 20_000);
      } catch {
        this.fail(record, "provider_timeout");
        throw new VoiceAdapterError(504, "VOICE_FINISH_TIMEOUT", "最终转写没有及时返回，请改用文字输入。");
      }
      if (!isTerminal(record.state)) {
        record.state = "finished";
        record.terminalAt = this.now();
        this.emit(record, { type: "state_changed", state: "finished" });
      }
      return this.snapshotRecord(record, afterEventSequence);
    });
  }

  public async cancel(deviceId: string, sessionId: string, afterEventSequence: number): Promise<VoiceSessionSnapshot> {
    const record = this.requireOwned(deviceId, sessionId);
    return this.serialize(record, async () => {
      this.validateCursor(record, afterEventSequence);
      if (!isTerminal(record.state)) {
        record.state = "cancelled";
        record.terminalAt = this.now();
        record.chunkDigests.clear();
        record.transcriptBySegment.clear();
        for (let index = record.events.length - 1; index >= 0; index -= 1) if (record.events[index]?.event.type === "transcript_updated") record.events.splice(index, 1);
        this.emit(record, { type: "state_changed", state: "cancelled" });
        await record.providerSession.cancel().catch(() => undefined);
      }
      return this.snapshotRecord(record, afterEventSequence);
    });
  }

  /** Read-only state for reconnects; it never forwards audio or changes state. */
  public snapshot(deviceId: string, sessionId: string, afterEventSequence = 0): VoiceSessionSnapshot {
    const record = this.requireOwned(deviceId, sessionId);
    this.validateCursor(record, afterEventSequence);
    return this.snapshotRecord(record, afterEventSequence);
  }

  public async cancelDevice(deviceId: string): Promise<void> {
    await Promise.all([...this.sessions.values()].filter((session) => session.deviceId === deviceId && !isTerminal(session.state)).map((session) => this.cancel(deviceId, session.sessionId, session.eventCursor)));
  }

  public sweepExpiredSessions(): void {
    const now = this.now();
    for (const record of [...this.sessions.values()]) {
      if (isTerminal(record.state)) {
        if (record.terminalAt !== undefined && record.terminalAt + 60_000 <= now) this.remove(record);
        continue;
      }
      const age = record.firstAudioAt !== undefined && now - record.firstAudioAt >= this.maxDurationMs;
      const idle = now - record.lastActivityAt >= this.idleTtlMs;
      if (age || idle) {
        this.fail(record, age ? "session_expired" : "session_idle_timeout");
        void record.providerSession.cancel().catch(() => undefined);
      }
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await Promise.all([...this.sessions.values()].filter((session) => !isTerminal(session.state)).map((session) => this.cancel(session.deviceId, session.sessionId, session.eventCursor)));
    this.sessions.clear();
    this.startByRequest.clear();
  }

  private async consumeProvider(record: VoiceSessionRecord): Promise<void> {
    try {
      for await (const event of record.providerSession.events) {
        if (this.sessions.get(record.sessionId) !== record || isTerminal(record.state)) break;
        if (event.type === "state_changed") {
          if (event.state === "starting" || event.state === "recording" || (event.state === "finalizing" && record.state === "recording")) continue;
          record.state = event.state;
          record.terminalAt = isTerminal(event.state) ? this.now() : record.terminalAt;
          this.emit(record, { type: "state_changed", state: event.state, ...(event.errorCode ? { errorCode: safeErrorCode(event.errorCode) } : {}) });
          continue;
        }
        const segment = event.segment;
        if (!isValidSegment(segment)) { this.fail(record, "provider_protocol_error"); await record.providerSession.cancel().catch(() => undefined); break; }
        record.transcriptBySegment.set(segment.segmentId, segment.text);
        this.emit(record, { type: "transcript_updated", segment: structuredClone(segment) });
      }
    } catch {
      if (!isTerminal(record.state)) this.fail(record, "provider_unavailable");
    }
  }

  private emit(record: VoiceSessionRecord, event: VoiceProviderEvent): void {
    const envelope = { sequence: ++record.eventCursor, event: structuredClone(event) };
    if (event.type === "transcript_updated") {
      const index = record.events.findIndex((entry) => entry.event.type === "transcript_updated" && entry.event.segment.segmentId === event.segment.segmentId);
      if (index >= 0) { record.events[index] = envelope; return; }
    }
    record.events.push(envelope);
    while (record.events.length > 256) record.events.shift();
  }

  private snapshotRecord(record: VoiceSessionRecord, afterEventSequence: number): VoiceSessionSnapshot {
    this.validateCursor(record, afterEventSequence);
    return {
      sessionId: record.sessionId,
      state: record.state,
      events: record.events.filter((entry) => entry.sequence > afterEventSequence).map((entry) => structuredClone(entry)),
      eventCursor: record.eventCursor,
      acceptedAudioBytes: record.acceptedAudioBytes,
      transcript: [...record.transcriptBySegment.values()].join(""),
    };
  }

  private requireOwned(deviceId: string, sessionId: string): VoiceSessionRecord {
    this.sweepExpiredSessions();
    const record = this.sessions.get(sessionId);
    if (record === undefined || record.deviceId !== deviceId) throw new VoiceAdapterError(404, "VOICE_SESSION_NOT_FOUND", "找不到这次语音会话。");
    return record;
  }

  private assertRecording(record: VoiceSessionRecord): void {
    if (isTerminal(record.state)) throw new VoiceAdapterError(409, "VOICE_SESSION_TERMINAL", "这次语音会话已经结束。");
    if (record.state !== "recording") throw new VoiceAdapterError(409, "VOICE_SESSION_TERMINAL", "这次语音会话正在结束。");
  }

  private validateCursor(record: VoiceSessionRecord, cursor: number): void {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > record.eventCursor || (record.events.length > 0 && cursor < record.events[0]!.sequence - 1)) throw new VoiceAdapterError(400, "INVALID_VOICE_CURSOR", "语音状态需要重新同步。");
  }

  private serialize<T>(record: VoiceSessionRecord, operation: () => Promise<T>): Promise<T> {
    const pending = record.operationTail.then(operation, operation);
    record.operationTail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private fail(record: VoiceSessionRecord, errorCode: string): void {
    if (isTerminal(record.state)) return;
    record.state = "failed";
    record.terminalAt = this.now();
    record.chunkDigests.clear();
    this.emit(record, { type: "state_changed", state: "failed", errorCode: safeErrorCode(errorCode) });
  }

  private remove(record: VoiceSessionRecord): void {
    this.sessions.delete(record.sessionId);
    this.startByRequest.delete(`${record.deviceId}:${record.requestId}`);
    record.chunkDigests.clear();
    record.transcriptBySegment.clear();
    record.events.length = 0;
  }

  private assertOpen(): void {
    if (this.closed) throw new VoiceAdapterError(503, "VOICE_UNAVAILABLE", "语音服务已经关闭。");
  }
}

export class UnavailableVoiceProvider implements VoiceProvider {
  public readonly providerId = "unavailable";
  public capabilities(): VoiceCapabilities {
    return { available: false, sampleRate: VOICE_SAMPLE_RATE, channels: VOICE_CHANNELS, chunkBytes: VOICE_RECOMMENDED_CHUNK_BYTES, maxDurationMs: 60_000, reason: "missing_configuration" };
  }
  public async start(): Promise<VoiceProviderSession> {
    throw new VoiceAdapterError(503, "VOICE_UNAVAILABLE", "语音识别未配置。");
  }
}

/**
 * Configuration boundary for a real provider. The product never prints or
 * stores the key. If the optional provider transport is not installed, the
 * returned adapter remains explicit about the missing capability so the phone
 * can keep its browser voice/text and accessible button paths.
 */
export function createConfiguredVoiceProvider(
  environment: VoiceProviderEnvironment = process.env as VoiceProviderEnvironment,
  factory?: ConfiguredVoiceProviderFactory,
): VoiceProvider {
  const apiKey = environment.DASHSCOPE_API_KEY?.trim();
  if (!apiKey) return new UnavailableVoiceProvider();
  const provider = factory?.({
    apiKey,
    ...(environment.DASHSCOPE_WORKSPACE_ID?.trim() ? { workspaceId: environment.DASHSCOPE_WORKSPACE_ID.trim() } : {}),
    ...(environment.DASHSCOPE_REALTIME_ASR_ENDPOINT?.trim() ? { endpoint: environment.DASHSCOPE_REALTIME_ASR_ENDPOINT.trim() } : {}),
  });
  return provider ?? new UnavailableVoiceProvider();
}

function validateChunk(chunk: Pcm16AudioChunk): void {
  if (!Number.isSafeInteger(chunk.sequence) || chunk.sequence < 0 || chunk.sequence >= VOICE_MAX_CHUNKS || !(chunk.data instanceof Uint8Array) || chunk.data.byteLength === 0 || chunk.data.byteLength > VOICE_MAX_CHUNK_BYTES || chunk.data.byteLength % 2 !== 0) throw new VoiceAdapterError(400, "VOICE_PROTOCOL_ERROR", "音频分包格式无效。");
}

function isValidSegment(segment: VoiceTranscriptSegment): boolean {
  return isIdentifier(segment.segmentId) && Number.isSafeInteger(segment.index) && segment.index >= 0 && Number.isSafeInteger(segment.revision) && segment.revision >= 0 && typeof segment.text === "string" && segment.text.length <= VOICE_MAX_TRANSCRIPT_CHARS && (segment.state === "partial" || segment.state === "final");
}

function isIdentifier(value: string): boolean { return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value); }
function isTerminal(state: VoiceInputState): boolean { return state === "finished" || state === "cancelled" || state === "failed"; }
function positive(value: number | undefined, fallback: number): number { return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback; }
function safeErrorCode(value: string | undefined): string { return value === "provider_timeout" || value === "provider_protocol_error" || value === "session_expired" || value === "session_idle_timeout" ? value : "provider_unavailable"; }
function chunkDigest(data: Uint8Array): string {
  // The digest is only an idempotency key for a bounded in-memory retry. Raw
  // audio never enters the event log or persistent state.
  let hash = 2_166_136_261;
  for (const value of data) hash = Math.imul(hash ^ value, 16_777_619);
  return `${hash >>> 0}:${data.byteLength}`;
}
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
