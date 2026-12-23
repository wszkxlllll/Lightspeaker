export * from "./contracts.js";
export * from "./adapters.js";
export * from "./engine.js";

import { stableOperationId } from "../shared/ids.js";
import { ReviewEngine } from "./engine.js";
import type { ActionProposal, DecisionInput, PublicConfirmation, SurfaceEvidence } from "./contracts.js";

interface PortRecord { readonly [key: string]: unknown }

function isRecord(value: unknown): value is PortRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asEvidence(value: unknown): SurfaceEvidence | undefined {
  const candidate = isRecord(value) && isRecord(value.evidence) ? value.evidence : value;
  if (!isRecord(candidate) || typeof candidate.evidenceId !== "string" || typeof candidate.kind !== "string" || !isRecord(candidate.surface) || !isRecord(candidate.target) || !Array.isArray(candidate.fields) || !isRecord(candidate.facts) || !isRecord(candidate.completeness) || !isRecord(candidate.source) || typeof candidate.source.direct !== "boolean" || typeof candidate.source.authoritative !== "boolean" || !isRecord(candidate.control)) return undefined;
  return candidate as unknown as SurfaceEvidence;
}

function requestedOperation(effect: ActionProposal["modelEffect"]): ActionProposal["requestedOperation"] {
  // Action names are descriptive metadata only. The actual effect comes from
  // normalized interface facts in Review, never from a site/button keyword.
  if (effect === "read") return "read";
  if (effect === "draft") return "edit";
  if (effect === "commit") return "submit";
  return "other";
}

function actionProposal(context: PortRecord): ActionProposal | undefined {
  const task = isRecord(context.task) ? context.task : undefined;
  const proposal = isRecord(context.proposal) ? context.proposal : undefined;
  const steps = proposal && Array.isArray(proposal.steps) ? proposal.steps : undefined;
  const step = steps?.[0];
  if (!task || typeof task.taskId !== "string" || typeof task.revision !== "number" || !isRecord(step) || typeof step.id !== "string" || typeof step.action !== "string" || typeof step.effect !== "string" || !["read", "draft", "commit", "unknown"].includes(step.effect)) return undefined;
  const args = isRecord(step.arguments) ? step.arguments : {};
  const operationId = typeof args.operationId === "string" && args.operationId.length > 0
    ? args.operationId
    : stableOperationId(task.taskId, typeof args.operationKey === "string" ? args.operationKey : `step:${step.id}`);
  return {
    actionId: step.id,
    operationId,
    description: step.action,
    modelEffect: step.effect as ActionProposal["modelEffect"],
    requestedOperation: requestedOperation(step.effect as ActionProposal["modelEffect"]),
    steps: steps?.map((entry) => isRecord(entry) && typeof entry.id === "string" ? entry.id : "").filter(Boolean),
  };
}

/**
 * Structural Host adapter. It does not invent evidence: without a normalized
 * live observation it asks the caller to observe first. Optional `decide` and
 * `authorize` methods are intentionally kept on the returned object for the
 * Host's user-command path; they are not model-visible actions.
 */
export function createReviewPort(_context: unknown = {}): {
  evaluate(context: unknown): Promise<{ kind: "allow" | "approval" | "observe" | "stop"; effect?: "read" | "draft" | "commit" | "unknown"; permit?: unknown; approval?: { approvalId: string; summary: string; operationId?: string; revision?: number; title?: string; consequence?: string; fields?: readonly { label: string; value: string; changed?: boolean; redacted?: boolean; truncated?: boolean }[]; speakText?: string; voiceAvailable?: boolean; confirmation?: PublicConfirmation }; reason?: string }>;
  decide(input: DecisionInput): ReturnType<ReviewEngine["decide"]>;
  authorize: ReviewEngine["authorize"];
  engine: ReviewEngine;
} {
  const engine = new ReviewEngine();
  return {
    async evaluate(context: unknown) {
      const record = isRecord(context) ? context : {};
      const task = isRecord(record.task) ? record.task : {};
      const proposal = actionProposal(record);
      const evidence = asEvidence(record.observation);
      if (proposal === undefined || typeof task.taskId !== "string" || typeof task.revision !== "number") return { kind: "stop", reason: "Review input is incomplete." };
      if (evidence === undefined) return { kind: "observe", reason: "A fresh structured interface observation is required before this action can be reviewed." };
      const scope = isRecord(record.scope) ? record.scope : isRecord(task.scope) ? task.scope : undefined;
      const maxEffect = scope?.maxEffect === "read" || scope?.maxEffect === "draft" || scope?.maxEffect === "commit" ? scope.maxEffect : undefined;
      const result = engine.prepare({ taskId: task.taskId, revision: task.revision, proposal, evidence, scope: {
        allowCommit: scope?.allowCommit === true,
        ...(maxEffect === undefined ? {} : { maxEffect }),
        ...(Array.isArray(scope?.allowedTargetKinds) ? { allowedTargetKinds: scope.allowedTargetKinds.filter((item): item is string => typeof item === "string") } : {}),
      } });
      if (result.status === "allowed") return { kind: "allow", effect: result.effect, permit: result };
      if (result.status === "approval_required") return {
        kind: "approval",
        effect: "commit",
        approval: {
          approvalId: result.confirmation.approvalId,
          summary: result.confirmation.speech.text,
          operationId: result.confirmation.operationId,
          revision: result.confirmation.revision,
          title: result.confirmation.title,
          consequence: result.confirmation.consequences.map((item) => `${item.label}：${item.value}`).join("；"),
          fields: result.confirmation.fields.map((field) => ({ label: field.label, value: field.value, ...(field.changed === undefined ? {} : { changed: field.changed }), ...(field.redacted ? { redacted: true } : {}), ...(field.truncated ? { truncated: true } : {}) })),
          speakText: result.confirmation.speech.text,
          voiceAvailable: result.confirmation.speech.complete,
          confirmation: result.confirmation,
        },
      };
      return { kind: result.status === "needs_evidence" ? "observe" : "stop", effect: result.effect, reason: result.reasons.map((item) => item.detail).join(" ") };
    },
    decide(input: DecisionInput) { return engine.decide(input); },
    authorize(permit, revision, evidence) { return engine.authorize(permit, revision, evidence); },
    engine,
  };
}

export const createReview = createReviewPort;
