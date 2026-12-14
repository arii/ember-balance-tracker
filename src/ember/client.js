// AI fallback client. Optional fallback only.
// The API key lives in chrome.storage.local (entered on the Options page),
// is never bundled, and calls happen only when the user enabled the fallback
// AND a deterministic read failed. Every call is trace-logged for the
// hackathon's proof-of-usage requirement.
//
// The model, base URL and pricing NEVER live here: they arrive per call in
// the validated selection (src/lib/selection.js). A call without one fails
// closed before any HTTP happens.

import { makeTraceEntry } from "../lib/trace.js";

// Hard input cap: a sanity limit on request size (the background guard's
// reservation is priced from the selection's input bound, not from body
// bytes - no provider documents a tokens-per-byte ratio).
// Reasoning models may spend completion_tokens on private reasoning; these
// tasks are direct-answer lookups, so reasoning effort stays "low" and the
// remaining caps are headroom for the answer plus light reasoning, not
// deliberation room.
export const MAX_INPUT_CHARS = 4000;
export const MAX_LABEL_CHARS = 200; // user-entered; capped so prompts stay bounded
const capInput = (s) => (typeof s === "string" && s.length > MAX_INPUT_CHARS ? s.slice(0, MAX_INPUT_CHARS) : s);
const capLabel = (s) => (typeof s === "string" && s.length > MAX_LABEL_CHARS ? s.slice(0, MAX_LABEL_CHARS) : s);

const PROMPT = (label, pageText) => [
  {
    role: "system",
    content:
      "You find a single account balance or credit amount in page text. " +
      "Answer with only the amount and unit, e.g. \"$100.05\" or \"4000 credits\". If none is present, answer NONE.",
  },
  {
    role: "user",
    content: `The user tracks "${capLabel(label)}". Page text:\n\n${capInput(pageText)}`,
  },
];

const REGEX_PROMPT = (label, sampleText) => [
  {
    role: "system",
    content:
      "You write one JavaScript-compatible regular expression that extracts an account balance " +
      "or credit amount from page text. The amount itself must be in capture group 1. " +
      "Keep it under 120 characters. No nested quantified groups, no backreferences, no quantifier above {64}. " +
      "Answer with only the regex, no explanation, no backticks.",
  },
  {
    role: "user",
    content: `The user tracks "${capLabel(label)}". Example page text containing the current value:\n\n${capInput(sampleText)}`,
  },
];

// Shared transport. The exact request body is serialized FIRST and measured;
// the injected preSend gate (the background budget guard) sees the real
// UTF-8 byte count and output cap before any request leaves, and a denial
// means no HTTP happens at all. On failure returns a reason + HTTP status
// only: the error body is never read into the result, and the API key never
// leaves the header. This function never throws for transport or provider
// failures: timeout, network error and malformed responses all come back as
// { ok: false, reason }, so callers can always settle the reservation and
// report accurately instead of bypassing settlement on an exception.
export const FETCH_TIMEOUT_MS = 60_000;
async function chat({ apiKey, selection, messages, maxTokens, preSend, timeoutMs = FETCH_TIMEOUT_MS }) {
  const model = selection?.model;
  const apiBase = selection?.apiBase;
  if (typeof model !== "string" || !model || typeof apiBase !== "string" || !apiBase) {
    return { ok: false, reason: "invalid-selection", status: null, noRequest: true };
  }
  const body = JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, reasoning_effort: "low" });
  const bodyBytes = new TextEncoder().encode(body).length;
  let reservationId = null;
  if (preSend) {
    const gate = await preSend({ bodyBytes, maxTokens, selection });
    if (!gate.allowed) return { ok: false, reason: gate.reason || "budget-denied", status: null, budget: gate, noRequest: true };
    reservationId = gate.reservationId ?? null;
  }
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : FETCH_TIMEOUT_MS;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), timeout);
  let res;
  try {
    res = await fetch(`${apiBase.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body,
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
  } catch (err) {
    return { ok: false, reason: err?.name === "AbortError" ? "timeout" : "network-error", status: null, reservationId };
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) return { ok: false, reason: `http-${res.status}`, status: res.status, reservationId };
  let data;
  try {
    data = await res.json();
  } catch {
    return { ok: false, reason: "bad-response", status: res.status, reservationId };
  }
  // Shape-check the envelope: data must be an object, choices if present an
  // array. A missing/null message content is a VALID empty answer (existing
  // length-cutoff behavior), not a malformed response. Usage is validated
  // downstream (unknown stays unknown, never zero).
  if (typeof data !== "object" || data === null || (data.choices !== undefined && !Array.isArray(data.choices))) {
    return { ok: false, reason: "bad-response", status: res.status, reservationId };
  }
  const message = data.choices?.[0]?.message;
  const text = typeof message?.content === "string" ? message.content.trim() : "";
  return { ok: true, text, finishReason: data.choices?.[0]?.finish_reason ?? null, usage: data?.usage, reservationId };
}

// A trace exists IFF a request was actually sent. Budget-denied calls carry
// noRequest and produce no trace entry - they never reached the API.
const traceFor = (label, model, pricing, r) =>
  r.noRequest ? undefined : makeTraceEntry(r.ok
    ? { label, model, pricing, usage: r.usage, reservationId: r.reservationId }
    : { label, model, pricing, ok: false, status: r.status, error: r.reason, reservationId: r.reservationId });

/**
 * Training-time step (per the extension's click-to-train design): ask the
 * selected model once how to extract the amount, as a deterministic regex
 * usable for later reads without AI calls.
 */
// Output budget for the derive call. completion_tokens may include private
// reasoning even at reasoning_effort "low" - 4000 leaves headroom for the
// short regex after light reasoning.
export const DERIVE_MAX_TOKENS = 4000;

export async function deriveRegexWithEmber({ apiKey, selection, label, sampleText, preSend }) {
  if (!apiKey) return { ok: false, reason: "no-api-key" };
  const r = await chat({ apiKey, selection, messages: REGEX_PROMPT(label, sampleText), maxTokens: 4000 /* = DERIVE_MAX_TOKENS, asserted in test */, preSend });
  const trace = traceFor(label, selection?.model ?? null, selection?.pricing ?? null, r);
  if (!r.ok) return { ok: false, reason: r.reason, trace, ...(r.noRequest ? { noRequest: true } : {}) };
  const pattern = r.text.replace(/^`+|`+$/g, "").trim();
  if (!pattern) return { ok: false, reason: r.finishReason === "length" ? "model-empty-output-limit" : "model-empty", trace };
  return { ok: true, pattern, trace };
}

export async function findBalanceWithEmber({ apiKey, selection, label, pageText, preSend }) {
  if (!apiKey) return { ok: false, reason: "no-api-key" };
  const r = await chat({ apiKey, selection, messages: PROMPT(label, pageText), maxTokens: 1000, preSend });
  const trace = traceFor(label, selection?.model ?? null, selection?.pricing ?? null, r);
  if (!r.ok) return { ok: false, reason: r.reason, trace, ...(r.noRequest ? { noRequest: true } : {}) };
  if (!r.text || /^NONE\b/i.test(r.text)) return { ok: false, reason: "model-none", trace };
  return { ok: true, text: r.text, trace };
}
