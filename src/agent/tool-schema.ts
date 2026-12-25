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

const MODEL_PLAN_STEP_STATUSES = ["pending", "active", "done", "blocked"] as const;
const MODEL_MEMORY_KINDS = ["fact", "excerpt", "material", "source", "note"] as const;
const MODEL_MEMORY_SOURCE_KINDS = ["user", "approved", "current-observation", "authorized-screen", "model"] as const;

/** Build the only GUI tools visible to the model from the current backend. */
export function buildGuiToolDefinitions(capabilities: GuiBackendCapabilities): readonly ProviderToolDefinition[] {
  validateCapabilities(capabilities);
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
    "For a completed write request, propose the observed submit/send/save control as an act step with effect=commit. Never ask for approval or rejection in a clarify response; Review owns the approval card and the pause before dispatch.",
    "Do not use an unavailable action. Do not combine an approval decision with a GUI step.",
    "Plan and memory are optional fields on this same act call; they are task context only and never authorize execution. Use the current capability catalog for every GUI action, including desktop click, drag, press, type, scroll, or other dynamically advertised actions.",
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
      parameters: actSchema(capabilities),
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
      arguments: inputSchemaForAgent(action),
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
    const argumentFailure = validateJsonSchema(step.arguments, inputSchemaForValidation(capability), `step ${index + 1} arguments`);
    if (argumentFailure) return { ok: false, reason: argumentFailure };
    const focusFailure = validateFocusTarget(step, capability, index);
    if (focusFailure) return { ok: false, reason: focusFailure };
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
      offset: { type: "integer", minimum: 0, description: "Zero-based offset for the current narrow query; use only to continue a real result window." },
      includeScreenshot: { type: "boolean", description: "Request a screenshot only when text/structure cannot answer the question." },
      screenshotReason: { type: "string", description: "Why a screenshot is needed; required when includeScreenshot is true." },
      observationNote: { type: "string", maxLength: 240, description: "Optional one-sentence natural spoken Chinese note (soft target about 15-30 characters) only for a new user-relevant fact/progress visible in this observation and tied to the request. Use recent same-task scene/action context to avoid repeating a fact, but do not assume any phone playback history; omit when it is not clearly new. Avoid system times, session titles, UI enumerations, internal terms, plans, intended actions, reasoning, result claims, approvals, credentials, login codes, or message content." },
      plan: modelPlanSchema(),
      memory: modelMemorySchema(),
    },
    required: [],
  };
}

function actSchema(capabilities: GuiBackendCapabilities): JsonSchema {
  const actionNames = capabilities.actions.map((action) => action.name);
  const actionDescription = actionNames.length
    ? `Available action values: ${actionNames.join(", ")}.`
    : "No action values are currently available.";
  const variants = capabilities.actions.map((capability) => ({
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string", description: "Stable id within this proposal; omit to use the step position." },
      action: { const: capability.name },
      arguments: inputSchemaForAgent(capability),
      effect: { type: "string", enum: [...new Set(["unknown", ...capability.effects])] },
      target: targetSchema(capability.target, capability.coordinateSpace),
      expected: { type: "array", items: { type: "object", additionalProperties: false, properties: { description: { type: "string" } }, required: ["description"] } },
    },
    required: ["action", "arguments", "effect", "target"],
  }));
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      goals: { type: "array", items: { type: "string" }, maxItems: 8, description: "Stable user goals." },
      remaining: { type: "array", items: { type: "string" }, maxItems: 8, description: "Unfinished goals." },
      observationNote: { type: "string", maxLength: 240, description: "Optional one-sentence natural spoken Chinese note (soft target about 15-30 characters) only for a new user-relevant fact/progress visible in this observation and tied to the request. Use recent same-task scene/action context to avoid repeating a fact, but do not assume any phone playback history; omit when it is not clearly new. Avoid system times, session titles, UI enumerations, internal terms, plans, intended actions, reasoning, result claims, approvals, credentials, login codes, or message content." },
      plan: modelPlanSchema(),
      memory: modelMemorySchema(),
      steps: {
        type: "array",
        minItems: 1,
        description: "Ordered steps. Each is checked against the live backend before execution.",
        items: variants.length ? { anyOf: variants } : { type: "object", additionalProperties: false },
      },
    },
    required: ["steps"],
  };
}

function modelPlanSchema(): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["merge", "replace"], description: "Merge by step id, or replace the whole plan after a correction." },
      goal: { type: "string", maxLength: 600 },
      current: { type: "string", maxLength: 240 },
      steps: {
        type: "array",
        maxItems: 12,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, maxLength: 120 },
            label: { type: "string", minLength: 1, maxLength: 240 },
            status: { type: "string", enum: MODEL_PLAN_STEP_STATUSES },
            note: { type: "string", maxLength: 320 },
          },
          required: ["id", "label"],
        },
      },
      remaining: { type: "array", maxItems: 8, items: { type: "string", maxLength: 240 } },
      remove: { type: "array", maxItems: 12, items: { type: "string", minLength: 1, maxLength: 120 } },
    },
    required: [],
  };
}

function modelMemorySchema(): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["merge", "replace"], description: "Merge by entry id, or replace the bounded task memory after a correction." },
      entries: {
        type: "array",
        maxItems: 16,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, maxLength: 120 },
            text: { type: "string", minLength: 1, maxLength: 800 },
            kind: { type: "string", enum: MODEL_MEMORY_KINDS },
            source: { type: "string", maxLength: 300, description: "Public/human-readable provenance only; never a credential or handle." },
            sourceKind: { type: "string", enum: MODEL_MEMORY_SOURCE_KINDS },
          },
          required: ["id", "text"],
        },
      },
      remove: { type: "array", maxItems: 16, items: { type: "string", minLength: 1, maxLength: 120 } },
    },
    required: [],
  };
}

function targetSchema(mode: GuiActionCapability["target"], coordinateSpace?: string): JsonSchema {
  const properties = {
    description: { type: "string" },
    reference: { type: "string" },
    coordinates: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
  };
  if (mode === "none") {
    return {
      type: "object",
      description: "This action is not tied to a currently observed target.",
      additionalProperties: false,
      properties: { description: properties.description },
      required: [],
    };
  }
  if (mode === "dual") {
    const endpoint: JsonSchema = coordinateSpace === undefined
      ? { type: "object", additionalProperties: false, properties, required: [] }
      : {
          type: "object",
          additionalProperties: false,
          properties: { description: properties.description, coordinates: properties.coordinates },
          required: ["coordinates"],
          description: `Current endpoint in ${coordinateSpace}; provide coordinates once here.`,
        };
    return {
      type: "object",
      description: coordinateSpace === undefined
        ? "Two current targets from the latest observation; both endpoints are checked before dispatch."
        : `Two current physical endpoints in ${coordinateSpace}; do not duplicate them in action arguments.`,
      additionalProperties: false,
      properties: { from: endpoint, to: endpoint },
      required: ["from", "to"],
    };
  }
  if (mode === "either") {
    const referenceTarget = {
      type: "object",
      additionalProperties: false,
      properties: { description: properties.description, reference: properties.reference },
      required: ["reference"],
    };
    const coordinateTarget = {
      type: "object",
      additionalProperties: false,
      properties: { description: properties.description, coordinates: properties.coordinates },
      required: ["coordinates"],
    };
    return {
      type: "object",
      description: "Current target from the latest observation; provide either a backend reference or finite coordinates, never both.",
      oneOf: [referenceTarget, coordinateTarget],
    };
  }
  if (mode === "reference") {
    return {
      type: "object",
      description: "Current target from the latest observation; use its backend reference.",
      additionalProperties: false,
      properties: { description: properties.description, reference: properties.reference },
      required: ["reference"],
    };
  }
  return {
    type: "object",
    description: "Current target from the latest observation; use finite physical coordinates.",
    additionalProperties: false,
    properties: { description: properties.description, coordinates: properties.coordinates },
    required: ["coordinates"],
  };
}

function describeAction(action: GuiActionCapability): string {
  const effectText = action.effects.length ? action.effects.join(", ") : "unknown";
  const focusDescription = focusModeDescription(action);
  return `- ${action.name}: ${action.description}${focusDescription} (effects: ${effectText}; target: ${action.target}; arguments: ${JSON.stringify(inputSchemaForAgent(action))})`;
}

/**
 * Some desktop drivers expose a focused-input rung through the ordinary
 * `type` capability. Keep the relation in the generic Agent boundary instead
 * of making the model guess how `focus` relates to the target object.
 */
function focusModeDescription(action: GuiActionCapability): string {
  if (!hasFocusMode(action)) return "";
  return " For focus=current use target.reference=current-focus and omit coordinates; for focus=point provide one point in target.coordinates.";
}

function hasFocusMode(action: GuiActionCapability): boolean {
  const properties = action.inputSchema.properties;
  if (!isJsonObject(properties)) return false;
  const focus = properties.focus;
  if (!isJsonObject(focus) || !Array.isArray(focus.enum)) return false;
  return focus.enum.includes("current") || focus.enum.includes("point");
}

/** Make focused desktop input alternatives explicit in the model schema. */
function inputSchemaForAgent(action: GuiActionCapability): JsonSchema {
  const inputSchema = inputSchemaForValidation(action);
  if (!hasFocusMode(action)) return inputSchema;
  const properties = isJsonObject(inputSchema.properties) ? inputSchema.properties : {};
  const baseProperties = Object.fromEntries(Object.entries(properties).filter(([key]) => key !== "focus" && key !== "x" && key !== "y"));
  const baseRequired = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((key): key is string => typeof key === "string" && key !== "focus" && key !== "x" && key !== "y")
    : [];
  return {
    oneOf: [
      {
        type: "object",
        additionalProperties: false,
        properties: { ...baseProperties, focus: { const: "current" } },
        required: [...baseRequired, "focus"],
      },
      {
        type: "object",
        additionalProperties: false,
        properties: { ...baseProperties, focus: { const: "point" } },
        required: [...baseRequired, "focus"],
      },
    ],
    description: "Use focus=current with target.reference=current-focus, or focus=point with one coordinate source.",
  };
}

function inputSchemaForValidation(action: GuiActionCapability): JsonSchema {
  if (action.target !== "dual" || action.coordinateSpace === undefined || !isJsonObject(action.inputSchema)) return action.inputSchema;
  const required = Array.isArray(action.inputSchema.required)
    ? action.inputSchema.required.filter((key): key is string => typeof key === "string" && !["fromX", "fromY", "toX", "toY"].includes(key))
    : undefined;
  return required === undefined ? action.inputSchema : { ...action.inputSchema, required };
}

function validateFocusTarget(step: ActProposal["steps"][number], capability: GuiActionCapability, index: number): string | undefined {
  if (!hasFocusMode(capability)) return undefined;
  const args = step.arguments;
  const focus = args.focus;
  const x = args.x;
  const y = args.y;
  const hasArgumentPoint = x !== undefined || y !== undefined;
  const hasCompleteArgumentPoint = typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y);
  const hasTargetPoint = Array.isArray(step.target.coordinates);
  if (hasArgumentPoint && !hasCompleteArgumentPoint) return `step ${index + 1} focus coordinates need both arguments.x and arguments.y`;
  if (hasArgumentPoint && hasTargetPoint) return `step ${index + 1} must provide the focus point in arguments.x/y or target.coordinates, not both`;
  if (focus === "current") {
    if (step.target.reference !== "current-focus") return `step ${index + 1} focus=current requires target.reference=current-focus`;
    if (hasArgumentPoint || hasTargetPoint) return `step ${index + 1} focus=current must not include coordinates`;
  }
  if (focus === "point" && !hasCompleteArgumentPoint && !hasTargetPoint) return `step ${index + 1} focus=point needs one coordinate point`;
  if (step.target.reference === "current-focus" && focus !== "current") return `step ${index + 1} target.reference=current-focus requires focus=current`;
  return undefined;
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
  const hasReference = typeof target.reference === "string" && Boolean(target.reference.trim());
  const hasCoordinates = Array.isArray(target.coordinates) && target.coordinates.length === 2 && target.coordinates.every((value) => Number.isFinite(value));
  const hasEndpoints = target.from !== undefined || target.to !== undefined;
  if (capability.target === "none") return hasReference || hasCoordinates || hasEndpoints ? `step ${index + 1} must not include a target for ${capability.name}` : undefined;
  if (capability.target === "reference" && !hasReference) return `step ${index + 1} needs the backend reference target`;
  if (capability.target === "reference" && (hasCoordinates || hasEndpoints)) return `step ${index + 1} must not include coordinates or endpoints for ${capability.name}`;
  if (capability.target === "coordinates" && !hasCoordinates) return `step ${index + 1} needs finite coordinate target`;
  if (capability.target === "coordinates" && (hasReference || hasEndpoints)) return `step ${index + 1} must not include a reference or endpoints for ${capability.name}`;
  if (capability.target === "dual") {
    const from = target.from;
    const to = target.to;
    const validEndpoint = (value: unknown): boolean => isJsonObject(value) && (capability.coordinateSpace !== undefined
      ? Array.isArray(value.coordinates) && value.coordinates.length === 2 && value.coordinates.every((entry) => typeof entry === "number" && Number.isFinite(entry))
      : typeof value.reference === "string" && Boolean(value.reference.trim()) || Array.isArray(value.coordinates) && value.coordinates.length === 2 && value.coordinates.every((entry) => typeof entry === "number" && Number.isFinite(entry)));
    if (!validEndpoint(from) || !validEndpoint(to) || hasReference || hasCoordinates) return `step ${index + 1} needs two reference or coordinate endpoints for ${capability.name}`;
    return undefined;
  }
  if (capability.target === "either" && hasEndpoints) return `step ${index + 1} needs a single reference or coordinate target for ${capability.name}`;
  if (capability.target === "either" && !hasReference && !hasCoordinates) return `step ${index + 1} needs a reference or coordinate target`;
  if (capability.target === "either" && hasReference && hasCoordinates) return `step ${index + 1} must choose either a reference or coordinate target for ${capability.name}`;
  return undefined;
}

function validateJsonSchema(value: unknown, schema: JsonObject, path: string): string | undefined {
  const expectedType = schema.type;
  if (typeof expectedType === "string" && !matchesJsonType(value, expectedType)) return `${path} must be ${expectedType}`;
  if (Array.isArray(expectedType) && !expectedType.some((entry) => typeof entry === "string" && matchesJsonType(value, entry))) return `${path} has an invalid type`;
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => stableJson(candidate) === stableJson(value))) return `${path} is not one of the allowed values`;
  if (schema.const !== undefined && stableJson(schema.const) !== stableJson(value)) return `${path} must equal the capability constant`;
  if (Array.isArray(schema.oneOf) && !schema.oneOf.some((candidate) => isJsonObject(candidate) && validateJsonSchema(value, candidate, path) === undefined)) return `${path} does not match the capability schema`;
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((candidate) => isJsonObject(candidate) && validateJsonSchema(value, candidate, path) === undefined)) return `${path} does not match the capability schema`;
  if (isJsonObject(value) && (expectedType === undefined || expectedType === "object")) {
    const properties = isJsonObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required.filter((entry): entry is string => typeof entry === "string") : [];
    for (const key of required) if (!(key in value)) return `${path}.${key} is required by the capability`;
    for (const [key, entry] of Object.entries(value)) {
      const childSchema = properties[key];
      if (childSchema !== undefined && isJsonObject(childSchema)) {
        const failure = validateJsonSchema(entry, childSchema, `${path}.${key}`);
        if (failure) return failure;
      } else if (schema.additionalProperties === false) {
        return `${path}.${key} is not declared by the capability`;
      } else if (isJsonObject(schema.additionalProperties)) {
        const failure = validateJsonSchema(entry, schema.additionalProperties, `${path}.${key}`);
        if (failure) return failure;
      }
    }
  }
  if (Array.isArray(value) && isJsonObject(schema.items)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${path} has too few items`;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${path} has too many items`;
    for (const [index, entry] of value.entries()) {
      const failure = validateJsonSchema(entry, schema.items, `${path}[${index}]`);
      if (failure) return failure;
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return `${path} is shorter than the capability allows`;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${path} is longer than the capability allows`;
    if (typeof schema.pattern === "string") {
      try { if (!new RegExp(schema.pattern, "u").test(value)) return `${path} does not match the capability pattern`; } catch { return `${path} has an invalid capability pattern`; }
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path} is below the capability minimum`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path} is above the capability maximum`;
  }
  return undefined;
}

function matchesJsonType(value: unknown, type: string): boolean {
  if (type === "object") return isJsonObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isSafeInteger(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "null") return value === null;
  return true;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isJsonObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

