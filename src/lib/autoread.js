// Pure helpers for reading on popup open. The popup is opened by clicking the
// toolbar icon, which grants activeTab for that one tab, so every tracker whose
// page is the active tab can be read with no further click. No new permissions.

// Exact origin equality only: a lookalike (https://ex.co.attacker.test) or a subdomain
// is a different origin, so it is never the trained site. "null" (opaque origins such
// as about: or file:) never matches.
export function matchesTab(tracker, tabUrl) {
  if (typeof tabUrl !== "string" || typeof tracker?.urlPattern !== "string") return false;
  try {
    const origin = new URL(tabUrl).origin;
    return origin !== "null" && origin === new URL(tracker.urlPattern).origin;
  } catch { return false; }
}

export function trackersForTab(trackers, tabUrl) {
  return (trackers || []).filter((t) => matchesTab(t, tabUrl));
}

export function readButtonLabel(tracker, tabUrl) {
  return matchesTab(tracker, tabUrl) || refreshPage(tracker) ? "Refresh" : "Go to tab";
}

export function autoReadSummary(results) {
  const ok = results.filter((r) => r.ok).length;
  const failed = results.length - ok;
  if (!results.length) return "";
  if (!failed) return `Read ${ok} balance${ok === 1 ? "" : "s"} on this page.`;
  return `Read ${ok} of ${results.length} on this page; ${failed} could not be read.`;
}

// Reading on popup open must never spend. Prior consent covers a read the user asked
// for with a click, not an automatic one, so automatic reads run with the paid Ember
// fallback switched off (selector, saved pattern and DOM parse only). The manual
// Refresh / Go to tab flow keeps the existing consent and spend-cap gates.
export function localOnlySettings(settings) {
  return { ...(settings || {}), emberEnabled: false };
}

// A tab's tracked balances are "due" when they have never been read, the last read
// failed, or the last good reading is older than this. The badge only labels the
// toolbar icon: popup-open reads still need a click (activeTab), while the
// ten-minute alarm refreshes sites already granted host access.
export const DUE_AFTER_MS = 5 * 60_000;

export function dueForTab(trackers, tabUrl, now = Date.now()) {
  return trackersForTab(trackers, tabUrl).filter((t) => {
    const last = t.history?.[t.history.length - 1];
    if (!last) return true;
    if (t.lastFailure && t.lastFailure.ts > last.ts) return true;
    return now - new Date(last.ts).getTime() > DUE_AFTER_MS;
  });
}

export function badgeFor(trackers, tabUrl, now = Date.now()) {
  const due = dueForTab(trackers, tabUrl, now);
  if (!due.length) return { text: "", title: "Ember Balance Tracker" };
  return { text: "\u21BB", title: `Ember: ${due.length} balance${due.length === 1 ? "" : "s"} on this tab may be out of date. Click to refresh.` };
}

// Refresh all: what can really be done for each saved balance. A tracker on the active
// tab is read now (local only, never the paid fallback). One on another open tab is read
// if the user already allowed Ember on that site, or after one "Allow" click for that
// exact site (a browser permission prompt; the user can remove it in chrome://extensions).
// Meta pages are never offered a permission and stay manual.
export function hostOf(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

// The one origin Ember may ask for, or null when it must not ask (not https).
export function originPattern(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? `${u.origin}/*` : null;
  } catch { return null; }
}

export function isMetaHost(host) {
  return typeof host === "string" && (host === "meta.ai" || host.endsWith(".meta.ai"));
}

export function trackedPage(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin + u.pathname : null;
  } catch { return null; }
}

export function refreshPage(tracker) {
  if (!matchesTab(tracker, tracker.pageUrl) || !originPattern(tracker.pageUrl) || isMetaHost(hostOf(tracker.pageUrl))) return null;
  return trackedPage(tracker.pageUrl);
}

export function planRefreshAll(trackers, activeUrl, openTabs, grantedOrigins = []) {
  return (trackers || []).map((t) => {
    const base = { id: t.id, label: t.label };
    if (matchesTab(t, activeUrl)) return { ...base, action: "read" };
    const tab = (openTabs || []).find((x) => matchesTab(t, x.url));
    const url = tab?.url ?? refreshPage(t);
    if (!url) return { ...base, action: "open" };
    const origin = originPattern(url);
    const host = new URL(url).host;
    if (!origin || isMetaHost(hostOf(url))) return { ...base, action: "switch" };
    const target = tab ? { tabId: tab.id } : {};
    if (grantedOrigins.includes(origin)) return { ...base, action: "read", ...target };
    return { ...base, action: "allow", ...target, origin, host };
  });
}

// Background ticks never prompt for permissions or use activeTab grants.
export function planBackgroundRefresh(trackers, openTabs, grantedOrigins = []) {
  return planRefreshAll(trackers, null, openTabs, grantedOrigins).filter((p) => p.action === "read");
}

// Add a reading to history. A background reading that repeats the previous
// background reading's value only moves its "looked at" time forward (and keeps
// `since`, when that value was first seen), so a 10 minute tick does not push
// real history out of the 500-entry cap. A changed value, or any non-background
// reading, is appended as before.
export function appendReading(history, entry, cap = 500) {
  const last = history[history.length - 1];
  if (entry.background && last && last.background && last.value === entry.value && last.unit === entry.unit) {
    const next = history.slice(0, -1);
    next.push({ ...last, ...entry, since: last.since ?? last.ts });
    return next;
  }
  const next = [...history, entry];
  return next.length > cap ? next.slice(-cap) : next;
}

const REASON_TEXT = {
  "sign-in-required": "Sign in required",
  "selector-not-found": "number not found, check the page or use Re-track",
  "page-load-failed": "could not load the tracked page",
  "permission-required": "site access is not approved",
  "origin-changed": "page left the approved origin",
  "anchor-mismatch": "page layout changed, use Re-track",
  "anchor-ambiguous": "more than one matching number, use Re-track",
  empty: "number is empty right now",
};

// One structured outcome per tracker. Report visibility and failure counts
// must derive from `ok`, never from rendered text: tracker labels are
// user-editable and may contain the words a text predicate would match.
export function refreshOutcomes(plan, results) {
  return (plan || []).map((p) => {
    if (p.action === "read") {
      const r = results?.[p.id];
      return { id: p.id, label: p.label, action: "read", ok: r?.ok === true, reason: r?.reason ?? null };
    }
    return { id: p.id, label: p.label, action: p.action, ok: false, reason: null, host: p.host, origin: p.origin };
  });
}

export function formatRefreshOutcome(o) {
  if (o.ok) return `${o.label}: refreshed.`;
  if (o.action === "allow") return `${o.label}: not refreshed (needs your OK to read ${o.host}).`;
  if (o.action === "switch") return `${o.label}: not refreshed (open in another tab).`;
  if (o.action === "open") return `${o.label}: not refreshed (page not open).`;
  return `${o.label}: not refreshed (${REASON_TEXT[o.reason] || "read failed"}).`;
}

export function summarizeRefreshAll(plan, results) {
  return refreshOutcomes(plan, results).map(formatRefreshOutcome);
}
