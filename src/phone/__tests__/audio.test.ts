import assert from "node:assert/strict";
import { test } from "node:test";
import { createConfiguredVoiceProvider, UnavailableVoiceProvider, VoiceAdapterError, VoiceSessionManager, VOICE_RECOMMENDED_CHUNK_BYTES, type VoiceProvider, type VoiceProviderEvent, type VoiceProviderSession } from "../audio.js";

class EventStream implements AsyncIterable<VoiceProviderEvent> {
  private readonly values: VoiceProviderEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<VoiceProviderEvent>) => void> = [];
  private ended = false;
  public push(value: VoiceProviderEvent) {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }
  public close() {
    this.ended = true;
    while (this.waiters.length) this.waiters.shift()!({ done: true, value: undefined });
  }
  public [Symbol.asyncIterator](): AsyncIterator<VoiceProviderEvent> {
    return {
      next: () => {
        if (this.values.length) return Promise.resolve({ done: false, value: this.values.shift()! });
        if (this.ended) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

class FakeSession implements VoiceProviderSession {
  public readonly sessionId = "provider-session-1";
  public readonly stream = new EventStream();
  public readonly events = this.stream;
  public readonly chunks: number[] = [];
  public async appendAudioChunk(chunk: { sequence: number; data: Uint8Array }) { this.chunks.push(chunk.sequence); }
  public async finish() { this.stream.push({ type: "state_changed", state: "finished" }); this.stream.close(); }
  public async cancel() { this.stream.push({ type: "state_changed", state: "cancelled" }); this.stream.close(); }
}

class FakeProvider implements VoiceProvider {
  public readonly providerId = "fake-asr";
  public readonly session = new FakeSession();
  public capabilities() { return { available: true, provider: this.providerId, sampleRate: 16_000, channels: 1, chunkBytes: VOICE_RECOMMENDED_CHUNK_BYTES, maxDurationMs: 60_000 } as const; }
  public async start() { return this.session; }
}

test("voice manager forwards ordered chunks, deduplicates retries, and clears chunk bytes", async () => {
  const provider = new FakeProvider();
  const manager = new VoiceSessionManager(provider);
  const started = await manager.start("device-1", "request-1");
  const bytes = new Uint8Array(VOICE_RECOMMENDED_CHUNK_BYTES);
  bytes[0] = 99;
  const retryBytes = bytes.slice();
  const first = await manager.append("device-1", started.sessionId, { sequence: 0, data: bytes }, started.eventCursor);
  assert.equal(bytes.every((value) => value === 0), true);
  const duplicateBytes = retryBytes;
  const duplicate = await manager.append("device-1", started.sessionId, { sequence: 0, data: duplicateBytes }, first.eventCursor);
  assert.deepEqual(provider.session.chunks, [0]);
  assert.equal(duplicate.acceptedAudioBytes, VOICE_RECOMMENDED_CHUNK_BYTES);
  await assert.rejects(() => manager.append("device-1", started.sessionId, { sequence: 2, data: new Uint8Array(2) }, duplicate.eventCursor), (error: unknown) => error instanceof VoiceAdapterError && error.code === "VOICE_PROTOCOL_ERROR");
  provider.session.stream.push({ type: "transcript_updated", segment: { segmentId: "seg-1", index: 0, revision: 0, text: "查通知", state: "partial" } });
  await Promise.resolve();
  const finished = await manager.finish("device-1", started.sessionId, duplicate.eventCursor);
  assert.equal(finished.state, "finished");
  assert.equal(finished.transcript, "查通知");
  await manager.close();
});

test("missing provider is an explicit text fallback, never a silent fake transcript", async () => {
  const manager = new VoiceSessionManager(new UnavailableVoiceProvider());
  assert.equal(manager.capabilities().available, false);
  await assert.rejects(() => manager.start("device-1", "request-1"), (error: unknown) => error instanceof VoiceAdapterError && error.code === "VOICE_UNAVAILABLE");
  await manager.close();
});

test("configured provider factory receives credentials without exposing them in capabilities", () => {
  let received: { apiKey?: string; workspaceId?: string; endpoint?: string } | undefined;
  const provider = createConfiguredVoiceProvider({ DASHSCOPE_API_KEY: "unit-test-key", DASHSCOPE_WORKSPACE_ID: "ws-demo", DASHSCOPE_REALTIME_ASR_ENDPOINT: "wss://voice.example/realtime" }, (configuration) => {
    received = configuration;
    return new UnavailableVoiceProvider();
  });
  assert.equal(received?.workspaceId, "ws-demo");
  assert.equal(received?.endpoint, "wss://voice.example/realtime");
  assert.equal(provider.capabilities().available, false);
  assert.equal(JSON.stringify(provider.capabilities()).includes("unit-test-key"), false);
});
