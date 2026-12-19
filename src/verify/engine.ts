import { stableDigest } from "../shared/ids.js";
import type {
  DispatchState,
  ExpectedConsequence,
  ExpectedField,
  ExpectedResult,
  PrivateVerificationItem,
  PrivateVerificationResult,
  PublicVerificationItem,
  PublicVerificationResult,
  ResultConsequence,
  ResultEvidence,
  ResultField,
  VerificationItemStatus,
  VerificationResult,
  VerificationStatus,
  VerificationValue,
} from "./contracts.js";

function displayValue(value: unknown): string {
  if (value === undefined) return "[unknown]";
  if (value === null) return "none";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(displayValue).join(", ");
  return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${displayValue(item)}`).join(", ");
}

function stableEqual(left: unknown, right: unknown): boolean {
  return stableDigest(left) === stableDigest(right);
}

function compareValue(expected: VerificationValue, actual: VerificationValue | undefined, comparison: ExpectedField["comparison"] | ExpectedConsequence["comparison"]): VerificationItemStatus {
  if (actual === undefined) return "missing";
  if (comparison === "contains") {
    if (typeof expected === "string" && typeof actual === "string") return actual.includes(expected) ? "verified" : "mismatch";
    if (Array.isArray(expected) && Array.isArray(actual)) return expected.every((item) => actual.some((candidate) => stableEqual(item, candidate))) ? "verified" : "mismatch";
  }
  if (comparison === "set") {
    if (Array.isArray(expected) && Array.isArray(actual)) {
      return expected.length === actual.length && expected.every((item) => actual.some((candidate) => stableEqual(item, candidate))) ? "verified" : "mismatch";
    }
  }
  return stableEqual(expected, actual) ? "verified" : "mismatch";
}

function fieldMap(fields: readonly ResultField[]): Map<string, ResultField> {
  const result = new Map<string, ResultField>();
  for (const field of fields) if (!result.has(field.key)) result.set(field.key, field);
  return result;
}

function consequenceMap(consequences: readonly ResultConsequence[]): Map<string, ResultConsequence> {
  const result = new Map<string, ResultConsequence>();
  for (const consequence of consequences) {
    const key = consequence.key ?? `${consequence.kind}\u0000${consequence.label}`;
    if (!result.has(key)) result.set(key, consequence);
  }
  return result;
}

function statusFor(items: readonly PrivateVerificationItem[], consequenceItems: readonly PrivateVerificationItem[], evidence: ResultEvidence | undefined, dispatch: DispatchState): VerificationStatus {
  if (dispatch.status === "not_dispatched") return "unknown";
  if (evidence === undefined) return dispatch.status === "accepted" || dispatch.status === "possibly_dispatched" || dispatch.status === "unknown" ? "sent_unverified" : "unknown";
  if (evidence.source.channel === "receipt" || !evidence.source.authoritative) return dispatch.status === "accepted" || dispatch.status === "possibly_dispatched" ? "sent_unverified" : "unknown";
  if (items.some((item) => item.status === "mismatch") || consequenceItems.some((item) => item.status === "mismatch")) return "mismatch";
  if (items.some((item) => item.status !== "verified") || consequenceItems.some((item) => item.status !== "verified") || !evidence.completeness.complete) return "partial";
  if (evidence.kind === "email" && !evidence.source.independent) return "partial";
  return "verified";
}

function publicItem(item: PrivateVerificationItem, expectedLabel: string, expectedPublicValue: string | undefined, actualField: ResultField | undefined, actualConsequence: ResultConsequence | undefined): PublicVerificationItem {
  return {
    key: item.key,
    label: expectedLabel,
    status: item.status,
    expected: expectedPublicValue ?? displayValue(item.expected),
    actual: actualField?.publicValue ?? actualConsequence?.publicValue ?? displayValue(item.actual),
  };
}

function targetMatches(expected: ExpectedResult["target"], actual: ResultEvidence["target"]): boolean {
  if (expected.proof === "unknown" || actual.proof === "unknown" || expected.identity === undefined || actual.identity === undefined || expected.identity.length === 0 || actual.identity.length === 0) return false;
  if (expected.kind !== actual.kind) return false;
  if (expected.identity !== undefined && expected.identity !== actual.identity) return false;
  if (expected.account !== undefined && expected.account !== actual.account) return false;
  if (expected.workspace !== undefined && expected.workspace !== actual.workspace) return false;
  return true;
}

function targetMismatchItem(): PrivateVerificationItem {
  return { key: "target", status: "mismatch", expected: "target identity", actual: undefined };
}

function summary(status: VerificationStatus, items: readonly PublicVerificationItem[], consequences: readonly PublicVerificationItem[]): string {
  if (status === "verified") return "Business result verified.";
  if (status === "sent_unverified") return "The operation may have been sent, but its business result is not verified; do not submit it again.";
  if (status === "mismatch") return `Business result does not match: ${[...items, ...consequences].filter((item) => item.status === "mismatch").map((item) => item.label).join(", ")}.`;
  if (status === "partial") return `Business result is partial or independently unconfirmed: ${[...items, ...consequences].filter((item) => item.status !== "verified").map((item) => item.label).join(", ")}.`;
  return "Business result is unknown; do not report success or retry the write.";
}

export interface VerifyInput {
  readonly expected: ExpectedResult;
  readonly evidence?: ResultEvidence;
  readonly dispatch?: DispatchState;
}

/**
 * Compare an independent business read with the approved operation. This
 * function never calls a driver and never creates a retry operation.
 */
export function verifyBusinessResult(input: VerifyInput): VerificationResult {
  const expected = input.expected;
  const evidence = input.evidence;
  const dispatch = input.dispatch ?? { status: evidence === undefined ? "unknown" : "accepted" };
  if (evidence !== undefined && evidence.operationId !== expected.operationId) {
    const item = targetMismatchItem();
    const privateResult: PrivateVerificationResult = { operationId: expected.operationId, resultId: evidence.resultId, items: [item], source: evidence.source, missing: [], uncertain: [] };
    const publicItemValue = publicItem(item, "operation", "the approved operation", undefined, undefined);
    const publicResult: PublicVerificationResult = {
      status: "mismatch",
      canReportSuccess: false,
      operationId: expected.operationId,
      target: { kind: expected.target.kind, publicName: expected.target.publicName ?? expected.target.kind },
      items: [publicItemValue],
      summary: summary("mismatch", [publicItemValue], []),
      resultId: evidence.resultId,
    };
    return { public: publicResult, private: privateResult };
  }
  if (evidence !== undefined && !targetMatches(expected.target, evidence.target)) {
    const item = targetMismatchItem();
    const privateResult: PrivateVerificationResult = { operationId: expected.operationId, resultId: evidence.resultId, items: [item], source: evidence.source, missing: [], uncertain: [] };
    const publicItemValue = publicItem(item, "target", expected.target.publicName ?? expected.target.kind, undefined, undefined);
    const publicResult: PublicVerificationResult = {
      status: "mismatch",
      canReportSuccess: false,
      operationId: expected.operationId,
      target: { kind: expected.target.kind, publicName: expected.target.publicName ?? expected.target.kind },
      items: [publicItemValue],
      summary: summary("mismatch", [publicItemValue], []),
      resultId: evidence.resultId,
    };
    return { public: publicResult, private: privateResult };
  }

  const fields = fieldMap(evidence?.fields ?? []);
  const privateItems: PrivateVerificationItem[] = expected.fields.map((item) => {
    const actual = fields.get(item.key);
    const status = compareValue(item.value, actual?.value, item.comparison);
    return { key: item.key, status, expected: item.value, ...(actual?.value === undefined ? {} : { actual: actual.value }) };
  });
  const expectedConsequences = expected.consequences ?? [];
  const consequences = consequenceMap(evidence?.consequences ?? []);
  const privateConsequences: PrivateVerificationItem[] = expectedConsequences.map((item) => {
    const key = item.key ?? `${item.kind}\u0000${item.label}`;
    const actual = consequences.get(key);
    const status = compareValue(item.value ?? null, actual?.value, item.comparison);
    return { key: `consequence:${key}`, status, expected: item.value ?? null, ...(actual?.value === undefined ? {} : { actual: actual.value }) };
  });
  const expectedConsequenceKeys = new Set(expectedConsequences.map((item) => item.key ?? `${item.kind}\u0000${item.label}`));
  for (const [key, actual] of consequences) {
    if (expectedConsequenceKeys.has(key)) continue;
    privateConsequences.push({ key: `unexpected-consequence:${key}`, status: "mismatch", expected: null, ...(actual.value === undefined ? {} : { actual: actual.value }) });
  }
  const resultStatus = statusFor(privateItems, privateConsequences, evidence, dispatch);
  const publicItems = privateItems.map((item) => {
    const expectedField = expected.fields.find((field) => field.key === item.key)!;
    return publicItem(item, expectedField.label ?? expectedField.key, expectedField.publicValue, fields.get(item.key), undefined);
  });
  const publicConsequences = privateConsequences.map((item, index) => {
    const expectedConsequence = expectedConsequences[index];
    const prefix = item.key.startsWith("unexpected-consequence:") ? "unexpected-consequence:" : "consequence:";
    const consequenceKey = item.key.slice(prefix.length);
    const actualConsequence = consequences.get(consequenceKey);
    return publicItem(item, expectedConsequence?.label ?? actualConsequence?.label ?? "unexpected consequence", expectedConsequence?.publicValue, undefined, actualConsequence);
  });
  const publicResult: PublicVerificationResult = {
    status: resultStatus,
    canReportSuccess: resultStatus === "verified",
    operationId: expected.operationId,
    target: { kind: expected.target.kind, publicName: expected.target.publicName ?? expected.target.kind },
    items: [...publicItems, ...publicConsequences],
    summary: summary(resultStatus, publicItems, publicConsequences),
    ...(evidence === undefined ? {} : { resultId: evidence.resultId }),
  };
  const privateResult: PrivateVerificationResult = {
    operationId: expected.operationId,
    ...(evidence === undefined ? {} : { resultId: evidence.resultId }),
    items: [...privateItems, ...privateConsequences],
    ...(evidence === undefined ? {} : { source: evidence.source }),
    missing: evidence?.completeness.missing ?? expected.fields.filter((field) => !fields.has(field.key)).map((field) => field.key),
    uncertain: evidence?.completeness.uncertain ?? [],
  };
  return { public: publicResult, private: privateResult };
}

export class Verifier {
  verify(input: VerifyInput): VerificationResult {
    return verifyBusinessResult(input);
  }
}

