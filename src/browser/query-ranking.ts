import type { BrowserElementSnapshot } from "./types.js";

/** A bounded, deterministic match result used by BrowserPage before projection. */
export interface RankedBrowserElement {
  readonly element: BrowserElementSnapshot;
  readonly score: number;
  readonly strength: "strong" | "weak";
  readonly matchedTerms: readonly string[];
  readonly missingTerms: readonly string[];
}

export interface BrowserQueryRanking {
  readonly normalizedQuery: string;
  readonly terms: readonly string[];
  /** Terms found in content-bearing fields, excluding generic role/type hints. */
  readonly effectiveTerms: readonly string[];
  readonly matchedTerms: readonly string[];
  readonly unmatchedTerms: readonly string[];
  readonly ranked: readonly RankedBrowserElement[];
}

export interface BrowserTextNeighborhood {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly matchedTerms: readonly string[];
}

export interface BrowserResultPage<T> {
  readonly items: readonly T[];
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
}

const QUERY_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "by", "for", "from", "in", "is", "it", "of", "on", "or", "the", "to", "with",
]);

const HAN_RUN_PATTERN = /^[\p{Script=Han}]+$/u;
const QUERY_TOKEN_PATTERN = /[\p{Script=Han}]+|[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*/gu;

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

function isHanRun(value: string): boolean {
  return HAN_RUN_PATTERN.test(value);
}

function pushTerm(terms: string[], value: string): void {
  const term = value.trim();
  if (!term || QUERY_STOP_WORDS.has(term)) return;
  if (term.length < 2 && !/^\p{Script=Han}$/u.test(term) && !/^\p{N}$/u.test(term)) return;
  if (!terms.includes(term)) terms.push(term);
}

/**
 * Tokenize natural-language queries without making a language/site-specific
 * parser. Latin words remain words; Chinese runs also produce overlapping
 * bigrams so a long mixed-language request can match a shorter UI label.
 */
export function queryTerms(value: string | undefined): readonly string[] {
  const normalized = normalize(value?.trim() ?? "");
  if (!normalized) return [];
  const terms: string[] = [];
  for (const token of normalized.match(QUERY_TOKEN_PATTERN) ?? []) {
    if (!isHanRun(token)) {
      pushTerm(terms, token);
      continue;
    }
    pushTerm(terms, token);
    if (token.length > 1) {
      for (let index = 0; index < token.length - 1; index += 1) pushTerm(terms, token.slice(index, index + 2));
    }
  }
  return terms;
}

interface SearchField {
  readonly value: string;
  readonly weight: number;
  readonly kind: "name" | "id" | "fieldName" | "value" | "role" | "type" | "action";
}

function fieldsFor(element: BrowserElementSnapshot): readonly SearchField[] {
  const fields: SearchField[] = [];
  if (element.name !== undefined) fields.push({ value: normalize(element.name), weight: 10, kind: "name" });
  if (element.id !== undefined) fields.push({ value: normalize(element.id), weight: 6, kind: "id" });
  if (element.fieldName !== undefined) fields.push({ value: normalize(element.fieldName), weight: 6, kind: "fieldName" });
  if (element.value !== undefined) fields.push({ value: normalize(element.value), weight: 4, kind: "value" });
  if (element.role !== undefined) fields.push({ value: normalize(element.role), weight: 2, kind: "role" });
  if (element.type !== undefined) fields.push({ value: normalize(element.type), weight: 2, kind: "type" });
  for (const signal of element.actionSignals ?? []) fields.push({ value: normalize(signal), weight: 1, kind: "action" });
  return fields;
}

function contentFields(fields: readonly SearchField[]): readonly SearchField[] {
  return fields.filter((field) => field.kind !== "role" && field.kind !== "type");
}

function compareRanked(left: RankedBrowserElement, right: RankedBrowserElement): number {
  if (left.strength !== right.strength) return left.strength === "strong" ? -1 : 1;
  if (left.score !== right.score) return right.score - left.score;
  if (left.matchedTerms.length !== right.matchedTerms.length) return right.matchedTerms.length - left.matchedTerms.length;
  if ((left.element.inViewport === true) !== (right.element.inViewport === true)) return left.element.inViewport === true ? -1 : 1;
  if (left.element.visible !== right.element.visible) return left.element.visible ? -1 : 1;
  return left.element.index - right.element.index;
}

/** Rank all supplied visible controls; no result is dropped because one term is unknown. */
export function rankBrowserElements(elements: readonly BrowserElementSnapshot[], query?: string): BrowserQueryRanking {
  const normalizedQuery = normalize(query?.trim() ?? "");
  const terms = queryTerms(query);
  const visible = elements.filter((element) => element.visible);
  if (!terms.length) {
    return { normalizedQuery, terms, effectiveTerms: [], matchedTerms: [], unmatchedTerms: [], ranked: visible.map((element) => ({ element, score: 0, strength: "weak", matchedTerms: [], missingTerms: [] })) };
  }

  const fieldMap = new Map<number, readonly SearchField[]>();
  for (const element of visible) fieldMap.set(element.index, fieldsFor(element));
  const effectiveTerms = terms.filter((term) => visible.some((element) => contentFields(fieldMap.get(element.index) ?? []).some((field) => field.value.includes(term))));
  const effectivePhrase = effectiveTerms.join(" ");
  const ranked = visible.map((element): RankedBrowserElement => {
    const fields = fieldMap.get(element.index) ?? [];
    const content = contentFields(fields);
    const matched: string[] = [];
    const missing: string[] = [];
    let score = 0;
    for (const term of terms) {
      const field = fields.reduce<SearchField | undefined>((best, candidate) => candidate.value.includes(term) && (best === undefined || candidate.weight > best.weight) ? candidate : best, undefined);
      if (field === undefined) {
        missing.push(term);
        continue;
      }
      matched.push(term);
      score += field.weight;
      if (field.value === term) score += 2;
    }
    const name = normalize(element.name ?? "");
    const nameTerms = terms.filter((term) => name.includes(term));
    if (nameTerms.length === terms.length) score += 12;
    if (name && normalizedQuery && name.includes(normalizedQuery)) score += 16;
    // Keep a strong exact-name hit ahead of generic role/action matches while
    // allowing a genuinely offscreen match to remain visible to the model.
    if (nameTerms.length > 0) score += nameTerms.length;
    const strong = (effectiveTerms.length > 0 && content.some((field) => effectiveTerms.every((term) => field.value.includes(term))))
      || (effectivePhrase.length > 0 && content.some((field) => field.value.includes(effectivePhrase)));
    return { element, score, strength: strong ? "strong" : "weak", matchedTerms: matched, missingTerms: missing };
  }).sort(compareRanked);
  const matchedTerms = terms.filter((term) => ranked.some((candidate) => candidate.matchedTerms.includes(term)));
  return {
    normalizedQuery,
    terms,
    effectiveTerms,
    matchedTerms,
    unmatchedTerms: terms.filter((term) => !matchedTerms.includes(term)),
    ranked,
  };
}

export function paginateBrowserElements<T>(items: readonly T[], offset = 0, limit = 160): BrowserResultPage<T> {
  const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
  const safeLimit = Math.max(1, Math.min(320, Math.trunc(Number.isFinite(limit) ? limit : 160)));
  const page = items.slice(safeOffset, safeOffset + safeLimit);
  return { items: page, offset: safeOffset, limit: safeLimit, hasMore: safeOffset + page.length < items.length };
}

/** Keep strong complete matches together; expose weak recall only on a later offset. */
export function paginateRankedBrowserElements(items: readonly RankedBrowserElement[], offset = 0, limit = 160): BrowserResultPage<RankedBrowserElement> {
  const strong = items.filter((item) => item.strength === "strong");
  if (strong.length === 0) return paginateBrowserElements(items, offset, limit);
  const weak = items.filter((item) => item.strength !== "strong");
  const safeOffset = Math.max(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
  const safeLimit = Math.max(1, Math.min(320, Math.trunc(Number.isFinite(limit) ? limit : 160)));
  const page = safeOffset < strong.length
    ? strong.slice(safeOffset, safeOffset + safeLimit)
    : weak.slice(Math.max(0, safeOffset - strong.length), Math.max(0, safeOffset - strong.length) + safeLimit);
  return { items: page, offset: safeOffset, limit: safeLimit, hasMore: safeOffset + page.length < items.length };
}

function findOccurrences(text: string, term: string): number[] {
  const occurrences: number[] = [];
  let from = 0;
  while (from < text.length) {
    const index = text.indexOf(term, from);
    if (index < 0) break;
    occurrences.push(index);
    from = index + Math.max(term.length, 1);
  }
  return occurrences;
}

/** Return small merged body-text windows around any matched query term. */
export function textNeighborhoods(text: string, terms: readonly string[], options: { readonly radius?: number; readonly maxWindows?: number } = {}): readonly BrowserTextNeighborhood[] {
  if (!text || !terms.length) return [];
  const normalized = normalize(text);
  const radius = Math.max(40, options.radius ?? 180);
  const maxWindows = Math.max(1, options.maxWindows ?? 8);
  const hits = terms.flatMap((term) => findOccurrences(normalized, normalize(term)).map((index) => ({ index, term })));
  if (!hits.length) return [];
  const ranges = hits
    .sort((left, right) => left.index - right.index)
    .slice(0, Math.max(maxWindows * 64, 256))
    .map((hit) => ({ start: Math.max(0, hit.index - radius), end: Math.min(text.length, hit.index + hit.term.length + radius), terms: [hit.term] as string[] }));
  const merged: { start: number; end: number; terms: string[] }[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start <= previous.end + 24) {
      previous.end = Math.max(previous.end, range.end);
      for (const term of range.terms) if (!previous.terms.includes(term)) previous.terms.push(term);
    } else {
      merged.push({ ...range, terms: [...range.terms] });
    }
  }
  const prioritized = merged.map((range) => {
    const terms = [...new Set(hits.filter((hit) => hit.index >= range.start && hit.index < range.end).map((hit) => hit.term))];
    return { ...range, terms, priority: terms.length * 100 + terms.reduce((sum, term) => sum + (range.end - range.start >= term.length ? 1 : 0), 0) };
  }).sort((left, right) => right.priority - left.priority || left.start - right.start).slice(0, maxWindows).sort((left, right) => left.start - right.start);
  return prioritized.map((range) => ({
    start: range.start,
    end: range.end,
    text: text.slice(range.start, range.end),
    matchedTerms: range.terms,
  }));
}

export function countTextMatches(text: string, terms: readonly string[]): number {
  if (!text || !terms.length) return 0;
  const normalized = normalize(text);
  return terms.reduce((count, term) => count + findOccurrences(normalized, normalize(term)).length, 0);
}

/** Count same-name groups among candidates that matched at least one term. */
export function ambiguousNameCounts(candidates: readonly RankedBrowserElement[]): { readonly groups: number; readonly candidates: number } {
  const groups = new Map<string, number>();
  for (const candidate of candidates) {
    if (candidate.score <= 0 || !candidate.element.name) continue;
    const name = normalize(candidate.element.name);
    groups.set(name, (groups.get(name) ?? 0) + 1);
  }
  let groupCount = 0;
  let candidateCount = 0;
  for (const count of groups.values()) {
    if (count <= 1) continue;
    groupCount += 1;
    candidateCount += count;
  }
  return { groups: groupCount, candidates: candidateCount };
}
