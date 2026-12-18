import { type AgentObservation, type AgentTaskInput } from "./contracts.js";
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
  "An observation field named text is the current page's readable body text. When it contains the requested facts and the page URL, use it as evidence and return finish; do not act or observe again merely to reread the same page.",
  "For a read-only request, do not click cookie-consent, privacy, notification, preference, or dismissal controls; they are unrelated side effects, not evidence. Do not put such a control before a useful read-navigation step. Prefer the smallest currently observed link or other action whose effect is read, and finish from the resulting body text.",
  "Never repeat an identical observe request after an unchanged tool result. If another observation would add no new evidence, finish with the verified/uncertain facts or ask one focused clarification.",
  "Use one act call for an ordered set of related steps when the current live observation supports them. Each step must state its target and effect (read, draft, commit, or unknown). Execution may stop after any step and will re-check the live target.",
  "An effect declaration is not approval. The program, Review, Execution, and Verifier—not you—decide whether a step is allowed, whether a write was dispatched, and whether a business result is verified.",
  "Never use a clarify decision to ask for approval, rejection, phone confirmation, or permission to send/submit/save. Approval is a Host Review state, not missing user information. When the required write fields are complete and the current submit/send/save control is observed, propose an act step with effect=commit; Review will create the real approval card and pause before dispatch. A plain user reply never approves a write.",
  "If a write was rejected, blocked, or not independently verified, report that fact as partial/blocked or ask only for the missing business field. Do not turn an incomplete write into a website/source-search question, and do not claim success from a draft, a model statement, or a browser acknowledgement.",
  "Do not claim that a click, submission, send, or save succeeded merely because you proposed it or received a driver acknowledgement. Report only evidence supplied by the latest observation/result.",
  "If an object, field, consequence, or user choice is missing or ambiguous, return a structured clarify decision. If the current facts are complete, return a structured finish decision whose summary distinguishes verified, unverified, and conflicting items.",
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
  return {
    taskId: input.taskId,
    revision: input.revision,
    controlGeneration: input.controlGeneration,
    userRequest: input.userRequest,
    facts: projectFactsForModel(input.facts),
    observations: input.observations.map(projectObservationForModel),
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

