import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesTab, trackersForTab, readButtonLabel, autoReadSummary } from "../src/lib/autoread.js";

const a = { id: "a", urlPattern: "https://runware.ai/dashboard" };
const b = { id: "b", urlPattern: "https://other.example/billing" };

test("trackersForTab selects only trackers for the active tab URL", () => {
  assert.deepEqual(trackersForTab([a, b], "https://runware.ai/dashboard/usage").map((t) => t.id), ["a"]);
  assert.deepEqual(trackersForTab([a, b], "https://example.com/").map((t) => t.id), []);
});
test("matchesTab is false for missing url or pattern", () => {
  assert.equal(matchesTab(a, undefined), false);
  assert.equal(matchesTab({ id: "x" }, "https://runware.ai/"), false);
});
test("button says Refresh on the tracked page and Go to tab elsewhere", () => {
  assert.equal(readButtonLabel(a, "https://runware.ai/dashboard"), "Refresh");
  assert.equal(readButtonLabel(b, "https://runware.ai/dashboard"), "Go to tab");
});
test("autoReadSummary reports successes and failures", () => {
  assert.equal(autoReadSummary([]), "");
  assert.equal(autoReadSummary([{ ok: true }]), "Read 1 balance on this page.");
  assert.equal(autoReadSummary([{ ok: true }, { ok: true }]), "Read 2 balances on this page.");
  assert.equal(autoReadSummary([{ ok: true }, { ok: false }]), "Read 1 of 2 on this page; 1 could not be read.");
});

import { localOnlySettings } from "../src/lib/autoread.js";
import { readWithFallback } from "../src/lib/fallback.js";

test("automatic reads never call the paid Ember fallback even when it is enabled and consented", async () => {
  const stored = { emberEnabled: true, apiKey: "local-test-only", apiBase: "http://127.0.0.1:1/v1", allowPageText: true };
  assert.equal(localOnlySettings(stored).emberEnabled, false);
  assert.equal(stored.emberEnabled, true, "stored settings are not mutated");
  let calls = 0;
  const call = async () => { calls++; throw new Error("must not call"); };
  const auto = await readWithFallback({ text: "not a balance", pageText: "Balance $100.05", settings: localOnlySettings(stored), label: "b", call });
  assert.equal(auto.ok, false);
  assert.equal(auto.reason, "unparseable");
  assert.equal(calls, 0);
});

test("automatic reads still succeed from the DOM text locally", async () => {
  const stored = { emberEnabled: true, apiKey: "k", allowPageText: true };
  const r = await readWithFallback({ text: "$100.05", settings: localOnlySettings(stored), label: "b", call: async () => { throw new Error("no"); } });
  assert.equal(r.ok, true);
  assert.equal(r.source, "dom");
});

test("background wires auto reads to local-only settings and the popup sends auto: true", async () => {
  const { readFile } = await import("node:fs/promises");
  const bg = await readFile(new URL("../src/background.js", import.meta.url), "utf8");
  const popup = await readFile(new URL("../src/popup/popup.js", import.meta.url), "utf8");
  assert.ok(bg.includes("auto ? localOnlySettings(stored) : stored"));
  assert.ok(bg.includes("msg.auto === true"));
  assert.ok(popup.includes("ebt:read-tracker\", id: t.id, tabId: tab.id, auto: true"));
  assert.ok(!popup.includes("ebt:read-tracker\", id: t.id, tabId: tab.id })") || popup.includes("async function readTracker"), "manual path keeps its own call");
});

import { planBackgroundRefresh } from "../src/lib/autoread.js";
import { formatMeta } from "../src/lib/format.js";

test("background refresh reads only open, already-allowed tabs; never opens or asks", () => {
  const trackers = [
    { id: "a", label: "A", urlPattern: "https://a.example/" },
    { id: "b", label: "B", urlPattern: "https://b.example/" },
    { id: "c", label: "C", urlPattern: "https://c.example/" },
  ];
  const tabs = [{ id: 7, url: "https://a.example/billing" }, { id: 8, url: "https://b.example/billing" }];
  const plan = planBackgroundRefresh(trackers, tabs, ["https://a.example/*"]);
  assert.deepEqual(plan.map((p) => [p.id, p.tabId]), [["a", 7]]);
});

test("a background reading says the page may show older data; a normal one does not", () => {
  const now = Date.now();
  const mk = (extra) => ({ anchor: "x", history: [{ value: 1, unit: "$", ts: new Date(now).toISOString(), ...extra }] });
  assert.match(formatMeta(mk({ background: true }), now), /background read of an open tab; the page itself may show older data/);
  assert.doesNotMatch(formatMeta(mk({}), now), /background/);
});

import { appendReading } from "../src/lib/autoread.js";

test("repeated background readings move the time, not the history; changes and normal reads append", () => {
  const h0 = [{ value: 5, unit: "$", ts: "t0" }];
  const h1 = appendReading(h0, { value: 5, unit: "$", ts: "t1", background: true });
  assert.equal(h1.length, 2); // first background reading appends (previous was not background)
  const h2 = appendReading(h1, { value: 5, unit: "$", ts: "t2", background: true });
  assert.equal(h2.length, 2);
  assert.equal(h2[1].ts, "t2");
  assert.equal(h2[1].since, "t1");
  const h3 = appendReading(h2, { value: 4, unit: "$", ts: "t3", background: true });
  assert.equal(h3.length, 3);
  const h4 = appendReading(h3, { value: 4, unit: "$", ts: "t4" }); // user read always appends
  assert.equal(h4.length, 4);
  const cap = appendReading(Array.from({ length: 500 }, (_, i) => ({ value: i, ts: String(i) })), { value: -1, ts: "x" });
  assert.equal(cap.length, 500);
});
