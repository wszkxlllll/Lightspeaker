import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { captureMailboxBaselineSnapshot, createIsolatedMailboxResultReader, type IsolatedMailboxConfig, type IsolatedMailboxResultReader, type MailboxExpectation } from "./isolated-mailbox.js";
import { publicVerificationSummary } from "./adapters.js";
import { stableJson } from "../shared/ids.js";
import type { ExpectedResult, VerificationValue } from "./contracts.js";

export interface MailIntegrationStageInput {
  readonly task: unknown;
  readonly step: unknown;
  readonly evidence: unknown;
}

export interface MailIntegrationPrepareResult {
  readonly prepared: boolean;
  readonly reason?: string;
}

export interface MailIntegration {
  readonly reader: IsolatedMailboxResultReader;
  /** Capture baseline and stage one Host-owned expectation before final authorize. */
  prepare(input: MailIntegrationStageInput): Promise<MailIntegrationPrepareResult>;
  /** Drop a staged expectation when Review rejects the final live evidence. */
  discard(input: MailIntegrationStageInput): void;
}

/**
 * Host composition adapter for an isolated mailbox. It has no send API and no
 * model-facing tool: only the final execution hook can prepare an expectation,
 * and the reader later performs an independent IMAP read.
 */
export function createMailIntegration(config: IsolatedMailboxConfig): MailIntegration {
  const expectations = new Map<string, MailboxExpectation>();
  for (const [key, expectation] of loadRecovery(config)) expectations.set(key, expectation);
  const reader = createIsolatedMailboxResultReader(config, async (input) => {
    const taskId = taskIdFromView(input.task);
    const operationId = operationIdFromProposal(input.proposal, taskId);
    return operationId === undefined || taskId === undefined ? undefined : expectations.get(expectationKey(taskId, operationId));
  });
  return {
    reader,
    async prepare(input) {
      const taskId = taskIdFromView(input.task);
      const operationId = operationIdFromStep(input.step, taskId);
      if (taskId === undefined || operationId === undefined) return { prepared: false, reason: "MAILBOX_OPERATION_ID_REQUIRED" };
      const expected = expectedMailboxResult(taskId, operationId, input.evidence);
      if (expected === undefined) {
        return looksMailLike(input.evidence)
          ? { prepared: false, reason: "MAILBOX_EXPECTATION_INCOMPLETE" }
          : { prepared: true };
      }
      const recipients = expected.fields.find((field) => field.key === "recipients")?.value;
      if (!Array.isArray(recipients) || recipients.length === 0) return { prepared: false, reason: "MAILBOX_RECIPIENT_REQUIRED" };
      const recipientAddresses = recipients.filter((value): value is string => typeof value === "string");
      const configured = (config.accounts ?? []).map((account) => account.address.trim().toLowerCase());
      const forbidden = configured.filter((address) => !recipientAddresses.some((recipient) => recipient.trim().toLowerCase() === address));
      if (!config.recoveryFile || !config.recoveryKey) return { prepared: false, reason: "MAILBOX_RECOVERY_UNAVAILABLE" };
      try {
        const snapshots = await captureMailboxBaselineSnapshot(config, [...recipientAddresses, ...forbidden]);
        const baselineUids = Object.fromEntries(Object.entries(snapshots).map(([address, snapshot]) => [address, snapshot.uids]));
        const baselineUidValidity = Object.fromEntries(Object.entries(snapshots).filter(([, snapshot]) => snapshot.uidValidity !== undefined).map(([address, snapshot]) => [address, snapshot.uidValidity!]));
        const expectation: MailboxExpectation = {
          taskId,
          expected,
          baselineUids,
          ...(Object.keys(baselineUidValidity).length === 0 ? {} : { baselineUidValidity }),
          expectedRecipients: recipientAddresses,
          ...(forbidden.length === 0 ? {} : { forbiddenRecipients: forbidden }),
        };
        expectations.set(expectationKey(taskId, operationId), expectation);
        try {
          persistRecovery(config, expectations);
        } catch (error) {
          expectations.delete(expectationKey(taskId, operationId));
          return { prepared: false, reason: `MAILBOX_RECOVERY_PERSIST_FAILED:${safeError(error)}` };
        }
        return { prepared: true };
      } catch (error) {
        return { prepared: false, reason: `MAILBOX_BASELINE_UNAVAILABLE:${safeError(error)}` };
      }
    },
    discard(input) {
      const taskId = taskIdFromView(input.task);
      const operationId = operationIdFromStep(input.step, taskId);
      if (taskId !== undefined && operationId !== undefined) {
        expectations.delete(expectationKey(taskId, operationId));
        if (config.recoveryFile && config.recoveryKey) {
          try { persistRecovery(config, expectations); } catch { /* stale recovery remains fail-closed */ }
        }
      }
    },
  };
}

interface RecoveryEnvelope {
  readonly version: 1;
  readonly records: readonly RecoveryRecord[];
}

interface RecoveryRecord {
  readonly key: string;
  readonly taskId: string;
  readonly operationId: string;
  readonly accounts: readonly string[];
  readonly expectedDigest: string;
  readonly baselineUids: Readonly<Record<string, readonly string[]>>;
  readonly baselineUidValidity?: Readonly<Record<string, string>>;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface RecoveryPayload {
  readonly taskId: string;
  readonly expected: ExpectedResult;
  readonly baselineUids: Readonly<Record<string, readonly string[]>>;
  readonly baselineUidValidity?: Readonly<Record<string, string>>;
  readonly expectedRecipients?: readonly string[];
  readonly forbiddenRecipients?: readonly string[];
}

function recoverySecret(config: IsolatedMailboxConfig): Buffer | undefined {
  if (!config.recoveryKey) return undefined;
  const source = typeof config.recoveryKey === "string" ? Buffer.from(config.recoveryKey, "utf8") : Buffer.from(config.recoveryKey);
  if (source.length === 0) return undefined;
  return createHash("sha256").update("lightspeaker-mailbox-recovery\u0000", "utf8").update(source).digest();
}

function expectedDigest(expected: ExpectedResult, secret: Buffer): string {
  return createHmac("sha256", secret).update(stableJson(expected), "utf8").digest("hex");
}

function encryptPayload(payload: RecoveryPayload, secret: Buffer): { readonly iv: string; readonly tag: string; readonly ciphertext: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(stableJson(payload), "utf8")), cipher.final()]);
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
}

function decryptPayload(record: RecoveryRecord, secret: Buffer): RecoveryPayload | undefined {
  try {
    const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(record.iv, "base64"));
    decipher.setAuthTag(Buffer.from(record.tag, "base64"));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, "base64")), decipher.final()]).toString("utf8");
    const payload = JSON.parse(plaintext) as RecoveryPayload;
    if (!payload || payload.taskId !== record.taskId || payload.expected?.operationId !== record.operationId) return undefined;
    if (expectedDigest(payload.expected, secret) !== record.expectedDigest) return undefined;
    return payload;
  } catch {
    return undefined;
  }
}

function loadRecovery(config: IsolatedMailboxConfig): readonly [string, MailboxExpectation][] {
  const secret = recoverySecret(config);
  if (!config.recoveryFile || secret === undefined || !existsSync(config.recoveryFile)) return [];
  try {
    const envelope = JSON.parse(readFileSync(config.recoveryFile, "utf8")) as RecoveryEnvelope;
    if (envelope.version !== 1 || !Array.isArray(envelope.records)) return [];
    const output: [string, MailboxExpectation][] = [];
    for (const record of envelope.records) {
      const payload = decryptPayload(record, secret);
      if (payload === undefined) continue;
      output.push([record.key, {
        taskId: payload.taskId,
        expected: payload.expected,
        baselineUids: payload.baselineUids,
        ...(payload.baselineUidValidity === undefined ? {} : { baselineUidValidity: payload.baselineUidValidity }),
        ...(payload.expectedRecipients === undefined ? {} : { expectedRecipients: payload.expectedRecipients }),
        ...(payload.forbiddenRecipients === undefined ? {} : { forbiddenRecipients: payload.forbiddenRecipients }),
      }]);
    }
    return output;
  } catch {
    return [];
  }
}

function persistRecovery(config: IsolatedMailboxConfig, expectations: ReadonlyMap<string, MailboxExpectation>): void {
  if (!config.recoveryFile) throw new Error("MAILBOX_RECOVERY_FILE_REQUIRED");
  const secret = recoverySecret(config);
  if (secret === undefined) throw new Error("MAILBOX_RECOVERY_KEY_REQUIRED");
  const records: RecoveryRecord[] = [];
  for (const [key, expectation] of expectations) {
    const encrypted = encryptPayload({
      taskId: expectation.taskId,
      expected: expectation.expected,
      baselineUids: expectation.baselineUids,
      ...(expectation.baselineUidValidity === undefined ? {} : { baselineUidValidity: expectation.baselineUidValidity }),
      ...(expectation.expectedRecipients === undefined ? {} : { expectedRecipients: expectation.expectedRecipients }),
      ...(expectation.forbiddenRecipients === undefined ? {} : { forbiddenRecipients: expectation.forbiddenRecipients }),
    }, secret);
    records.push({
      key,
      taskId: expectation.taskId,
      operationId: expectation.expected.operationId,
      accounts: [...new Set([...(expectation.expectedRecipients ?? []), ...(expectation.forbiddenRecipients ?? [])])],
      expectedDigest: expectedDigest(expectation.expected, secret),
      baselineUids: expectation.baselineUids,
      ...(expectation.baselineUidValidity === undefined ? {} : { baselineUidValidity: expectation.baselineUidValidity }),
      ...encrypted,
    });
  }
  const envelope: RecoveryEnvelope = { version: 1, records };
  mkdirSync(dirname(config.recoveryFile), { recursive: true });
  const temporary = `${config.recoveryFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(envelope)}\n`, { encoding: "utf8", flag: "wx" });
  renameSync(temporary, config.recoveryFile);
}

function expectedMailboxResult(taskId: string, operationId: string, evidence: unknown): ExpectedResult | undefined {
  const record = evidence && typeof evidence === "object" ? evidence as { fields?: unknown } : {};
  if (!Array.isArray(record.fields)) return undefined;
  const fields = record.fields.filter((value): value is { key?: unknown; label?: unknown; value?: unknown } => Boolean(value && typeof value === "object"));
  const valueFor = (aliases: readonly string[]): VerificationValue | undefined => {
    const field = fields.find((candidate) => aliases.some((alias) => fieldMatches(candidate, alias)));
    return toVerificationValue(field?.value);
  };
  // Roundcube exposes the live recipient editor as an unnamed editable
  // combobox; its authoritative hidden `_to` control is not writable and is
  // therefore intentionally absent from Host business fields. Once subject
  // and body are present, this combobox is the only safe generic recipient
  // fallback and remains constrained to synthetic addresses below.
  const recipients = addressValues(valueFor(["recipients", "recipient", "to", "收件人", "combobox"]));
  const subject = stringValue(valueFor(["subject", "title", "主题", "标题"]));
  const body = stringValue(valueFor(["body", "message", "content", "正文", "邮件正文", "内容", "消息"]));
  if (recipients.length === 0 || subject === undefined || body === undefined) return undefined;
  const from = stringValue(valueFor(["from", "sender", "account", "发件人", "账户"]));
  const expectedFields: ExpectedResult["fields"] = [
    { key: "recipients", label: "recipients", value: recipients, comparison: "set", required: true, publicValue: recipients.join(", ") },
    { key: "subject", label: "subject", value: subject, comparison: "equal", required: true, publicValue: publicVerificationSummary("subject", subject) },
    { key: "body", label: "body", value: body, comparison: "equal", required: true, publicValue: publicVerificationSummary("body", body) },
    ...(from === undefined ? [] : [{ key: "from", label: "from", value: from, comparison: "equal" as const, required: true, publicValue: publicVerificationSummary("from", from) }]),
  ];
  return {
    operationId,
    action: "send",
    target: {
      kind: "mailbox",
      identity: `inbox:${[...recipients].sort().join(",")}`,
      account: recipients[0],
      proof: "account-record",
      publicName: "selected isolated mailbox",
    },
    fields: expectedFields,
  };
}

function looksMailLike(evidence: unknown): boolean {
  const record = evidence && typeof evidence === "object" ? evidence as { fields?: unknown } : {};
  if (!Array.isArray(record.fields)) return false;
  return record.fields.some((value) => {
    if (!value || typeof value !== "object") return false;
    const field = value as { key?: unknown; label?: unknown };
    return ["recipients", "recipient", "to", "subject", "title", "body", "message", "content", "收件人", "主题", "正文", "邮件正文", "combobox"].some((alias) => fieldMatches(field, alias));
  });
}

function fieldMatches(field: { key?: unknown; label?: unknown }, alias: string): boolean {
  const text = `${typeof field.key === "string" ? field.key : ""} ${typeof field.label === "string" ? field.label : ""}`
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const wanted = alias.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return text.split(/\s+/u).includes(wanted) || text.includes(` ${wanted} `) || text.startsWith(`${wanted} `) || text.endsWith(` ${wanted}`);
}

function addressValues(value: VerificationValue | undefined): readonly string[] {
  const values = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return [...new Set(values.filter((item): item is string => typeof item === "string").flatMap((item) => item.split(/[,;]\s*/u)).map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function stringValue(value: VerificationValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function toVerificationValue(value: unknown): VerificationValue | undefined {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    const values = value.map(toVerificationValue);
    return values.every((item): item is VerificationValue => item !== undefined) ? values : undefined;
  }
  return undefined;
}

function operationIdFromProposal(proposal: unknown, taskId?: string): string | undefined {
  const value = proposal && typeof proposal === "object" ? proposal as { action?: unknown } : {};
  const action = value.action && typeof value.action === "object" ? value.action as { steps?: unknown } : {};
  const first = Array.isArray(action.steps) ? action.steps[0] : undefined;
  return operationIdFromStep(first, taskId);
}

function operationIdFromStep(step: unknown, taskId?: string): string | undefined {
  if (!step || typeof step !== "object") return undefined;
  const value = step as { operationId?: unknown; id?: unknown };
  if (typeof value.operationId === "string" && value.operationId.trim()) return value.operationId;
  return typeof value.id === "string" && value.id.trim() ? `${taskId === undefined ? "" : `${taskId}:`}${value.id}` : undefined;
}

function taskIdFromView(task: unknown): string | undefined {
  if (!task || typeof task !== "object") return undefined;
  const taskId = (task as { taskId?: unknown }).taskId;
  return typeof taskId === "string" && taskId.trim() ? taskId : undefined;
}

function expectationKey(taskId: string, operationId: string): string {
  return `${taskId}\u0000${operationId}`;
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
