export const DEFAULT_CREDITS_ENDPOINT = "http://127.0.0.1:8000/v1/credits";
export const CREDITS_CACHE_KEY = "twtCredits";
export const LIVE_CREDIT_MAX_AGE_MS = 24 * 3600 * 1000;
const CREDITS_TIMEOUT_MS = 5000;

export function normalizeCreditsEndpoint(value) {
  try {
    const url = new URL(typeof value === "string" ? value.trim() : "");
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname.replace(/\/+$/, "") !== "/v1/credits"
    ) return null;
    return `${url.origin}/v1/credits`;
  } catch {
    return null;
  }
}

export function creditsOriginPattern(endpoint) {
  const normalized = normalizeCreditsEndpoint(endpoint);
  return normalized ? `${new URL(normalized).origin}/*` : null;
}

function timestamp(value) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function parseCreditsPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !Array.isArray(payload.credits)) return null;
  const grants = [];
  for (const [index, credit] of payload.credits.entries()) {
    if (
      !credit ||
      typeof credit !== "object" ||
      Array.isArray(credit) ||
      typeof credit.provider !== "string" ||
      !credit.provider.trim() ||
      typeof credit.source !== "string" ||
      typeof credit.remaining !== "number" ||
      !Number.isFinite(credit.remaining) ||
      typeof credit.unit !== "string" ||
      !credit.unit.trim()
    ) return null;
    const retrievedAt = timestamp(credit.verified_at);
    if (retrievedAt === null) return null;
    let expiresAt = null;
    if (credit.expires_at !== null) {
      expiresAt = timestamp(credit.expires_at);
      if (expiresAt === null) return null;
    }
    grants.push({
      id: `twt-${index}`,
      label: credit.provider.trim(),
      amount: credit.remaining,
      unit: credit.unit.trim(),
      expiresAt,
      retrievedAt,
      source: credit.source.trim(),
    });
  }
  return grants;
}

export async function fetchCredits(endpoint) {
  const normalized = normalizeCreditsEndpoint(endpoint);
  if (!normalized) return { ok: false, reason: "unknown" };
  let response;
  try {
    response = await fetch(normalized, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(CREDITS_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, reason: "unauthorized" };
  if (!response.ok) return { ok: false, reason: "unknown" };
  try {
    const grants = parseCreditsPayload(await response.json());
    return grants === null ? { ok: false, reason: "unknown" } : { ok: true, grants };
  } catch {
    return { ok: false, reason: "unknown" };
  }
}
