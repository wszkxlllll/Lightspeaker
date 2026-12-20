import type { AgentFact } from "./contracts.js";
import { isJsonObject, type JsonObject, type JsonValue } from "../provider/contracts.js";

export const MAX_MODEL_FACTS = 24;
export const MAX_MODEL_FACT_EXCERPTS = 3;
export const MAX_MODEL_FACT_EXCERPT_CHARS = 360;
export const MAX_MODEL_FACT_FIELDS = 16;
const MAX_MODEL_CLARIFICATION_ANSWER_CHARS = 2_000;

const TRUSTED_CLARIFICATION_SOURCES = new Set(["paired-user", "user", "trusted-user"]);
const CREDENTIAL_LABEL_PATTERN = "(?:password|passwd|passcode|token|secret|api[_ -]?key|authorization|csrf|密码|口令|令牌|密钥|授权码)";
const QUOTED_CREDENTIAL_VALUE_PATTERN = `(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'|“[^”\\r\\n]*”|‘[^’\\r\\n]*’|[^\\r\\n,，;；。.!！?？]+)`;

const SAFE_FACT_KEYS = new Set([
  "kind", "status", "source", "taskId", "revision", "controlGeneration", "generation", "observationId", "pageId", "url", "sourceUrl", "title", "complete", "relevant", "fieldCount", "elementCount", "formCount", "text", "textLength", "goals", "remaining", "outcome", "executionStatus", "businessVerified", "operationId", "actionKind", "dispatched", "uncertain", "reason", "message", "scope", "query", "observationMode", "domMutationVersion", "fingerprint", "targetIsTopmost", "pageComplete", "sourceExcerpts", "excerpts", "objectiveClaims", "relatedFields", "fields", "receipt",
]);

/** Model-only fact projection. The durable Task fact remains untouched. */
export function projectFactsForModel(facts: readonly AgentFact[]): readonly JsonObject[] {
  // Clarification answers are the one user-originated value that is both
  // allowed to contain task data (for example a date or recipient email) and
  // required for the next model turn.  Keep only the newest valid answer and
  // reserve a slot for it below the ordinary fact budget.  In particular, do
  // not let a stale answer survive merely because it was marked critical.
  const latestClarification = latestTrustedClarification(facts);
  const recentStart = Math.max(0, facts.length - MAX_MODEL_FACTS);
  const candidates = [
    ...facts.slice(0, recentStart).filter((fact) => isCriticalFact(fact) && !isClarificationAnswerKey(fact.key)).slice(-8),
    ...facts.slice(recentStart).filter((fact) => !isClarificationAnswerKey(fact.key)),
  ];
  const seen = new Set<string>();
  const projected: JsonObject[] = [];
  for (const fact of candidates) {
    // A pending verifier fact is a durable event, not a live operation
    // ledger.  The Host memory projection carries the one current callback;
    // replaying this fact after asynchronous verification would tell the
    // model to verify an operation that may already be settled.
    if (fact.key === "verification.pending") continue;
    const key = safeString(fact.key, 120);
    if (!key || isSensitiveKey(key)) continue;
    const value = /^read\.(?:observation|post_action)$/u.test(fact.key)
      ? projectReadFactValue(fact.value)
      : projectFactValue(fact.value);
    const identity = `${key}\u0000${factIdentity(fact.value)}\u0000${JSON.stringify(value)}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    projected.push({ key, ...(fact.source === undefined ? {} : { source: safeString(fact.source, 80) }), value });
  }
  const ordinaryBudget = latestClarification === undefined ? MAX_MODEL_FACTS : MAX_MODEL_FACTS - 1;
  const bounded = projected.slice(-ordinaryBudget);
  if (latestClarification === undefined) return bounded;
  return [...bounded, {
    key: "clarification.answer",
    source: latestClarification.fact.source,
    value: latestClarification.value,
  }];
}

interface ProjectedClarification {
  readonly fact: AgentFact & { readonly source: string };
  readonly value: JsonObject;
}

function latestTrustedClarification(facts: readonly AgentFact[]): ProjectedClarification | undefined {
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    const fact = facts[index];
    if (!isClarificationAnswerKey(fact.key)) continue;
    const projected = projectClarificationAnswer(fact);
    if (projected !== undefined) return { fact: fact as AgentFact & { readonly source: string }, value: projected };
  }
  return undefined;
}

function isClarificationAnswerKey(key: string): boolean {
  return key === "clarification.answer";
}

function projectClarificationAnswer(fact: AgentFact): JsonObject | undefined {
  if (fact.source === undefined || !TRUSTED_CLARIFICATION_SOURCES.has(fact.source) || !isJsonObject(fact.value)) return undefined;
  const questionId = fact.value.questionId;
  const text = fact.value.text;
  if (typeof questionId !== "string" || typeof text !== "string") return undefined;
  const cleanQuestionId = cleanUserAnswerPart(questionId, 180);
  const cleanText = redactAuthorizedAnswer(text);
  if (!cleanQuestionId || !cleanText) return undefined;
  return { questionId: cleanQuestionId, text: cleanText };
}

function cleanUserAnswerPart(value: string, max: number): string {
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * User answers may intentionally contain an email address.  Unlike generic
 * facts, do not redact every `@`; redact only credential-shaped material and
 * keep the answer bounded for the model request.
 */
function redactAuthorizedAnswer(value: string): string {
  let clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  clean = clean.replace(/-----BEGIN[\s\S]*?-----END[^-]+-----/giu, "[redacted credential]");
  const naturalAssignment = new RegExp(`(${CREDENTIAL_LABEL_PATTERN}(?:\\s+is|\\s*是|\\s*为)\\s+)(?:Bearer\\s+)?(?:${QUOTED_CREDENTIAL_VALUE_PATTERN})`, "giu");
  const explicitAssignment = new RegExp(`(${CREDENTIAL_LABEL_PATTERN}\\s*[:=]\\s*)(?:Bearer\\s+)?(?:${QUOTED_CREDENTIAL_VALUE_PATTERN})`, "giu");
  const bareAssignment = new RegExp(`((?:password|passwd|passcode|token|secret|api[_ -]?key|令牌|密钥|口令)\\s+)(?!(?:is|是|为)(?:\\s|$))(?:Bearer\\s+)?(?:${QUOTED_CREDENTIAL_VALUE_PATTERN})`, "giu");
  clean = clean.replace(naturalAssignment, "$1[redacted]");
  clean = clean.replace(explicitAssignment, "$1[redacted]");
  clean = clean.replace(bareAssignment, "$1[redacted]");
  clean = clean.replace(/(Bearer\s+)[^\s,，;；]+/giu, "$1[redacted]");
  clean = clean.replace(/((?:authorization|授权码)\s*[:=]\s*)Bearer\s+\[redacted\]/giu, "$1[redacted]");
  return cleanUserAnswerPart(clean, MAX_MODEL_CLARIFICATION_ANSWER_CHARS);
}

function isCriticalFact(fact: AgentFact): boolean {
  return /(?:error|fail|blocked|uncertain|clarif|completion|verification|execution|result|receipt|goal)/iu.test(fact.key) || fact.source === "task";
}

function projectReadFactValue(value: JsonValue): JsonObject {
  if (!isJsonObject(value)) return {};
  const result: JsonObject = {};
  const publicPageFact = value.source === "browser-visible-page" || value.source === "public-page";
  for (const key of ["source", "status", "url", "title", "complete", "text", "sourceExcerpts", "excerpts"] as const) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (key === "url") {
      if (typeof entry === "string") {
        const projected = safeUrl(entry);
        if (projected !== undefined) result[key] = projected;
      }
    } else if (key === "text") {
      if (publicPageFact && typeof entry === "string") result[key] = redactAndClip(entry, 1_200);
    } else if (key === "sourceExcerpts" || key === "excerpts") {
      result[key] = projectExcerpts(entry);
    } else if (typeof entry === "string") {
      result[key] = redactAndClip(entry, 240);
    } else if (typeof entry === "boolean") {
      result[key] = entry;
    }
  }
  return result;
}

function projectFactValue(value: JsonValue): JsonValue {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return redactAndClip(value, 240);
  if (Array.isArray(value)) return value.slice(0, MAX_MODEL_FACT_EXCERPTS).map(projectFactValue);
  const result: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!SAFE_FACT_KEYS.has(key) || isSensitiveKey(key)) continue;
    if (key === "sourceExcerpts" || key === "excerpts") {
      result[key] = projectExcerpts(entry);
      continue;
    }
    if (key === "goals" || key === "remaining") {
      result[key] = projectGoalList(entry);
      continue;
    }
    if (key === "objectiveClaims") {
      result[key] = projectClaims(entry);
      continue;
    }
    if (key === "relatedFields" || key === "fields") {
      result[key] = projectFields(entry);
      continue;
    }
    if (key === "receipt") {
      result[key] = projectReceipt(entry);
      continue;
    }
    if (typeof entry === "string") {
      const projected = key === "url" || key === "sourceUrl" ? safeUrl(entry) : redactAndClip(entry, 240);
      if (projected !== undefined) result[key] = projected;
    } else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) {
      result[key] = entry;
    }
  }
  return result;
}

function projectGoalList(value: JsonValue): JsonValue {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .slice(0, 8)
    .map((entry) => redactAndClip(entry, 240));
}

function projectExcerpts(value: JsonValue): JsonValue {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_MODEL_FACT_EXCERPTS).map((entry) => redactAndClip(entry, MAX_MODEL_FACT_EXCERPT_CHARS));
}

function projectClaims(value: JsonValue): JsonValue {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_MODEL_FACT_EXCERPTS).map((entry) => {
    if (!isJsonObject(entry)) return null;
    const result: JsonObject = {};
    for (const key of ["kind", "normalized", "value", "sourceMatched", "sourceExcerpt"] as const) {
      const item = entry[key];
      if (typeof item === "string") result[key] = redactAndClip(item, key === "sourceExcerpt" ? MAX_MODEL_FACT_EXCERPT_CHARS : 120);
      else if (typeof item === "number" || typeof item === "boolean" || item === null) result[key] = item;
    }
    return result;
  });
}

function projectFields(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return [];
  const fields: JsonObject[] = [];
  for (const [key, entry] of Object.entries(value).slice(0, MAX_MODEL_FACT_FIELDS)) {
    if (!isJsonObject(entry) || isSensitiveKey(key)) continue;
    const field: JsonObject = { key: redactAndClip(key, 100) };
    for (const fieldKey of ["reference", "role", "name", "id", "type", "visible", "obstructed", "disabled", "editable", "fingerprint"] as const) {
      const item = entry[fieldKey];
      if (typeof item === "string") field[fieldKey] = redactAndClip(item, 160);
      else if (typeof item === "boolean") field[fieldKey] = item;
    }
    fields.push(field);
  }
  return fields;
}

function projectReceipt(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return {};
  const result: JsonObject = {};
  for (const key of ["status", "reason", "message", "taskId", "revision", "controlGeneration", "generation", "operationId", "actionKind", "dispatched", "uncertain"] as const) {
    const entry = value[key];
    if (typeof entry === "string") result[key] = redactAndClip(entry, 180);
    else if (typeof entry === "number" || typeof entry === "boolean") result[key] = entry;
  }
  if (Array.isArray(value.receipts)) result.receipts = value.receipts.slice(-4).map((entry) => projectReceiptStep(entry));
  return result;
}

function projectReceiptStep(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return {};
  const result: JsonObject = {};
  for (const key of ["status", "reason", "message", "taskId", "revision", "controlGeneration", "generation", "operationId", "actionKind", "dispatched", "uncertain"] as const) {
    const entry = value[key];
    if (typeof entry === "string") result[key] = redactAndClip(entry, 180);
    else if (typeof entry === "number" || typeof entry === "boolean") result[key] = entry;
  }
  if (isJsonObject(value.browser)) result.browser = projectBrowserReceipt(value.browser);
  if (isJsonObject(value.inspection)) result.inspection = projectInspection(value.inspection);
  return result;
}

function projectBrowserReceipt(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["status", "pageId", "pageGeneration", "reason"] as const) {
    const entry = value[key];
    if (typeof entry === "string") result[key] = redactAndClip(entry, 180);
    else if (typeof entry === "number") result[key] = entry;
  }
  for (const key of ["before", "after"] as const) if (isJsonObject(value[key])) result[key] = projectObservationReceipt(value[key] as JsonObject);
  return result;
}

function projectObservationReceipt(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["observationId", "pageId", "url", "title", "complete", "observationMode", "query", "fingerprint"] as const) {
    const entry = value[key];
    if (typeof entry === "string") result[key] = key === "url" ? safeUrl(entry) ?? "" : redactAndClip(entry, 180);
    else if (typeof entry === "boolean") result[key] = entry;
  }
  if (typeof value.text === "string") result.textLength = value.text.length;
  if (Array.isArray(value.elements)) result.elementCount = value.elements.length;
  if (Array.isArray(value.forms)) result.formCount = value.forms.length;
  return result;
}

function projectInspection(value: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const key of ["pageId", "domMutationVersion", "url", "fingerprint", "focused", "targetIsTopmost", "pageComplete"] as const) {
    const entry = value[key];
    if (typeof entry === "string") result[key] = key === "url" ? safeUrl(entry) ?? "" : redactAndClip(entry, 180);
    else if (typeof entry === "number" || typeof entry === "boolean") result[key] = entry;
  }
  if (isJsonObject(value.element)) {
    const element: JsonObject = {};
    for (const key of ["index", "tag", "role", "name", "type", "visible", "obstructed", "disabled", "editable", "fingerprint"] as const) {
      const entry = value.element[key];
      if (typeof entry === "string") element[key] = redactAndClip(entry, 160);
      else if (typeof entry === "number" || typeof entry === "boolean") element[key] = entry;
    }
    result.element = element;
  }
  return result;
}

function factIdentity(value: JsonValue): string {
  if (!isJsonObject(value)) return typeof value === "string" ? value.slice(0, 80) : JSON.stringify(value) ?? "";
  for (const key of ["observationId", "operationId", "factId", "questionId"] as const) if (typeof value[key] === "string") return value[key] as string;
  return typeof value.kind === "string" && typeof value.status === "string" ? `${value.kind}:${value.status}` : "";
}

function isSensitiveKey(key: string): boolean {
  return /(?:token|password|secret|authorization|cookie|csrf|base64|hidden|private|credential|api[_-]?key)/iu.test(key);
}

function safeString(value: string, max: number): string {
  return redactAndClip(value, max) ?? "";
}

function redactAndClip(value: string, max: number): string {
  if (isSensitiveKey(value) || /(?:Bearer\s+|-----BEGIN|@)/iu.test(value)) return "[redacted]";
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function safeUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.slice(0, 500);
  } catch {
    return redactAndClip(value.replace(/[?#].*$/u, ""), 500);
  }
}
