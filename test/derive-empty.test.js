import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveRegexWithEmber, DERIVE_MAX_TOKENS } from "../src/ember/client.js";

const SELECTION = {
  model: "test-model-a",
  apiBase: "https://api.example.test/v1",
  pricing: { promptPer1m: 0.4, completionPer1m: 2.0, currency: "USD" },
  maxInputTokens: 500_000,
  eligibility: { freeAvailable: false, paidAvailable: true },
  retrievedAt: Date.now(),
};


function stubFetch(body) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

test("empty content cut off at the output limit is reported distinctly, no retry", async () => {
  const s = stubFetch({ choices: [{ message: { content: null }, finish_reason: "length" }], usage: { prompt_tokens: 97, completion_tokens: 2000, total_tokens: 2097 } });
  try {
    const r = await deriveRegexWithEmber({ apiKey: "k", selection: SELECTION, label: "Balance", sampleText: "$100.05" });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "model-empty-output-limit");
    assert.ok(r.trace && r.trace.ok === true, "usage still traced");
    assert.equal(s.calls.length, 1, "exactly one request, no automatic retry");
    assert.equal(s.calls[0].body.max_tokens, DERIVE_MAX_TOKENS);
    assert.equal(s.calls[0].body.reasoning_effort, "low");
  } finally { s.restore(); }
});

test("empty content with a normal stop is model-empty", async () => {
  const s = stubFetch({ choices: [{ message: { content: "  " }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
  try {
    const r = await deriveRegexWithEmber({ apiKey: "k", selection: SELECTION, label: "Balance", sampleText: "$100.05" });
    assert.equal(r.reason, "model-empty");
  } finally { s.restore(); }
});

test("derive output budget leaves headroom over the observed 2000-token reasoning burn", () => {
  assert.ok(DERIVE_MAX_TOKENS >= 4000);
});

test("a call that outlives its deadline reports timeout with its reservation, never throws", async () => {
  const hanging = (url, { signal } = {}) => new Promise((_, reject) => {
    // Real deadline path: the client's AbortController must fire the abort.
    signal?.addEventListener("abort", () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    });
  });
  const orig = globalThis.fetch;
  globalThis.fetch = hanging;
  try {
    const r = await deriveRegexWithEmber({ apiKey: "k", selection: SELECTION, label: "b", sampleText: "$1.00", timeoutMs: 50 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "timeout");
    assert.ok(r.trace && r.trace.ok === false, "timed-out request leaves a failed trace for settlement");
    assert.equal(r.trace.error, "timeout");
    assert.equal(r.trace.usageKnown, false, "unknown usage is unknown, not zero");
    assert.equal(r.trace.costUsd, null);
  } finally { globalThis.fetch = orig; }
});

test("malformed 200 bodies and misshapen envelopes never throw, never fabricate", async () => {
  const orig = globalThis.fetch;
  const cases = [
    { name: "bad json", json: async () => { throw new SyntaxError("unexpected token"); } },
    { name: "choices not array", json: async () => ({ choices: { 0: { message: { content: "x" } } } }) },
    { name: "non-object", json: async () => "ok" },
  ];
  for (const c of cases) {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: c.json });
    const r = await deriveRegexWithEmber({ apiKey: "k", selection: SELECTION, label: "b", sampleText: "$1.00" });
    assert.equal(r.ok, false, c.name);
    assert.equal(r.reason, "bad-response", c.name);
    assert.ok(r.trace, `${c.name}: sent request leaves a trace`);
    assert.equal(r.trace.costUsd, null, `${c.name}: no fabricated cost`);
  }
  // A missing choices array is a valid empty answer, not a malformed body.
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
  try {
    const r = await deriveRegexWithEmber({ apiKey: "k", selection: SELECTION, label: "b", sampleText: "$1.00" });
    assert.equal(r.reason, "model-empty", "empty answer decodes, then fails on content, not on shape");
  } finally { globalThis.fetch = orig; }
});
