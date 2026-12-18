import { newId } from "../shared/ids.js";
import type {
  ActionFacts,
  BusinessTarget,
  ConsequenceEvidence,
  EvidenceSource,
  ReviewValue,
  SurfaceEvidence,
} from "./contracts.js";

export interface AdapterFieldInput {
  readonly key: string;
  readonly label?: string;
  readonly value?: ReviewValue;
  readonly publicValue?: string;
  readonly publicValueTruncated?: boolean;
  readonly publicValueRedacted?: boolean;
  readonly visibility?: "public" | "private";
  readonly source?: EvidenceSource;
  readonly required?: boolean;
  readonly hidden?: boolean;
  readonly stable?: boolean;
}

export interface AdapterTargetInput extends BusinessTarget {
  readonly displayName?: string;
}

export interface SurfaceAdapterInput {
  readonly evidenceId?: string;
  readonly capturedAt?: string;
  readonly kind?: "email" | "form" | "generic";
  readonly surface: SurfaceEvidence["surface"];
  readonly target: AdapterTargetInput;
  readonly fields: readonly AdapterFieldInput[];
  readonly requiredFields?: readonly string[];
  readonly missingFields?: readonly string[];
  readonly uncertainFields?: readonly string[];
  readonly control?: Partial<SurfaceEvidence["control"]>;
  readonly facts: ActionFacts;
  readonly source?: Partial<SurfaceEvidence["source"]>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeFields(fields: readonly AdapterFieldInput[]): SurfaceEvidence["fields"] {
  const seen = new Set<string>();
  return fields.map((field) => {
    const key = field.key.trim();
    if (key.length === 0 || seen.has(key)) throw new Error("Each evidence field needs a unique non-empty key.");
    seen.add(key);
    return {
      key,
      ...(field.label === undefined ? {} : { label: field.label }),
      ...(field.value === undefined ? {} : { value: field.value }),
      ...(field.publicValue === undefined ? {} : { publicValue: field.publicValue }),
      ...(field.publicValueTruncated === undefined ? {} : { publicValueTruncated: field.publicValueTruncated }),
      ...(field.publicValueRedacted === undefined ? {} : { publicValueRedacted: field.publicValueRedacted }),
      visibility: field.visibility ?? "private",
      source: field.source ?? "application",
      ...(field.required === undefined ? {} : { required: field.required }),
      ...(field.hidden === undefined ? {} : { hidden: field.hidden }),
      ...(field.stable === undefined ? {} : { stable: field.stable }),
    };
  });
}

function normalizeConsequences(facts: ActionFacts): readonly ConsequenceEvidence[] {
  const seen = new Set<string>();
  return facts.consequences.map((consequence) => {
    const key = consequence.key ?? `${consequence.kind}\u0000${consequence.label}`;
    if (seen.has(key)) throw new Error("Duplicate consequence evidence is ambiguous.");
    seen.add(key);
    return { ...consequence };
  });
}

/**
 * Normalize evidence supplied by a real browser/application reader.  This is
 * intentionally a generic path: it does not inspect a site name, selector,
 * coordinate, screenshot, or button label.
 */
export function adaptSurfaceEvidence(input: SurfaceAdapterInput): SurfaceEvidence {
  const fields = normalizeFields(input.fields);
  const required = [...new Set(input.requiredFields ?? fields.filter((field) => field.required).map((field) => field.key))];
  const missing = [...new Set(input.missingFields ?? required.filter((key) => fields.find((field) => field.key === key)?.value === undefined))];
  const uncertain = [...new Set(input.uncertainFields ?? [])];
  if (missing.some((key) => !required.includes(key))) throw new Error("Missing evidence must be declared as a required field.");
  const facts: ActionFacts = { ...input.facts, consequences: normalizeConsequences(input.facts) };
  return {
    kind: input.kind ?? "generic",
    evidenceId: input.evidenceId ?? newId("evidence"),
    capturedAt: input.capturedAt ?? nowIso(),
    surface: { ...input.surface },
    target: { ...input.target },
    fields,
    control: {
      kind: input.control?.kind ?? "none",
      enabled: input.control?.enabled ?? false,
      located: input.control?.located ?? false,
      ...(input.control?.activation === undefined ? {} : { activation: input.control.activation }),
    },
    facts,
    completeness: { required, missing, uncertain },
    source: {
      kind: input.source?.kind ?? "application",
      // Adapters must opt in explicitly after they have read the live
      // interface. Missing provenance is never treated as real evidence.
      direct: input.source?.direct ?? false,
      authoritative: input.source?.authoritative ?? false,
    },
  };
}

export interface EmailAdapterInput {
  readonly evidenceId?: string;
  readonly capturedAt?: string;
  readonly surface: SurfaceEvidence["surface"];
  readonly target: AdapterTargetInput;
  readonly account?: string;
  readonly from?: string;
  readonly recipients?: readonly string[];
  readonly cc?: readonly string[];
  readonly bcc?: readonly string[];
  readonly replyTo?: readonly string[];
  readonly followupTo?: readonly string[];
  readonly subject?: string;
  readonly body?: string;
  readonly attachments?: readonly string[];
  readonly hiddenFields?: readonly AdapterFieldInput[];
  readonly consequences?: readonly ConsequenceEvidence[];
  readonly submitBoundary?: ActionFacts["submitBoundary"];
  readonly automaticPersistence?: ActionFacts["automaticPersistence"];
  readonly observed?: ActionFacts["observed"];
  readonly control?: Partial<SurfaceEvidence["control"]>;
  readonly source?: Partial<SurfaceEvidence["source"]>;
}

function listValue(values: readonly string[] | undefined): ReviewValue | undefined {
  return values === undefined ? undefined : [...values];
}

/**
 * Adapter for Roundcube/GreenMail-like compose evidence.  It models the
 * business fields and hidden/optional fields without depending on Roundcube's
 * DOM.  A missing field is left missing so Review can fail closed.
 */
export function adaptEmailEvidence(input: EmailAdapterInput): SurfaceEvidence {
  const fields: AdapterFieldInput[] = [
    { key: "account", label: "sending account", value: input.account, publicValue: input.account, visibility: "private", required: true, stable: true },
    { key: "from", label: "from", value: input.from, publicValue: input.from, visibility: "public", required: true },
    { key: "recipients", label: "recipients", value: listValue(input.recipients), publicValue: input.recipients?.join(", "), visibility: "public", required: true },
    // `undefined` means the field was not observed. It must not be silently
    // normalized to an empty option, especially for hidden recipient fields.
    { key: "cc", label: "cc", value: listValue(input.cc), publicValue: input.cc?.join(", ") ?? "", visibility: "public", required: true },
    { key: "bcc", label: "bcc", value: listValue(input.bcc), publicValue: input.bcc?.join(", ") ?? "", visibility: "private", required: true, hidden: true },
    { key: "replyTo", label: "reply-to", value: listValue(input.replyTo), publicValue: input.replyTo?.join(", ") ?? "", visibility: "private", required: true, hidden: true },
    { key: "followupTo", label: "follow-up-to", value: listValue(input.followupTo), publicValue: input.followupTo?.join(", ") ?? "", visibility: "private", required: true, hidden: true },
    { key: "subject", label: "subject", value: input.subject, publicValue: input.subject, visibility: "public", required: true },
    { key: "body", label: "body", value: input.body, publicValue: input.body, visibility: "public", required: true },
    { key: "attachments", label: "attachments", value: listValue(input.attachments), publicValue: input.attachments?.join(", ") ?? "[unknown]", visibility: "public", required: true },
    ...(input.hiddenFields ?? []),
  ];
  const facts: ActionFacts = {
    observed: input.observed ?? "unknown",
    submitBoundary: input.submitBoundary ?? "unknown",
    automaticPersistence: input.automaticPersistence ?? "unknown",
    consequences: input.consequences ?? [],
  };
  return adaptSurfaceEvidence({
    evidenceId: input.evidenceId,
    capturedAt: input.capturedAt,
    kind: "email",
    surface: input.surface,
    target: input.target,
    fields,
    requiredFields: fields.filter((field) => field.required).map((field) => field.key),
    control: input.control ?? { kind: "submit", enabled: true, located: true },
    facts,
    source: input.source,
  });
}

export interface FormAdapterInput {
  readonly evidenceId?: string;
  readonly capturedAt?: string;
  readonly surface: SurfaceEvidence["surface"];
  readonly target: AdapterTargetInput;
  readonly fields: readonly AdapterFieldInput[];
  readonly requiredFields?: readonly string[];
  readonly missingFields?: readonly string[];
  readonly uncertainFields?: readonly string[];
  readonly facts: ActionFacts;
  readonly control?: Partial<SurfaceEvidence["control"]>;
  readonly source?: Partial<SurfaceEvidence["source"]>;
}

/** Generic form path; site-specific enhancements must adapt into this shape. */
export function adaptFormEvidence(input: FormAdapterInput): SurfaceEvidence {
  return adaptSurfaceEvidence({ ...input, kind: "form" });
}
