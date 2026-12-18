import { newId } from "../shared/ids.js";
import type {
  ResultConsequence,
  ResultEvidence,
  ResultField,
  ResultTarget,
  VerificationValue,
} from "./contracts.js";

const PUBLIC_SUMMARY_LIMIT = 320;
const SENSITIVE_KEY = /(password|passcode|token|secret|cookie|authorization|csrf|credential|api(?:[_ -]?key)?|access(?:[_ -]?key)?)/iu;
const SENSITIVE_VALUE = /(bearer\s+|(?:password|passcode|token|secret|api[_ -]?key|authorization)\s*[:=]\s*)[^\s,;]+/giu;

function displayVerificationValue(value: VerificationValue): string {
  if (value === null) return "none";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(displayVerificationValue).join(", ");
  return Object.entries(value).map(([key, item]) => `${key}: ${displayVerificationValue(item)}`).join(", ");
}

/** Public verifier summaries never alter the private comparison value. */
export function publicVerificationSummary(key: string, value: VerificationValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (SENSITIVE_KEY.test(key)) return "[已隐藏]";
  const source = displayVerificationValue(value);
  const sanitized = source.replace(SENSITIVE_VALUE, "$1[已隐藏]");
  if (sanitized !== source) return "[已隐藏]";
  const characters = Array.from(sanitized);
  if (characters.length <= PUBLIC_SUMMARY_LIMIT) return sanitized;
  return `${characters.slice(0, PUBLIC_SUMMARY_LIMIT).join("")}…（内容过长，已分段查证）`;
}

export interface ResultFieldInput {
  readonly key: string;
  readonly label?: string;
  readonly value?: VerificationValue;
  readonly publicValue?: string;
  readonly required?: boolean;
  readonly source?: ResultField["source"];
}

export interface GenericResultInput {
  readonly kind?: ResultEvidence["kind"];
  readonly resultId?: string;
  readonly operationId?: string;
  readonly capturedAt?: string;
  readonly target: ResultTarget;
  readonly fields: readonly ResultFieldInput[];
  readonly consequences?: readonly ResultConsequence[];
  readonly missing?: readonly string[];
  readonly uncertain?: readonly string[];
  readonly channel: ResultEvidence["source"]["channel"];
  readonly authoritative: boolean;
  readonly independent?: boolean;
}

function normalizeFields(fields: readonly ResultFieldInput[]): readonly ResultField[] {
  const seen = new Set<string>();
  return fields.map((field) => {
    const key = field.key.trim();
    if (!key || seen.has(key)) throw new Error("Each result field needs a unique non-empty key.");
    seen.add(key);
    return {
      key,
      ...(field.label === undefined ? {} : { label: field.label }),
      ...(field.value === undefined ? {} : { value: field.value }),
      ...(field.publicValue === undefined ? {} : { publicValue: field.publicValue }),
      ...(field.required === undefined ? {} : { required: field.required }),
      source: field.source ?? "application",
    };
  });
}

function resultFrom(input: GenericResultInput): ResultEvidence {
  const fields = normalizeFields(input.fields);
  const required = fields.filter((field) => field.required).map((field) => field.key);
  const missing = [...new Set(input.missing ?? required.filter((key) => fields.find((field) => field.key === key)?.value === undefined))];
  const uncertain = [...new Set(input.uncertain ?? [])];
  return {
    kind: input.kind ?? "generic",
    resultId: input.resultId ?? newId("result"),
    ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    target: { ...input.target },
    fields,
    consequences: [...(input.consequences ?? [])],
    completeness: { complete: missing.length === 0 && uncertain.length === 0, missing, uncertain },
    source: { channel: input.channel, authoritative: input.authoritative, independent: input.independent ?? false },
  };
}

export interface MailboxMessage {
  readonly from?: string;
  readonly recipients?: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly replyTo?: readonly string[];
  readonly followupTo?: readonly string[];
  readonly subject?: string;
  readonly body?: string;
  readonly attachments?: readonly string[];
  readonly messageId?: string;
}

export interface MailboxResultInput {
  readonly resultId?: string;
  readonly operationId?: string;
  readonly capturedAt?: string;
  readonly channel: "mailbox" | "roundcube" | "greenmail";
  readonly authoritative: boolean;
  readonly independent: boolean;
  readonly target: ResultTarget;
  readonly account?: string;
  readonly message?: MailboxMessage;
  readonly consequences?: readonly ResultConsequence[];
}

/**
 * Roundcube/GreenMail adapter. The caller must provide a real mailbox read;
 * an SMTP/HTTP receipt without `message` intentionally becomes incomplete.
 */
export function adaptMailboxResult(input: MailboxResultInput): ResultEvidence {
  const message = input.message;
  const fields: ResultFieldInput[] = [
    { key: "account", label: "account", value: input.account, publicValue: publicVerificationSummary("account", input.account), required: true, source: "mailbox" },
    { key: "from", label: "from", value: message?.from, publicValue: publicVerificationSummary("from", message?.from), required: true, source: "mailbox" },
    { key: "recipients", label: "recipients", value: message?.recipients === undefined ? undefined : [...message.recipients], publicValue: publicVerificationSummary("recipients", message?.recipients === undefined ? undefined : [...message.recipients]), required: true, source: "mailbox" },
    { key: "cc", label: "cc", value: message?.cc === undefined ? undefined : [...message.cc], publicValue: publicVerificationSummary("cc", message?.cc === undefined ? undefined : [...message.cc]), required: true, source: "mailbox" },
    { key: "bcc", label: "bcc", value: message?.bcc === undefined ? undefined : [...message.bcc], publicValue: publicVerificationSummary("bcc", message?.bcc === undefined ? undefined : [...message.bcc]), required: true, source: "mailbox" },
    { key: "replyTo", label: "reply-to", value: message?.replyTo === undefined ? undefined : [...message.replyTo], publicValue: publicVerificationSummary("replyTo", message?.replyTo === undefined ? undefined : [...message.replyTo]), required: true, source: "mailbox" },
    { key: "followupTo", label: "follow-up-to", value: message?.followupTo === undefined ? undefined : [...message.followupTo], publicValue: publicVerificationSummary("followupTo", message?.followupTo === undefined ? undefined : [...message.followupTo]), required: true, source: "mailbox" },
    { key: "subject", label: "subject", value: message?.subject, publicValue: publicVerificationSummary("subject", message?.subject), required: true, source: "mailbox" },
    { key: "body", label: "body", value: message?.body, publicValue: publicVerificationSummary("body", message?.body), required: true, source: "mailbox" },
    { key: "attachments", label: "attachments", value: message?.attachments === undefined ? undefined : [...message.attachments], publicValue: publicVerificationSummary("attachments", message?.attachments === undefined ? undefined : [...message.attachments]), required: true, source: "mailbox" },
    { key: "messageId", label: "message id", value: message?.messageId, publicValue: publicVerificationSummary("messageId", message?.messageId), required: true, source: "mailbox" },
  ];
  return resultFrom({
    kind: "email",
    resultId: input.resultId,
    operationId: input.operationId,
    capturedAt: input.capturedAt,
    target: input.target,
    fields,
    consequences: input.consequences,
    channel: input.channel,
    authoritative: input.authoritative,
    independent: input.independent,
  });
}

export interface FormResultInput extends GenericResultInput {
  readonly kind?: "form" | "generic";
}

/** Generic result adapter for an unfamiliar form/site; no selector or site branch is accepted here. */
export function adaptFormResult(input: FormResultInput): ResultEvidence {
  return resultFrom({ ...input, kind: input.kind ?? "form" });
}

/** A transport receipt is intentionally not business-result evidence. */
export function adaptReceipt(input: Omit<GenericResultInput, "fields" | "channel" | "authoritative" | "independent"> & {
  readonly receiptId?: string;
  readonly status?: "accepted" | "possibly_dispatched" | "unknown";
}): ResultEvidence {
  return resultFrom({
    ...input,
    resultId: input.receiptId ?? input.resultId,
    fields: [],
    channel: "receipt",
    authoritative: false,
    independent: false,
  });
}
