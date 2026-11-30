// Pure: order tracked balances by percent of their own total left. This is a
// balance summary, NOT a recommendation of where to send work: percent of one
// tool's allowance says nothing about another tool's size, cost, expiry or fit
// for a task. No DOM, no chrome.*, no AI.
// Only balances with a known total (printed on the page or typed by the user)
// can be compared, as percent left. Anything stale, failed or old is left out
// and named, never guessed.
import { isStale } from "./format.js";
import { readingView } from "./display.js";

export const MAX_AGE_MS = 6 * 3600_000;

/**
 * @returns {{ranked: object[], skipped: {label: string, why: string}[]}}
 * ranked entries: { label, percent }
 */
export function percentLeftSummary(trackers, now = Date.now()) {
  const ranked = [];
  const skipped = [];
  for (const t of trackers || []) {
    const last = t.history?.[t.history.length - 1];
    if (!last) { skipped.push({ label: t.label, why: "never read" }); continue; }
    if (isStale(t)) { skipped.push({ label: t.label, why: "last read failed" }); continue; }
    if (now - new Date(last.ts).getTime() > MAX_AGE_MS) { skipped.push({ label: t.label, why: "reading older than 6 hours" }); continue; }
    const v = readingView(t);
    if (!v || v.percent === null) { skipped.push({ label: t.label, why: "no total set, cannot compare" }); continue; }
    if (v.percent <= 0) { skipped.push({ label: t.label, why: "none left" }); continue; }
    ranked.push({ label: t.label, percent: v.percent });
  }
  ranked.sort((a, b) => b.percent - a.percent);
  return { ranked, skipped };
}

export function percentLeftText(r) {
  const parts = [];
  if (r.ranked.length) parts.push(`Percent left of each tool's own total: ${r.ranked.map((x) => `${x.label} ${x.percent}%`).join(", ")}. Not a task recommendation; tools differ in size, cost and use.`);
  if (r.skipped.length) parts.push(`Not compared: ${r.skipped.map((s) => `${s.label} (${s.why})`).join(", ")}.`);
  return parts.join(" ");
}
