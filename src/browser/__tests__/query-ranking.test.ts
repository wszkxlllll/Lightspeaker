import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { BrowserElementSnapshot } from "../types.js";
import { ambiguousNameCounts, countTextMatches, paginateBrowserElements, paginateRankedBrowserElements, rankBrowserElements, textNeighborhoods } from "../query-ranking.js";

function element(index: number, name: string, overrides: Partial<BrowserElementSnapshot> = {}): BrowserElementSnapshot {
  return {
    index,
    tag: "a",
    role: "link",
    name,
    disabled: false,
    editable: false,
    rect: { x: 10, y: 10 + index * 20, width: 120, height: 20 },
    visible: true,
    inViewport: true,
    obstructed: false,
    fingerprint: `link-${index}`,
    ...overrides,
  };
}

test("mixed-language long query ranks an exact offscreen label instead of returning DOM-prefix controls", () => {
  const controls = [
    element(0, "Specifications"),
    element(1, "Attribution Reporting API"),
    element(2, "Storage API"),
    element(3, "Web Storage API", { inViewport: false, obstructed: true }),
  ];
  const ranking = rankBrowserElements(controls, "请 locate the Web Storage API link 具体字段");
  assert.equal(ranking.ranked[0]?.element.name, "Web Storage API");
  assert.equal(ranking.ranked[0]?.strength, "strong");
  assert.equal(ranking.ranked[0]?.element.inViewport, false);
  assert.ok(ranking.effectiveTerms.includes("web"));
  assert.ok(ranking.effectiveTerms.includes("storage"));
  assert.ok(ranking.effectiveTerms.includes("api"));
  assert.ok(ranking.matchedTerms.includes("web"));
  assert.ok(ranking.matchedTerms.includes("storage"));
  assert.ok(ranking.matchedTerms.includes("api"));
  assert.ok(ranking.unmatchedTerms.length > 0);
});

test("an unknown term does not discard otherwise useful matches", () => {
  const ranking = rankBrowserElements([
    element(0, "Specifications"),
    element(1, "Web Storage API"),
  ], "Web Storage API never-seen-term");
  assert.equal(ranking.ranked[0]?.element.name, "Web Storage API");
  assert.ok(ranking.matchedTerms.includes("storage"));
  assert.ok(ranking.unmatchedTerms.includes("never-seen-term"));
});

test("same-name ambiguity is counted across the complete matching candidate set", () => {
  const ranking = rankBrowserElements([
    element(0, "Open"),
    element(1, "Open"),
    element(2, "Close"),
  ], "Open");
  assert.deepEqual(ambiguousNameCounts(ranking.ranked.filter((candidate) => candidate.score > 0)), { groups: 1, candidates: 2 });
});

test("body matching returns concise neighborhoods and preserves match counts", () => {
  const text = `${"unrelated ".repeat(500)}Web Storage API is listed here. ${"tail ".repeat(500)}`;
  const neighborhoods = textNeighborhoods(text, ["web", "storage", "api"], { radius: 40, maxWindows: 2 });
  assert.equal(countTextMatches(text, ["web", "storage", "api"]), 3);
  assert.ok(neighborhoods.length >= 1);
  assert.ok(neighborhoods[0]?.text.includes("Web Storage API"));
  assert.ok(neighborhoods[0]!.text.length < text.length);
});

test("all-unknown queries remain deterministic and expose no false match", () => {
  const ranking = rankBrowserElements([
    element(4, "Second"),
    element(2, "First"),
  ], "not-present");
  assert.equal(ranking.matchedTerms.length, 0);
  assert.deepEqual(ranking.ranked.map((candidate) => candidate.element.index), [2, 4]);
});

test("ranked results expose a bounded continuation page", () => {
  const result = paginateBrowserElements(["a", "b", "c", "d"], 2, 2);
  assert.deepEqual(result.items, ["c", "d"]);
  assert.equal(result.offset, 2);
  assert.equal(result.limit, 2);
  assert.equal(result.hasMore, false);
});

test("strong complete matches occupy the first page and weak recall starts at the returned-count offset", () => {
  const ranking = rankBrowserElements([
    element(0, "Web Storage API"),
    element(1, "Storage API"),
    element(2, "Web Bluetooth API"),
  ], "Web Storage API link");
  assert.equal(ranking.ranked[0]?.strength, "strong");
  assert.ok(ranking.ranked.slice(1).every((candidate) => candidate.strength === "weak"));
  const first = paginateRankedBrowserElements(ranking.ranked.filter((candidate) => candidate.score > 0), 0, 3);
  assert.deepEqual(first.items.map((candidate) => candidate.element.name), ["Web Storage API"]);
  assert.equal(first.hasMore, true);
  const second = paginateRankedBrowserElements(ranking.ranked.filter((candidate) => candidate.score > 0), first.items.length, 3);
  assert.deepEqual(second.items.map((candidate) => candidate.element.name), ["Storage API", "Web Bluetooth API"]);
  assert.equal(second.hasMore, false);
});

test("a query with no content-bearing token keeps weak recall instead of dropping candidates", () => {
  const ranking = rankBrowserElements([element(0, "First"), element(1, "Second")], "link");
  assert.equal(ranking.effectiveTerms.length, 0);
  const page = paginateRankedBrowserElements(ranking.ranked, 0, 1);
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, true);
});
