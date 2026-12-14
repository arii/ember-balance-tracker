// Pure helpers for "which of my tools can do this task". No DOM, no chrome.*, no AI.
// Everything here comes from what the user typed on each tracker (capability tags,
// optional expiry date) plus its last reading. Nothing is inferred: a tracker
// without a matching tag is never offered for a task, and balances in different
// units are never ranked against each other.
import { isStale } from "./format.js";
import { readingView } from "./display.js";

const MAX_TAGS = 8;
const MAX_TAG_LEN = 30;
const DAY = 86_400_000;

export function parseTags(text) {
  const out = [];
  for (const raw of String(text ?? "").split(",")) {
    const t = raw.trim().toLowerCase().replace(/\s+/g, " ");
    if (t && t.length <= MAX_TAG_LEN && !out.includes(t)) out.push(t);
  }
  return out.slice(0, MAX_TAGS);
}

/** Loud check for what parseTags would silently drop. Returns a message or null. */
export function tagProblem(text) {
  const raw = String(text ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (raw.some((x) => x.length > MAX_TAG_LEN)) return `Each tag must be ${MAX_TAG_LEN} characters or fewer.`;
  const kept = parseTags(text).length;
  if (kept < new Set(raw.map((x) => x.toLowerCase().replace(/\s+/g, " "))).size) return `Use up to ${MAX_TAGS} tags.`;
  return null;
}

/** Validate a metadata change before it is stored. expires: "YYYY-MM-DD" or null. */
export function validateMeta({ capabilities, expires }) {
  if (capabilities !== undefined && !(Array.isArray(capabilities) && capabilities.length <= MAX_TAGS && capabilities.every((c) => typeof c === "string" && c.trim() && c.length <= MAX_TAG_LEN))) return { ok: false, reason: "bad-capabilities" };
  if (expires !== undefined && expires !== null) {
    const ok = typeof expires === "string" && /^\d{4}-\d{2}-\d{2}$/.test(expires) && !Number.isNaN(Date.parse(`${expires}T00:00:00Z`)) && new Date(`${expires}T00:00:00Z`).toISOString().startsWith(expires);
    if (!ok) return { ok: false, reason: "bad-expiry" };
  }
  return { ok: true };
}

/**
 * @returns {{items: object[], skipped: {label: string, why: string}[]}}
 * Order uses only task fit and expiry: soonest known expiry first, no expiry last,
 * ties by name. The amount is shown as the page states it and is NEVER used to
 * rank: credits or tokens from different providers or models are not worth the
 * same, and no common valuation is known here.
 */
export function toolsForTask(trackers, task, now = Date.now()) {
  const want = parseTags(task)[0];
  const items = [];
  const skipped = [];
  if (!want) return { items, skipped };
  for (const t of trackers || []) {
    const tags = Array.isArray(t.capabilities) ? t.capabilities : [];
    if (!tags.length) { skipped.push({ label: t.label, why: "no tags set, fit unknown" }); continue; }
    if (!tags.includes(want)) continue;
    const last = t.history?.[t.history.length - 1];
    const v = readingView(t);
    if (!last || !v) { skipped.push({ label: t.label, why: "never read" }); continue; }
    // A hand-entered date means the whole UTC calendar day: the tracker stays
    // eligible through 23:59:59Z of that day. Eligibility compares now against
    // that boundary directly, and only then is the remainder rounded up for
    // display — so a tracker expiring Jan 12 is gone at midnight, never
    // offered on Jan 13 with "0 days", and offered trackers always show >= 1.
    let daysLeft = null;
    if (t.expires) {
      const endsAt = Date.parse(`${t.expires}T23:59:59Z`);
      if (!Number.isFinite(endsAt) || now > endsAt) { skipped.push({ label: t.label, why: `expired ${t.expires}` }); continue; }
      daysLeft = Math.max(1, Math.ceil((endsAt - now) / DAY));
    }
    // A confirmed zero balance is unavailable, not an offer. Stale readings
    // stay offered with their "last read failed" flag: a failed re-read is
    // stale evidence, visibly distinct from a confirmed empty balance, and an
    // unread tracker stays "never read".
    if (typeof v.remaining === "number" && v.remaining <= 0 && !isStale(t)) {
      skipped.push({ label: t.label, why: "balance exhausted" });
      continue;
    }
    items.push({ label: t.label, remaining: v.remaining, unit: v.unit || "units", expires: t.expires || null, daysLeft, readFailedSince: isStale(t) });
  }
  items.sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || a.label.localeCompare(b.label));
  return { items, skipped };
}

/** Compact rows for display: [{ title, detail }]. detail lists only what is known or unknown. */
export function fitRows(r, task) {
  const rows = r.items.map((i) => {
    const bits = [i.expires ? `expires ${i.expires} (${i.daysLeft} day${i.daysLeft === 1 ? "" : "s"})` : "no expiry set"];
    if (i.readFailedSince) bits.push("last read failed");
    return { title: `${i.label}: ${i.remaining} ${i.unit}`, detail: bits.join(" · ") };
  });
  if (!r.items.length) rows.push({ title: `No tracker is tagged "${String(task).trim().toLowerCase()}"`, detail: "" });
  for (const s of r.skipped) rows.push({ title: `${s.label}: not considered`, detail: s.why });
  return rows;
}

export const FIT_NOTE = "Ordered by expiry only. Amounts are as each page states them and are not comparable across tools.";
