import assert from "node:assert/strict";
import { test } from "node:test";
import { checkStatusClaims } from "../evidence.js";

function status(source: string, answer: string): { supported: boolean; claim?: { sourceMatched?: boolean; normalized?: string; sourceExcerpt?: string } } {
  const result = checkStatusClaims(source, answer);
  return { supported: result.supported, claim: result.claims[0] as typeof result.claims[number] | undefined };
}

test("status evidence compares polarity instead of accepting shared object tokens", () => {
  const result = status("The museum is closed Mondays.", "The museum is open Mondays.");
  assert.equal(result.supported, false);
  assert.equal(result.claim?.sourceMatched, false);
  assert.equal(result.claim?.normalized, "open:positive");
});

test("status evidence accepts an explicitly negated claim when it matches the source polarity", () => {
  const result = status("The museum is closed Mondays.", "The museum is not open Mondays.");
  assert.equal(result.supported, true);
  assert.equal(result.claim?.normalized, "open:negative");
  assert.match(result.claim?.sourceExcerpt ?? "", /closed Mondays/u);
});

test("status evidence binds same-period multi-object claims", () => {
  const source = "The museum is closed Mondays. The gardens are open Mondays.";
  assert.equal(status(source, "The museum is open Mondays.").supported, false);
  assert.equal(status(source, "The gardens are open Mondays.").supported, true);
});

test("status evidence does not borrow a neighboring date in a coordinated sentence", () => {
  const source = "The museum is open Mondays and closed Tuesdays.";
  assert.equal(status(source, "The museum is closed Mondays.").supported, false);
  assert.equal(status(source, "The museum is closed Tuesdays.").supported, true);
});

test("available and unavailable claims use the same polarity rules", () => {
  const source = "Tickets are unavailable on Mondays.";
  assert.equal(status(source, "Tickets are available on Mondays.").supported, false);
  assert.equal(status(source, "Tickets are not available on Mondays.").supported, true);
});

test("Chinese open/closed claims bind the object and weekday", () => {
  const source = "博物馆周一闭馆，花园周一开放。";
  assert.equal(status(source, "博物馆周一开放。").supported, false);
  assert.equal(status(source, "花园周一开放。").supported, true);
});

test("conflicting source statuses do not become a verified result", () => {
  const source = "The museum is open Mondays. The museum is closed Mondays.";
  assert.equal(status(source, "The museum is open Mondays.").supported, false);
});

test("opening-hours nouns and explicitly unverified status do not become asserted polarity", () => {
  const result = checkStatusClaims("The museum is open Mondays.", "周一常规开放时间为 09:00–18:00。临时闭馆或特殊调整未予核实。");
  assert.deepEqual(result.claims, []);
  assert.equal(result.supported, true);
});

test("entity qualifiers prevent a shared generic museum token from proving identity", () => {
  const source = "The Art Museum is open Mondays.";
  assert.equal(status(source, "The Science Museum is open Mondays.").supported, false);
  assert.equal(status(source, "The Art Museum is open Mondays.").supported, true);
});

test("Chinese branch qualifiers prevent east and west halls from collapsing", () => {
  const source = "博物馆东馆周一开放，博物馆西馆周一闭馆。";
  assert.equal(status(source, "博物馆西馆周一开放。").supported, false);
  assert.equal(status(source, "博物馆东馆周一开放。").supported, true);
});
