import test from "node:test";
import assert from "node:assert/strict";
import { parseTags, validateMeta, toolsForTask, toolsForTaskText } from "../src/lib/task-fit.js";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const mk = (label, value, unit, caps, expires, extra = {}) => ({ label, ...(caps ? { capabilities: caps } : {}), ...(expires ? { expires } : {}), history: [{ value, unit, kind: "credits", ts: new Date(NOW).toISOString() }], ...extra });

test("only tools tagged for the task are offered; untagged ones are named as unknown fit", () => {
  const r = toolsForTask([mk("Alpha", 5, "credits", ["images"]), mk("Beta", 9, "credits", ["chat"]), mk("Gamma", 7, "credits")], "Images", NOW);
  assert.deepEqual(r.groups[0].items.map((i) => i.label), ["Alpha"]);
  assert.deepEqual(r.skipped, [{ label: "Gamma", why: "no capability set, fit unknown" }]);
});

test("within one unit: soonest expiry first, then most left; no expiry last; expired excluded", () => {
  const r = toolsForTask([
    mk("NoDate", 100, "credits", ["x"]), mk("Late", 50, "credits", ["x"], "2026-03-01"),
    mk("Soon", 10, "credits", ["x"], "2026-01-12"), mk("Gone", 99, "credits", ["x"], "2026-01-01"),
  ], "x", NOW);
  assert.deepEqual(r.groups[0].items.map((i) => i.label), ["Soon", "Late", "NoDate"]);
  assert.deepEqual(r.skipped.map((s) => s.label), ["Gone"]);
});

test("different units are never ranked against each other", () => {
  const r = toolsForTask([mk("Dollars", 40, "$", ["x"]), mk("Tokens", 5000, "tokens", ["x"])], "x", NOW);
  assert.equal(r.groups.length, 2);
  const txt = toolsForTaskText(r, "x");
  assert.match(txt, /not comparable with the others/);
  assert.doesNotMatch(txt, /best|recommend|%/i);
});

test("nothing tagged says so and invents nothing", () => {
  const txt = toolsForTaskText(toolsForTask([mk("A", 1, "credits", ["chat"])], "images", NOW), "images");
  assert.match(txt, /No tracker is tagged "images"/);
});

test("tag and expiry validation", () => {
  assert.deepEqual(parseTags(" Images, images ,  Long  Context ,"), ["images", "long context"]);
  assert.equal(validateMeta({ expires: "2026-02-30" }).ok, false);
  assert.equal(validateMeta({ expires: "2026-02-28" }).ok, true);
  assert.equal(validateMeta({ capabilities: [""] }).ok, false);
});
