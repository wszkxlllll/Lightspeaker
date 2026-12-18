import {
  type ActProposal,
  type ActionEffect,
  type GuiActionCapability,
  type GuiBackendCapabilities,
  type JsonObject,
  type JsonSchema,
  type ProviderToolDefinition,
  isJsonObject,
} from "../provider/contracts.js";

export const GUI_TOOL_NAMES = ["observe", "act"] as const;

/** Build the only GUI tools visible to the model from the current backend. */
export function buildGuiToolDefinitions(capabilities: GuiBackendCapabilities): readonly ProviderToolDefinition[] {
  validateCapabilities(capabilities);
  const actionNames = capabilities.actions.map((action) => action.name);
  const actionCatalog = capabilities.actions.length
    ? capabilities.actions.map(describeAction).join("\n")
    : "No action capabilities are currently available; use observe or ask for clarification.";
  const observeDescription = [
    "Read the currently authorized GUI environment. Use the narrowest useful scope and query.",
    "Set includeScreenshot only when text/structured evidence is insufficient; explain why.",
    "This is observation only and cannot submit, approve, or change a record.",
    capabilities.observe.description ?? "",
    `Available scopes: ${capabilities.observe.scopes.join(", ") || "none"}.`,
    `Text=${capabilities.observe.supportsText ? "yes" : "no"}; structured=${capabilities.observe.supportsStructured ? "yes" : "no"}; screenshot=${capabilities.observe.supportsScreenshot ? "yes" : "no"}.`,
  ].filter(Boolean).join(" ");
  const actDescription = [
    "Propose one or more ordered GUI steps. The executor may stop after any step and must re-check the live target before input.",
    "Each step must include action, arguments, target, and an effect declaration (read, draft, commit, or unknown).",
    "The effect is only the model's declaration; it is not approval and cannot authorize a driver call or a success claim.",
    "Do not use an unavailable action. Do not combine an approval decision with a GUI step.",
    "Current backend action capabilities:",
    actionCatalog,
  ].join(" ");
  return Object.freeze([
    Object.freeze({
      type: "function" as const,
      name: "observe" as const,
      description: observeDescription,
      parameters: observeSchema(capabilities),
    }),
    Object.freeze({
      type: "function" as const,
      name: "act" as const,
      description: actDescription,
      parameters: actSchema(actionNames),
    }),
  ]);
}
/** Dynamic instructions intentionally describe capabilities, not websites. */
export function buildCapabilityInstructions(capabilities: GuiBackendCapabilities): string {
  validateCapabilities(capabilities);
  const actions = capabilities.actions.length
    ? capabilities.actions.map((action) => JSON.stringify({
      name: action.name,
      description: action.description,
      effects: action.effects,
      target: action.target,
      coordinateSpace: action.coordinateSpace,
      arguments: action.inputSchema,
    })).join("\n")
    : "(none)";
  const screenshot = capabilities.observe.supportsScreenshot
    ? `Screenshots are available on request${capabilities.observe.screenshotDescription ? `: ${capabilities.observe.screenshotDescription}` : ""}.`
    : "Screenshots are not available; do not pretend to have seen pixels.";
  return [
    "Current GUI capability contract (generated from the active backend):",
    `observe scopes=${capabilities.observe.scopes.join(", ") || "none"}; text=${capabilities.observe.supportsText}; structured=${capabilities.observe.supportsStructured}; screenshot=${capabilities.observe.supportsScreenshot}.`,
    screenshot,
    "Actions are capability names, not site rules. The executor and Review decide whether an effect is safe and permitted.",
    "Available actions:",
    actions,
  ].join("\n");
}

export interface ProposalValidation {
  readonly ok: true;
}

export interface ProposalValidationFailure {
  readonly ok: false;
  readonly reason: string;
}

export function validateActProposal(proposal: ActProposal, capabilities: GuiBackendCapabilities): ProposalValidation | ProposalValidationFailure {
  validateCapabilities(capabilities);
  if (proposal.steps.length === 0) return { ok: false, reason: "act proposal has no steps" };
  const seenIds = new Set<string>();
  for (const [index, step] of proposal.steps.entries()) {
    if (seenIds.has(step.id)) return { ok: false, reason: `duplicate step id: ${step.id}` };
    seenIds.add(step.id);
    const capability = capabilities.actions.find((entry) => entry.name === step.action);
    if (!capability) return { ok: false, reason: `action is unavailable: ${step.action}` };
    // `unknown` is an explicit fail-closed declaration. It must remain
    // representable even when the backend has enumerated more specific
    // possible effects; Review will decide whether local evidence can refine
    // it, never the model.
    if (step.effect !== "unknown" && !capability.effects.includes(step.effect)) return { ok: false, reason: `effect ${step.effect} is not offered for ${step.action}` };
    if (!isJsonObject(step.arguments)) return { ok: false, reason: `step ${index + 1} arguments must be an object` };
    const targetFailure = validateTarget(step.target, capability, index);
    if (targetFailure) return { ok: false, reason: targetFailure };
  }
  return { ok: true };
}

function observeSchema(capabilities: GuiBackendCapabilities): JsonSchema {
  const scopes = capabilities.observe.scopes.length ? capabilities.observe.scopes : ["focused"];
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", description: "Narrow question or field to inspect; omit for the focused context." },
      scope: { type: "string", enum: scopes, description: "Smallest authorized observation scope." },
      includeScreenshot: { type: "boolean", description: "Request a screenshot only when text/structure cannot answer the question." },
      screenshotReason: { type: "string", description: "Why a screenshot is needed; required when includeScreenshot is true." },
    },
    required: [],
  };
}

function actSchema(actionNames: readonly string[]): JsonSchema {
  const actionDescription = actionNames.length
    ? `Available action values: ${actionNames.join(", ")}.`
    : "No action values are currently available.";
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        description: "Ordered steps. Each is checked against the live backend before execution.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", description: "Stable id within this proposal; omit to use the step position." },
            action: { type: "string", ...(actionNames.length ? { enum: actionNames } : {}), description: actionDescription },
            arguments: { type: "object", description: "Arguments matching the selected capability's input schema." },
            effect: { type: "string", enum: ["read", "draft", "commit", "unknown"], description: "Expected consequence declaration; never an approval." },
            target: {
              type: "object",
              description: "Current target reference or coordinates; do not copy stale coordinates across observations.",
              additionalProperties: false,
              properties: {
                description: { type: "string" },
                reference: { type: "string" },
                coordinates: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
              },
            },
            expected: { type: "array", items: { type: "string" }, description: "Optional state to check after this step." },
          },
          required: ["action", "arguments", "effect", "target"],
        },
      },
    },
    required: ["steps"],
  };
}

function describeAction(action: GuiActionCapability): string {
  const effectText = action.effects.length ? action.effects.join(", ") : "unknown";
  return `- ${action.name}: ${action.description} (effects: ${effectText}; target: ${action.target}; arguments: ${JSON.stringify(action.inputSchema)})`;
}

function validateCapabilities(capabilities: GuiBackendCapabilities): void {
  if (!capabilities || !capabilities.observe) throw new Error("GUI capability catalog must include observe");
  const names = new Set<string>();
  for (const action of capabilities.actions) {
    if (!action.name.trim()) throw new Error("GUI action capability needs a name");
    if (action.name === "observe" || action.name === "act") throw new Error("GUI actions may not shadow observe or act");
    if (names.has(action.name)) throw new Error(`Duplicate GUI action capability: ${action.name}`);
    names.add(action.name);
    if (!action.description.trim()) throw new Error(`GUI action capability ${action.name} needs a description`);
    if (!isJsonObject(action.inputSchema)) throw new Error(`GUI action capability ${action.name} needs an object schema`);
    if (action.effects.some((effect) => !["read", "draft", "commit", "unknown"].includes(effect))) throw new Error(`GUI action capability ${action.name} has an invalid effect`);
  }
}

function validateTarget(target: ActProposal["steps"][number]["target"], capability: GuiActionCapability, index: number): string | undefined {
  const hasReference = Boolean(target.reference?.trim());
  const hasCoordinates = Array.isArray(target.coordinates) && target.coordinates.length === 2 && target.coordinates.every((value) => Number.isFinite(value));
  if (capability.target === "none") return undefined;
  if (capability.target === "reference" && !hasReference) return `step ${index + 1} needs the backend reference target`;
  if (capability.target === "coordinates" && !hasCoordinates) return `step ${index + 1} needs finite coordinate target`;
  if (capability.target === "either" && !hasReference && !hasCoordinates) return `step ${index + 1} needs a reference or coordinate target`;
  return undefined;
}

