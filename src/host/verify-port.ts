import { Verifier } from "../verify/engine.js";
import type { DispatchState, ExpectedResult, ResultEvidence, VerificationResult } from "../verify/contracts.js";
import type { AgentProposal, ExecutionResult, TaskView, VerifierPort } from "./contracts.js";

export interface BusinessResultReader {
  /** Read an application/mailbox result through an explicitly isolated channel. */
  read(input: {
    readonly task: TaskView;
    readonly proposal: Extract<AgentProposal, { kind: "act" }>;
    readonly execution: ExecutionResult;
  }): Promise<{ readonly expected: ExpectedResult; readonly evidence?: ResultEvidence; readonly dispatch?: DispatchState }>;
}

/**
 * The generic browser path can confirm a performed read/draft step from its
 * live receipt. A commit remains unconfirmed until an application adapter
 * supplies an independent business read (mailbox, record, or equivalent).
 */
export class GenericVerifierPort implements VerifierPort {
  private readonly verifier = new Verifier();

  public constructor(private readonly resultReader?: BusinessResultReader) {}

  public async verify(input: { task: TaskView; proposal: Extract<AgentProposal, { kind: "act" }>; execution: ExecutionResult }): Promise<{ status: "confirmed" | "partial" | "unconfirmed"; result?: unknown; missing?: string[] }> {
    if (input.proposal.taskId !== input.task.taskId || input.proposal.revision !== input.task.revision || input.proposal.generation !== input.task.controlGeneration) {
      return { status: "unconfirmed", missing: ["stale task revision or control generation; verification was not applied"] };
    }
    const steps = (input.proposal.action as { steps?: readonly any[] }).steps ?? [];
    const hasCommit = steps.some((step) => step.effect === "commit" || step.effect === "unknown");
    if (!hasCommit && input.execution.status === "executed") {
      // A performed read/draft is progress, not an application write success.
      return { status: "confirmed", result: { status: "performed", businessVerified: false, receipt: input.execution.receipt } };
    }

    let business: Awaited<ReturnType<BusinessResultReader["read"]>> | undefined = extractBusinessEvidence(input.execution);
    if (business === undefined && this.resultReader !== undefined && (hasCommit || input.execution.status === "uncertain")) {
      try { business = await this.resultReader.read(input); }
      catch (error) { return { status: "unconfirmed", missing: [`business result reader failed: ${safeError(error)}`] }; }
    }
    if (business?.expected === undefined) return { status: "unconfirmed", missing: [input.execution.reason ?? "independent business result is required"] };
    const proposalOperationId = operationIdForProposal(input.proposal);
    if (proposalOperationId !== undefined && business.expected.operationId !== proposalOperationId) {
      return { status: "unconfirmed", missing: ["business result belongs to a different operation"] };
    }
    const executionOperationId = operationIdForExecution(input.execution);
    if (executionOperationId !== undefined && executionOperationId !== business.expected.operationId) {
      return { status: "unconfirmed", missing: ["execution receipt belongs to a different operation"] };
    }

    const result = this.verifier.verify({
      expected: business.expected,
      evidence: business.evidence,
      dispatch: business.dispatch ?? dispatchFor(input.execution),
    });
    return mapVerification(result);
  }
}

function operationIdForProposal(proposal: Extract<AgentProposal, { kind: "act" }>): string | undefined {
  const steps = (proposal.action as { steps?: readonly unknown[] }).steps;
  const first = Array.isArray(steps) ? steps[0] : undefined;
  if (!first || typeof first !== "object") return undefined;
  const record = first as Record<string, unknown>;
  if (typeof record.operationId === "string" && record.operationId.trim()) return record.operationId.trim();
  if (typeof record.id === "string" && record.id.trim()) return record.id.trim();
  return undefined;
}

function operationIdForExecution(execution: ExecutionResult): string | undefined {
  const values: unknown[] = [execution.receipt, execution.observation];
  for (const value of values) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    if (typeof record.operationId === "string" && record.operationId.trim()) return record.operationId.trim();
    if (!Array.isArray(record.receipts)) continue;
    for (const receipt of record.receipts) {
      if (!receipt || typeof receipt !== "object") continue;
      const operationId = (receipt as Record<string, unknown>).operationId;
      if (typeof operationId === "string" && operationId.trim()) return operationId.trim();
    }
  }
  return undefined;
}

function extractBusinessEvidence(execution: ExecutionResult): Awaited<ReturnType<BusinessResultReader["read"]>> | undefined {
  const candidates = [execution.observation, execution.receipt];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const record = candidate as Record<string, unknown>;
    const expected = record.expectedResult;
    const evidence = record.resultEvidence;
    if (isExpectedResult(expected)) return { expected, ...(isResultEvidence(evidence) ? { evidence } : {}), dispatch: dispatchFromRecord(record) };
    if (isResultEvidence(candidate)) {
      const linkedExpected = record.expected;
      if (isExpectedResult(linkedExpected)) return { expected: linkedExpected, evidence: candidate, dispatch: dispatchFromRecord(record) };
    }
  }
  return undefined;
}

function mapVerification(result: VerificationResult): { status: "confirmed" | "partial" | "unconfirmed"; result: unknown; missing?: string[] } {
  if (result.public.status === "verified") return { status: "confirmed", result: result.public };
  if (result.public.status === "partial") return { status: "partial", result: result.public, missing: result.private.missing.length ? [...result.private.missing] : ["business result is partial"] };
  return { status: "unconfirmed", result: result.public, missing: result.private.missing.length ? [...result.private.missing] : ["business result is not verified"] };
}

function dispatchFor(execution: ExecutionResult): DispatchState {
  if (execution.status === "executed") return { status: "accepted" };
  if (execution.status === "uncertain") return { status: "possibly_dispatched" };
  return { status: "not_dispatched" };
}

function dispatchFromRecord(record: Record<string, unknown>): DispatchState | undefined {
  const dispatch = record.dispatch;
  if (!dispatch || typeof dispatch !== "object") return undefined;
  const status = (dispatch as Record<string, unknown>).status;
  if (status !== "not_dispatched" && status !== "accepted" && status !== "possibly_dispatched" && status !== "unknown") return undefined;
  const receiptId = (dispatch as Record<string, unknown>).receiptId;
  return { status, ...(typeof receiptId === "string" ? { receiptId } : {}) };
}

function isExpectedResult(value: unknown): value is ExpectedResult {
  return Boolean(value && typeof value === "object" && typeof (value as ExpectedResult).operationId === "string" && typeof (value as ExpectedResult).action === "string" && (value as ExpectedResult).target !== undefined && Array.isArray((value as ExpectedResult).fields));
}

function isResultEvidence(value: unknown): value is ResultEvidence {
  if (!value || typeof value !== "object") return false;
  const record = value as ResultEvidence;
  return typeof record.resultId === "string" && Array.isArray(record.fields) && Array.isArray(record.consequences) && record.source !== undefined && typeof record.source.authoritative === "boolean";
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

