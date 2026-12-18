import {
  type AgentTaskInput,
} from "./contracts.js";
import { buildCapabilityInstructions, buildGuiToolDefinitions } from "./tool-schema.js";
import {
  type JsonObject,
  isJsonObject,
  type ProviderContent,
  type ProviderInputItem,
  type ProviderRequest,
} from "../provider/contracts.js";

const BASE_INSTRUCTIONS = [
  "You are the Lightspeaker GUI decision model.",
  "You may use only the offered observe and act GUI tools. Never invent another tool, browser API, site rule, selector, or approval path.",
  "Use observe to obtain only the evidence needed for the current user request. Request a screenshot only when text or structured evidence cannot answer the question.",
  "An observation field named text (also mirrored as page:text) is the current page's readable body text. When it contains the requested facts and the page URL, use it as evidence and return finish; do not act or observe again merely to reread the same page.",
  "For a read-only request, do not click cookie-consent, privacy, notification, preference, or dismissal controls; they are unrelated side effects, not evidence. Do not put such a control before a useful read-navigation step. Prefer the smallest currently observed link or other action whose effect is read, and finish from the resulting body text.",
  "Never repeat an identical observe request after an unchanged tool result. If another observation would add no new evidence, finish with the verified/uncertain facts or ask one focused clarification.",
  "Use one act call for an ordered set of related steps when the current live observation supports them. Each step must state its target and effect (read, draft, commit, or unknown). Execution may stop after any step and will re-check the live target.",
  "An effect declaration is not approval. The program, Review, Execution, and Verifier—not you—decide whether a step is allowed, whether a write was dispatched, and whether a business result is verified.",
  "Do not claim that a click, submission, send, or save succeeded merely because you proposed it or received a driver acknowledgement. Report only evidence supplied by the latest observation/result.",
  "If an object, field, consequence, or user choice is missing or ambiguous, return a structured clarify decision. If the current facts are complete, return a structured finish decision whose summary distinguishes verified, unverified, and conflicting items.",
].join("\n");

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
  };
}
function buildTaskEnvelope(input: AgentTaskInput): JsonObject {
  return {
    taskId: input.taskId,
    revision: input.revision,
    controlGeneration: input.controlGeneration,
    userRequest: input.userRequest,
    facts: input.facts.map((fact) => ({ key: fact.key, value: fact.value, ...(fact.source ? { source: fact.source } : {}) })),
    observations: input.observations.map((observation) => ({
      id: observation.id,
      summary: observation.summary,
      complete: observation.complete,
      ...(observationText(observation.fields) === undefined ? {} : { text: observationText(observation.fields) }),
      ...(observation.fields ? { fields: observation.fields } : {}),
      ...(observation.image ? { screenshotAttached: true } : {}),
    })),
  };
}

function observationText(fields: JsonObject | undefined): string | undefined {
  const page = fields?.["page:text"];
  if (!isJsonObject(page) || typeof page.value !== "string") return undefined;
  return page.value;
}

