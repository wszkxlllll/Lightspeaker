import { createHash } from "node:crypto";
import type { TaskView } from "./contracts.js";
import type { ExperienceHint } from "../shared/experience.js";
import type { ExperienceCore } from "../experience/core.js";
import {
  EXPERIENCE_VERSION,
  type ExperienceIntent,
  type ExperienceQuery,
  type ExperienceRunInput,
  type ExperienceSuggestion,
  type ExperienceStageEvidenceInput,
} from "../experience/contracts.js";
import type { ExperiencePort, ExperienceRecordResult, ExperienceScopeKey, ExperienceStageEvidence } from "./experience-port.js";

/** Explicit profile resolver supplied by Host composition or management. */
export type ExperienceScopeResolver = NonNullable<ExperiencePort["resolveScope"]>;

export interface ExperienceAdapterOptions {
  readonly core: Pick<ExperienceCore, "learn" | "retrieve">;
  /** A boolean or a local management-owned switch; false is the default. */
  readonly enabled: boolean | (() => boolean);
  /** Optional lifecycle generation shared with management mutations. */
  readonly generation?: () => number;
  /** Must resolve a persistent profile/environment/source, never pairingId alone. */
  readonly resolveScope: ExperienceScopeResolver;
  /** Optional core-owned summarizer; without it the safe generic fallback is used. */
  readonly summarizeRun?: (input: {
    readonly task: TaskView;
    readonly scope: ExperienceScopeKey;
    readonly sourceOrigin: string;
    readonly stages: readonly ExperienceStageEvidence[];
  }) => Promise<ExperienceRunInput | undefined> | ExperienceRunInput | undefined;
}

/**
 * Connects the independent hash-only ExperienceCore to the Host runtime.
 * This adapter is the only place that turns a successful Task view into the
 * core's normalized run/query contract. It does not inspect controls, values,
 * approvals, receipts, or old answers.
 */
export function createExperienceAdapter(options: ExperienceAdapterOptions): ExperiencePort {
  const isEnabled = () => typeof options.enabled === "function" ? options.enabled() : options.enabled;
  return {
    get enabled() { return isEnabled(); },
    get generation() { return options.generation?.(); },
    async resolveScope(input) {
      if (!isEnabled()) return undefined;
      const scope = await options.resolveScope(input);
      return isExperienceScope(scope) ? scope : undefined;
    },
    async validateTask(input) {
      if (!isEnabled()) return false;
      const resolved = await options.resolveScope({ taskId: input.taskId, pairingId: input.pairingId, task: input.task });
      return isExperienceScope(resolved) && sameScope(resolved, input.scope);
    },
    bindTask() {},
    async hintsForTask(input) {
      if (!isEnabled() || input.signal.aborted) return [];
      const generation = options.generation?.();
      const scope = input.scope;
      if (!scope) return [];
      if (input.pairingId !== undefined && !(await this.validateTask?.({ taskId: input.task.taskId, pairingId: input.pairingId, task: input.task, scope }) ?? false)) return [];
      const intent = deriveIntent(input.task.userRequest);
      if (!hasIntentFeatures(input.task.userRequest)) return [];
      const query: ExperienceQuery = { version: EXPERIENCE_VERSION, ...scope, intent, limit: 3 };
      const suggestions = await options.core.retrieve(query);
      if (!isEnabled() || (generation !== undefined && options.generation?.() !== generation)) return [];
      if (input.pairingId !== undefined && !(await this.validateTask?.({ taskId: input.task.taskId, pairingId: input.pairingId, task: input.task, scope }) ?? false)) return [];
      return suggestions.map((suggestion) => hintFromSuggestion(suggestion, scope, intent));
    },
    async recordSuccess(input) {
      if (!isEnabled()) return skipped("experience_disabled");
      if (input.generation !== undefined && options.generation?.() !== input.generation) return skipped("experience_generation_changed");
      const scope = input.scope;
      if (!scope) return skipped("experience_scope_missing");
      if (input.pairingId !== undefined && !(await this.validateTask?.({ taskId: input.task.taskId, pairingId: input.pairingId, task: input.task, scope }) ?? false)) return skipped("pairing_not_active");
      if (input.task.scope?.maxEffect !== "read" || asRecord(input.task.lastResult)?.outcome !== "succeeded") return skipped("read_only_success_required");
      if (!hasIntentFeatures(input.task.userRequest)) return skipped("intent_features_missing");
      // The source is part of the durable scope. Never learn a result whose
      // public origin does not match the explicitly allowed source.
      if (input.sourceOrigin === undefined || !samePublicSource(input.sourceOrigin, scope.sourceId)) return skipped("public_source_mismatch");
      const stages = normalizeStageEvidence(input.stages);
      if (stages === undefined) return skipped("verified_read_stages_missing");
      const run = options.summarizeRun === undefined
        ? {
            version: EXPERIENCE_VERSION,
            ...scope,
            intent: deriveIntent(input.task.userRequest),
            outcome: "succeeded" as const,
            stages,
            revision: input.task.revision,
            evidenceRevision: input.task.revision,
            controlGeneration: input.task.controlGeneration,
            evidenceControlGeneration: input.task.controlGeneration,
            taskId: input.task.taskId,
            ...(input.pairingId === undefined ? {} : { sessionId: input.pairingId }),
          }
        : await options.summarizeRun({ task: input.task, scope, sourceOrigin: input.sourceOrigin, stages: input.stages ?? [] });
      if (run === undefined) return skipped("experience_summary_missing");
      if (!isEnabled() || (input.generation !== undefined && options.generation?.() !== input.generation)) return skipped("experience_generation_changed");
      if (input.pairingId !== undefined && !(await this.validateTask?.({ taskId: input.task.taskId, pairingId: input.pairingId, task: input.task, scope }) ?? false)) return skipped("pairing_not_active");
      const guardedRun = input.pairingId === undefined || run.sessionId !== undefined ? run : { ...run, sessionId: input.pairingId };
      const learned = await options.core.learn(guardedRun);
      return { status: learned.status, ...(learned.reason === undefined ? {} : { reason: learned.reason }) };
    },
    close() {},
  };
}

function skipped(reason: string): ExperienceRecordResult {
  return { status: "skipped", reason };
}

/** Small deterministic intent vocabulary; never persists the user's text. */
export function deriveIntent(request: string | undefined): ExperienceIntent {
  const raw = collectIntentFeatures(request);
  const features = toIntentTokens(raw);
  const facets = features.length ? features : [featureToken("empty")];
  const familySeed = raw.words.length > 0 ? [...raw.words].sort((left, right) => right.length - left.length || left.localeCompare(right))[0] : "query";
  return { family: raw.words.length > 0 ? featureToken(familySeed) : "intent-query", facets };
}

function hintFromSuggestion(suggestion: ExperienceSuggestion, scope: ExperienceScopeKey, intent: ExperienceIntent): ExperienceHint {
  const stages = suggestion.stages.map((stage) => stage.action).join(" → ");
  const sourceOrigin = publicOrigin(scope.sourceId);
  return {
    intent: "相近的只读查询",
    method: stages ? `先观察当前公开页面，再按当前页面支持的 ${stages} 方法读取结果；每步仍需现场复查。` : "观察当前公开页面并读取当前可见结果；每步仍需现场复查。",
    ...(sourceOrigin === undefined ? {} : { sourceOrigin }),
  };
}

function isExperienceScope(value: unknown): value is ExperienceScopeKey {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return ["authorizationSubject", "backendId", "sourceId"].every((key) => {
    const item = record[key];
    return typeof item === "string" && item.trim().length > 0 && item.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(item);
  });
}

function publicOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function samePublicSource(left: string, right: string): boolean {
  const leftOrigin = publicOrigin(left);
  const rightOrigin = publicOrigin(right);
  return leftOrigin !== undefined && rightOrigin !== undefined && leftOrigin === rightOrigin;
}

function sameScope(left: ExperienceScopeKey, right: ExperienceScopeKey): boolean {
  return left.authorizationSubject === right.authorizationSubject
    && left.backendId === right.backendId
    && left.sourceId === right.sourceId;
}

// Core accepts at most 16 facets. Keep a smaller, phrase-first projection so
// generic page prose cannot crowd out the discriminative English tokens and
// Chinese bigrams that define the user's intent.
const MAX_INTENT_FEATURES = 8;
const GENERIC_WORDS = new Set([
  "please", "help", "me", "find", "search", "look", "up", "show", "tell", "get", "read", "check", "query",
  "the", "a", "an", "to", "for", "of", "in", "on", "at", "is", "are", "what", "where", "which", "current", "now", "again",
]);
const GENERIC_CJK_PHRASES = [
  "请", "在", "帮我", "查找", "查询", "一下", "目前", "当前", "现在", "再次", "一个", "这个", "的", "了", "吗", "呢", "吧", "是否", "如何", "哪里", "什么",
];

function hasIntentFeatures(request: string | undefined): boolean {
  return intentFeatures(request).length > 0;
}

function intentFeatures(request: string | undefined): string[] {
  return toIntentTokens(collectIntentFeatures(request));
}

function toIntentTokens(raw: { readonly words: readonly string[]; readonly phrases: readonly string[]; readonly chars: readonly string[] }): string[] {
  const ordered = raw.words.length > 0 ? [...raw.words, ...raw.phrases, ...raw.chars] : [...raw.chars, ...raw.phrases];
  const rawFeatures = [...new Set(ordered)].slice(0, MAX_INTENT_FEATURES);
  return rawFeatures.map(featureToken).sort();
}

function collectIntentFeatures(request: string | undefined): { readonly words: string[]; readonly phrases: string[]; readonly chars: string[] } {
  const text = typeof request === "string" ? request.toLowerCase() : "";
  const wordFeatures: string[] = [];
  const phraseFeatures: string[] = [];
  const charFeatures: string[] = [];
  for (const match of text.matchAll(/[a-z]{2,}/gu)) {
    const token = stemGenericWord(match[0]);
    if (token && !GENERIC_WORDS.has(token)) wordFeatures.push(token);
  }
  const cjkRuns = text.match(/[\u3400-\u9fff]+/gu) ?? [];
  for (const run of cjkRuns) {
    let clean = run.replace(/官网|官方/gu, "");
    for (const phrase of GENERIC_CJK_PHRASES) clean = clean.replaceAll(phrase, "");
    if (clean.length === 0) continue;
    for (let index = 0; index + 1 < clean.length; index += 1) phraseFeatures.push(clean.slice(index, index + 2));
    for (const char of clean) charFeatures.push(char);
  }
  return { words: wordFeatures.sort(), phrases: phraseFeatures.sort(), chars: [...new Set(charFeatures)] };
}

function stemGenericWord(value: string): string {
  return value
    .replace(/(?:ing|ed|es|s)$/u, "")
    .replace(/[^a-z]/gu, "")
    .slice(0, 40);
}

function featureToken(value: string): string {
  return `f${createHash("sha256").update(`lightspeaker-intent:v1:${value}`, "utf8").digest("hex").slice(0, 20)}`;
}

function normalizeStageEvidence(evidence: readonly ExperienceStageEvidence[] | undefined): ExperienceRunInput["stages"] | undefined {
  if (!evidence?.length) return undefined;
  const stages: ExperienceStageEvidenceInput[] = [];
  for (const item of evidence) {
    if (!item.dispatched || !item.verified || item.effect !== "read") return undefined;
    if (stages.length > 0 && isReadAction(stages.at(-1)!.action) && isReadAction(item.action)) continue;
    stages.push({ action: item.action, effect: item.effect, status: item.status, dispatched: item.dispatched, verified: item.verified });
  }
  return stages.length ? stages : undefined;
}

function isReadAction(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/gu, "");
  return normalized === "observe" || normalized === "read" || normalized === "readtext" || normalized === "gettext" || normalized === "readback" || normalized === "verify";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
