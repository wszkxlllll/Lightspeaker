import assert from "node:assert/strict";
import { test } from "node:test";
import { QwenRealtimeProvider, type QwenRealtimeConnection } from "../qwen.js";

class FakeConnection implements QwenRealtimeConnection {
  public readonly sent: Record<string, unknown>[] = [];
  public readonly ready = Promise.resolve();
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly errorListeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();
  public send(event: Record<string, unknown>) {
    this.sent.push(event);
    if (event.type === "session.update") queueMicrotask(() => this.emit({ type: "session.updated" }));
    if (event.type === "session.finish") queueMicrotask(() => { this.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item-1", content_index: 0, transcript: "请查一下东馆" }); this.emit({ type: "session.finished" }); });
  }
  public onMessage(listener: (message: unknown) => void) { this.messageListeners.add(listener); return () => this.messageListeners.delete(listener); }
  public onError(listener: () => void) { this.errorListeners.add(listener); return () => this.errorListeners.delete(listener); }
  public onClose(listener: () => void) { this.closeListeners.add(listener); return () => this.closeListeners.delete(listener); }
  public close() { for (const listener of this.closeListeners) listener(); }
  public emit(message: unknown) { for (const listener of this.messageListeners) listener(JSON.stringify(message)); }
}

async function collect<T>(events: AsyncIterable<T>): Promise<T[]> { const values: T[] = []; for await (const event of events) values.push(event); return values; }

test("Qwen realtime transport uses the verified PCM16 wire contract", async () => {
  const connection = new FakeConnection();
  const provider = new QwenRealtimeProvider({ endpoint: "wss://voice.example/realtime", apiKey: "unit-test-key", workspaceId: "ws-demo", createConnection: () => connection });
  const session = await provider.start();
  const eventPromise = collect(session.events);
  await session.appendAudioChunk({ sequence: 0, data: new Uint8Array(3_200) });
  connection.emit({ type: "conversation.item.input_audio_transcription.text", item_id: "item-1", content_index: 0, text: "请查", stash: "一下" });
  await session.finish();
  const events = await eventPromise;
  assert.deepEqual(connection.sent[0], {
    event_id: connection.sent[0]?.event_id,
    type: "session.update",
    session: { modalities: ["text"], input_audio_format: "pcm", sample_rate: 16_000, input_audio_transcription: { language: "zh" }, turn_detection: null },
  });
  assert.equal(connection.sent.some((event) => event.type === "input_audio_buffer.append" && typeof event.audio === "string"), true);
  assert.deepEqual(connection.sent.slice(-2).map((event) => event.type), ["input_audio_buffer.commit", "session.finish"]);
  assert.equal(events.some((event) => event.type === "transcript_updated" && event.segment.state === "final" && event.segment.text === "请查一下东馆"), true);
  assert.equal(events.some((event) => event.type === "state_changed" && event.state === "finished"), true);
});
