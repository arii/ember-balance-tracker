// Issue #77: AI failures stay recoverable and reservations reconcile.
// Transport faults (timeout, malformed 200, schema mismatch), a throwing
// budget gate, and worker-restart interruption all yield auditable outcomes;
// user-facing text never carries raw response bodies or reason codes.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { findBalanceWithEmber, CHAT_TIMEOUT_MS } from "../src/ember/client.js";
import { learnPattern, readWithFallback } from "../src/lib/fallback.js";
import { describeAiFailure, describeReadFailure, isAiFailureReason } from "../src/lib/messages.js";

const SELECTION = {
  model: "test-model-a",
  apiBase: "https://api.example.test/v1",
  pricing: { promptPer1m: 0.4, completionPer1m: 2.0, currency: "USD" },
  maxInputTokens: 500_000,
  eligibility: { freeAvailable: false, paidAvailable: true },
  retrievedAt: Date.now(),
};

const CALL = { apiKey: "k", selection: SELECTION, label: "Balance", pageText: "Balance $100.05" };

function stubFetch(impl) {
  const orig = globalThis.fetch;
  globalThis.fetch = impl;
  return () => { globalThis.fetch = orig; };
}

test("chat sends an abort signal and reports a hanging request as timeout", async () => {
  let seenSignal = null;
  const restore = stubFetch(
    (url, init) =>
      new Promise((resolve, reject) => {
        seenSignal = init.signal;
        init.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))
        );
      })
  );
  try {
    const r = await findBalanceWithEmber({ ...CALL, timeoutMs: 20 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "timeout");
    assert.ok(seenSignal instanceof AbortSignal, "fetch gets an abort signal");
  } finally {
    restore();
  }
});

test("default transport bound is sane and documented", () => {
  assert.ok(Number.isFinite(CHAT_TIMEOUT_MS) && CHAT_TIMEOUT_MS >= 1000);
});

test("malformed 200 settles: bad-response carries the reservation id", async () => {
  const restore = stubFetch(async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  }));
  try {
    const r = await findBalanceWithEmber({
      ...CALL,
      preSend: async () => ({ allowed: true, reservationId: "res-1", reservedUsd: 0.2 }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "bad-response");
    assert.equal(r.trace.status, 200);
    assert.equal(r.trace.reservationId, "res-1", "settlement can find the reservation");
  } finally {
    restore();
  }
});

test("unexpected response shape is bad-response, still settled", async () => {
  const restore = stubFetch(async () => ({ ok: true, status: 200, json: async () => ({ surprise: [] }) }));
  try {
    const r = await findBalanceWithEmber({
      ...CALL,
      preSend: async () => ({ allowed: true, reservationId: "res-2", reservedUsd: 0.2 }),
    });
    assert.equal(r.reason, "bad-response");
    assert.equal(r.trace.reservationId, "res-2");
  } finally {
    restore();
  }
});

test("a throwing budget gate becomes budget-gate-error, never a throw", async () => {
  let fetched = false;
  const restore = stubFetch(async () => {
    fetched = true;
    return { ok: true, status: 200, json: async () => ({}) };
  });
  try {
    const r = await findBalanceWithEmber({
      ...CALL,
      preSend: async () => {
        throw new Error("storage down");
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "budget-gate-error");
    assert.equal(r.noRequest, true);
    assert.equal(fetched, false, "no request leaves on a gate failure");
  } finally {
    restore();
  }
});

test("fallback learnPattern converts a throwing call into ember-call-failed", async () => {
  const settings = { emberEnabled: true, apiKey: "k", selection: SELECTION };
  const r = await learnPattern({
    settings,
    label: "Balance",
    trainingText: "Balance $100.05",
    call: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "ember-call-failed");
});

test("fallback readWithFallback converts a throwing call into ember-call-failed", async () => {
  const settings = { emberEnabled: true, apiKey: "k", allowPageText: true, selection: SELECTION };
  const r = await readWithFallback({
    text: "no number here",
    pattern: null,
    settings,
    label: "Balance",
    pageText: "Balance $100.05",
    call: async () => {
      throw new Error("boom");
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "ember-call-failed");
});

test("AI failure text is actionable and carries no reason code or secret", () => {
  const cases = {
    timeout: /timed out.*try again/,
    "network-error": /could not be reached/,
    "ember-call-failed": /could not be reached/,
    "http-401": /rejected the key/,
    "credential-destination-mismatch": /rejected the key/,
    "http-429": /rate-limited/,
    "http-500": /provider error/,
    "bad-response": /could not use/,
    "ai-unparseable": /could not use/,
    "model-none": /no usable answer/,
    "budget-exceeded": /spend cap is reached/,
    "budget-cost-unknown": /cost is unknown/,
    "budget-gate-error": /internal error/,
    "derive-failed": /internal error/,
    "reservation-interrupted": /interrupted.*reserved bound/,
    "ember-disabled": /is off/,
  };
  for (const [reason, re] of Object.entries(cases)) {
    const text = describeAiFailure(reason);
    assert.match(text, re, reason);
    assert.ok(!text.includes("Bearer"), `${reason}: no secret`);
  }
  assert.match(describeAiFailure("http-418"), /provider error/, "unmapped http code stays generic");
  assert.equal(describeAiFailure("anchor-mismatch"), null, "non-AI reasons stay null");
  assert.equal(describeAiFailure("pattern-rejected-foo"), null, "validation reasons stay null");
});

test("read failures route AI reasons to recovery text", () => {
  assert.match(describeReadFailure("timeout", "X"), /timed out/);
  assert.match(describeReadFailure("http-418", "X"), /provider error/);
  assert.match(describeReadFailure("budget-exceeded", "X"), /spend cap/);
  assert.match(
    describeReadFailure("anchor-mismatch", "X"),
    /layout changed/,
    "deterministic reasons are untouched"
  );
  assert.match(describeReadFailure("weird-new-code", "X"), /weird-new-code/, "unknown codes keep the old default");
  assert.equal(isAiFailureReason("timeout"), true);
  assert.equal(isAiFailureReason("http-418"), true);
  assert.equal(isAiFailureReason("anchor-mismatch"), false);
});

// Background settlement paths need the real background.js with stubbed storage.
const store = {};
globalThis.chrome = {
  runtime: { onMessage: { addListener() {} } },
  storage: {
    local: {
      async get(key) {
        return { [key]: store[key] };
      },
      async set(obj) {
        Object.assign(store, obj);
      },
    },
  },
};

let reserveForSend, reconcilePendingReservations, derivePattern;
before(async () => {
  ({ reserveForSend, reconcilePendingReservations, derivePattern } = await import("../src/background.js"));
});

const reset = (settings = { maxSpendUsd: 1 }) => {
  store.settings = settings;
  store.emberTrace = [];
  delete store.trackers;
};

test("worker-restart reconciliation settles pendings at the reserved bound", async () => {
  reset();
  const g = await reserveForSend({ bodyBytes: 2000, maxTokens: 1000, selection: SELECTION });
  assert.equal(g.allowed, true);
  // Simulate the restart: the pending row below is all that survived.
  const n = await reconcilePendingReservations();
  assert.equal(n, 1);
  const [e] = store.emberTrace;
  assert.equal(e.pending, undefined, "no longer pending");
  assert.equal(e.ok, false);
  assert.equal(e.error, "reservation-interrupted");
  assert.equal(e.costUsd, e.reservedUsd, "charged at the bound, never below it");
  assert.equal(e.usageKnown, true, "bounded charge keeps the budget usable");
  assert.equal(await reconcilePendingReservations(), 0, "idempotent");
});

test("reconciliation leaves an invalid bound unknown and fail-closed", async () => {
  reset();
  store.emberTrace = [{ ts: new Date().toISOString(), reservationId: "r-bad", pending: true, reservedUsd: NaN, model: "m", pricing: SELECTION.pricing, ok: false, status: null, error: "reservation-pending", usageKnown: false }];
  assert.equal(await reconcilePendingReservations(), 1);
  const [e] = store.emberTrace;
  assert.equal(e.error, "reservation-interrupted");
  assert.equal(e.usageKnown, false, "unbounded spend stays unknown");
  assert.equal(e.costUsd, null);
});

test("derivePattern never throws: storage failure becomes derive-failed", async () => {
  reset({ maxSpendUsd: 1, emberEnabled: true, apiKey: "k", selection: SELECTION });
  store.trackers = [{ id: "t1", label: "Balance" }];
  const origSet = globalThis.chrome.storage.local.set;
  globalThis.chrome.storage.local.set = async () => {
    throw new Error("disk full");
  };
  try {
    const r = await derivePattern("t1", "Balance $100.05");
    assert.equal(r.ok, false);
    assert.equal(r.reason, "derive-failed");
  } finally {
    globalThis.chrome.storage.local.set = origSet;
  }
});
