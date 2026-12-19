import { type AgentObservation, type AgentTaskInput, type AgentTaskMemory } from "./contracts.js";
import { projectFactsForModel } from "./fact-projection.js";
import { buildCapabilityInstructions, buildGuiToolDefinitions } from "./tool-schema.js";
import {
  type JsonObject,
  type JsonValue,
  isJsonObject,
  type ProviderContent,
  type ProviderInputItem,
  type ProviderRequest,
} from "../provider/contracts.js";

const BASE_INSTRUCTIONS = [
  "You are the Lightspeaker GUI decision model.",
  "You may use only the offered observe and act GUI tools. Never invent another tool, browser API, site rule, selector, or approval path.",
  "Use observe to obtain only the evidence needed for the current user request. Request a screenshot only when text or structured evidence cannot answer the question.",
  "An observation field named text is the current page's readable body text. Use readable body text, observed controls, or an explicitly attached authorized screenshot as evidence for a read-only answer. If it is enough to answer, return finish with a concise answer and the source; do not act or observe again merely to reread the same page.",
  "For a read-only request, do not click cookie-consent, privacy, notification, preference, or dismissal controls; they are unrelated side effects, not evidence. Do not put such a control before a useful read-navigation step. Prefer the smallest currently observed link or other action whose effect is read, and finish from the resulting body text.",
  "Never repeat an identical observe request after an unchanged tool result. If another observation would add no new evidence, finish with the verified/uncertain facts or ask one focused clarification.",
  "Use one act call for an ordered set of related steps when the current live observation supports them. Each step must state its target and effect (read, draft, commit, or unknown). Execution may stop after any step and will re-check the live target.",
  "An effect declaration is not approval. The program, Review, Execution, and Verifier—not you—decide whether a step is allowed, whether a write was dispatched, and whether a business result is verified.",
  "A task permission ceiling is not a request to submit. For a read-only or draft request, answer or finish from the observed facts even when the ceiling allows commit; only an explicit submission intent or a reliable pending submission requirement should lead you to propose an effect=commit step.",
  "Never use a clarify decision to ask for approval, rejection, phone confirmation, or permission to send/submit/save. Approval is a Host Review state, not missing user information. When the required write fields are complete and the current submit/send/save control is observed, propose an act step with effect=commit; Review will create the real approval card and pause before dispatch. A plain user reply never approves a write.",
  "If a write was rejected, blocked, or not independently verified, report that fact as partial/blocked or ask only for the missing business field. Do not turn an incomplete write into a website/source-search question, and do not claim success from a draft, a model statement, or a browser acknowledgement.",
  "Do not claim that a click, submission, send, or save succeeded merely because you proposed it or received a driver acknowledgement. Report only evidence supplied by the latest observation/result.",
  "For a read-only question, do not ask for structured fields merely because the page has no schema or because a value is visible only in body text or a screenshot. Clarify only a missing user choice that changes the authorized work, or when another observation can resolve a concrete source gap. If the available source cannot answer, return finish with status=partial and state exactly what is missing; never invent a value.",
  "If an object, field, consequence, or user choice is missing or ambiguous for an action or protected write, return a structured clarify decision. If the current read facts are sufficient, return finish whose summary distinguishes known, unknown, and conflicting items.",
].join("\n");

/** Bounds the model projection without changing the underlying browser fact. */
export const MAX_MODEL_TEXT_CHARS = 12_000;
export const MAX_MODEL_CONTROLS = 128;

export function buildProviderRequest(input: AgentTaskInput, history: readonly ProviderInputItem[], requestId: string): ProviderRequest {
  const capabilityInstructions = buildCapabilityInstructions(input.capabilities);
  const tools = buildGuiToolDefinitions(input.capabilities);
  const content: ProviderContent[] = [{ type: "text", text: JSON.stringify(buildTaskEnvelope(input)) }];
  for (const observation of input.observations) {
    if (observation.image) content.push({ type: "image", mediaType: observation.image.mediaType, dataBase64: observation.image.dataBase64 });
  }
  const currentMessage: ProviderInputItem = { role: "user", content };
  return {
    requestId,
    instructions: `${BASE_INSTRUCTIONS}\n${capabilityInstructions}`,
    input: [...history, currentMessage],
    tools,
    taskContext: {
      taskId: input.taskId,
      revision: input.revision,
      controlGeneration: input.controlGeneration,
      ...(input.observations[0] === undefined ? {} : { observation: { id: input.observations[0].id, summary: compactObservationSummary(input.observations[0].summary) } }),
    },
  };
}
function buildTaskEnvelope(input: AgentTaskInput): JsonObject {
  const memory = projectTaskMemory(input.memory, input.userRequest);
  return {
    taskId: input.taskId,
    revision: input.revision,
    controlGeneration: input.controlGeneration,
    userRequest: input.userRequest,
    facts: projectFactsForModel(input.facts),
    observations: input.observations.map(projectObservationForModel),
    ...(memory === undefined ? {} : { memory }),
  };
}

/**
 * Keep only the compact part of Agent memory that helps answer a follow-up.
 * Full browser bodies, screenshots, receipts, and approval bindings remain at
 * their owning boundaries; this projection is never a source of permission.
 */
export function projectTaskMemory(memory: AgentTaskMemory | undefined, currentRequest = ""): JsonObject | undefined {
  if (memory === undefined) return undefined;
  const current = compactMemoryText(currentRequest, 1_200);
  const originalRequest = compactMemoryText(memory.originalRequest, 1_200);
  const previousRequests = (memory.previousRequests ?? [])
    .map((request) => compactMemoryText(request, 800))
    .filter((request): request is string => request !== undefined && request.length > 0 && request !== current && request !== originalRequest)
    .slice(-3);
  const latestAnswer = memory.latestAnswer;
  const answerSourceUrl = latestAnswer?.sourceUrl === undefined ? undefined : safeMemoryUrl(latestAnswer.sourceUrl);
  const answer = latestAnswer === undefined ? undefined : {
    status: latestAnswer.status,
    summary: compactMemoryText(latestAnswer.summary, 1_600) ?? "",
    revision: latestAnswer.revision,
    ...(latestAnswer.observationId === undefined ? {} : { observationId: safeMemoryId(latestAnswer.observationId) }),
    ...(answerSourceUrl === undefined ? {} : { sourceUrl: answerSourceUrl }),
    ...(latestAnswer.sourceKind === undefined ? {} : { sourceKind: latestAnswer.sourceKind }),
  };
  const progress = compactMemoryText(memory.latestProgress, 500);
  // On the first turn the current request is already present.  Do not charge
  // the model for a duplicate copy; retain the original only once a revision
  // makes the current utterance shorter or otherwise different.
  const includeOriginal = originalRequest !== undefined && originalRequest !== current;
  if (!includeOriginal && previousRequests.length === 0 && answer === undefined && progress === undefined) return undefined;
  return {
    ...(includeOriginal ? { originalRequest } : {}),
    ...(previousRequests.length ? { previousRequests } : {}),
    ...(answer === undefined ? {} : { latestAnswer: answer }),
    ...(progress === undefined ? {} : { latestProgress: progress }),
  };
}

/**
 * Project one observation once.  `page:text` is promoted to `text` and is
 * removed from fields so the readable body cannot be charged twice in every
 * request.  Control metadata is compacted and bounded; the source observation
 * remains available to Host/Execution for evidence and replay.
 */
export function projectObservationForModel(observation: AgentObservation): JsonObject {
  const pageText = observationText(observation.fields);
  const allFields = Object.entries(observation.fields ?? {}).filter(([key]) => key !== "page:text");
  const selectedFields = allFields.slice(0, MAX_MODEL_CONTROLS).map(([key, value]) => [key, compactObservationField(value as JsonValue)] as const);
  const omitted = Math.max(0, allFields.length - selectedFields.length);
  const text = pageText === undefined ? undefined : pageText.slice(0, MAX_MODEL_TEXT_CHARS);
  const textTruncated = pageText !== undefined && pageText.length > MAX_MODEL_TEXT_CHARS;
  return {
    id: observation.id,
    summary: compactObservationSummary(observation.summary),
    complete: observation.complete,
    ...(text === undefined ? {} : { text, ...(textTruncated ? { textTruncated: true, textLength: pageText!.length } : {}) }),
    ...(selectedFields.length ? { fields: Object.fromEntries(selectedFields) } : {}),
    ...(omitted > 0 ? { omittedControlCount: omitted } : {}),
    ...(observation.image ? { screenshotAttached: true } : {}),
  };
}

function compactMemoryText(value: string | undefined, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  let clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim();
  if (!clean) return undefined;
  clean = clean
    .replace(/-----BEGIN[\s\S]*?-----END[^-]+-----/giu, "[redacted credential]")
    .replace(/((?:password|passwd|passcode|token|secret|api[_ -]?key|authorization|csrf|密码|口令|令牌|密钥)\s*(?:is|是|为|[:=])\s*)(?:Bearer\s+)?[^\s,，;；。.!！?？]+/giu, "$1[redacted]")
    .replace(/((?:password|passwd|passcode|token|secret|api[_ -]?key|口令|令牌|密钥)\s+)(?!(?:is|是|为)(?:\s|$))(?:Bearer\s+)?[^\s,，;；。.!！?？]+/giu, "$1[redacted]")
    .replace(/(Bearer\s+)[^\s,，;；]+/giu, "$1[redacted]");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function safeMemoryId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.:-]/gu, "_").slice(0, 180);
}

function safeMemoryUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`.slice(0, 500);
  } catch {
    return undefined;
  }
}

function compactObservationSummary(summary: string): string {
  const parts = summary.split(" · ");
  return parts.length >= 3 ? parts.slice(0, 3).join(" · ") : summary.slice(0, 500);
}

function compactObservationField(value: JsonValue): JsonValue {
  if (!isJsonObject(value)) return value;
  const keep = ["reference", "role", "name", "id", "type", "editable", "visible", "obstructed", "disabled", "value"];
  const result: JsonObject = {};
  for (const key of keep) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (key === "value" && typeof entry === "string" && entry.length > 300) result[key] = entry.slice(0, 300);
    else result[key] = entry;
  }
  return Object.keys(result).length ? result : value;
}

function observationText(fields: JsonObject | undefined): string | undefined {
  const page = fields?.["page:text"];
  if (!isJsonObject(page) || typeof page.value !== "string") return undefined;
  return page.value;
}

