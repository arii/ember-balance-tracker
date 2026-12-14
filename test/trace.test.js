import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTraceEntry, summarizeTrace, estimateCost, worstCaseCost, budgetAllows } from "../src/lib/trace.js";

// Neutral fixture selection facts: not any provider's real model or rates.
const PRICING = { promptPer1m: 0.4, completionPer1m: 2.0, currency: "USD" };
const MODEL = "test-model-a";
const MAX_INPUT_TOKENS = 500_000;
const entry = (over = {}) => makeTraceEntry({
  model: MODEL, pricing: PRICING, usage: { prompt_tokens: 5000, completion_tokens: 20 }, ...over,
});

test("cost math uses the selection pricing, no built-in rates", () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
  near(estimateCost({ promptTokens: 100_000, completionTokens: 0, pricing: PRICING }), 0.04);
  near(estimateCost({ promptTokens: 0, completionTokens: 1_000_000, pricing: PRICING }), 2.0);
  // Unknown pricing means unknown cost, never zero.
  assert.equal(estimateCost({ promptTokens: 100, completionTokens: 1, pricing: null }), null);
  assert.equal(estimateCost({ promptTokens: 100, completionTokens: 1, pricing: {} }), null);
});

test("traced model identity matches the requested selection model", () => {
  const e = makeTraceEntry({ model: MODEL, pricing: PRICING, usage: { prompt_tokens: 1, completion_tokens: 1 } });
  assert.equal(e.model, "test-model-a", "trace must name the model actually requested, not an alias");
});

test("trace entry carries usage and cost", () => {
  const e = makeTraceEntry({ label: "Runware", model: MODEL, pricing: PRICING, usage: { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010 } });
  assert.equal(e.promptTokens, 2000);
  assert.equal(e.completionTokens, 10);
  assert.equal(e.totalTokens, 2010);
  assert.equal(e.usageKnown, true);
  assert.ok(e.costUsd > 0 && e.costUsd < 0.01, `fraction of a cent, got ${e.costUsd}`);
});

test("unknown usage is null, never a fabricated zero cost", () => {
  const e = makeTraceEntry({ label: "x", model: MODEL, pricing: PRICING }); // no usage from the API
  assert.equal(e.usageKnown, false);
  assert.equal(e.promptTokens, null);
  assert.equal(e.completionTokens, null);
  assert.equal(e.totalTokens, null);
  assert.equal(e.costUsd, null, "cost of an unknown-usage call is unknown, not $0");
  assert.equal(estimateCost({ promptTokens: null, completionTokens: null, pricing: PRICING }), null);
});

test("failed calls are traced with status and reason, without secrets", () => {
  const e = makeTraceEntry({ label: "x", model: MODEL, pricing: PRICING, ok: false, status: 500, error: "http-500" });
  assert.equal(e.ok, false);
  assert.equal(e.status, 500);
  assert.equal(e.error, "http-500");
  assert.equal(e.costUsd, null);
  assert.ok(!JSON.stringify(e).match(/bearer|api[-_]?key|authorization/i), "no credential material in a trace entry");
});

test("summary totals known usage without a budget verdict; the guard decides", () => {
  const entries = [entry(), entry()];
  const s = summarizeTrace(entries);
  assert.deepEqual(s, {
    calls: 2, failedCalls: 0, pendingReservations: 0, promptTokens: 10000, completionTokens: 40,
    totalTokens: 10040, costUsd: 0.00408, usageIncomplete: false,
  });
  assert.ok(!("withinBudget" in s), "no verdict against a literal; budgetAllows compares the real cap");
  assert.deepEqual(budgetAllows(entries, 2).allowed, true);
  assert.deepEqual(budgetAllows(entries, 0.00408).allowed, false);
});

test("summary refuses a cost total when any usage is unknown", () => {
  const entries = [
    entry(),
    makeTraceEntry({ model: MODEL, pricing: PRICING, ok: false, status: 500, error: "http-500" }),
  ];
  const s = summarizeTrace(entries);
  assert.equal(s.calls, 2);
  assert.equal(s.failedCalls, 1);
  assert.equal(s.usageIncomplete, true);
  assert.equal(s.costUsd, null, "partial cost would understate spend");
  assert.equal(budgetAllows(entries, 2).allowed, false, "unknown cost blocks, not optimistically true");
});

test("budgetAllows blocks at the cap and on unknown cost", async () => {
  const { budgetAllows } = await import("../src/lib/trace.js");
  const cheap = [makeTraceEntry({ model: MODEL, pricing: PRICING, usage: { prompt_tokens: 1000, completion_tokens: 10 } })];
  assert.deepEqual(budgetAllows(cheap, 2), { allowed: true, spentUsd: 0.00042, capUsd: 2 });
  const pricey = [makeTraceEntry({ model: MODEL, pricing: PRICING, usage: { prompt_tokens: 15_000_000, completion_tokens: 1_000_000 } })];
  const blocked = budgetAllows(pricey, 2);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "budget-exceeded");
  const unknown = [makeTraceEntry({ model: MODEL, pricing: PRICING, ok: false, status: 500, error: "http-500" })];
  const blockedUnknown = budgetAllows(unknown, 2);
  assert.equal(blockedUnknown.allowed, false);
  assert.equal(blockedUnknown.reason, "budget-cost-unknown", "unbounded cost cannot be verified against the cap");
});

test("pending reservations charge worst case without flagging usage unknown", async () => {
  const { budgetAllows } = await import("../src/lib/trace.js");
  const reservation = {
    ts: new Date().toISOString(), reservationId: "r1", pending: true,
    reservedUsd: worstCaseCost({ maxTokens: 60, pricing: PRICING, maxInputTokens: MAX_INPUT_TOKENS }),
    model: MODEL, ok: false, status: null, error: "reservation-pending",
    usageKnown: false, promptTokens: null, completionTokens: null, totalTokens: null, costUsd: null,
  };
  const s = summarizeTrace([reservation]);
  assert.equal(s.pendingReservations, 1);
  assert.equal(s.calls, 0);
  assert.equal(s.usageIncomplete, false, "a reservation is bounded, not unknown");
  assert.ok(s.costUsd > 0, "reservation spends its worst case immediately");
  // A reservation can only spend its worst case: never blocks on its own.
  assert.equal(budgetAllows([reservation], 2).allowed, true);
  // But it counts toward the cap like real spend.
  assert.equal(budgetAllows([reservation], s.costUsd).allowed, false, "reservation counts toward the cap at its charged worst case");
});

test("worstCaseCost is the selection bound: max input at input rate + output cap at output rate", async () => {
  const find = worstCaseCost({ maxTokens: 1000, pricing: PRICING, maxInputTokens: MAX_INPUT_TOKENS });
  const derive = worstCaseCost({ maxTokens: 2000, pricing: PRICING, maxInputTokens: MAX_INPUT_TOKENS });
  // Input dominates: the full input bound at the input rate, no byte assumptions.
  assert.equal(find, 0.5 * 0.4 + (1000 / 1e6) * 2.0);
  assert.equal(worstCaseCost({ maxTokens: 1000, pricing: null, maxInputTokens: MAX_INPUT_TOKENS }), null, "no pricing means no bound");
  assert.equal(worstCaseCost({ maxTokens: 1000, pricing: PRICING, maxInputTokens: 0 }), null, "no input bound means no bound");
  assert.ok(derive > find);
});

test("budget compare uses the unrounded spend sum", async () => {
  const { budgetAllows } = await import("../src/lib/trace.js");
  // True total 2.0000008 exceeds a 2.0000005 cap; rounding to microdollars
  // (2.0) before comparing would UNDERSTATE spend and allow the call.
  const entries = [1.0000004, 1.0000004].map((c) => ({
    ok: true, usageKnown: true, costUsd: c,
    promptTokens: 1, completionTokens: 1, totalTokens: 2,
  }));
  const check = budgetAllows(entries, 2.0000005);
  assert.equal(check.allowed, false);
  assert.equal(check.reason, "budget-exceeded");
});

test("budgetAllows fails closed on an untrustworthy cap", async () => {
  const { budgetAllows } = await import("../src/lib/trace.js");
  for (const bad of [NaN, 0, -5, "2", undefined, null, Infinity]) {
    const r = budgetAllows([], bad);
    assert.equal(r.allowed, false, `cap ${String(bad)} must block`);
    assert.equal(r.reason, "budget-cap-invalid");
  }
});

test("rejected credentials do not spend or hide costs, but reservations still protect the cap", async () => {
  const { budgetAllows } = await import("../src/lib/trace.js");
  const rejected = makeTraceEntry({ model: MODEL, pricing: PRICING, ok: false, status: 401, error: "http-401" });
  const entries = [rejected, { pending: true, reservedUsd: 0.32 }];
  const settled = summarizeTrace(entries, { includeReservations: false });
  assert.equal(settled.costUsd, 0);
  assert.equal(settled.failedCalls, 1);
  assert.equal(settled.pendingReservations, 1);
  assert.equal(rejected.usageKnown, false);
  assert.equal(budgetAllows(entries, 0.32).allowed, false);
  assert.equal(budgetAllows([rejected], 0.32).allowed, true);
});

test("malformed and legacy trace entries are never counted as free", () => {
  const negative = makeTraceEntry({ model: MODEL, pricing: PRICING, usage: { prompt_tokens: -5, completion_tokens: 10 } });
  assert.equal(negative.usageKnown, false, "negative token counts are unknown, not valid");
  const nanEntry = makeTraceEntry({ model: MODEL, pricing: PRICING, usage: { prompt_tokens: NaN, completion_tokens: 10 } });
  assert.equal(nanEntry.usageKnown, false);
  // Legacy entry from before usageKnown existed: has numbers, no flag.
  const legacy = { ts: new Date().toISOString(), model: "legacy-model", ok: true, promptTokens: 100, completionTokens: 10, costUsd: 0.000015 };
  const s = summarizeTrace([legacy]);
  assert.equal(s.usageIncomplete, true, "legacy entries without usageKnown are not assumed honest");
  assert.equal(s.costUsd, null);
  // Negative stored cost is rejected too.
  const bad = { ts: new Date().toISOString(), ok: true, usageKnown: true, promptTokens: 1, completionTokens: 1, costUsd: -1 };
  assert.equal(summarizeTrace([bad]).usageIncomplete, true);
});
