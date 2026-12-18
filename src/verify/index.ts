export * from "./contracts.js";
export * from "./adapters.js";
export { publicVerificationSummary } from "./adapters.js";
export * from "./engine.js";
export * from "./isolated-mailbox.js";
export * from "./mail-integration.js";

import { Verifier, verifyBusinessResult } from "./engine.js";
import type { DispatchState, ExpectedResult, ResultEvidence, VerificationResult } from "./contracts.js";

interface PortRecord { readonly [key: string]: unknown }

function isRecord(value: unknown): value is PortRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function evidence(value: unknown): ResultEvidence | undefined {
  const candidate = isRecord(value) && isRecord(value.resultEvidence) ? value.resultEvidence : value;
  if (!isRecord(candidate) || typeof candidate.resultId !== "string" || typeof candidate.kind !== "string" || !isRecord(candidate.target) || !Array.isArray(candidate.fields) || !Array.isArray(candidate.consequences) || !isRecord(candidate.completeness) || !isRecord(candidate.source) || typeof candidate.source.authoritative !== "boolean" || typeof candidate.source.independent !== "boolean") return undefined;
  return candidate as unknown as ResultEvidence;
}

function expectedFrom(value: unknown): ExpectedResult | undefined {
  if (!isRecord(value) || typeof value.operationId !== "string" || typeof value.action !== "string" || !isRecord(value.target) || !Array.isArray(value.fields)) return undefined;
  return value as unknown as ExpectedResult;
}

function dispatchState(value: unknown): DispatchState {
  if (isRecord(value) && typeof value.status === "string" && ["not_dispatched", "accepted", "possibly_dispatched", "unknown"].includes(value.status)) return { status: value.status as DispatchState["status"], ...(typeof value.receiptId === "string" ? { receiptId: value.receiptId } : {}) };
  return { status: "unknown" };
}

/**
 * Host adapter for the one verifier path. If execution only has a transport
 * receipt, this returns `unconfirmed`; it never turns a model report into a
 * business success claim.
 */
export function createVerifierPort(_context: unknown = {}): {
  verify(input: unknown): Promise<{ status: "confirmed" | "partial" | "unconfirmed"; result?: VerificationResult["public"]; missing?: string[] }>;
  verifyBusiness(input: { expected: ExpectedResult; evidence?: ResultEvidence; dispatch?: DispatchState }): VerificationResult;
  verifier: Verifier;
} {
  const verifier = new Verifier();
  return {
    async verify(input: unknown) {
      const record = isRecord(input) ? input : {};
      const execution = isRecord(record.execution) ? record.execution : {};
      const expected = expectedFrom(execution.expectedResult ?? record.expectedResult);
      const resultEvidence = evidence(execution.observation ?? execution.result ?? execution.receipt);
      if (expected === undefined) return { status: "unconfirmed", missing: ["expected business result and result evidence"] };
      const result = verifier.verify({ expected, evidence: resultEvidence, dispatch: dispatchState(execution.receipt) });
      return {
        status: result.public.status === "verified" ? "confirmed" : result.public.status === "partial" ? "partial" : "unconfirmed",
        result: result.public,
        ...(result.public.canReportSuccess ? {} : { missing: result.private.missing.length > 0 ? [...result.private.missing] : ["business result is not verified"] }),
      };
    },
    verifyBusiness(input) { return verifyBusinessResult(input); },
    verifier,
  };
}

export const createVerifier = createVerifierPort;
