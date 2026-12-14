import test from "node:test";
import assert from "node:assert/strict";
import { parseTags, tagProblem, validateMeta, toolsForTask, fitRows } from "../src/lib/task-fit.js";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const mk = (label, value, unit, caps, expires, extra = {}) => ({ label, ...(caps ? { capabilities: caps } : {}), ...(expires ? { expires } : {}), history: [{ value, unit, kind: "credits", ts: new Date(NOW).toISOString() }], ...extra });

test("only tools tagged for the task are offered; untagged ones are named as unknown fit", () => {
  const r = toolsForTask([mk("Alpha", 5, "credits", ["images"]), mk("Beta", 9, "credits", ["chat"]), mk("Gamma", 7, "credits")], "Images", NOW);
  assert.deepEqual(r.items.map((i) => i.label), ["Alpha"]);
  assert.deepEqual(r.skipped, [{ label: "Gamma", why: "no tags set, fit unknown" }]);
});

test("order is expiry only: soonest first, no expiry last, ties by name; amount never ranks; expired excluded", () => {
  const r = toolsForTask([
    mk("NoDateBig", 100000, "tokens", ["x"]), mk("Late", 50, "credits", ["x"], "2026-03-01"),
    mk("Soon", 1, "credits", ["x"], "2026-01-12"), mk("Gone", 99, "credits", ["x"], "2026-01-01"),
    mk("NoDateSmall", 1, "credits", ["x"]),
  ], "x", NOW);
  assert.deepEqual(r.items.map((i) => i.label), ["Soon", "Late", "NoDateBig", "NoDateSmall"]);
  assert.deepEqual(r.skipped.map((s) => s.label), ["Gone"]);
});

test("same unit string from different tools is still not ranked by amount", () => {
  const r = toolsForTask([mk("Zed", 5, "credits", ["x"]), mk("Abe", 9000, "credits", ["x"])], "x", NOW);
  assert.deepEqual(r.items.map((i) => i.label), ["Abe", "Zed"]); // name order, not amount order
  const flip = toolsForTask([mk("Zed", 9000, "credits", ["x"]), mk("Abe", 5, "credits", ["x"])], "x", NOW);
  assert.deepEqual(flip.items.map((i) => i.label), ["Abe", "Zed"]);
});

test("rows are compact per tool, with unknowns, and carry no ranking-by-value wording", () => {
  const rows = fitRows(toolsForTask([mk("A", 1, "credits", ["x"], "2026-01-12", { lastFailure: { ts: new Date(NOW + 1000).toISOString(), reason: "r" } }), mk("U", 2, "credits")], "x", NOW), "x");
  assert.deepEqual(rows[0], { title: "A: 1 credits", detail: "expires 2026-01-12 (3 days) · last read failed" });
  assert.deepEqual(rows[1], { title: "U: not considered", detail: "no tags set, fit unknown" });
  assert.doesNotMatch(JSON.stringify(rows), /best|recommend|%/i);
});

test("nothing tagged says so and invents nothing", () => {
  const rows = fitRows(toolsForTask([mk("A", 1, "credits", ["chat"])], "images", NOW), "images");
  assert.equal(rows[0].title, 'No tracker is tagged "images"');
});

test("tag and expiry validation", () => {
  assert.deepEqual(parseTags(" Images, images ,  Long  Context ,"), ["images", "long context"]);
  assert.equal(validateMeta({ expires: "2026-02-30" }).ok, false);
  assert.equal(validateMeta({ expires: "2026-02-28" }).ok, true);
  assert.equal(validateMeta({ capabilities: [""] }).ok, false);
});

test("tags that would be silently dropped are reported", () => {
  assert.equal(tagProblem("images, chat"), null);
  assert.match(tagProblem("x".repeat(31)), /30 characters/);
  assert.match(tagProblem("a,b,c,d,e,f,g,h,i"), /up to 8/);
  assert.equal(tagProblem("Images, images"), null); // a duplicate is not a loss
});

test("expiry eligibility uses the boundary, not the rounded display", () => {
  const t = (label, expires) => mk(label, 5, "credits", ["x"], expires);
  const at = (iso) => Date.parse(iso);
  // Last second of Jan 12 UTC: still eligible, shown as 1 day.
  let r = toolsForTask([t("Edge", "2026-01-12")], "x", at("2026-01-12T23:59:59Z"));
  assert.deepEqual(r.items.map((i) => i.label), ["Edge"]);
  assert.equal(r.items[0].daysLeft, 1);
  // First second of Jan 13 UTC: expired, not offered with daysLeft 0.
  r = toolsForTask([t("Edge", "2026-01-12")], "x", at("2026-01-13T00:00:00Z"));
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.skipped, [{ label: "Edge", why: "expired 2026-01-12" }]);
  // Halfway through the next day: still expired, never offered.
  r = toolsForTask([t("Edge", "2026-01-12")], "x", at("2026-01-13T12:00:00Z"));
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.skipped, [{ label: "Edge", why: "expired 2026-01-12" }]);
  // An offered tracker never shows 0 days.
  r = toolsForTask([t("Edge", "2026-01-12")], "x", NOW);
  assert.ok(r.items[0].daysLeft >= 1);
});

test("confirmed exhausted balances are unavailable, not suggested", () => {
  const r = toolsForTask([
    mk("Empty", 0, "credits", ["x"]),
    mk("Full", 3, "credits", ["x"]),
    mk("UsedUp", 20, "credits", ["x"], null, {}),
  ], "x", NOW);
  assert.deepEqual(r.items.map((i) => i.label), ["Full", "UsedUp"]);
  assert.deepEqual(r.skipped, [{ label: "Empty", why: "balance exhausted" }]);
  // used-of-total fully consumed is exhausted too.
  const spent = { label: "Spent", capabilities: ["x"], history: [{ value: 20, total: 20, unit: "credits", kind: "used-of-total", ts: new Date(NOW).toISOString() }] };
  const r2 = toolsForTask([spent], "x", NOW);
  assert.deepEqual(r2.items, []);
  assert.deepEqual(r2.skipped, [{ label: "Spent", why: "balance exhausted" }]);
});

test("stale and unknown balances stay distinct from confirmed expiry and exhaustion", () => {
  const staleZero = mk("StaleZero", 0, "credits", ["x"], null, { lastFailure: { ts: new Date(NOW + 1000).toISOString(), reason: "r" } });
  const r = toolsForTask([staleZero], "x", NOW);
  assert.deepEqual(r.items.map((i) => i.label), ["StaleZero"], "stale zero stays offered, flagged");
  assert.deepEqual(r.skipped, []);
  const rows = fitRows(r, "x");
  assert.match(rows[0].detail, /last read failed/);
  const unread = toolsForTask([{ label: "New", capabilities: ["x"], history: [] }], "x", NOW);
  assert.deepEqual(unread.skipped, [{ label: "New", why: "never read" }]);
});
