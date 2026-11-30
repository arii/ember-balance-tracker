import test from "node:test";
import assert from "node:assert/strict";
import { percentLeftSummary, percentLeftText } from "../src/lib/percent-left.js";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const mk = (label, value, total, ageMin = 1, extra = {}) => ({ label, total, history: [{ value, unit: "$", kind: "currency", ts: new Date(NOW - ageMin * 60000).toISOString() }], ...extra });

test("lists comparable balances by percent with the basis stated, and names what it could not compare", () => {
  const r = percentLeftSummary([mk("A", 20, 100), mk("B", 70, 100), mk("C", 5, null), mk("D", 90, 100, 600), mk("E", 80, 100, 1, { lastFailure: { ts: new Date(NOW).toISOString(), reason: "x" } })], NOW);
  assert.deepEqual(r.ranked.map((x) => x.label), ["B", "A"]);
  assert.deepEqual(r.skipped.map((s) => s.label), ["C", "D", "E"]);
  const txt = percentLeftText(r);
  assert.match(txt, /B 70%, A 20%/);
  assert.match(txt, /Not a task recommendation/);
  assert.match(txt, /C \(no total set/);
});

test("never directs work to any service, and says nothing comparable when unknown", () => {
  const all = percentLeftText(percentLeftSummary([mk("A", 20, 100), mk("C", 5, null)], NOW));
  assert.doesNotMatch(all, /send work|use |route|best|recommend(?!ation)/i);
  const none = percentLeftText(percentLeftSummary([mk("C", 5, null)], NOW));
  assert.doesNotMatch(none, /Percent left/);
  assert.match(none, /Not compared: C/);
});
