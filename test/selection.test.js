// Validated model selection: shape, eligibility, and staleness rules, plus
// the no-send guarantees (stale/missing/ineligible/denied => no HTTP, no
// trace, no reservation).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateSelection, DEFAULT_SELECTION_MAX_AGE_MS } from "../src/lib/selection.js";
import { deriveRegexWithEmber } from "../src/ember/client.js";
import { learnPattern, readWithFallback } from "../src/lib/fallback.js";

const good = () => ({
  model: "test-model-a",
  apiBase: "https://api.example.test/v1",
  pricing: { promptPer1m: 0.4, completionPer1m: 2.0, currency: "USD" },
  maxInputTokens: 500_000,
  eligibility: { freeAvailable: false, paidAvailable: true },
  retrievedAt: Date.now(),
});

test("a complete fresh eligible selection validates", () => {
  const v = validateSelection(good());
  assert.equal(v.ok, true);
  assert.equal(v.selection.model, "test-model-a");
  assert.equal(v.selection.pricing.promptPer1m, 0.4);
});

test("missing, malformed, and non-https selections fail closed", () => {
  for (const bad of [undefined, null, "x", []]) {
    assert.equal(validateSelection(bad).reason, "selection-missing", JSON.stringify(bad));
  }
  assert.equal(validateSelection({}).reason, "selection-invalid", "present-but-empty is invalid, not missing");
  assert.equal(validateSelection({ ...good(), model: "" }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), model: 42 }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), apiBase: "http://public.example.com/v1" }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), apiBase: "notaurl" }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), pricing: { promptPer1m: -1, completionPer1m: 2, currency: "USD" } }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), pricing: { promptPer1m: 0.4, completionPer1m: NaN, currency: "USD" } }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), pricing: { promptPer1m: 0.4, completionPer1m: 2, currency: "" } }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), maxInputTokens: 0 }).reason, "selection-invalid");
  assert.equal(validateSelection({ ...good(), eligibility: { freeAvailable: "yes", paidAvailable: true } }).reason, "selection-invalid");
  // Loopback http is allowed for local mock servers, like secure contexts.
  assert.equal(validateSelection({ ...good(), apiBase: "http://127.0.0.1:9/v1" }).ok, true);
  assert.equal(validateSelection({ ...good(), apiBase: "http://localhost:9/v1" }).ok, true);
});

test("neither-free-nor-paid is ineligible, not a silent free tier", () => {
  const v = validateSelection({ ...good(), eligibility: { freeAvailable: false, paidAvailable: false } });
  assert.equal(v.ok, false);
  assert.equal(v.reason, "selection-ineligible");
});

test("stale attestations fail closed", () => {
  const stale = { ...good(), retrievedAt: Date.now() - 8 * 24 * 3600 * 1000 };
  assert.equal(validateSelection(stale).reason, "selection-stale");
  assert.equal(validateSelection({ ...good(), retrievedAt: "yesterday" }).reason, "selection-stale");
  assert.equal(validateSelection({ ...good(), retrievedAt: Date.now(), maxAgeMs: 0 }).reason, "selection-invalid");
});

test("default max age is seven days", () => {
  assert.equal(DEFAULT_SELECTION_MAX_AGE_MS, 7 * 24 * 3600 * 1000);
});

test("denied reserve sends no HTTP and leaves no trace", async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (...args) => { calls.push(args); throw new Error("must not fetch"); };
  try {
    const r = await deriveRegexWithEmber({
      apiKey: "k", selection: good(), label: "b", sampleText: "$1.00",
      preSend: async () => ({ allowed: false, reason: "budget-exceeded" }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "budget-exceeded");
    assert.equal(r.noRequest, true);
    assert.equal(r.trace, undefined, "denied calls leave no trace entry");
    assert.equal(calls.length, 0, "denied reserve must not send HTTP");
  } finally { globalThis.fetch = orig; }
});

test("stale selection blocks learning before any call", async () => {
  let calls = 0;
  const stale = { ...good(), retrievedAt: 1 };
  const r = await learnPattern({
    settings: { emberEnabled: true, apiKey: "k", selection: stale },
    label: "b", trainingText: "$1.00 balance",
    call: async () => { calls++; throw new Error("must not call"); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "selection-stale");
  assert.equal(r.trace, undefined);
  assert.equal(calls, 0);
});

test("model removed from the catalog reads as missing selection, not a fallback order", async () => {
  const r = await readWithFallback({
    text: "cannot parse this", pattern: null,
    settings: { emberEnabled: true, apiKey: "k", allowPageText: true }, // no selection attested
    label: "b",
    call: async () => { throw new Error("must not call"); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "selection-missing");
});

test("grants validate as user attestations, empty means none recorded", async () => {
  const { validateGrants, grantStatus } = await import("../src/lib/selection.js");
  assert.deepEqual(validateGrants(undefined), { ok: true, grants: [] });
  assert.deepEqual(validateGrants([]), { ok: true, grants: [] });
  assert.equal(validateGrants("x").reason, "grants-invalid");
  assert.equal(validateGrants([{ label: "", amount: 1, unit: "USD", retrievedAt: Date.now() }]).reason, "grants-invalid");
  assert.equal(validateGrants([{ label: "g", amount: -1, unit: "USD", retrievedAt: Date.now() }]).reason, "grants-invalid");
  assert.equal(validateGrants([{ label: "g", amount: 1, unit: "", retrievedAt: Date.now() }]).reason, "grants-invalid");
  assert.equal(validateGrants([{ label: "g", amount: 1, unit: "USD", expiresAt: -5, retrievedAt: Date.now() }]).reason, "grants-invalid");
  const now = Date.now();
  const v = validateGrants([{ label: " Promo ", amount: 100, unit: " USD ", expiresAt: now + 30 * 864e5, retrievedAt: now }]);
  assert.equal(v.ok, true);
  assert.equal(v.grants[0].label, "Promo", "trims, does not invent");
  assert.equal(v.grants[0].source, "manual");
  assert.equal(grantStatus(v.grants[0], now), "active");
  assert.equal(grantStatus({ ...v.grants[0], expiresAt: now + 864e5 }, now), "expiring-soon");
  assert.equal(grantStatus({ ...v.grants[0], expiresAt: now - 1 }, now), "expired");
  assert.equal(grantStatus({ ...v.grants[0], expiresAt: null }, now), "expiry-unknown", "unknown expiry stays unknown, never inferred");
  assert.equal(grantStatus({ ...v.grants[0], retrievedAt: now - 8 * 864e5 }, now), "stale", "stale sync is distinct from expired");
});

test("export v2 carries grants when supplied, defaults to none", async () => {
  const { buildTrackersExport } = await import("../src/lib/export.js");
  const plain = buildTrackersExport([], {});
  assert.equal(plain.version, 2);
  assert.deepEqual(plain.grants, []);
  const withGrants = buildTrackersExport([], { grants: [{ id: "g1", label: "Promo", amount: 100, unit: "USD", expiresAt: null, retrievedAt: 1, source: "manual" }] });
  assert.equal(withGrants.grants.length, 1);
  assert.equal(withGrants.grants[0].unit, "USD", "native unit preserved, never converted");
});
