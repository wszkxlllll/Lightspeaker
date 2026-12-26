import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import test from "node:test";
import { E2bDesktopDriverImpl } from "../facade.js";
import { E2bWriterDocumentError, inspectE2bDocx, type E2bComputerAction, type E2bComputerActionReceipt, type E2bComputerLike, type E2bComputerObservationCapture, type E2bComputerSession } from "../index.js";

test("DOCX inspection extracts non-empty Chinese title and body from a real ZIP", () => {
  const bytes = makeDocx(["标题 & 计划", "第一段中文", "第二段 English"]);
  const inspection = inspectE2bDocx(bytes);
  assert.equal(inspection.titleText, "标题 & 计划");
  assert.equal(inspection.bodyText, "标题 & 计划\n第一段中文\n第二段 English");
});

test("DOCX inspection rejects empty body and malformed archive", () => {
  assert.throws(() => inspectE2bDocx(makeDocx(["", ""])), (error: unknown) => error instanceof E2bWriterDocumentError && error.code === "E2B_WRITER_BODY_EMPTY");
  assert.throws(() => inspectE2bDocx(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), (error: unknown) => error instanceof E2bWriterDocumentError && error.code.startsWith("E2B_WRITER_"));
});

test("Host-only Writer export reads the actual DOCX and removes the remote temporary output", async () => {
  const fake = new WriterComputer(makeDocx(["下载文档", "正文来自 Writer"]));
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-writer-test", initialApplication: "libreoffice-writer" });
  const signal = new AbortController().signal;
  await driver.prepareWriterDocument({ taskId: "task-1", ownerId: "phone-1" }, signal);
  assert.deepEqual(fake.launches, [{ application: "libreoffice-writer", uri: undefined }]);
  const artifact = await driver.exportWriterDocument({ taskId: "task-1", ownerId: "phone-1", deliveryAuthorized: true, expectedTitle: "下载文档", expectedBody: "正文来自 Writer" }, signal);
  assert.equal(artifact.mediaType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(artifact.titleText, "下载文档");
  assert.equal(artifact.bodyText, "下载文档\n正文来自 Writer");
  assert.equal(artifact.size, artifact.bytes.byteLength);
  assert.equal(artifact.sha256.length, 64);
  assert.equal(fake.exportCount, 1);
  assert.equal(fake.removedPaths.length, 1);
  assert.equal(fake.files.size, 0);
  const repeated = await driver.exportWriterDocument({ taskId: "task-1", ownerId: "phone-1", deliveryAuthorized: true }, signal);
  assert.deepEqual(repeated.bytes, artifact.bytes);
  assert.equal(fake.exportCount, 1);
  await driver.close();
  assert.equal(fake.closeCalls, 1);
});

test("Writer export cannot run without explicit delivery authorization or task preparation", async () => {
  const fake = new WriterComputer(makeDocx(["标题", "正文"]));
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-writer-negative" });
  const signal = new AbortController().signal;
  await assert.rejects(() => driver.exportWriterDocument({ taskId: "task-1", ownerId: "phone-1", deliveryAuthorized: true }, signal), (error: unknown) => error instanceof E2bWriterDocumentError && error.code === "E2B_WRITER_TASK_NOT_PREPARED");
  await driver.prepareWriterDocument({ taskId: "task-1", ownerId: "phone-1" }, signal);
  await assert.rejects(() => driver.exportWriterDocument({ taskId: "task-1", ownerId: "phone-1", deliveryAuthorized: false }, signal), (error: unknown) => error instanceof E2bWriterDocumentError && error.code === "E2B_WRITER_DELIVERY_NOT_AUTHORIZED");
  await assert.rejects(() => driver.prepareWriterDocument({ taskId: "task-2", ownerId: "phone-1" }, signal), (error: unknown) => error instanceof E2bWriterDocumentError && error.code === "E2B_WRITER_TASK_CONFLICT");
  await driver.close();
});

test("Writer cancellation never delivers an artifact", async () => {
  const fake = new WriterComputer(makeDocx(["标题", "正文"]));
  const driver = new E2bDesktopDriverImpl({ computer: fake, environmentId: "e2b-writer-cancel" });
  await driver.prepareWriterDocument({ taskId: "task-cancel", ownerId: "phone-cancel" }, new AbortController().signal);
  const cancelled = new AbortController();
  cancelled.abort(new Error("cancelled by user"));
  await assert.rejects(() => driver.exportWriterDocument({ taskId: "task-cancel", ownerId: "phone-cancel", deliveryAuthorized: true }, cancelled.signal));
  assert.equal(fake.exportCount, 0);
  await driver.close();
});

class WriterComputer implements E2bComputerLike {
  public readonly session: E2bComputerSession = { id: "writer-session-1", backend: "e2b-desktop", viewport: { width: 1280, height: 800, coordinateSpace: "physical" }, openedAt: "2026-12-26T00:00:00.000Z" };
  public readonly launches: Array<{ application: string; uri: string | undefined }> = [];
  public readonly files = new Map<string, Uint8Array>();
  public readonly removedPaths: string[] = [];
  public exportCount = 0;
  public closeCalls = 0;
  public readonly host = {
    launchApplication: async (_session: E2bComputerSession, application: "libreoffice-writer", _signal: AbortSignal, uri?: string) => { this.launches.push({ application, uri }); },
    exportWriterDocument: async (_session: E2bComputerSession, path: string, _signal: AbortSignal) => { this.exportCount += 1; this.files.set(path, new Uint8Array(this.document)); },
    readFile: async (_session: E2bComputerSession, path: string, _signal: AbortSignal) => {
      const value = this.files.get(path);
      if (value === undefined) throw new Error("missing output");
      return new Uint8Array(value);
    },
    removeFile: async (_session: E2bComputerSession, path: string, _signal: AbortSignal) => { this.removedPaths.push(path); this.files.delete(path); },
  };

  public constructor(private readonly document: Uint8Array) {}
  public async open(): Promise<E2bComputerSession> { return this.session; }
  public async observe(_session: E2bComputerSession, _observationId: string, _signal: AbortSignal): Promise<E2bComputerObservationCapture> { throw new Error("not used"); }
  public async execute(_session: E2bComputerSession, action: E2bComputerAction, _signal: AbortSignal): Promise<E2bComputerActionReceipt> { return { actionId: action.actionId, status: "completed" }; }
  public async close(): Promise<void> { this.closeCalls += 1; }
}

function makeDocx(paragraphs: readonly string[]): Uint8Array {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map((paragraph) => `<w:p><w:r><w:t>${xmlEscape(paragraph)}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`;
  return makeZip([{ name: "word/document.xml", data: new TextEncoder().encode(xml), method: 8 }, { name: "[Content_Types].xml", data: new TextEncoder().encode("<Types/>") }]);
}

function makeZip(entries: readonly { name: string; data: Uint8Array; method?: 0 | 8 }[]): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name);
    const method = entry.method ?? 0;
    const compressed = method === 8 ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const localHeader = new Uint8Array(30 + name.byteLength);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, method, true);
    localView.setUint32(14, crc32(entry.data), true);
    localView.setUint32(18, compressed.byteLength, true);
    localView.setUint32(22, entry.data.byteLength, true);
    localView.setUint16(26, name.byteLength, true);
    localHeader.set(name, 30);
    local.push(localHeader, compressed);
    const centralHeader = new Uint8Array(46 + name.byteLength);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(16, crc32(entry.data), true);
    centralView.setUint32(20, compressed.byteLength, true);
    centralView.setUint32(24, entry.data.byteLength, true);
    centralView.setUint16(28, name.byteLength, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(name, 46);
    central.push(centralHeader);
    offset += localHeader.byteLength + compressed.byteLength;
  }
  const centralBytes = concat(central);
  const localBytes = concat(local);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralBytes.byteLength, true);
  endView.setUint32(16, localBytes.byteLength, true);
  return concat([localBytes, centralBytes, end]);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.byteLength; }
  return result;
}

function xmlEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
