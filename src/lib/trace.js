// Proof-of-usage trace: records every AI API call so the hackathon
// submission can show prompt/token usage and spend. Pure logic + injected store.
// Honesty rules: the traced model must be the model actually requested; failed
// calls are traced too; unknown usage is null, never a fabricated zero.
// Prices never live here: every function takes them from the validated
// selection (src/lib/selection.js), which carries the per-model rates.

// Hard request-body cap: a sanity limit on what we send, NOT a pricing
// guarantee. Byte counts cannot prove an input token count, so reservations
// price at the selection's rates for the full input bound regardless
// (see worstCaseCost).
export const MAX_BODY_BYTES = 200_000;

// null in -> null out: an unknown token count is not a free call. Rates come
// from the selection; unknown pricing means unknown cost, never zero.
export function estimateCost({ promptTokens, completionTokens, pricing }) {
  if (promptTokens == null || completionTokens == null) return null;
  if (!pricing || typeof pricing.promptPer1m !== "number" || typeof pricing.completionPer1m !== "number") return null;
  return (promptTokens / 1e6) * pricing.promptPer1m +
         (completionTokens / 1e6) * pricing.completionPer1m;
}

// Token counts must be finite non-negative numbers; anything else (negative,
// NaN, strings) is treated as unknown - never as zero, never as free.
const validTokens = (v) => (Number.isFinite(v) && v >= 0 ? v : null);

export function makeTraceEntry({ trackerId, label, usage, model, pricing, ok = true, status = null, error = null, reservationId = null }) {
  const promptTokens = validTokens(usage?.prompt_tokens);
  const completionTokens = validTokens(usage?.completion_tokens);
  const usageKnown = promptTokens != null && completionTokens != null;
  return {
    ts: new Date().toISOString(),
    reservationId,
    trackerId: trackerId ?? null,
    label: label ?? null,
    model: model ?? null, // the model actually requested; null when unknown
    ok,
    status, // HTTP status for failed calls; never the response body (may echo page text)
    error,  // short reason code, e.g. "http-500"; never headers or the API key
    usageKnown,
    promptTokens,
    completionTokens,
    totalTokens: validTokens(usage?.total_tokens) ?? (usageKnown ? promptTokens + completionTokens : null),
    reasoningTokens: validTokens(usage?.completion_tokens_details?.reasoning_tokens),
    costUsd: usageKnown ? estimateCost({ promptTokens, completionTokens, pricing }) : null,
  };
}

// Worst-case reservation for one call, computed BEFORE it is sent.
// HONEST BOUND, no tokenizer assumptions: the measured body bytes cannot
// PROVE an input token count, so the reservation prices the selection's full
// input bound at its rates plus max_tokens at the output rate: a true upper
// bound on what one call can bill, with no reliance on an unprovable byte
// bound. The measured body bytes are still recorded on the reservation as an
// expected-size figure, and every call settles at ACTUAL reported usage.
export function worstCaseCost({ maxTokens, pricing, maxInputTokens }) {
  if (!pricing || typeof pricing.promptPer1m !== "number" || typeof pricing.completionPer1m !== "number") return null;
  if (!Number.isInteger(maxInputTokens) || maxInputTokens <= 0 || typeof maxTokens !== "number" || !Number.isFinite(maxTokens) || maxTokens <= 0) return null;
  return (maxInputTokens / 1e6) * pricing.promptPer1m +
         (maxTokens / 1e6) * pricing.completionPer1m;
}

export function summarizeTrace(entries, { includeReservations = true } = {}) {
  const total = {
    calls: 0, failedCalls: 0, pendingReservations: 0,
    promptTokens: 0, completionTokens: 0, totalTokens: 0,
    costUsd: 0, usageIncomplete: false,
  };
  for (const e of entries || []) {
    if (e.pending) {
      // Bounded reservation: charge at worst case, not flagged unknown -
      // but a reservation with an invalid amount is unknown, fail closed.
      total.pendingReservations++;
      if (!includeReservations) continue;
      if (Number.isFinite(e.reservedUsd) && e.reservedUsd >= 0) total.costUsd += e.reservedUsd;
      else total.usageIncomplete = true;
      continue;
    }
    total.calls++;
    if (!e.ok) total.failedCalls++;
    // A rejected credential never reaches inference. Keep the failed call in
    // the trace, but don't charge its reservation or invent token usage.
    if (e.ok === false && e.status === 401 && e.error === "http-401" && e.usageKnown !== true) continue;
    // Fail closed on malformed or legacy entries: anything that is not an
    // explicit usageKnown===true with a finite non-negative cost is unknown,
    // never silently free. This covers pre-usageKnown legacy rows too.
    const costValid = Number.isFinite(e.costUsd) && e.costUsd >= 0;
    if (e.usageKnown !== true || !costValid) total.usageIncomplete = true;
    if (costValid) {
      total.promptTokens += e.promptTokens || 0;
      total.completionTokens += e.completionTokens || 0;
      total.totalTokens += e.totalTokens || 0;
      total.costUsd += e.costUsd;
    }
  }
  if (total.usageIncomplete) {
    total.costUsd = null;      // a partial sum would understate spend
  }
  // NOTE: no withinBudget verdict here. The enforcing guard is budgetAllows,
  // which compares against the caller's configured cap; a summary-level
  // verdict against a hardcoded literal would disagree with enforcement.
  // NEVER round here: budgetAllows compares this exact value against the
  // cap, and rounding down would understate spend at the boundary. Display
  // rounding belongs at the display site (options page), not in the sum.
  return total;
}

// Hard pre-call spend guard. This is a cap, not a target: blocks at or over
// maxSpendUsd, and blocks when any prior call's cost is unknown, because an
// unbounded-unknown spend cannot be verified against the cap.
export function budgetAllows(entries, maxSpendUsd) {
  // A cap we cannot trust is not a cap: wrong type, NaN, zero, negative or
  // infinite all fail closed and block everything.
  if (typeof maxSpendUsd !== "number" || !Number.isFinite(maxSpendUsd) || maxSpendUsd <= 0) {
    return { allowed: false, reason: "budget-cap-invalid", spentUsd: null, capUsd: maxSpendUsd };
  }
  const cap = maxSpendUsd;
  const s = summarizeTrace(entries);
  if (s.usageIncomplete) return { allowed: false, reason: "budget-cost-unknown", spentUsd: null, capUsd: cap };
  if (s.costUsd >= cap) return { allowed: false, reason: "budget-exceeded", spentUsd: s.costUsd, capUsd: cap };
  return { allowed: true, spentUsd: s.costUsd, capUsd: cap };
}
