import type { JsonObject } from "../provider/contracts.js";

type StatusKind = "open" | "available";
type StatusPolarity = "positive" | "negative";

interface StatusAssertion {
  readonly kind: StatusKind;
  readonly polarity: StatusPolarity;
  readonly raw: string;
  readonly clause: string;
  readonly objectAnchors: readonly string[];
  readonly periodAnchors: readonly string[];
}

interface StatusClaimResult {
  readonly claims: readonly JsonObject[];
  readonly supported: boolean;
}

const STATUS_PATTERN = /\b(?:unavailable|available|closed|open)\b|不可预约|不可用|未开放|不开放|闭馆|关闭|开放|开门|营业|可预约|可用/giu;
const UNCERTAIN_STATUS = /未核实|未予核实|未获核实|尚未核实|未确认|未予确认|未列出|无法核对|可能|据称|not\s+verified|unverified|not\s+listed|unable\s+to\s+confirm|possibly|maybe|unknown|unclear/iu;
const PERIOD_PATTERN = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b|\b(?:today|tomorrow|yesterday)\b|星期[一二三四五六日天]|周[一二三四五六日天]/giu;
const OBJECT_STOP_WORDS = new Set([
  "the", "this", "that", "these", "those", "there", "here", "is", "are", "was", "were", "be", "been", "being", "it", "its", "they", "them", "their", "on", "at", "in", "for", "from", "to", "and", "or", "of", "by", "with", "as", "an", "a", "not", "no", "never", "does", "doesn't", "regular", "hour", "hours", "opening", "schedule", "status", "today", "tomorrow", "yesterday", "page", "site", "website", "currently", "visitors", "visitor",
]);
const GENERIC_ENTITY_WORDS = new Set(["museum", "museums", "gallery", "galleries", "garden", "gardens", "ticket", "tickets", "building", "buildings", "center", "centre", "location", "venue", "room", "rooms", "collection", "collections"]);

/**
 * Checks asserted availability/opening claims against one source clause at a
 * time. It deliberately does not infer a site or a domain rule: object and
 * period anchors must bind to a source clause with the same polarity.
 */
export function checkStatusClaims(sourceText: string, answer: string): StatusClaimResult {
  const answerAssertions = extractStatusAssertions(answer);
  if (answerAssertions.length === 0) return { claims: [], supported: true };
  const sourceAssertions = extractStatusAssertions(sourceText);
  const claims: JsonObject[] = [];
  for (const assertion of answerAssertions) {
    const conflictingSource = sourceAssertions.some((candidate) => statusBindingMatches(assertion, candidate) && candidate.polarity !== assertion.polarity);
    const match = conflictingSource ? undefined : sourceAssertions.find((candidate) => statusAssertionMatches(assertion, candidate, sourceAssertions));
    claims.push({
      kind: "status",
      value: assertion.raw,
      normalized: `${assertion.kind}:${assertion.polarity}`,
      context: assertion.clause,
      sourceMatched: match !== undefined,
      ...(match === undefined ? {} : { sourceExcerpt: match.clause }),
    });
  }
  return { claims, supported: claims.every((claim) => claim.sourceMatched === true) };
}

function extractStatusAssertions(text: string): readonly StatusAssertion[] {
  const assertions: StatusAssertion[] = [];
  const matches = [...text.matchAll(STATUS_PATTERN)];
  let inheritedObjectAnchors: readonly string[] = [];
  for (const [matchIndex, match] of matches.entries()) {
    const raw = match[0];
    const offset = match.index;
    if (raw === undefined || offset === undefined) continue;
    const previousEnd = matches[matchIndex - 1]?.index === undefined || matches[matchIndex - 1]?.[0] === undefined
      ? undefined
      : matches[matchIndex - 1]!.index! + matches[matchIndex - 1]![0]!.length;
    const nextStart = matches[matchIndex + 1]?.index;
    const clause = clauseAround(text, offset, offset + raw.length, previousEnd, nextStart);
    if (UNCERTAIN_STATUS.test(clause)) continue;
    if (isNounStatus(raw, text, offset)) continue;
    const meaning = statusMeaning(raw, text.slice(Math.max(0, offset - 24), offset));
    if (meaning === undefined) continue;
    const objectAnchors = extractObjectAnchors(clause);
    const boundObjectAnchors = objectAnchors.length > 0 ? objectAnchors : inheritedObjectAnchors;
    assertions.push({
      ...meaning,
      raw,
      clause,
      objectAnchors: boundObjectAnchors,
      periodAnchors: extractPeriodAnchors(clause),
    });
    inheritedObjectAnchors = boundObjectAnchors;
  }
  return assertions;
}

function isNounStatus(raw: string, text: string, offset: number): boolean {
  if (!/(?:open|开放)/iu.test(raw)) return false;
  const following = text.slice(offset + raw.length, offset + raw.length + 24);
  return /^(?:ing\s+)?(?:hours?|times?|schedule)|^\s*(?:时间|时段|安排|时间表)/iu.test(following);
}

function statusMeaning(raw: string, prefix: string): { kind: StatusKind; polarity: StatusPolarity } | undefined {
  const lower = raw.toLocaleLowerCase();
  let kind: StatusKind;
  let polarity: StatusPolarity;
  if (/(?:unavailable|不可预约|不可用)/iu.test(lower)) {
    kind = "available";
    polarity = "negative";
  } else if (/(?:available|可预约|可用)/iu.test(lower)) {
    kind = "available";
    polarity = "positive";
  } else if (/(?:closed|闭馆|关闭|未开放|不开放)/iu.test(lower)) {
    kind = "open";
    polarity = "negative";
  } else if (/(?:open|开放|开门|营业)/iu.test(lower)) {
    kind = "open";
    polarity = "positive";
  } else {
    return undefined;
  }
  if (hasNegatingPrefix(prefix)) polarity = polarity === "positive" ? "negative" : "positive";
  return { kind, polarity };
}

function hasNegatingPrefix(prefix: string): boolean {
  return /(?:\bnot|\bno|\bnever|n't|\bwithout|不|未|没有|无)\s*$/iu.test(prefix);
}

function statusAssertionMatches(answer: StatusAssertion, source: StatusAssertion, allSource: readonly StatusAssertion[]): boolean {
  if (answer.kind !== source.kind || answer.polarity !== source.polarity) return false;
  if (!statusBindingMatches(answer, source)) return false;
  // A pronoun-only answer cannot select one of several same-kind source
  // objects/periods. Refuse the ambiguous case instead of borrowing a token
  // from an unrelated object on the same page.
  if (answer.objectAnchors.length === 0 && allSource.filter((candidate) => candidate.kind === answer.kind).length > 1) return false;
  return true;
}

function statusBindingMatches(answer: StatusAssertion, source: StatusAssertion): boolean {
  if (answer.kind !== source.kind) return false;
  if (!periodsMatch(answer, source)) return false;
  return objectsMatch(answer, source);
}

function periodsMatch(answer: StatusAssertion, source: StatusAssertion): boolean {
  if (answer.periodAnchors.length === 0) return source.periodAnchors.length === 0;
  return answer.periodAnchors.every((period) => source.periodAnchors.includes(period));
}

function objectsMatch(answer: StatusAssertion, source: StatusAssertion): boolean {
  if (answer.objectAnchors.length === 0) return true;
  if (source.objectAnchors.length === 0) return false;
  const answerSpecific = answer.objectAnchors.filter((anchor) => !GENERIC_ENTITY_WORDS.has(anchor));
  const sourceSpecific = source.objectAnchors.filter((anchor) => !GENERIC_ENTITY_WORDS.has(anchor));
  if (answerSpecific.length > 0 || sourceSpecific.length > 0) {
    if (answerSpecific.length !== sourceSpecific.length || answerSpecific.some((anchor) => !sourceSpecific.includes(anchor)) || sourceSpecific.some((anchor) => !answerSpecific.includes(anchor))) return false;
  }
  const answerGeneric = answer.objectAnchors.filter((anchor) => GENERIC_ENTITY_WORDS.has(anchor));
  const sourceGeneric = source.objectAnchors.filter((anchor) => GENERIC_ENTITY_WORDS.has(anchor));
  if (answerGeneric.length > 0 || sourceGeneric.length > 0) {
    if (answerGeneric.length === 0 || sourceGeneric.length === 0 || !answerGeneric.some((anchor) => sourceGeneric.includes(anchor))) return false;
  }
  return answer.objectAnchors.some((anchor) => source.objectAnchors.includes(anchor));
}

function clauseAround(text: string, start: number, end: number, previousStatusEnd?: number, nextStatusStart?: number): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  let left = Math.max(before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?"), before.lastIndexOf("。"), before.lastIndexOf("！"), before.lastIndexOf("？"), before.lastIndexOf(";"), before.lastIndexOf("；"), before.lastIndexOf("\n"));
  if (previousStatusEnd !== undefined) {
    const between = text.slice(previousStatusEnd, start);
    const connector = [...between.matchAll(/\b(?:and|but|while|except)\b|[,，]/giu)].at(-1);
    if (connector?.index !== undefined) left = Math.max(left, previousStatusEnd + connector.index + connector[0].length - 1);
  }
  const rightCandidates = [".", "!", "?", "。", "！", "？", ";", "；", "\n"].map((delimiter) => {
    const index = after.indexOf(delimiter);
    return index < 0 ? Number.POSITIVE_INFINITY : index;
  });
  let right = Math.min(...rightCandidates);
  if (nextStatusStart !== undefined) {
    const untilNextStatus = text.slice(end, nextStatusStart);
    const connector = untilNextStatus.match(/\b(?:and|but|while|except)\b|[,，]/iu);
    if (connector?.index !== undefined) right = Math.min(right, connector.index);
  }
  return text.slice(left + 1, right === Number.POSITIVE_INFINITY ? text.length : end + right).trim();
}

function extractPeriodAnchors(clause: string): readonly string[] {
  const result = new Set<string>();
  for (const match of clause.matchAll(PERIOD_PATTERN)) {
    const value = match[0]?.toLocaleLowerCase().replace(/s$/u, "");
    if (value) result.add(value);
  }
  return [...result];
}

function extractObjectAnchors(clause: string): readonly string[] {
  const statusIndex = clause.search(STATUS_PATTERN);
  const identityPart = statusIndex < 0 ? clause : clause.slice(0, statusIndex);
  const withoutStatus = identityPart.replace(STATUS_PATTERN, " ").replace(PERIOD_PATTERN, " ");
  const result = new Set<string>();
  for (const match of withoutStatus.toLocaleLowerCase().matchAll(/[a-z][a-z'-]{2,}/gu)) {
    const value = match[0];
    if (!OBJECT_STOP_WORDS.has(value)) result.add(value);
  }
  for (const run of withoutStatus.matchAll(/[\u3400-\u9fff]{2,}/gu)) {
    const value = run[0];
    result.add(value);
  }
  return [...result];
}
