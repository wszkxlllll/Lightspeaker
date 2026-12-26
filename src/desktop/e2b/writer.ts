import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { E2bComputerSession } from "./contracts.js";

/** The only artifact format currently offered by the E2B Writer path. */
export const E2B_WRITER_DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const;
export const E2B_WRITER_OUTPUT_DIRECTORY = "/home/user/task/output" as const;
export const E2B_WRITER_MAX_ARTIFACT_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_EXPECTED_TEXT_BYTES = 64 * 1024;

export interface E2bWriterTaskBinding {
  readonly taskId: string;
  /** Stable device/session ownership, never used as a remote path. */
  readonly ownerId: string;
}

export interface E2bWriterPrepareRequest extends E2bWriterTaskBinding {}

export interface E2bWriterExportRequest extends E2bWriterTaskBinding {
  /** A delivery grant is issued by Host only after the user asked for a file. */
  readonly deliveryAuthorized: boolean;
  /** Optional user-provided checks. They are comparisons, never document content. */
  readonly expectedTitle?: string;
  readonly expectedBody?: string;
}

export interface E2bWriterArtifact {
  readonly filename: string;
  readonly mediaType: typeof E2B_WRITER_DOCX_MEDIA_TYPE;
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly sha256: string;
  readonly titleText: string;
  readonly bodyText: string;
  /** Present only when the remote temp-file delete needed fallback handling. */
  readonly cleanupWarning?: string;
}

export interface E2bWriterDocumentHost {
  launchApplication(session: E2bComputerSession, application: "libreoffice-writer", signal: AbortSignal): Promise<void>;
  exportWriterDocument(session: E2bComputerSession, outputPath: string, signal: AbortSignal): Promise<void>;
  readFile(session: E2bComputerSession, path: string, signal: AbortSignal): Promise<Uint8Array>;
  removeFile(session: E2bComputerSession, path: string, signal: AbortSignal): Promise<void>;
}

export interface E2bWriterDocumentErrorInfo {
  readonly code: string;
  readonly message: string;
}

export class E2bWriterDocumentError extends Error {
  public constructor(public readonly code: string, message = code) {
    super(message);
    this.name = "E2bWriterDocumentError";
  }
}

export interface E2bDocxInspection {
  readonly titleText: string;
  readonly bodyText: string;
}

/**
 * Validate a DOCX returned by the Host file API. This intentionally accepts
 * only a small, normal ZIP and extracts Word's document.xml; no arbitrary
 * archive paths or external relationships are trusted.
 */
export function inspectE2bDocx(bytes: Uint8Array, maxBytes = E2B_WRITER_MAX_ARTIFACT_BYTES): E2bDocxInspection {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22 || bytes.byteLength > maxBytes) {
    throw new E2bWriterDocumentError("E2B_WRITER_ARTIFACT_SIZE_INVALID");
  }
  const entries = readCentralDirectory(bytes);
  const document = entries.find((entry) => entry.name === "word/document.xml");
  if (document === undefined) throw new E2bWriterDocumentError("E2B_WRITER_DOCUMENT_XML_MISSING");
  const xml = readZipEntry(bytes, document);
  const decoded = decodeUtf8(xml, "E2B_WRITER_DOCUMENT_XML_INVALID_UTF8");
  if (!/<w:document\b/u.test(decoded) || !/<w:body\b/u.test(decoded)) throw new E2bWriterDocumentError("E2B_WRITER_DOCUMENT_XML_INVALID");
  const paragraphs: string[] = [];
  for (const match of decoded.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/gu)) {
    const paragraph = textFromWordXml(match[1] ?? "");
    if (paragraph.length > 0) paragraphs.push(paragraph);
  }
  const bodyText = paragraphs.join("\n").trim();
  if (bodyText.length === 0) throw new E2bWriterDocumentError("E2B_WRITER_BODY_EMPTY");
  return { titleText: paragraphs[0] ?? "", bodyText };
}

export function validateE2bWriterRequest(request: E2bWriterExportRequest): void {
  validateTaskBinding(request);
  if (request.deliveryAuthorized !== true) throw new E2bWriterDocumentError("E2B_WRITER_DELIVERY_NOT_AUTHORIZED");
  for (const [label, value] of [["expectedTitle", request.expectedTitle], ["expectedBody", request.expectedBody]] as const) {
    if (value !== undefined && (typeof value !== "string" || comparableText(value).length === 0 || new TextEncoder().encode(value).byteLength > MAX_EXPECTED_TEXT_BYTES)) {
      throw new E2bWriterDocumentError(`E2B_WRITER_${label.toUpperCase()}_INVALID`);
    }
  }
}

export function validateE2bWriterContent(inspection: E2bDocxInspection, request: E2bWriterExportRequest): void {
  const actualTitle = comparableText(inspection.titleText);
  const actualBody = comparableText(inspection.bodyText);
  if (actualBody.length === 0) throw new E2bWriterDocumentError("E2B_WRITER_BODY_EMPTY");
  if (request.expectedTitle !== undefined && comparableText(request.expectedTitle) !== actualTitle) {
    throw new E2bWriterDocumentError("E2B_WRITER_TITLE_MISMATCH");
  }
  if (request.expectedBody !== undefined && !actualBody.includes(comparableText(request.expectedBody))) {
    throw new E2bWriterDocumentError("E2B_WRITER_EXPECTED_BODY_MISSING");
  }
}

export function makeE2bWriterArtifact(filename: string, bytes: Uint8Array, inspection: E2bDocxInspection): E2bWriterArtifact {
  if (!/^lightspeaker-[a-f0-9]{24}-[a-f0-9-]{36}\.docx$/u.test(filename)) throw new E2bWriterDocumentError("E2B_WRITER_FILENAME_INVALID");
  return {
    filename,
    mediaType: E2B_WRITER_DOCX_MEDIA_TYPE,
    bytes: new Uint8Array(bytes),
    size: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    titleText: inspection.titleText,
    bodyText: inspection.bodyText,
  };
}

export function writerArtifactName(task: E2bWriterTaskBinding, nonce: string): string {
  validateTaskBinding(task);
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(nonce)) throw new E2bWriterDocumentError("E2B_WRITER_NONCE_INVALID");
  const ownerTaskDigest = createHash("sha256").update(`${task.ownerId}\u0000${task.taskId}`, "utf8").digest("hex").slice(0, 24);
  return `lightspeaker-${ownerTaskDigest}-${nonce}.docx`;
}

export function writerOutputPath(filename: string): string {
  if (!/^lightspeaker-[a-f0-9]{24}-[a-f0-9-]{36}\.docx$/u.test(filename)) throw new E2bWriterDocumentError("E2B_WRITER_FILENAME_INVALID");
  return `${E2B_WRITER_OUTPUT_DIRECTORY}/${filename}`;
}

export function validateTaskBinding(binding: E2bWriterTaskBinding): void {
  if (!binding || typeof binding !== "object" || !cleanIdentity(binding.taskId) || !cleanIdentity(binding.ownerId)) {
    throw new E2bWriterDocumentError("E2B_WRITER_TASK_BINDING_INVALID");
  }
}

interface ZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly crc: number;
  readonly localOffset: number;
}

function readCentralDirectory(bytes: Uint8Array): readonly ZipEntry[] {
  const view = dataView(bytes);
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) throw new E2bWriterDocumentError("E2B_WRITER_ZIP_END_MISSING");
  const entryCount = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (entryCount === 0 || entryCount > 4096 || centralOffset + centralSize > bytes.byteLength || centralOffset < 0) {
    throw new E2bWriterDocumentError("E2B_WRITER_ZIP_DIRECTORY_INVALID");
  }
  const entries: ZipEntry[] = [];
  let position = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (position + 46 > bytes.byteLength || view.getUint32(position, true) !== 0x02014b50) throw new E2bWriterDocumentError("E2B_WRITER_ZIP_ENTRY_INVALID");
    const flags = view.getUint16(position + 8, true);
    const method = view.getUint16(position + 10, true);
    const crc = view.getUint32(position + 16, true);
    const compressedSize = view.getUint32(position + 20, true);
    const uncompressedSize = view.getUint32(position + 24, true);
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    const localOffset = view.getUint32(position + 42, true);
    const end = position + 46 + nameLength + extraLength + commentLength;
    if (end > bytes.byteLength || uncompressedSize > MAX_DOCX_ENTRY_BYTES || compressedSize > bytes.byteLength || (flags & 0x0001) !== 0) {
      throw new E2bWriterDocumentError("E2B_WRITER_ZIP_ENTRY_UNSAFE");
    }
    const name = decodeZipName(bytes.subarray(position + 46, position + 46 + nameLength), (flags & 0x0800) !== 0);
    if (name.length === 0 || name.startsWith("/") || name.includes("\\") || name.split("/").includes("..")) throw new E2bWriterDocumentError("E2B_WRITER_ZIP_PATH_UNSAFE");
    entries.push({ name, method, compressedSize, uncompressedSize, crc, localOffset });
    position = end;
  }
  return entries;
}

function readZipEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  const view = dataView(bytes);
  const start = entry.localOffset;
  if (start < 0 || start + 30 > bytes.byteLength || view.getUint32(start, true) !== 0x04034b50) throw new E2bWriterDocumentError("E2B_WRITER_ZIP_LOCAL_ENTRY_INVALID");
  const nameLength = view.getUint16(start + 26, true);
  const extraLength = view.getUint16(start + 28, true);
  const dataStart = start + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength || dataEnd < dataStart) throw new E2bWriterDocumentError("E2B_WRITER_ZIP_DATA_INVALID");
  const compressed = bytes.subarray(dataStart, dataEnd);
  let result: Uint8Array;
  if (entry.method === 0) result = new Uint8Array(compressed);
  else if (entry.method === 8) result = new Uint8Array(inflateRawSync(compressed));
  else throw new E2bWriterDocumentError("E2B_WRITER_ZIP_COMPRESSION_UNSUPPORTED");
  if (result.byteLength !== entry.uncompressedSize || result.byteLength > MAX_DOCX_ENTRY_BYTES || crc32(result) !== entry.crc) {
    throw new E2bWriterDocumentError("E2B_WRITER_ZIP_CHECKSUM_INVALID");
  }
  return result;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const start = Math.max(0, bytes.byteLength - 65_557);
  for (let index = bytes.byteLength - 22; index >= start; index -= 1) {
    if (bytes[index] === 0x50 && bytes[index + 1] === 0x4b && bytes[index + 2] === 0x05 && bytes[index + 3] === 0x06) {
      const view = dataView(bytes);
      const commentLength = view.getUint16(index + 20, true);
      return index + 22 + commentLength === bytes.byteLength ? index : -1;
    }
  }
  return -1;
}

function textFromWordXml(xml: string): string {
  const withBreaks = xml.replace(/<w:(?:br|cr)\b[^>]*\/?>(?:<\/w:(?:br|cr)>)?/gu, "\n").replace(/<w:tab\b[^>]*\/?>(?:<\/w:tab>)?/gu, "\t");
  const text = [...withBreaks.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/gu)].map((match) => decodeXmlEntities(match[1] ?? "")).join("");
  return text.replace(/[ \t]+/gu, " ").trim();
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (_whole, entity: string) => {
    if (entity.toLocaleLowerCase() === "amp") return "&";
    if (entity.toLocaleLowerCase() === "lt") return "<";
    if (entity.toLocaleLowerCase() === "gt") return ">";
    if (entity.toLocaleLowerCase() === "quot") return '"';
    if (entity.toLocaleLowerCase() === "apos") return "'";
    const code = entity.toLocaleLowerCase().startsWith("#x") ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
    return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

function decodeZipName(bytes: Uint8Array, utf8: boolean): string {
  try { return new TextDecoder(utf8 ? "utf-8" : "latin1", { fatal: true }).decode(bytes); }
  catch { throw new E2bWriterDocumentError("E2B_WRITER_ZIP_FILENAME_INVALID"); }
}

function decodeUtf8(bytes: Uint8Array, code: string): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new E2bWriterDocumentError(code); }
}

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) === 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function comparableText(value: string): string {
  return value.replace(/\r\n?/gu, "\n").replace(/[ \t]+\n/gu, "\n").replace(/\n[ \t]+/gu, "\n").trim();
}

function cleanIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text.length > 0 && text.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(text) ? text : undefined;
}
