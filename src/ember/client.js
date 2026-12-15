// AI fallback client. Optional fallback only.
// The API key lives in chrome.storage.local (entered on the Options page),
// is never bundled, and is used for opted-in training or a separately
// consented last-resort manual read. Every call is trace-logged for the
// hackathon's proof-of-usage requirement.
//
// The model, base URL and pricing NEVER live here: they arrive per call in
// the validated selection (src/lib/selection.js). A call without one fails
// closed before any HTTP happens.

import { makeTraceEntry } from "../lib/trace.js";
import { boundApiBase } from "../lib/api-destination.js";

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

// Explicit bound on transport time: training waits on this call after the
// local save, so a hanging request must fail into the normal settlement path
// instead of stalling the worker. Exported for tests.
export const CHAT_TIMEOUT_MS = 30_000;

// Shared transport. The exact request body is serialized FIRST and measured;
// the injected preSend gate (the background budget guard) sees the real
// UTF-8 byte count and output cap before any request leaves, and a denial
// means no HTTP happens at all. On failure returns a reason + HTTP status
// only: the error body is never read into the result, and the API key never
// leaves the header.
async function chat({ apiKey, credentialBase, selection, messages, maxTokens, preSend, timeoutMs = CHAT_TIMEOUT_MS }) {
  const model = selection?.model;
  if (typeof model !== "string" || !model) {
    return { ok: false, reason: "invalid-selection", status: null, noRequest: true };
  }
  const apiBase = boundApiBase(selection?.apiBase, credentialBase);
  if (!apiBase) return { ok: false, reason: "credential-destination-mismatch", status: null, noRequest: true };
  const body = JSON.stringify({ model, messages, max_tokens: maxTokens, temperature: 0, reasoning_effort: "low" });
  const bodyBytes = new TextEncoder().encode(body).length;
  let reservationId = null;
  if (preSend) {
    let gate;
    try {
      gate = await preSend({ bodyBytes, maxTokens, selection });
    } catch {
      // The gate threw before returning a verdict: no request was sent and no
      // reservation id came back, so there is nothing to settle. Report the
      // gate failure explicitly instead of throwing past settlement.
      return { ok: false, reason: "budget-gate-error", status: null, noRequest: true };
    }
    if (!gate.allowed) return { ok: false, reason: gate.reason || "budget-denied", status: null, budget: gate, noRequest: true };
    reservationId = gate.reservationId ?? null;
  }
  let res;
  try {
    res = await fetch(`${apiBase}/chat/completions`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body,
    });
  } catch (e) {
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { ok: false, reason: timedOut ? "timeout" : "network-error", status: null, reservationId };
  }
  if (!res.ok) return { ok: false, reason: `http-${res.status}`, status: res.status, reservationId };
  try {
    const data = await res.json();
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (!choice?.message || (content != null && (typeof content !== "string" || content.includes(apiKey)))) {
      return { ok: false, reason: "bad-response", status: res.status, reservationId };
    }
    return { ok: true, text: content?.trim() || "", finishReason: choice.finish_reason ?? null, usage: data.usage, reservationId };
  } catch {
    return { ok: false, reason: "bad-response", status: res.status, reservationId };
  }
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

export async function deriveRegexWithEmber({ apiKey, credentialBase, selection, label, sampleText, preSend }) {
  if (!apiKey) return { ok: false, reason: "no-api-key" };
  const r = await chat({ apiKey, credentialBase, selection, messages: REGEX_PROMPT(label, sampleText), maxTokens: 4000 /* = DERIVE_MAX_TOKENS, asserted in test */, preSend });
  const trace = traceFor(label, selection?.model ?? null, selection?.pricing ?? null, r);
  if (!r.ok) return { ok: false, reason: r.reason, trace, ...(r.noRequest ? { noRequest: true } : {}) };
  const pattern = r.text.replace(/^`+|`+$/g, "").trim();
  if (!pattern) return { ok: false, reason: r.finishReason === "length" ? "model-empty-output-limit" : "model-empty", trace };
  return { ok: true, pattern, trace };
}

export async function findBalanceWithEmber({ apiKey, credentialBase, selection, label, pageText, preSend }) {
  if (!apiKey) return { ok: false, reason: "no-api-key" };
  const r = await chat({ apiKey, credentialBase, selection, messages: PROMPT(label, pageText), maxTokens: 1000, preSend });
  const trace = traceFor(label, selection?.model ?? null, selection?.pricing ?? null, r);
  if (!r.ok) return { ok: false, reason: r.reason, trace, ...(r.noRequest ? { noRequest: true } : {}) };
  if (!r.text || /^NONE\b/i.test(r.text)) return { ok: false, reason: "model-none", trace };
  return { ok: true, text: r.text, trace };
}
