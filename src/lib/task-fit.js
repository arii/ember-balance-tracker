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
 * @returns {{groups: {unit: string, items: object[]}[], skipped: {label: string, why: string}[]}}
 * Within one unit: soonest known expiry first (use it before it lapses), then most left;
 * no expiry set sorts after any dated one. Different units stay in separate groups.
 */
export function toolsForTask(trackers, task, now = Date.now()) {
  const want = parseTags(task)[0];
  const byUnit = new Map();
  const skipped = [];
  if (!want) return { groups: [], skipped };
  for (const t of trackers || []) {
    const tags = Array.isArray(t.capabilities) ? t.capabilities : [];
    if (!tags.length) { skipped.push({ label: t.label, why: "no capability set, fit unknown" }); continue; }
    if (!tags.includes(want)) continue;
    const last = t.history?.[t.history.length - 1];
    const v = readingView(t);
    if (!last || !v) { skipped.push({ label: t.label, why: "never read" }); continue; }
    let daysLeft = null;
    if (t.expires) {
      daysLeft = Math.ceil((Date.parse(`${t.expires}T23:59:59Z`) - now) / DAY);
      if (daysLeft < 0) { skipped.push({ label: t.label, why: `expired ${t.expires}` }); continue; }
    }
    const unit = v.unit || "units";
    if (!byUnit.has(unit)) byUnit.set(unit, []);
    byUnit.get(unit).push({ label: t.label, remaining: v.remaining, unit, expires: t.expires || null, daysLeft, readAt: last.ts, readFailedSince: isStale(t), background: Boolean(last.background) });
  }
  const groups = [...byUnit].map(([unit, items]) => {
    items.sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || b.remaining - a.remaining);
    return { unit, items };
  });
  return { groups, skipped };
}

export function toolsForTaskText(r, task) {
  const parts = [];
  const multi = r.groups.length > 1;
  for (const g of r.groups) {
    const rows = g.items.map((i) => `${i.label}: ${i.remaining} ${i.unit}, ${i.expires ? `expires ${i.expires}` : "no expiry set"}${i.readFailedSince ? ", last read failed" : ""}`);
    parts.push(`${multi ? `In ${g.unit} (not comparable with the others): ` : ""}${rows.join("; ")}.`);
  }
  if (!r.groups.length) parts.push(`No tracker is tagged "${String(task).trim().toLowerCase()}".`);
  else parts.push("Listed by soonest expiry, then most left, within one unit only. Tags and dates are yours; Ember does not know what each tool can actually do.");
  if (r.skipped.length) parts.push(`Not considered: ${r.skipped.map((s) => `${s.label} (${s.why})`).join(", ")}.`);
  return parts.join(" ");
}
