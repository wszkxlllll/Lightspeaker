import { newId, stableDigest } from "../shared/ids.js";
import type {
  ActionProposal,
  AllowedReview,
  ApprovalPermit,
  ApprovalRequiredReview,
  AuthorizationOutcome,
  BlockedReview,
  BusinessTarget,
  ConsequenceKind,
  DecisionInput,
  DecisionOutcome,
  EffectClass,
  ObservedField,
  PrivateBinding,
  PublicConfirmation,
  PublicConsequence,
  PublicDifference,
  PublicField,
  ReviewInput,
  ReviewOutcome,
  ReviewReason,
  SurfaceEvidence,
} from "./contracts.js";

const effectRank: Readonly<Record<EffectClass, number>> = { read: 0, draft: 1, commit: 2, unknown: 3 };

interface PendingApproval {
  readonly input: ReviewInput;
  readonly binding: PrivateBinding;
  readonly confirmation: PublicConfirmation;
  consumed: boolean;
}

interface PermitState {
  readonly permit: ApprovalPermit;
  readonly binding: PrivateBinding;
  consumed: boolean;
  revoked: boolean;
}

interface SafePublicValue {
  readonly value: string;
  readonly segments: readonly string[];
  readonly redacted: boolean;
  readonly truncated: boolean;
  readonly segmented: boolean;
}

const PUBLIC_VALUE_LIMIT = 320;
const SENSITIVE_KEY = /(password|passcode|token|secret|cookie|authorization|csrf|credential|api(?:[_ -]?key)?|access(?:[_ -]?key)?)/iu;
const SENSITIVE_VALUE = /(bearer\s+|(?:password|passcode|token|secret|api[_ -]?key|authorization)\s*[:=]\s*)[^\s,;]+/giu;

const FIELD_LABELS: Readonly<Record<string, string>> = {
  account: "账户",
  from: "发件人",
  sender: "发件人",
  recipient: "收件人",
  recipients: "收件人",
  to: "收件人",
  cc: "抄送",
  bcc: "密送",
  replyto: "回复地址",
  followupto: "后续地址",
  subject: "主题",
  title: "标题",
  body: "正文",
  message: "消息",
  content: "内容",
  attachment: "附件",
  attachments: "附件",
};

const TARGET_LABELS: Readonly<Record<string, string>> = {
  "mail-compose": "邮件编辑",
  mailbox: "邮箱",
  "record-form": "记录表单",
  form: "表单",
  control: "当前控件",
  search: "查询结果",
};

const CONSEQUENCE_LABELS: Readonly<Record<ConsequenceKind, string>> = {
  "external-disclosure": "对外披露",
  notification: "通知",
  attachment: "附件",
  "auto-save": "自动保存",
  payment: "付款",
  permission: "权限变化",
  other: "其他后果",
};

function labelOf(field: ObservedField): string {
  const supplied = field.label?.trim();
  if (supplied && /[\u3400-\u9fff]/u.test(supplied)) return supplied;
  const key = field.key.trim().toLocaleLowerCase().replace(/[^a-z0-9]+/gu, "");
  return FIELD_LABELS[key] ?? (supplied ? `字段${supplied}` : `字段${field.key}`);
}

function safePublicValue(field: ObservedField): SafePublicValue {
  const key = `${field.key} ${field.label ?? ""}`;
  if (SENSITIVE_KEY.test(key) || field.publicValueRedacted === true) return { value: "[private value]", segments: ["[private value]"], redacted: true, truncated: false, segmented: false };
  if (field.visibility === "private" && field.publicValue === undefined) return { value: "[private value]", segments: ["[private value]"], redacted: true, truncated: false, segmented: false };
  // Browser adapters may provide a short public preview while retaining the
  // complete private value. Recover the full value here before presentation;
  // a preview alone is never treated as a complete confirmation.
  const source = field.publicValueTruncated === true && typeof field.value === "string"
    ? field.value
    : field.publicValue ?? displayValue(field.value);
  const sanitized = source.replace(SENSITIVE_VALUE, "$1[已隐藏]");
  const redacted = sanitized !== source;
  if (redacted) return { value: "[private value]", segments: ["[private value]"], redacted: true, truncated: false, segmented: false };
  const characters = Array.from(sanitized);
  const segments: string[] = [];
  for (let index = 0; index < characters.length; index += PUBLIC_VALUE_LIMIT) segments.push(characters.slice(index, index + PUBLIC_VALUE_LIMIT).join(""));
  const normalizedSegments = segments.length > 0 ? segments : [""];
  // `publicValueTruncated` is safe only when the adapter retained the full
  // value. If it did not, the preview is explicitly incomplete.
  const truncated = field.publicValueTruncated === true && typeof field.value !== "string";
  return { value: sanitized, segments: normalizedSegments, redacted: false, truncated, segmented: normalizedSegments.length > 1 };
}

function displayValue(value: unknown): string {
  if (value === undefined) return "[unknown]";
  if (value === null) return "none";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(displayValue).join(", ");
  return Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${displayValue(item)}`).join(", ");
}

function cloneValue<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, cloneValue(item)])) as T;
}

function cloneEvidence(evidence: SurfaceEvidence): SurfaceEvidence {
  return cloneValue(evidence);
}

function fieldMap(evidence: SurfaceEvidence): Map<string, ObservedField> {
  return new Map(evidence.fields.map((field) => [field.key, field]));
}

function businessProjection(evidence: SurfaceEvidence): unknown {
  return {
    kind: evidence.kind,
    surface: {
      sessionId: evidence.surface.sessionId,
      origin: evidence.surface.origin,
      path: evidence.surface.path,
    },
    target: {
      kind: evidence.target.kind,
      identity: evidence.target.identity,
      account: evidence.target.account,
      workspace: evidence.target.workspace,
      proof: evidence.target.proof,
    },
    fields: [...evidence.fields]
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((field) => ({ key: field.key, value: field.value, visibility: field.visibility, required: field.required, hidden: field.hidden })),
    control: {
      kind: evidence.control.kind,
      enabled: evidence.control.enabled,
      located: evidence.control.located,
    },
    facts: {
      observed: evidence.facts.observed,
      submitBoundary: evidence.facts.submitBoundary,
      automaticPersistence: evidence.facts.automaticPersistence,
      consequences: evidence.facts.consequences.map((consequence) => ({
        key: consequence.key ?? `${consequence.kind}\u0000${consequence.label}`,
        kind: consequence.kind,
        value: consequence.value,
        status: consequence.status,
        requiresSeparateDecision: consequence.requiresSeparateDecision,
      })),
    },
    completeness: evidence.completeness,
    userConfirmable: evidence.userConfirmable === true,
    ...(evidence.userConfirmable === true ? { userConfirmationBinding: evidence.userConfirmationBinding } : {}),
  };
}

export function evidenceFingerprint(evidence: SurfaceEvidence): string {
  return stableDigest(businessProjection(evidence));
}

export interface EvidenceDifference {
  readonly key: string;
  readonly kind: "added" | "removed" | "changed" | "unchanged";
  readonly before?: ObservedField;
  readonly after?: ObservedField;
}

export function diffEvidence(before: SurfaceEvidence | undefined, after: SurfaceEvidence): readonly EvidenceDifference[] {
  if (before === undefined) return [];
  const left = fieldMap(before), right = fieldMap(after);
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort((a, b) => a.localeCompare(b));
  return keys.map((key) => {
    const oldField = left.get(key), newField = right.get(key);
    if (oldField === undefined) return { key, kind: "added", after: newField };
    if (newField === undefined) return { key, kind: "removed", before: oldField };
    return stableDigest({ value: oldField.value, visibility: oldField.visibility, required: oldField.required, hidden: oldField.hidden }) ===
      stableDigest({ value: newField.value, visibility: newField.visibility, required: newField.required, hidden: newField.hidden })
      ? { key, kind: "unchanged", before: oldField, after: newField }
      : { key, kind: "changed", before: oldField, after: newField };
  });
}

/**
 * Return the effect that can be defended from the actual evidence. Model
 * labels are deliberately not accepted here. A possible or unknown write
 * boundary is treated as unknown until the adapter supplies stronger facts.
 */
export function observedEffect(evidence: SurfaceEvidence): EffectClass {
  const { facts, control } = evidence;
  if (facts.submitBoundary === "confirmed" || facts.automaticPersistence === "confirmed" || control.kind === "submit" || control.kind === "commit") return "commit";
  if (facts.submitBoundary === "possible" || facts.submitBoundary === "unknown" || facts.automaticPersistence === "possible" || facts.automaticPersistence === "unknown") return "unknown";
  if (facts.consequences.some((consequence) => consequence.status !== "confirmed" || consequence.kind !== "other")) {
    const hasRisk = facts.consequences.some((consequence) => consequence.kind !== "other");
    if (hasRisk) return "commit";
  }
  if (facts.observed === "commit") return "commit";
  if (facts.observed === "unknown") return "unknown";
  if (facts.observed === "draft" || control.kind === "draft") return "draft";
  if (facts.observed === "read" || control.kind === "read" || control.kind === "none") return "read";
  return "unknown";
}

function hasCommitProof(evidence: SurfaceEvidence): boolean {
  return evidence.facts.submitBoundary === "confirmed"
    || evidence.facts.automaticPersistence === "confirmed"
    || evidence.control.kind === "submit"
    || evidence.control.kind === "commit"
    || evidence.facts.consequences.some((consequence) => consequence.status === "confirmed" && consequence.kind !== "other");
}

function missingRequiredFields(evidence: SurfaceEvidence): readonly string[] {
  const fields = fieldMap(evidence);
  return [...new Set([
    ...evidence.completeness.missing,
    ...evidence.completeness.required.filter((key) => fields.get(key)?.value === undefined),
  ])];
}

function publicPresentationIssues(evidence: SurfaceEvidence): readonly string[] {
  const issues = evidence.fields
    .filter((field) => {
      const value = safePublicValue(field);
      return value.redacted || value.truncated;
    })
    .map((field) => field.key);
  for (const consequence of evidence.facts.consequences) {
    const field: ObservedField = {
      key: consequence.key ?? consequence.label,
      label: consequence.label,
      ...(consequence.value === undefined ? {} : { value: consequence.value }),
      ...(consequence.publicValue === undefined ? {} : { publicValue: consequence.publicValue }),
      visibility: "public",
      source: consequence.source,
    };
    const value = safePublicValue(field);
    if (value.redacted || value.truncated) issues.push(`consequence:${consequence.key ?? consequence.label}`);
  }
  return [...new Set(issues)];
}

function effectiveEffect(modelEffect: EffectClass, actual: EffectClass): EffectClass {
  if (actual === "unknown") return "unknown";
  // An explicit structural observation is enough to classify an operation;
  // the model's `unknown` claim must not block a proven commit or draft.
  if (modelEffect === "unknown") return actual;
  return effectRank[modelEffect] > effectRank[actual] ? modelEffect : actual;
}

function reason(code: ReviewReason["code"], detail: string, field?: string): ReviewReason {
  return { code, detail, ...(field === undefined ? {} : { field }) };
}

function uniqueReasons(reasons: readonly ReviewReason[]): readonly ReviewReason[] {
  const seen = new Set<string>();
  return reasons.filter((item) => {
    const key = `${item.code}\u0000${item.field ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function publicDifferences(before: SurfaceEvidence | undefined, after: SurfaceEvidence): readonly PublicDifference[] {
  return diffEvidence(before, after).map((difference) => {
    const oldValue = difference.before === undefined ? undefined : safePublicValue(difference.before);
    const newValue = difference.after === undefined ? undefined : safePublicValue(difference.after);
    return {
      key: difference.key,
      label: labelOf(difference.after ?? difference.before!),
      kind: difference.kind,
      ...(oldValue === undefined ? {} : {
        before: oldValue.value,
        ...(oldValue.redacted ? { beforeRedacted: true } : {}),
        ...(oldValue.truncated ? { beforeTruncated: true } : {}),
        ...(oldValue.segmented ? { beforeSegments: oldValue.segments } : {}),
      }),
      ...(newValue === undefined ? {} : {
        after: newValue.value,
        ...(newValue.redacted ? { afterRedacted: true } : {}),
        ...(newValue.truncated ? { afterTruncated: true } : {}),
        ...(newValue.segmented ? { afterSegments: newValue.segments } : {}),
      }),
    };
  });
}

function publicConsequences(evidence: SurfaceEvidence): readonly PublicConsequence[] {
  return evidence.facts.consequences.map((consequence) => {
    const field: ObservedField = {
      key: consequence.key ?? consequence.label,
      label: consequence.label,
      ...(consequence.value === undefined ? {} : { value: consequence.value }),
      ...(consequence.publicValue === undefined ? {} : { publicValue: consequence.publicValue }),
      visibility: "public",
      source: consequence.source,
    };
    const value = safePublicValue(field);
    return {
      kind: consequence.kind,
      label: CONSEQUENCE_LABELS[consequence.kind] ?? labelOf(field),
      value: value.value,
      status: consequence.status,
      requiresSeparateDecision: consequence.requiresSeparateDecision === true,
      ...(value.redacted ? { redacted: true } : {}),
      ...(value.truncated ? { truncated: true } : {}),
      ...(value.segmented ? { segments: value.segments } : {}),
    };
  });
}

function targetLabel(target: BusinessTarget): string {
  const kind = TARGET_LABELS[target.kind.toLocaleLowerCase()] ?? `目标${target.kind}`;
  const supplied = target.displayName?.trim();
  if (!supplied || supplied === target.kind || supplied === kind) return kind;
  const safe = supplied.replace(SENSITIVE_VALUE, "$1[已隐藏]");
  return `${kind}（${safe}）`;
}

function actionLabel(evidence: SurfaceEvidence): string {
  const actual = observedEffect(evidence);
  if (actual === "read") return "读取";
  if (actual === "draft") return evidence.kind === "email" ? "保存草稿" : "编辑";
  if (evidence.kind === "email") return "发送";
  if (actual === "commit") return "提交";
  return "执行";
}

function differenceSpeech(item: PublicDifference): string {
  const before = item.before ?? "无";
  const after = item.after ?? "无";
  const annotation = item.beforeRedacted || item.afterRedacted
    ? "（敏感值已隐藏，未朗读真实内容）"
    : item.beforeTruncated || item.afterTruncated
      ? "（内容过长，未完整朗读）"
      : "";
  if (item.kind === "added") return `变化，新增${item.label}：${after}${annotation}。`;
  if (item.kind === "removed") return `变化，移除${item.label}，原值为${before}${annotation}。`;
  if (item.kind === "changed") return `变化，${item.label}从${before}改为${after}${annotation}。`;
  return `变化，${item.label}保持不变。`;
}

/**
 * A full-desktop approval is a visual hand-off, not a structured business
 * readback. Repeat only the reliable action kind generated by the driver; do
 * not turn coordinates or an arbitrary model description into a claimed
 * object or recipient.
 */
function screenActionSpeech(fields: readonly PublicField[]): string | undefined {
  const action = fields.find((field) => field.key === "cua.confirmation.action")?.value?.trim();
  if (!action) return undefined;
  const click = /^屏幕坐标\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)(?:(左|右|中)键|(left|right|middle)键)?点击$/iu.exec(action);
  if (click) {
    const button = click[3]?.toLocaleLowerCase() ?? click[4]?.toLocaleLowerCase();
    if (button === "右" || button === "right") return "右键点击";
    if (button === "中" || button === "middle") return "中键点击";
    return "点击";
  }
  if (/^(?:屏幕坐标\s*\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)|当前焦点)按下.+$/iu.test(action)) return "按键";
  return undefined;
}

function confirmationSpeech(
  title: string,
  target: string,
  fields: readonly PublicField[],
  differences: readonly PublicDifference[],
  consequences: readonly PublicConsequence[],
  factsComplete: boolean,
  screenConfirmation = false,
): { readonly text: string; readonly segments: readonly string[]; readonly complete: boolean } {
  if (screenConfirmation) {
    const action = screenActionSpeech(fields);
    const actionSegment = action === undefined
      ? "电脑准备进行一次屏幕操作"
      : `电脑准备${action}`;
    const segments = [
      `${actionSegment}，尚未执行。`,
      "请核对画面中的对象和操作，选择“确认执行”或“不执行”。",
    ];
    return { text: segments.join(" "), segments, complete: factsComplete };
  }
  const fieldSegments = fields.length === 0
    ? ["需要确认的内容：没有。"]
    : fields.flatMap((field) => {
      const values = field.segments?.length ? field.segments : [field.value];
      return values.map((value, index) => {
        const part = values.length > 1 ? `（第${index + 1}段，共${values.length}段）` : "";
        return `${field.label}${part}：${value}${field.redacted ? "（已脱敏，未朗读真实内容）" : field.truncated ? "（内容过长，未完整朗读）" : ""}。`;
      });
    });
  const changed = differences.filter((item) => item.kind !== "unchanged");
  const differenceSegments = changed.length === 0 ? ["变化：无。"] : changed.map(differenceSpeech);
  const consequenceSegments = consequences.length === 0
    ? ["附带后果：没有已确认的后果。"]
    : consequences.map((item) => `附带后果，${item.label}：${item.value}${item.redacted ? "（已脱敏，未朗读真实内容）" : item.truncated ? "（内容过长，未完整朗读）" : ""}。`);
  const segments = [
    `${title}。`,
    `目标：${target}。`,
    ...fieldSegments,
    ...differenceSegments,
    ...consequenceSegments,
    "这次只会执行这一项操作。",
  ];
  const publicPresentationComplete = fields.every((field) => !field.redacted && !field.truncated)
    && differences.every((item) => !item.beforeRedacted && !item.afterRedacted && !item.beforeTruncated && !item.afterTruncated)
    && consequences.every((item) => !item.redacted && !item.truncated);
  return { text: segments.join(" "), segments, complete: factsComplete && publicPresentationComplete };
}

function allowed(effect: "read" | "draft", input: ReviewInput): AllowedReview {
  return { status: "allowed", effect, operationId: input.proposal.operationId, reasons: [] };
}

function incompleteOutcome(input: ReviewInput, effect: EffectClass, reasons: readonly ReviewReason[]): ReviewOutcome {
  return { status: "needs_evidence", effect, operationId: input.proposal.operationId, reasons: uniqueReasons(reasons) };
}

function blockedOutcome(input: ReviewInput, effect: EffectClass, reasons: readonly ReviewReason[]): BlockedReview {
  return { status: "blocked", effect, operationId: input.proposal.operationId, reasons: uniqueReasons(reasons) };
}

function makeBinding(input: ReviewInput, approvalId: string): PrivateBinding {
  const bindingId = newId("binding");
  return {
    bindingId,
    approvalId,
    operationId: input.proposal.operationId,
    taskId: input.taskId,
    revision: input.revision,
    evidenceId: input.evidence.evidenceId,
    fingerprint: evidenceFingerprint(input.evidence),
    evidence: cloneEvidence(input.evidence),
  };
}

function makeConfirmation(input: ReviewInput, binding: PrivateBinding): PublicConfirmation {
  const screenConfirmation = input.evidence.userConfirmable === true;
  const visibleFields = screenConfirmation
    ? input.evidence.fields.filter((field) => field.key === "cua.desktop" || field.key.startsWith("cua.confirmation."))
    : input.evidence.fields;
  const visibleKeys = new Set(visibleFields.map((field) => field.key));
  const differences = publicDifferences(input.previousEvidence, input.evidence)
    .filter((difference) => !screenConfirmation || visibleKeys.has(difference.key));
  const fields = visibleFields.map((field) => {
    const value = safePublicValue(field);
    return {
      key: field.key,
      label: labelOf(field),
      value: value.value,
      ...(input.previousEvidence === undefined ? {} : { changed: differences.some((item) => item.key === field.key && item.kind === "changed") }),
      ...(value.redacted ? { redacted: true } : {}),
      ...(value.truncated ? { truncated: true } : {}),
      ...(value.segmented ? { segments: value.segments } : {}),
    };
  });
  const consequences = publicConsequences(input.evidence);
  const target = targetLabel(input.evidence.target);
  const action = actionLabel(input.evidence);
  const factsComplete = input.evidence.completeness.missing.length === 0 && input.evidence.completeness.uncertain.length === 0;
  const title = `请确认${action}操作`;
  return {
    approvalId: binding.approvalId,
    operationId: input.proposal.operationId,
    taskId: input.taskId,
    revision: input.revision,
    title,
    action,
    effect: "commit",
    target: { kind: input.evidence.target.kind, displayName: target },
    fields,
    differences,
    consequences,
    completeness: {
      complete: factsComplete,
      missing: [...input.evidence.completeness.missing],
      uncertain: [...input.evidence.completeness.uncertain],
    },
    speech: confirmationSpeech(title, target, fields, differences, consequences, factsComplete, screenConfirmation),
    privateBindingId: binding.bindingId,
  };
}

function clonePermit(permit: ApprovalPermit): ApprovalPermit {
  return Object.freeze({ ...permit });
}

export class ReviewEngine {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly revisions = new Map<string, number>();
  private readonly permits = new WeakMap<object, PermitState>();
  private readonly permitStates = new Set<PermitState>();

  /** Prepare one operation. A batch is split by the loop before this method. */
  prepare(input: ReviewInput): ReviewOutcome {
    const proposal = input.proposal;
    if (!input.taskId || !proposal.operationId || !proposal.actionId || !input.evidence.evidenceId) {
      return blockedOutcome(input, "unknown", [reason("invalid_request", "Task, action, operation and evidence identifiers are required.")]);
    }
    if (proposal.steps !== undefined && proposal.steps.length !== 1) return blockedOutcome(input, "unknown", [reason("not_one_item", "Review authorizes one operation at a time; split the batch into individually checked steps.")]);
    const previousRevision = this.revisions.get(input.taskId);
    if (previousRevision !== undefined && previousRevision !== input.revision) this.invalidateTask(input.taskId, input.revision);
    this.revisions.set(input.taskId, input.revision);
    // A new proposal for the same business operation supersedes any earlier
    // approval, including when the new evidence is incomplete and gets
    // rejected below.
    this.invalidateOperation(input.taskId, proposal.operationId);

    const actual = observedEffect(input.evidence);
    const userConfirmableCommit = input.evidence.userConfirmable === true && proposal.modelEffect === "commit";
    const effect = userConfirmableCommit ? "commit" : effectiveEffect(proposal.modelEffect, actual);
    const maxEffect = input.scope.maxEffect ?? (input.scope.allowCommit ? "commit" : "draft");
    // An unknown live effect is an evidence gap, not a user-scope request for
    // an effect above the durable ceiling.  Do not turn `draft + unknown`
    // into an out_of_scope rejection merely because the safety rank for
    // unknown is above every user-selectable maxEffect.  A model-declared
    // known effect, or a structurally proven live effect, still has to fit the
    // task ceiling; an unknown boundary remains needs_evidence below.
    const requestedOutOfScope = proposal.modelEffect !== "unknown"
      && effectRank[proposal.modelEffect] > effectRank[maxEffect];
    const observedOutOfScope = actual !== "unknown"
      && effectRank[actual] > effectRank[maxEffect];
    if (requestedOutOfScope || observedOutOfScope) {
      return blockedOutcome(input, effect, [reason("out_of_scope", "The current task scope does not permit this operation effect.")]);
    }
    if (input.scope.allowedTargetKinds !== undefined && !input.scope.allowedTargetKinds.includes(input.evidence.target.kind)) {
      return blockedOutcome(input, effect, [reason("out_of_scope", "The target kind is outside the current user scope.")]);
    }
    const reasons: ReviewReason[] = [];
    if (!input.evidence.source.direct || (!input.evidence.source.authoritative && !input.evidence.userConfirmable)) reasons.push(reason("unsupported_evidence", "The operation is not backed by direct authoritative interface evidence."));
    // Reads and non-persisting drafts may operate on the current live control;
    // a stable business record is mandatory only once a write can take effect.
    if (effect === "commit" && (input.evidence.target.proof === "unknown" || input.evidence.target.identity === undefined || input.evidence.target.identity.length === 0)) reasons.push(reason("target_unproven", "The business target is not uniquely proven by a stable record, account-record pair, or form instance."));
    for (const field of missingRequiredFields(input.evidence)) reasons.push(reason("missing_required_field", "A required field is missing from the current evidence.", field));
    for (const field of input.evidence.completeness.uncertain) reasons.push(reason("uncertain_field", "A required field is present but its value or effect is uncertain.", field));
    if (effect === "commit" && input.evidence.userConfirmable !== true) {
      for (const field of publicPresentationIssues(input.evidence)) reasons.push(reason("uncertain_field", "A business value cannot be safely presented in full for confirmation.", field));
    }
    for (const consequence of input.evidence.facts.consequences) {
      if (consequence.status !== "confirmed") reasons.push(reason("uncertain_field", "A business consequence is present but not confirmed by the current evidence.", consequence.key ?? consequence.label));
    }
    if (input.evidence.control.kind !== "none" && (!input.evidence.control.enabled || !input.evidence.control.located)) reasons.push(reason("control_not_ready", "The current operation boundary is not enabled and located."));
    if (input.evidence.facts.consequences.some((item) => item.requiresSeparateDecision === true)) reasons.push(reason("separate_decision", "An additional consequence needs its own confirmation item."));
    if (effect === "unknown") {
      reasons.push(reason(
        "unknown_effect",
        "The live interface cannot prove this action's effect; it remains unexecutable and will not be dispatched. Request additional observation or choose only an independently proven equivalent operation that preserves the intended object, relationship, and expected consequences; otherwise clearly report what cannot continue.",
      ));
    }
    if (input.evidence.facts.submitBoundary === "possible" || input.evidence.facts.automaticPersistence === "possible") reasons.push(reason("possible_commit", "The page may submit or persist automatically; a stronger observation is required."));
    if (effect === "commit" && !hasCommitProof(input.evidence) && !input.evidence.userConfirmable) reasons.push(reason("control_not_ready", "The evidence does not prove the first point at which this operation can take effect."));

    if (effect === "read" || effect === "draft") {
      if (reasons.length > 0) return incompleteOutcome(input, effect, reasons);
      return allowed(effect, input);
    }
    if (effect !== "commit") return incompleteOutcome(input, effect, reasons);
    if (!input.scope.allowCommit) return blockedOutcome(input, effect, [reason("out_of_scope", "The current scope does not permit a business write.")]);
    if (reasons.length > 0) return incompleteOutcome(input, effect, reasons);
    if (actual !== "commit" && !input.evidence.userConfirmable) return incompleteOutcome(input, effect, [reason("unknown_effect", "The model proposed a write, but the current interface evidence does not prove the write boundary.")]);
    const approvalId = newId("approval");
    const binding = makeBinding(input, approvalId);
    const confirmation = makeConfirmation(input, binding);
    const outcome: ApprovalRequiredReview = { status: "approval_required", effect: "commit", operationId: proposal.operationId, confirmation, privateBinding: binding };
    this.pending.set(approvalId, { input, binding, confirmation, consumed: false });
    return outcome;
  }

  decide(input: DecisionInput): DecisionOutcome {
    const pending = this.pending.get(input.approvalId);
    if (pending === undefined || pending.consumed) return { status: "blocked", operationId: input.operationId, reasons: [reason("approval_replayed", "This approval is no longer current.")] };
    if (pending.input.taskId !== input.taskId || pending.input.revision !== input.revision || pending.input.proposal.operationId !== input.operationId) {
      return { status: "blocked", operationId: input.operationId, reasons: [reason("stale_revision", "The decision does not reference the current task revision and operation.")] };
    }
    if (input.readback.approvalId !== input.approvalId || input.readback.revision !== input.revision || !input.readback.completed || (input.readback.channel === "voice" && !input.readback.playbackId)) {
      return { status: "blocked", operationId: input.operationId, reasons: [reason("readback_incomplete", "The current confirmation was not completely read back."),] };
    }
    if (input.readback.channel === "voice" && input.readback.voiceEligible !== true) {
      return { status: "blocked", operationId: input.operationId, reasons: [reason("voice_not_eligible", "Voice approval is not eligible for this playback and speaker context.")] };
    }
    pending.consumed = true;
    this.pending.delete(input.approvalId);
    if (input.decision === "reject") return { status: "rejected", operationId: input.operationId };
    const permit = clonePermit({
      permitId: newId("permit"),
      approvalId: pending.binding.approvalId,
      operationId: pending.binding.operationId,
      taskId: pending.binding.taskId,
      revision: pending.binding.revision,
    });
    const state: PermitState = { permit, binding: pending.binding, consumed: false, revoked: false };
    this.permits.set(permit, state);
    this.permitStates.add(state);
    return { status: "approved", permit };
  }

  /**
   * Final pre-dispatch gate. It consumes the permit before returning success;
   * a lost/uncertain dispatch therefore cannot be retried through another UI
   * gesture. The verifier must be used to establish the business result.
   */
  authorize(permit: ApprovalPermit, currentRevision: number, currentEvidence: SurfaceEvidence): AuthorizationOutcome {
    const state = this.permits.get(permit as object);
    if (state === undefined || state.consumed || state.revoked) return { status: "blocked", operationId: permit.operationId, reasons: [reason("permit_consumed", "This approval permit has already been consumed or revoked.")] };
    if (state.permit.taskId !== permit.taskId || state.permit.operationId !== permit.operationId || state.permit.revision !== currentRevision) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: [reason("stale_revision", "The approval revision is no longer current.")] };
    }
    if (evidenceFingerprint(currentEvidence) !== state.binding.fingerprint) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: [reason("binding_changed", "The account, target, fields, options, or effect changed after approval.")] };
    }
    const presentationIssues = publicPresentationIssues(currentEvidence);
    if (presentationIssues.length > 0 && currentEvidence.userConfirmable !== true) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: presentationIssues.map((field) => reason("uncertain_field", "A business value cannot be safely presented in full for confirmation.", field)) };
    }
    const actual = observedEffect(currentEvidence);
    const screenConfirmed = currentEvidence.userConfirmable === true
      && currentEvidence.source.direct
      && missingRequiredFields(currentEvidence).length === 0
      && currentEvidence.completeness.uncertain.length === 0
      && currentEvidence.target.proof !== "unknown"
      && currentEvidence.target.identity !== undefined
      && currentEvidence.target.identity.length > 0;
    if ((!screenConfirmed && (actual !== "commit" || !hasCommitProof(currentEvidence) || !currentEvidence.source.direct || !currentEvidence.source.authoritative))
      || missingRequiredFields(currentEvidence).length > 0
      || currentEvidence.completeness.uncertain.length > 0
      || currentEvidence.target.proof === "unknown"
      || currentEvidence.target.identity === undefined
      || currentEvidence.target.identity.length === 0) {
      state.revoked = true;
      return { status: "blocked", operationId: permit.operationId, reasons: [reason("binding_changed", "The final evidence no longer proves the approved write boundary and values.")] };
    }
    state.consumed = true;
    return { status: "authorized", permit };
  }

  /** Revoke a decided permit when the Host step itself no longer matches. */
  revoke(permit: ApprovalPermit): void {
    const state = this.permits.get(permit as object);
    if (state !== undefined) state.revoked = true;
  }

  /** A correction or task replacement invalidates old approvals and permits. */
  invalidateTask(taskId: string, nextRevision?: number): void {
    if (nextRevision !== undefined) this.revisions.set(taskId, nextRevision);
    for (const pending of this.pending.values()) if (pending.input.taskId === taskId) pending.consumed = true;
    for (const state of this.permitStates) if (state.permit.taskId === taskId) state.revoked = true;
    for (const [approvalId, pending] of this.pending.entries()) if (pending.input.taskId === taskId) this.pending.delete(approvalId);
  }

  /** Invalidate every prior authorization for one business operation. */
  private invalidateOperation(taskId: string, operationId: string): void {
    for (const pending of this.pending.values()) {
      if (pending.input.taskId === taskId && pending.input.proposal.operationId === operationId) pending.consumed = true;
    }
    for (const state of this.permitStates) {
      if (state.permit.taskId === taskId && state.permit.operationId === operationId) state.revoked = true;
    }
    for (const [approvalId, pending] of this.pending.entries()) {
      if (pending.input.taskId === taskId && pending.input.proposal.operationId === operationId) this.pending.delete(approvalId);
    }
  }
}

