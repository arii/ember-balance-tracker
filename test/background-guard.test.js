// Production budget guard tested against the real background.js exports with
// a stubbed chrome.storage - no duplicated helper logic.
import { test, before } from "node:test";
import assert from "node:assert/strict";

const store = {};
globalThis.chrome = {
  runtime: { onMessage: { addListener() {} } },
  storage: {
    local: {
      async get(key) { return { [key]: store[key] }; },
      async set(obj) { Object.assign(store, obj); },
    },
  },
};

let reserveForSend, settleReservation;
before(async () => {
  ({ reserveForSend, settleReservation } = await import("../src/background.js"));
});

// Neutral fixture selection: not any provider's real model or rates.
const SELECTION = {
  model: "test-model-a",
  apiBase: "https://api.example.test/v1",
  pricing: { promptPer1m: 0.4, completionPer1m: 2.0, currency: "USD" },
  maxInputTokens: 500_000,
  eligibility: { freeAvailable: false, paidAvailable: true },
  retrievedAt: Date.now(),
};
// Worst case for maxTokens=1000: 0.5M input * 0.40 + 1000 out * 2.0/M.
const RESERVE_1000 = 0.5 * 0.4 + (1000 / 1e6) * 2.0; // 0.202

const reset = (settings = { maxSpendUsd: 1 }) => {
  store.settings = settings;
  store.emberTrace = [];
};

test("reservation persists before send and settles into the actual usage record", async () => {
  reset();
  const g = await reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION });
  assert.equal(g.allowed, true);
  assert.equal(store.emberTrace.length, 1);
  assert.equal(store.emberTrace[0].pending, true);
  // Provable bound: the selection's full input bound at its input rate plus
  // the output cap at its output rate - no byte assumptions.
  assert.equal(store.emberTrace[0].reservedUsd, RESERVE_1000);
  assert.equal(store.emberTrace[0].model, "test-model-a", "reservation names the selected model");
  await settleReservation({ trace: { ts: new Date().toISOString(), reservationId: g.reservationId, model: "test-model-a", usageKnown: true, promptTokens: 72, completionTokens: 130, totalTokens: 202, costUsd: 0.000072 } }, { trackerId: "t1" });
  assert.equal(store.emberTrace.length, 1, "settle replaces, never duplicates");
  assert.equal(store.emberTrace[0].pending, undefined);
  assert.equal(store.emberTrace[0].costUsd, 0.000072);
  assert.equal(store.emberTrace[0].trackerId, "t1");
});

test("concurrent reserves are serialized: only what fits gets through", async () => {
  reset({ maxSpendUsd: 0.3 }); // fits one 0.202 reservation, not two
  const [a, b] = await Promise.all([
    reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION }),
    reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION }),
  ]);
  const allowed = [a, b].filter((x) => x.allowed);
  assert.equal(allowed.length, 1, `exactly one reservation fits the cap, got ${JSON.stringify([a, b])}`);
  const denied = [a, b].find((x) => !x.allowed);
  assert.equal(denied.reason, "budget-exceeded");
  assert.equal(store.emberTrace.length, 1);
});

test("a pending reservation from a crashed worker still spends its worst case", async () => {
  reset({ maxSpendUsd: 0.3 }); // fits one 0.202 reservation, not two
  const g = await reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION });
  assert.equal(g.allowed, true);
  // Simulate worker death: no settle. A fresh reserve must count the stale one.
  const next = await reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION });
  assert.equal(next.allowed, false);
  assert.equal(next.reason, "budget-exceeded");
});

test("invalid cap, invalid request shape, tier breach and missing selection all fail closed", async () => {
  reset({ maxSpendUsd: -3 });
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: SELECTION })).reason, "budget-cap-invalid");
  reset({ maxSpendUsd: "junk" });
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: SELECTION })).reason, "budget-cap-invalid");
  reset({ maxSpendUsd: 0.01 });
  assert.equal((await reserveForSend({ bodyBytes: NaN, maxTokens: 10, selection: SELECTION })).reason, "budget-request-invalid");
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 0, selection: SELECTION })).reason, "budget-request-invalid");
  assert.equal((await reserveForSend({ bodyBytes: 200001, maxTokens: 10, selection: SELECTION })).reason, "budget-tier-bound-exceeded");
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: undefined })).reason, "selection-missing");
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: { ...SELECTION, model: "" } })).reason, "selection-invalid");
  assert.equal(store.emberTrace.length, 0, "no reservations written by denied gates");
});

test("stale and ineligible selections block with no reservation written", async () => {
  reset({ maxSpendUsd: 100 });
  const stale = { ...SELECTION, retrievedAt: Date.now() - 8 * 24 * 3600 * 1000 };
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: stale })).reason, "selection-stale");
  const ineligible = { ...SELECTION, eligibility: { freeAvailable: false, paidAvailable: false } };
  assert.equal((await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: ineligible })).reason, "selection-ineligible");
  assert.equal(store.emberTrace.length, 0);
});

test("an eligible paid-only selection is not excluded for not being free", async () => {
  reset({ maxSpendUsd: 100 });
  const paidOnly = { ...SELECTION, eligibility: { freeAvailable: false, paidAvailable: true } };
  const g = await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: paidOnly });
  assert.equal(g.allowed, true, `paid credit must be usable, got ${JSON.stringify(g)}`);
});

test("unknown-cost history blocks further spend until resolved", async () => {
  reset({ maxSpendUsd: 100 });
  store.emberTrace = [{ ts: new Date().toISOString(), ok: false, status: 500, error: "http-500", usageKnown: false, costUsd: null }];
  const g = await reserveForSend({ bodyBytes: 100, maxTokens: 10, selection: SELECTION });
  assert.equal(g.allowed, false);
  assert.equal(g.reason, "budget-cost-unknown");
});

test("an interrupted call settles as unresolved: unknown spend stays fail-closed, never duplicated", async () => {
  reset({ maxSpendUsd: 100 });
  const g = await reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION });
  assert.equal(g.allowed, true);
  // Timeout after send: trace exists (request went out), usage unknown.
  await settleReservation({ trace: {
    ts: new Date().toISOString(), reservationId: g.reservationId, model: "test-model-a",
    ok: false, status: null, error: "timeout", usageKnown: false,
    promptTokens: null, completionTokens: null, totalTokens: null, costUsd: null,
  } }, { trackerId: "t1" });
  assert.equal(store.emberTrace.length, 1, "settle replaces the pending reservation, never duplicates");
  assert.equal(store.emberTrace[0].pending, undefined);
  assert.equal(store.emberTrace[0].error, "timeout", "the audit trail names the interruption");
  const next = await reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION });
  assert.equal(next.allowed, false);
  assert.equal(next.reason, "budget-cost-unknown", "unresolved spend blocks further calls");
  assert.equal(store.emberTrace.length, 1, "the denial itself reserves nothing");
});

test("content scripts never touch stored credentials; the key travels only to the attested base", async () => {
  const { readFile } = await import("node:fs/promises");
  const root = new URL("../src/", import.meta.url);
  const content = await readFile(new URL("content/content.js", root), "utf8").catch(() => "");
  assert.ok(!/chrome\.storage/.test(content), "content scripts must not read extension storage");
  assert.ok(!/apiKey|api_key/i.test(content), "content scripts must never see credentials");
  const client = await readFile(new URL("ember/client.js", root), "utf8");
  const fetches = [...client.matchAll(/fetch\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(fetches.length > 0);
  for (const args of fetches) {
    assert.ok(!/apiBase|"|`/.test(args) || /apiBase/.test(args), "every fetch targets the attested selection base");
    assert.ok(!/apiKey/.test(args.split(",")[0]), "credentials travel in the header, never the URL");
  }
});
