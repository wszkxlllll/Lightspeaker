import { createConnection, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { stableDigest } from "../shared/ids.js";
import { adaptMailboxResult, type MailboxMessage } from "./adapters.js";
import type {
  DispatchState,
  ExpectedField,
  ExpectedResult,
  ResultEvidence,
  VerificationValue,
} from "./contracts.js";

/** Only loopback mail services are accepted by this product adapter by default. */
export interface IsolatedMailboxConfig {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password: string;
  readonly tls?: boolean;
  readonly rejectUnauthorized?: boolean;
  readonly mailbox?: string;
  readonly timeoutMs?: number;
  readonly channel?: "mailbox" | "greenmail" | "roundcube";
  readonly accounts?: readonly IsolatedMailboxAccount[];
  /** Optional encrypted local recovery ledger; never stores plaintext message bodies. */
  readonly recoveryFile?: string;
  readonly recoveryKey?: string | Uint8Array;
}

export interface IsolatedMailboxAccount {
  readonly address: string;
  readonly username?: string;
  readonly password?: string;
}

export interface MailboxExpectation {
  readonly taskId: string;
  readonly expected: ExpectedResult;
  /** Every checked mailbox needs the UIDs seen before this operation. */
  readonly baselineUids: Readonly<Record<string, readonly string[]>>;
  /** UIDVALIDITY binds the UID baseline to the same mailbox incarnation. */
  readonly baselineUidValidity?: Readonly<Record<string, string>>;
  /** Newly delivered messages must be exactly one per expected recipient. */
  readonly expectedRecipients?: readonly string[];
  /** Old recipients are checked for zero new messages with the approved content. */
  readonly forbiddenRecipients?: readonly string[];
}

export interface MailboxBaselineSnapshot {
  readonly uids: readonly string[];
  readonly uidValidity?: string;
}

export interface MailboxReaderInput {
  readonly task: unknown;
  readonly proposal: unknown;
  readonly execution: unknown;
}

export type MailboxExpectationResolver = (input: MailboxReaderInput) => MailboxExpectation | undefined | Promise<MailboxExpectation | undefined>;

export interface IsolatedMailboxResultReader {
  read(input: MailboxReaderInput): Promise<{ readonly expected: ExpectedResult; readonly evidence?: ResultEvidence; readonly dispatch?: DispatchState }>;
}

interface ListedMessage extends MailboxMessage {
  readonly uid: string;
  readonly internalDate?: string;
  readonly deliveredTo: string;
}

interface MailboxReadSummary {
  readonly account: string;
  readonly newMessages: readonly ListedMessage[];
  readonly matching: readonly ListedMessage[];
  readonly contentMatches: readonly ListedMessage[];
  readonly uidValidityMismatch: boolean;
}

/**
 * Create a production result reader for a synthetic Roundcube/GreenMail
 * mailbox. It never sends mail, changes flags, or exposes IMAP to the model.
 * The resolver must obtain the approved content and pre-send UID baseline from
 * Host-owned state; without that baseline this reader fails closed.
 */
export function createIsolatedMailboxResultReader(config: IsolatedMailboxConfig, resolveExpectation: MailboxExpectationResolver = defaultExpectationResolver): IsolatedMailboxResultReader {
  validateConfig(config);
  return {
    async read(input) {
      const expectation = await resolveExpectation(input);
      if (expectation === undefined) throw new Error("MAILBOX_EXPECTATION_REQUIRED");
      return readIsolatedMailbox(config, expectation);
    },
  };
}

export const createMailboxResultReader = createIsolatedMailboxResultReader;

/** Capture pre-dispatch UIDs without reading message bodies or changing flags. */
export async function captureMailboxBaseline(config: IsolatedMailboxConfig, addresses: readonly string[]): Promise<Readonly<Record<string, readonly string[]>>> {
  const snapshot = await captureMailboxBaselineSnapshot(config, addresses);
  return Object.fromEntries(Object.entries(snapshot).map(([address, value]) => [address, value.uids]));
}

/** Capture UIDs plus UIDVALIDITY for restart-safe, same-mailbox verification. */
export async function captureMailboxBaselineSnapshot(config: IsolatedMailboxConfig, addresses: readonly string[]): Promise<Readonly<Record<string, MailboxBaselineSnapshot>>> {
  validateConfig(config);
  const accounts = accountsFor(config, normalizeAddresses(addresses), []);
  const output: Record<string, MailboxBaselineSnapshot> = {};
  for (const address of normalizeAddresses(addresses)) {
    const account = accounts.get(address);
    if (account === undefined) throw new Error(`MAILBOX_ACCOUNT_NOT_CONFIGURED:${address}`);
    const username = mailboxUsername(config, account, accounts.size);
    const session = await ImapSession.connect(config, username, account.password ?? config.password);
    try {
      await session.command(`LOGIN ${imapQuote(username)} ${imapQuote(account.password ?? config.password)}`);
      const selected = await session.command(`SELECT ${imapQuote(config.mailbox ?? "INBOX")}`);
      const uidValidity = parseUidValidity(selected);
      output[address] = { uids: parseSearchUids(await session.command("UID SEARCH ALL")), ...(uidValidity === undefined ? {} : { uidValidity }) };
    } finally { await session.close(); }
  }
  return output;
}

/** Read current mailbox state through independent IMAP and compare it to one approved operation. */
export async function readIsolatedMailbox(config: IsolatedMailboxConfig, expectation: MailboxExpectation): Promise<{ readonly expected: ExpectedResult; readonly evidence: ResultEvidence; readonly dispatch: DispatchState }> {
  validateConfig(config);
  validateExpectation(expectation);
  const expectedRecipients = normalizeAddresses(expectation.expectedRecipients ?? expectedRecipientsFrom(expectation.expected));
  if (expectedRecipients.length === 0) throw new Error("MAILBOX_EXPECTED_RECIPIENTS_REQUIRED");
  const forbiddenRecipients = normalizeAddresses(expectation.forbiddenRecipients ?? []);
  const accounts = accountsFor(config, expectedRecipients, forbiddenRecipients);
  const checkedAccounts = [...new Set([...expectedRecipients, ...forbiddenRecipients])];
  const summaries: MailboxReadSummary[] = [];
  for (const account of checkedAccounts) {
    const accountConfig = accounts.get(account);
    if (accountConfig === undefined) throw new Error(`MAILBOX_ACCOUNT_NOT_CONFIGURED:${account}`);
    const baseline = expectation.baselineUids[account];
    if (baseline === undefined) throw new Error(`MAILBOX_BASELINE_REQUIRED:${account}`);
    const mailbox = await readMailbox(accountConfig, config, new Set(baseline.map(String)), accounts.size);
    const expectedUidValidity = expectation.baselineUidValidity?.[account];
    const uidValidityMismatch = expectedUidValidity !== undefined && mailbox.uidValidity !== expectedUidValidity;
    const messages = mailbox.messages;
    const matching = messages.filter((message) => matchesExpected(message, expectation.expected, account));
    const contentMatches = messages.filter((message) => matchesApprovedContent(message, expectation.expected));
    summaries.push({ account, newMessages: messages, matching, contentMatches, uidValidityMismatch });
  }

  const positive = summaries.filter((summary) => expectedRecipients.includes(summary.account));
  const negative = summaries.filter((summary) => forbiddenRecipients.includes(summary.account));
  const positiveMatches = positive.flatMap((summary) => summary.matching);
  const positiveCountsValid = positive.length === expectedRecipients.length && positive.every((summary) => summary.matching.length === 1);
  const negativeClean = negative.every((summary) => summary.contentMatches.length === 0);
  const representative = positiveMatches[0];
  const target = resultTarget(expectation.expected);
  const integrityIssues = [
    ...(!positiveCountsValid ? ["expected recipient did not receive exactly one matching new message"] : []),
    ...(!negativeClean ? ["a forbidden/old recipient received matching new content"] : []),
    ...(summaries.some((summary) => summary.uidValidityMismatch) ? ["mailbox UIDVALIDITY changed after the baseline"] : []),
  ];
  const message = representative === undefined ? undefined : {
    ...representative,
    recipients: expectedRecipients,
    messageId: positiveMatches.map((item) => item.messageId).filter((item): item is string => item !== undefined).join(",") || representative.messageId,
  };
  const evidence = adaptMailboxResult({
    resultId: `mailbox-${stableDigest({ taskId: expectation.taskId, operationId: expectation.expected.operationId, uids: positiveMatches.map((item) => item.uid).sort() }).slice(0, 32)}`,
    operationId: expectation.expected.operationId,
    channel: config.channel ?? "greenmail",
    authoritative: true,
    independent: true,
    target,
    account: representative?.deliveredTo ?? expectedRecipients[0],
    message,
    consequences: integrityIssues.length === 0 ? [] : [{
      key: "mailbox-delivery-integrity",
      kind: "other",
      label: "mailbox delivery integrity",
      value: integrityIssues,
      publicValue: integrityIssues.join("; "),
      status: "unknown",
      source: "mailbox",
    }],
  });
  if (integrityIssues.length > 0 || !positiveCountsValid || !negativeClean) {
    return {
      expected: expectation.expected,
      evidence: withIntegrityUncertainty(evidence, integrityIssues),
      dispatch: { status: "accepted" },
    };
  }
  return { expected: expectation.expected, evidence, dispatch: { status: "accepted" } };
}

function withIntegrityUncertainty(evidence: ResultEvidence, issues: readonly string[]): ResultEvidence {
  return {
    ...evidence,
    completeness: {
      ...evidence.completeness,
      complete: false,
      uncertain: [...new Set([...evidence.completeness.uncertain, "mailbox-delivery-integrity"])],
      missing: [...evidence.completeness.missing, ...(issues.length === 0 ? [] : ["mailbox-delivery-integrity"])],
    },
  };
}

function resultTarget(expected: ExpectedResult): { kind: string; identity?: string; account?: string; workspace?: string; proof: "stable-record" | "account-record" | "form-instance" | "unknown" } {
  return {
    kind: expected.target.kind,
    ...(expected.target.identity === undefined ? {} : { identity: expected.target.identity }),
    ...(expected.target.account === undefined ? {} : { account: expected.target.account }),
    ...(expected.target.workspace === undefined ? {} : { workspace: expected.target.workspace }),
    proof: expected.target.proof,
  };
}

function expectedRecipientsFrom(expected: ExpectedResult): readonly string[] {
  const field = expected.fields.find((candidate) => candidate.key === "recipients" || candidate.key === "to");
  return listStrings(field?.value);
}

function listStrings(value: VerificationValue | undefined): readonly string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return typeof value === "string" ? [value] : [];
}

function accountsFor(config: IsolatedMailboxConfig, expectedRecipients: readonly string[], forbiddenRecipients: readonly string[]): Map<string, IsolatedMailboxAccount> {
  const configured = new Map<string, IsolatedMailboxAccount>();
  for (const account of config.accounts ?? []) configured.set(normalizeAddress(account.address), account);
  for (const address of [...expectedRecipients, ...forbiddenRecipients]) {
    if (!configured.has(address)) configured.set(address, { address });
  }
  return configured;
}

async function readMailbox(account: IsolatedMailboxAccount, config: IsolatedMailboxConfig, baseline: ReadonlySet<string>, accountCount: number): Promise<{ readonly messages: readonly ListedMessage[]; readonly uidValidity?: string }> {
  const username = mailboxUsername(config, account, accountCount);
  const password = account.password ?? config.password;
  const session = await ImapSession.connect(config, username, password);
  try {
    await session.command(`LOGIN ${imapQuote(username)} ${imapQuote(password)}`);
    const selected = await session.command(`SELECT ${imapQuote(config.mailbox ?? "INBOX")}`);
    const uidValidity = parseUidValidity(selected);
    const searched = await session.command("UID SEARCH ALL");
    const uids = parseSearchUids(searched);
    const messages: ListedMessage[] = [];
    for (const uid of uids) {
      if (baseline.has(uid)) continue;
      if (!/^\d+$/u.test(uid)) throw new Error("MAILBOX_UID_INVALID");
      const fetched = await session.command(`UID FETCH ${uid} BODY.PEEK[]`);
      for (const literal of extractLiterals(fetched)) {
        const parsed = parseMessage(literal);
        messages.push({ ...parsed, messageId: parsed.messageId ?? `imap-uid:${uid}`, uid, deliveredTo: normalizeAddress(account.address) });
      }
    }
    return { messages, ...(uidValidity === undefined ? {} : { uidValidity }) };
  } finally {
    await session.close();
  }
}

/**
 * A global IMAP username is only an unambiguous identity for a single-account
 * configuration. Multi-account verification must select each account's own
 * login (or its explicit per-account username), otherwise a baseline/read for
 * one recipient can silently inspect another mailbox.
 */
function mailboxUsername(config: IsolatedMailboxConfig, account: IsolatedMailboxAccount, accountCount: number): string {
  const explicit = account.username?.trim();
  if (explicit) return explicit;
  if (accountCount === 1 && config.username?.trim()) return config.username.trim();
  return account.address;
}

function matchesExpected(message: ListedMessage, expected: ExpectedResult, deliveredTo: string): boolean {
  if (!message.recipients?.map(normalizeAddress).includes(normalizeAddress(deliveredTo))) return false;
  return expected.fields.every((field) => compareField(field, fieldValue(message, field.key)));
}

function matchesApprovedContent(message: ListedMessage, expected: ExpectedResult): boolean {
  const fields = expected.fields.filter((field) => !["recipients", "to", "account", "messageId"].includes(field.key));
  return fields.every((field) => compareField(field, fieldValue(message, field.key)));
}

function fieldValue(message: ListedMessage, key: string): VerificationValue | undefined {
  switch (key) {
    case "account": return message.deliveredTo;
    case "from": return message.from;
    case "recipients": return message.recipients === undefined ? undefined : [...message.recipients];
    case "cc": return message.cc === undefined ? undefined : [...message.cc];
    case "bcc": return message.bcc === undefined ? undefined : [...message.bcc];
    case "replyTo": return message.replyTo === undefined ? undefined : [...message.replyTo];
    case "followupTo": return message.followupTo === undefined ? undefined : [...message.followupTo];
    case "subject": return message.subject;
    case "body": return message.body;
    case "attachments": return message.attachments === undefined ? undefined : [...message.attachments];
    case "messageId": return message.messageId;
    default: return undefined;
  }
}

function compareField(field: ExpectedField, actual: VerificationValue | undefined): boolean {
  if (actual === undefined) return false;
  const expected = field.value;
  // Roundcube may hard-wrap a plain-text body at the transport line length
  // even when the composed draft contained one logical line. Preserve blank
  // paragraph breaks, but compare single line wraps as ordinary spaces.
  if (field.key === "body" && typeof expected === "string" && typeof actual === "string") {
    return comparableBody(expected) === comparableBody(actual);
  }
  if (field.comparison === "contains") {
    if (typeof expected === "string" && typeof actual === "string") return actual.includes(expected);
    if (Array.isArray(expected) && Array.isArray(actual)) return expected.every((item) => actual.includes(item));
  }
  if (field.comparison === "set" && Array.isArray(expected) && Array.isArray(actual)) {
    return expected.length === actual.length && expected.every((item) => actual.some((candidate) => stableDigest(candidate) === stableDigest(item)));
  }
  return stableDigest(expected) === stableDigest(actual);
}

function comparableBody(value: string): string {
  return normalizeBody(value)
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/(?<!\n)\n(?!\n)/gu, " ")
    .replace(/[ \t]+/gu, " ")
    .trim();
}

function normalizeAddresses(values: readonly string[]): readonly string[] {
  return [...new Set(values.map(normalizeAddress).filter(Boolean))];
}

function normalizeAddress(value: string): string {
  const trimmed = value.trim().toLowerCase();
  const bracket = trimmed.match(/<([^>]+)>/u);
  return (bracket?.[1] ?? trimmed).trim();
}

function validateConfig(config: IsolatedMailboxConfig): void {
  if (!isLoopbackHost(config.host)) throw new Error("MAILBOX_HOST_MUST_BE_LOOPBACK");
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) throw new Error("MAILBOX_PORT_INVALID");
  if (!config.password) throw new Error("MAILBOX_PASSWORD_REQUIRED");
}

function validateExpectation(expectation: MailboxExpectation): void {
  if (!expectation.taskId || !expectation.expected.operationId) throw new Error("MAILBOX_EXPECTATION_ID_REQUIRED");
  if (!expectation.baselineUids || typeof expectation.baselineUids !== "object") throw new Error("MAILBOX_BASELINE_REQUIRED");
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

function defaultExpectationResolver(input: MailboxReaderInput): MailboxExpectation | undefined {
  const candidates: unknown[] = [];
  if (input.execution && typeof input.execution === "object") {
    const execution = input.execution as Record<string, unknown>;
    candidates.push(execution.observation, execution.receipt, execution.mailboxExpectation);
  }
  if (input.proposal && typeof input.proposal === "object") {
    const proposal = input.proposal as Record<string, unknown>;
    const action = proposal.action;
    if (action && typeof action === "object" && Array.isArray((action as Record<string, unknown>).steps)) {
      const step = (action as { steps: readonly Record<string, unknown>[] }).steps[0];
      candidates.push(step?.arguments && typeof step.arguments === "object" ? (step.arguments as Record<string, unknown>).mailboxExpectation : undefined);
    }
  }
  for (const candidate of candidates) {
    const parsed = parseExpectation(candidate, input.task);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function parseExpectation(value: unknown, task: unknown): MailboxExpectation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const expectedValue = record.expectedResult ?? record.expected;
  if (!isExpectedResult(expectedValue) || (!Array.isArray(record.baselineUids) && (typeof record.baselineUids !== "object" || record.baselineUids === null))) return undefined;
  const taskId = typeof record.taskId === "string" ? record.taskId : task && typeof task === "object" && typeof (task as Record<string, unknown>).taskId === "string" ? String((task as Record<string, unknown>).taskId) : "";
  const baselineUids: Record<string, readonly string[]> = {};
  if (Array.isArray(record.baselineUids)) {
    for (const item of record.baselineUids) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.account === "string" && Array.isArray(entry.uids)) baselineUids[normalizeAddress(entry.account)] = entry.uids.filter((uid): uid is string => typeof uid === "string");
    }
  } else {
    for (const [account, uids] of Object.entries(record.baselineUids as Record<string, unknown>)) {
      if (Array.isArray(uids)) baselineUids[normalizeAddress(account)] = uids.filter((uid): uid is string => typeof uid === "string");
    }
  }
  const baselineUidValidity: Record<string, string> = {};
  if (record.baselineUidValidity && typeof record.baselineUidValidity === "object" && !Array.isArray(record.baselineUidValidity)) {
    for (const [account, validity] of Object.entries(record.baselineUidValidity as Record<string, unknown>)) {
      if (typeof validity === "string" && validity.trim()) baselineUidValidity[normalizeAddress(account)] = validity;
    }
  }
  return {
    taskId,
    expected: expectedValue,
    baselineUids,
    ...(Object.keys(baselineUidValidity).length === 0 ? {} : { baselineUidValidity }),
    expectedRecipients: Array.isArray(record.expectedRecipients) ? record.expectedRecipients.filter((item): item is string => typeof item === "string") : undefined,
    forbiddenRecipients: Array.isArray(record.forbiddenRecipients) ? record.forbiddenRecipients.filter((item): item is string => typeof item === "string") : undefined,
  };
}

function isExpectedResult(value: unknown): value is ExpectedResult {
  return Boolean(value && typeof value === "object" && typeof (value as ExpectedResult).operationId === "string" && typeof (value as ExpectedResult).action === "string" && (value as ExpectedResult).target !== undefined && Array.isArray((value as ExpectedResult).fields));
}

function parseSearchUids(buffer: Buffer): readonly string[] {
  const text = buffer.toString("utf8");
  const match = text.match(/\* SEARCH([^\r\n]*)/u);
  return match?.[1]?.trim().split(/\s+/u).filter(Boolean) ?? [];
}

function parseUidValidity(buffer: Buffer): string | undefined {
  return buffer.toString("latin1").match(/\bUIDVALIDITY\s+(\d+)/iu)?.[1];
}

function extractLiterals(buffer: Buffer): readonly Buffer[] {
  const output: Buffer[] = [];
  const text = buffer.toString("latin1");
  const marker = /\{(\d+)\}\r\n/gu;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text)) !== null) {
    const length = Number(match[1]);
    const start = match.index + match[0].length;
    if (Number.isSafeInteger(length) && start + length <= text.length) output.push(Buffer.from(text.slice(start, start + length), "latin1"));
  }
  return output;
}

function parseMessage(raw: Buffer): MailboxMessage {
  const separator = raw.indexOf(Buffer.from("\r\n\r\n"));
  const headerText = (separator < 0 ? raw : raw.subarray(0, separator)).toString("utf8");
  const bodyBuffer = separator < 0 ? Buffer.alloc(0) : raw.subarray(separator + 4);
  const headers = parseHeaders(headerText);
  const body = decodeBody(headers, bodyBuffer);
  return {
    from: firstAddress(headers.get("from")),
    recipients: addressList(headers.get("to")),
    cc: addressList(headers.get("cc")) ?? [],
    bcc: addressList(headers.get("bcc")) ?? [],
    replyTo: addressList(headers.get("reply-to")) ?? [],
    followupTo: addressList(headers.get("followup-to")) ?? [],
    subject: decodeHeader(headers.get("subject") ?? ""),
    body: normalizeBody(body),
    attachments: attachmentNames(headers, bodyBuffer),
    messageId: normalizeMessageId(headers.get("message-id")),
  };
}

function parseHeaders(text: string): Map<string, string> {
  const output = new Map<string, string>();
  const unfolded = text.replace(/\r?\n[ \t]+/gu, " ");
  for (const line of unfolded.split(/\r?\n/u)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    output.set(key, output.has(key) ? `${output.get(key)}, ${value}` : value);
  }
  return output;
}

function decodeHeader(value: string): string {
  // RFC 2047 says linear white space between adjacent encoded-words is
  // structural folding, not a character in the decoded header. Restrict the
  // removal to the encoded-word/encoded-word boundary so ordinary text spaces
  // (or a space encoded inside a Q word) remain observable.
  const compacted = value.replace(/(=\?[^?]+\?[bBqQ]\?[^?]+\?=)[\t ]+(?==\?[^?]+\?[bBqQ]\?[^?]+\?=)/gu, "$1");
  return compacted.replace(/=\?([^?]+)\?([bBqQ])\?([^?]+)\?=/gu, (_full, charset: string, encoding: string, payload: string) => {
    try {
      const bytes = encoding.toLowerCase() === "b" ? Buffer.from(payload, "base64") : decodeQuotedPrintableBytes(Buffer.from(payload.replace(/_/gu, " "), "ascii"));
      return decodeCharset(bytes, charset);
    } catch { return payload; }
  });
}

function decodeBody(headers: Map<string, string>, body: Buffer): string {
  const contentTypeRaw = headers.get("content-type") ?? "";
  const contentType = contentTypeRaw.toLowerCase();
  const transfer = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
  if (contentType.startsWith("multipart/")) {
    const boundary = contentTypeRaw.match(/boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[1] ?? contentTypeRaw.match(/boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[2];
    if (boundary) {
      const parts = splitMultipart(body, boundary);
      const parsed = parts.map((part) => {
        const partSeparator = part.indexOf(Buffer.from("\r\n\r\n"));
        const partHeaderText = (partSeparator < 0 ? part : part.subarray(0, partSeparator)).toString("utf8");
        const partHeaders = parseHeaders(partHeaderText);
        const partBody = partSeparator < 0 ? Buffer.alloc(0) : part.subarray(partSeparator + 4);
        return { headers: partHeaders, body: decodeBody(partHeaders, partBody) };
      });
      const plain = parsed.find((part) => (part.headers.get("content-type") ?? "").toLowerCase().startsWith("text/plain"));
      const html = parsed.find((part) => (part.headers.get("content-type") ?? "").toLowerCase().startsWith("text/html"));
      return plain?.body ?? (html ? htmlToText(html.body) : parsed[0]?.body ?? "");
    }
  }
  const decoded = transfer === "base64"
    ? Buffer.from(body.toString("ascii").replace(/\s+/gu, ""), "base64")
    : transfer === "quoted-printable" ? decodeQuotedPrintableBytes(body) : body;
  return decodeCharset(decoded, charsetOf(contentTypeRaw));
}

function splitMultipart(body: Buffer, boundary: string): readonly Buffer[] {
  const marker = `--${boundary}`;
  const parts = body.toString("latin1").split(marker)
    .map((part) => part.replace(/^\r?\n/u, "").replace(/\r?\n--\s*$/u, "").replace(/\r?\n$/u, ""))
    .filter((part) => part.trim() && !part.trim().startsWith("--"));
  return parts.map((part) => Buffer.from(part, "latin1"));
}

function charsetOf(contentType: string): string {
  return contentType.match(/charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[1]
    ?? contentType.match(/charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[2]
    ?? "utf-8";
}

function decodeCharset(value: Buffer, charset: string): string {
  try {
    const normalized = charset.trim().toLowerCase() === "utf8" ? "utf-8" : charset.trim();
    return new TextDecoder(normalized, { fatal: false }).decode(value);
  } catch {
    return value.toString("utf8");
  }
}

function decodeQuotedPrintableBytes(value: Buffer): Buffer {
  const output: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const current = value[index]!;
    if (current !== 0x3d) {
      output.push(current);
      continue;
    }
    if (value[index + 1] === 0x0d && value[index + 2] === 0x0a) {
      index += 2;
      continue;
    }
    if (value[index + 1] === 0x0a) {
      index += 1;
      continue;
    }
    const high = value[index + 1];
    const low = value[index + 2];
    if (high !== undefined && low !== undefined && isHex(high) && isHex(low)) {
      output.push(Number.parseInt(String.fromCharCode(high, low), 16));
      index += 2;
      continue;
    }
    output.push(current);
  }
  return Buffer.from(output);
}

function isHex(value: number): boolean {
  return (value >= 0x30 && value <= 0x39) || (value >= 0x41 && value <= 0x46) || (value >= 0x61 && value <= 0x66);
}

function attachmentNames(headers: Map<string, string>, body: Buffer): readonly string[] {
  const names: string[] = [];
  const disposition = headers.get("content-disposition") ?? "";
  const file = disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[1] ?? disposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[2];
  if (file) names.push(decodeHeader(file));
  const nested = body.toString("latin1").match(/content-disposition:\s*attachment[^\r\n]*filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/giu) ?? [];
  for (const item of nested) {
    const nestedFile = item.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[1] ?? item.match(/filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu)?.[2];
    if (nestedFile) names.push(decodeHeader(nestedFile));
  }
  return [...new Set(names)];
}

function firstAddress(value: string | undefined): string | undefined {
  const list = addressList(value);
  return list?.[0];
}

function addressList(value: string | undefined): readonly string[] | undefined {
  if (!value) return undefined;
  const addresses = value.split(/,(?![^<]*>)/u).map((part) => normalizeAddress(part)).filter(Boolean);
  return addresses.length ? [...new Set(addresses)] : [];
}

function normalizeMessageId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return value.trim().replace(/^<|>$/gu, "");
}

function normalizeBody(value: string): string {
  return value.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n").replace(/\n+$/u, "");
}

function htmlToText(value: string): string {
  return value.replace(/<br\s*\/?>/giu, "\n").replace(/<[^>]+>/gu, "").replace(/&nbsp;/giu, " ").replace(/&amp;/giu, "&").replace(/&lt;/giu, "<").replace(/&gt;/giu, ">");
}

function imapQuote(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

class ImapSession {
  private buffer = Buffer.alloc(0);
  private counter = 0;
  private closed = false;

  static async connect(config: IsolatedMailboxConfig, username: string, password: string): Promise<ImapSession> {
    const timeoutMs = config.timeoutMs ?? 5_000;
    const socket = await new Promise<Socket | TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("MAILBOX_CONNECT_TIMEOUT")), timeoutMs);
      const onError = (error: Error) => { clearTimeout(timer); reject(error); };
      const connected = config.tls
        ? tlsConnect({ host: config.host, port: config.port, rejectUnauthorized: config.rejectUnauthorized ?? true })
        : createConnection({ host: config.host, port: config.port });
      connected.once("error", onError);
      const readyEvent = config.tls ? "secureConnect" : "connect";
      connected.once(readyEvent, () => { clearTimeout(timer); connected.removeListener("error", onError); resolve(connected); });
    });
    const session = new ImapSession(socket, timeoutMs);
    await session.until((text) => /^\* OK\b/mu.test(text));
    return session;
  }

  private constructor(private readonly socket: Socket | TLSSocket, private readonly timeoutMs: number) {
    socket.on("data", (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); });
  }

  async command(command: string): Promise<Buffer> {
    if (this.closed) throw new Error("MAILBOX_SESSION_CLOSED");
    const tag = `A${String(++this.counter).padStart(4, "0")}`;
    this.socket.write(`${tag} ${command}\r\n`);
    const data = await this.until((text) => new RegExp(`(?:^|\\r\\n)${tag} (?:OK|NO|BAD)\\b`, "u").test(text));
    if (!new RegExp(`(?:^|\\r\\n)${tag} OK\\b`, "u").test(data.toString("utf8"))) throw new Error(`MAILBOX_IMAP_COMMAND_FAILED:${command.split(" ", 1)[0]}`);
    return data;
  }

  private until(predicate: (text: string) => boolean): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + this.timeoutMs;
      const poll = () => {
        if (predicate(this.buffer.toString("latin1"))) {
          const data = this.buffer;
          this.buffer = Buffer.alloc(0);
          resolve(data);
          return;
        }
        if (Date.now() >= deadline) { reject(new Error("MAILBOX_IMAP_RESPONSE_TIMEOUT")); return; }
        setTimeout(poll, 5);
      };
      poll();
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try { await this.command("LOGOUT"); } catch { /* close the isolated socket below */ }
    this.closed = true;
    this.socket.destroy();
  }
}
