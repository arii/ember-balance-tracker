// Validated model selection: the single source of model, pricing, limit and
// eligibility facts for one AI call. Built from settings (options page) or
// injected fixtures (tests); every consumer fails closed on an
// invalid, stale or ineligible selection. No model ids, prices or provider
// priority lists live here or anywhere else in the code - all of them arrive
// inside the selection object, which the user attests when saving settings.
export const DEFAULT_SELECTION_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
// Grants expiring within this window are flagged expiring-soon so the user
// can spot them without any fixed consumption order.
export const GRANT_EXPIRY_SOON_MS = 7 * 24 * 3600 * 1000;

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;
const isValidRate = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

// A validated selection carries exactly what one reservation needs: which
// model to request, where to send it, how to price the worst case, the input
// bound the price assumes, whether the account may use it, and when the
// facts were attested. maxAgeMs bounds staleness per selection.
export function validateSelection(raw, now = Date.now()) {
  if (!isRecord(raw)) return { ok: false, reason: "selection-missing" };
  const { model, apiBase, pricing, maxInputTokens, eligibility, retrievedAt, maxAgeMs } = raw;
  if (!isNonEmptyString(model)) return { ok: false, reason: "selection-invalid" };
  // https everywhere, except loopback mock servers used by tests and local
  // development (same carve-out as the secure-context rules).
  if (!isNonEmptyString(apiBase) || !/^https:\/\//.test(apiBase)) {
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(apiBase)) return { ok: false, reason: "selection-invalid" };
  }
  if (!isRecord(pricing) || !isValidRate(pricing.promptPer1m) || !isValidRate(pricing.completionPer1m)) {
    return { ok: false, reason: "selection-invalid" };
  }
  if (typeof pricing.currency !== "string" || pricing.currency.trim().length === 0) {
    return { ok: false, reason: "selection-invalid" };
  }
  if (!Number.isInteger(maxInputTokens) || maxInputTokens <= 0) return { ok: false, reason: "selection-invalid" };
  if (!isRecord(eligibility) || typeof eligibility.freeAvailable !== "boolean" || typeof eligibility.paidAvailable !== "boolean") {
    return { ok: false, reason: "selection-invalid" };
  }
  if (!eligibility.freeAvailable && !eligibility.paidAvailable) return { ok: false, reason: "selection-ineligible" };
  const age = maxAgeMs ?? DEFAULT_SELECTION_MAX_AGE_MS;
  if (typeof age !== "number" || !Number.isFinite(age) || age <= 0) return { ok: false, reason: "selection-invalid" };
  if (typeof retrievedAt !== "number" || !Number.isFinite(retrievedAt) || retrievedAt <= 0 || now - retrievedAt > age) {
    return { ok: false, reason: "selection-stale" };
  }
  return {
    ok: true,
    selection: {
      model: model.trim(),
      apiBase: apiBase.trim(),
      pricing: { promptPer1m: pricing.promptPer1m, completionPer1m: pricing.completionPer1m, currency: pricing.currency.trim() },
      maxInputTokens,
      eligibility: { freeAvailable: eligibility.freeAvailable, paidAvailable: eligibility.paidAvailable },
      retrievedAt,
      maxAgeMs: age,
    },
  };
}

// Read-only credit grants attested by the user (options page). A grant is a
// manual record of usable credit: label, remaining amount in its NATIVE unit,
// optional expiry, and when it was attested. Missing from the TwT side there
// is no live balance endpoint the extension can reach, so grants are explicit
// user attestations, never inferred: unknown expiry stays unknown, and stale
// grants are shown as stale rather than silently dropped or assumed live.
export function validateGrants(raw, now = Date.now()) {
  if (raw == null) return { ok: true, grants: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "grants-invalid" };
  const grants = [];
  for (const [i, g] of raw.entries()) {
    if (!isRecord(g)) return { ok: false, reason: "grants-invalid" };
    if (!isNonEmptyString(g.label)) return { ok: false, reason: "grants-invalid" };
    if (typeof g.amount !== "number" || !Number.isFinite(g.amount) || g.amount < 0) return { ok: false, reason: "grants-invalid" };
    if (!isNonEmptyString(g.unit)) return { ok: false, reason: "grants-invalid" };
    if (g.expiresAt !== null && g.expiresAt !== undefined) {
      if (typeof g.expiresAt !== "number" || !Number.isFinite(g.expiresAt) || g.expiresAt <= 0) return { ok: false, reason: "grants-invalid" };
    }
    if (typeof g.retrievedAt !== "number" || !Number.isFinite(g.retrievedAt) || g.retrievedAt <= 0) return { ok: false, reason: "grants-invalid" };
    grants.push({
      id: typeof g.id === "string" && g.id ? g.id : `grant-${i}`,
      label: g.label.trim(),
      amount: g.amount,
      unit: g.unit.trim(),
      expiresAt: g.expiresAt ?? null,
      retrievedAt: g.retrievedAt,
      source: "manual",
    });
  }
  return { ok: true, grants };
}

// Distinct display states: empty (no grants attested), active, expiring-soon,
// expired, expiry-unknown (no expiry was ever given - never inferred), and
// stale (attested longer ago than maxAgeMs, regardless of expiry).
export function grantStatus(grant, now = Date.now(), maxAgeMs = DEFAULT_SELECTION_MAX_AGE_MS) {
  if (!grant || typeof grant.retrievedAt !== "number" || now - grant.retrievedAt > maxAgeMs) return "stale";
  if (typeof grant.expiresAt !== "number") return "expiry-unknown";
  if (grant.expiresAt <= now) return "expired";
  if (grant.expiresAt - now < GRANT_EXPIRY_SOON_MS) return "expiring-soon";
  return "active";
}
