// Service worker: storage CRUD, message routing, optional Ember fallback, trace log.

import { parseBalance } from "./lib/parse.js";
import { validateDisplay } from "./lib/display.js";
import { validateMeta } from "./lib/task-fit.js";
import { BUILD_ID } from "./lib/build.js";
import { restoreTracker } from "./lib/restore.js";
import { localOnlySettings, badgeFor, planBackgroundRefresh, appendReading, matchesTab, trackedPage, refreshPage } from "./lib/autoread.js";
import { learnPattern, readWithFallback } from "./lib/fallback.js";
import { validatePattern } from "./lib/regexcheck.js";
import { budgetAllows, worstCaseCost, MAX_BODY_BYTES } from "./lib/trace.js";
import { validateSelection } from "./lib/selection.js";
import { trustedLocalStorage } from "./lib/storage-access.js";
import { CREDITS_CACHE_KEY, normalizeCreditsEndpoint, creditsOriginPattern, fetchCredits } from "./lib/credits.js";

let storeUpdateQueue = Promise.resolve();
function enqueueStoreUpdate(fn) {
  const p = storeUpdateQueue.then(fn);
  storeUpdateQueue = p.catch(() => {});
  return p;
}

async function updateTrackers(mutate) {
  return enqueueStoreUpdate(async () => {
    const trackers = await getStore(TRACKERS_KEY, []);
    const result = await mutate(trackers);
    await setStore(TRACKERS_KEY, trackers);
    return result;
  });
}

const TRACKERS_KEY = "trackers"; // [{id,label,urlPattern,selector,createdAt,history:[{ts,value,unit,raw,source}]}]
const SETTINGS_KEY = "settings";
const DEFAULT_MAX_SPEND_USD = 2; // hard cap approved by the user; editable on the options page
const TRACE_KEY = "emberTrace"; // [traceEntry]

async function getStore(key, fallback) {
  if (!await trustedLocalStorage) throw new Error("trusted-storage-unavailable");
  const o = await chrome.storage.local.get(key);
  return o[key] ?? fallback;
}
async function setStore(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

// Pending training arm: session storage survives a service worker restart
// while the user aims, but never persists past the browser session.
const PENDING_KEY = "pendingTraining"; // {tabId, label, ts} | null
async function getSession(key, fallback) {
  const o = await chrome.storage.session.get(key);
  return o[key] ?? fallback;
}
async function setSession(key, value) {
  await chrome.storage.session.set({ [key]: value });
}

// Production trackers are created by the training flow (ebt:picked); this is
// exported for tests, which seed trackers directly instead of going through
// a message handler. Exported for tests.
export async function addTracker({ label, selector, anchor = null, url, pattern = null }, anchorUnit = null) {
  return updateTrackers((trackers) => {
    const tracker = {
      id: crypto.randomUUID(),
      label,
      selector,
      anchor,
      ...(anchorUnit ? { anchorUnit } : {}),
      pattern, // model-derived deterministic extraction regex, validated at training time
      urlPattern: new URL(url).origin,
      pageUrl: trackedPage(url),
      createdAt: new Date().toISOString(),
      history: [],
    };
    trackers.push(tracker);
    return tracker;
  });
}

// After training: if the AI fallback is enabled, ask the selected model once for a
// deterministic extraction regex and keep it only if it reproduces the value
// the user just clicked. Later reads then need no AI call.
// Training records the local reading BEFORE this runs, so this must never
// throw: a storage or settlement failure becomes an emberStatus outcome, and
// the caller still reports the successful local save. Exported for tests.
export async function derivePattern(trackerId, trainingText) {
  try {
    const settings = await getStore(SETTINGS_KEY, {});
    if (!settings.emberEnabled || !settings.apiKey) return { ok: false, reason: "ember-disabled" };
    const built = validateSelection(settings.selection);
    if (!built.ok) return { ok: false, reason: built.reason };
    const trackers = await getStore(TRACKERS_KEY, []);
    const t = trackers.find((x) => x.id === trackerId);
    if (!t) return { ok: false, reason: "unknown-tracker" };
    const learned = await learnPattern({ settings, label: t.label, trainingText, preSend: reserveForSend });
    await settleReservation(learned, { trackerId, purpose: "derive-regex" });
    // Keep the outcome visible in the popup instead of failing silently.
    const result = learned.ok
      ? { ok: true, pattern: learned.pattern }
      : { ok: false, reason: learned.reason, pattern: learned.pattern };
    await updateTrackers((trackers) => {
      const existing = trackers.find((x) => x.id === trackerId);
      if (!existing) return;
      existing.emberStatus = { ok: !!learned.ok, reason: learned.ok ? null : learned.reason, ts: new Date().toISOString() };
      if (learned.ok) existing.pattern = learned.pattern;
    });
    return result;
  } catch (e) {
    console.error("derivePattern failed", e);
    await updateTrackers((trackers) => {
      const existing = trackers.find((x) => x.id === trackerId);
      if (!existing) return;
      existing.emberStatus = { ok: false, reason: "derive-failed", ts: new Date().toISOString() };
    }).catch(() => {});
    return { ok: false, reason: "derive-failed" };
  }
}

// The service worker is single-threaded; this module-level queue makes
// check -> reserve and settle read-modify-write cycles atomic across
// concurrent tracker reads.
let budgetQueue = Promise.resolve();
const withBudgetLock = (fn) => {
  const run = budgetQueue.then(fn);
  budgetQueue = run.then(() => {}, () => {});
  return run;
};

// Budget gate for the ACTUAL model HTTP path only. The client serializes the
// exact request body first and calls this with its real UTF-8 byte count and
// output cap, before fetch; a denial means no request is sent. Deterministic
// DOM/pattern reads never reach this gate and keep working at zero cost when
// the AI budget is exhausted or unknown. A persisted reservation survives a
// worker restart and counts at its bounded worst case, so a crashed call
// fails closed instead of vanishing. Exported for tests.
export async function reserveForSend({ bodyBytes, maxTokens, selection }) {
  return withBudgetLock(async () => {
    if (!Number.isFinite(bodyBytes) || bodyBytes <= 0 || !Number.isFinite(maxTokens) || maxTokens <= 0) {
      return { allowed: false, reason: "budget-request-invalid" };
    }
    // One validated selection per reservation: model, pricing, bounds and
    // eligibility travel together from the call through settlement. Missing,
    // stale or ineligible facts fail here, before any spend or HTTP.
    const built = validateSelection(selection);
    if (!built.ok) return { allowed: false, reason: built.reason };
    const valid = built.selection;
    if (bodyBytes > MAX_BODY_BYTES) {
      // Sanity cap on what we send, not a pricing guarantee: byte counts
      // cannot prove a token count, so reservations price at the selection's
      // rates regardless (see worstCaseCost in trace.js). Refuse, don't reprice.
      return { allowed: false, reason: "budget-tier-bound-exceeded" };
    }
    const settings = await getStore(SETTINGS_KEY, {});
    const cap = settings.maxSpendUsd ?? DEFAULT_MAX_SPEND_USD;
    const trace = await getStore(TRACE_KEY, []);
    const check = budgetAllows(trace, cap); // invalid cap fails closed inside
    if (!check.allowed) return check;
    const reservation = worstCaseCost({ maxTokens, pricing: valid.pricing, maxInputTokens: valid.maxInputTokens });
    if (reservation == null) return { allowed: false, reason: "selection-invalid" };
    if (check.spentUsd + reservation > cap) {
      return { allowed: false, reason: "budget-exceeded", budget: { ...check, reservation } };
    }
    const reservationId = crypto.randomUUID();
    trace.push({
      ts: new Date().toISOString(), reservationId, pending: true, reservedUsd: reservation,
      model: valid.model, pricing: valid.pricing, ok: false, status: null, error: "reservation-pending",
      usageKnown: false, promptTokens: null, completionTokens: null, totalTokens: null, costUsd: null,
    });
    await setStore(TRACE_KEY, trace);
    return { allowed: true, reservationId, reservedUsd: reservation };
  });
}

// After the call: the reservation becomes the actual usage record. Client
// invariant: a sent request always yields a trace carrying its reservationId,
// so a traceless result means no request happened and nothing was reserved.
// Exported for tests.
export async function settleReservation(result, extra = {}) {
  if (!result.trace) return;
  await withBudgetLock(async () => {
    const trace = await getStore(TRACE_KEY, []);
    const idx = trace.findIndex((e) => e.pending && e.reservationId === result.trace.reservationId);
    const entry = { ...result.trace, ...extra };
    if (idx >= 0) trace[idx] = entry; else trace.push(entry);
    await setStore(TRACE_KEY, trace);
  });
}

// A pending reservation with no live call behind it is an interrupted request:
// the worker restarted or crashed between reserve and settle. Settle it at
// its reserved worst case, never below it: spend is never understated, the
// budget keeps working, and the interruption gets an auditable outcome
// instead of a silent pending row. A reservation with an invalid bound stays
// unknown and fail-closed. Runs once at worker startup. Exported for tests.
export async function reconcilePendingReservations() {
  return withBudgetLock(async () => {
    const trace = await getStore(TRACE_KEY, []);
    let reconciled = 0;
    for (const e of trace) {
      if (!e?.pending || typeof e.reservationId !== "string") continue;
      const bound = Number.isFinite(e.reservedUsd) && e.reservedUsd >= 0 ? e.reservedUsd : null;
      delete e.pending;
      e.ok = false;
      e.status = null;
      e.error = "reservation-interrupted";
      e.reconciled = true;
      e.promptTokens = null;
      e.completionTokens = null;
      e.totalTokens = null;
      e.costUsd = bound;
      e.usageKnown = bound !== null;
      reconciled++;
    }
    if (reconciled > 0) await setStore(TRACE_KEY, trace);
    return reconciled;
  });
}

reconcilePendingReservations().catch((e) => console.error("reconcilePendingReservations failed", e));

async function recordReading(trackerId, reading) {
  return updateTrackers((trackers) => {
    const t = trackers.find((x) => x.id === trackerId);
    if (!t) return null;
    t.history = appendReading(t.history, { ts: new Date().toISOString(), verified: false, healed: false, ...reading });
    delete t.lastFailure;
    return t;
  }).then(async (r) => { await refreshBadges(); return r; });
}

async function refreshBadges() {
  if (!chrome.tabs?.query) return;
  const tabs = await chrome.tabs.query({}).catch(() => []);
  for (const tb of tabs) if (tb.id !== undefined) await updateBadge(tb.id, tb.url);
}

async function recordFailure(trackerId, reason) {
  return updateTrackers((trackers) => {
    const t = trackers.find((x) => x.id === trackerId);
    if (!t) return null;
    t.lastFailure = { ts: new Date().toISOString(), reason };
    return t;
  });
}

// Arm the picker in every reachable frame. allFrames file injection can
// silently skip subframes (verified in real Chrome: the frame never gets the
// message listener), so enumerate frames, ping each for the listener, inject
// by explicit frameId where it is missing (reliable), then arm per frame.
// Only accessible frames are enumerated; cross-origin frames without host
// permission remain unsupported. No host permissions are requested here.
export async function armAllFrames(tabId) {
  let frames;
  try {
    frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => location.href });
  } catch {
    return { armed: false, frameCount: 0 };
  }
  let armedCount = 0;
  for (const f of frames || []) {
    const listening = await chrome.tabs.sendMessage(tabId, { type: "ebt:read", selector: "body" }, { frameId: f.frameId }).catch(() => null);
    if (!listening) {
      try {
        await chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, files: ["src/content/content.js"] });
      } catch { continue; } // inaccessible frame (e.g. cross-origin)
    }
    const r = await chrome.tabs.sendMessage(tabId, { type: "ebt:start-training" }, { frameId: f.frameId }).catch(() => null);
    if (r?.ok) armedCount++;
  }
  return { armed: armedCount > 0, frameCount: (frames || []).length };
}

// The live anchor copies live inside the serialized injection functions below
// (readAtFunc) and in src/content/content.js; src/lib/anchor.js is the shared
// source and test/anchor.test.js asserts all copies stay textually identical.
// There is intentionally no module-scope copy: injected code must not close
// over module scope.
function readAtFunc(selector, anchor, origin) {
  if (location.origin !== origin) return { ok: false, reason: "origin-changed" };
  if (/(?:^|\/)(?:login|sign[-_]?in|log[-_]?in|auth|oauth2?|captcha|challenge)(?:\/|$)/i.test(location.pathname) ||
      [...document.querySelectorAll('input[type="password"], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"]')]
        .some(el => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0)) {
    return { ok: false, reason: "sign-in-required" };
  }
  function ebtAnchor(el) {
    const normalize = (s) => s.replace(/\s+/g, " ").trim().toLowerCase();
    const ownText = normalize(el.innerText || el.textContent || "");
    let ancestor = el.parentElement;
    for (let i = 0; i < 4 && ancestor; i++) {
      const lines = [];
      const walk = (node) => {
        if (node.nodeType === 3) {
          const t = normalize(node.textContent);
          if (t) lines.push(t);
        } else if (node.nodeType === 1) {
          for (let child = node.firstChild; child; child = child.nextSibling) walk(child);
        }
      };
      walk(ancestor);
      for (const line of lines) {
        if (line !== ownText && line.length <= 60 && /[a-z]/.test(line) && !/^[\s$€£%0-9.,+\-()kKmM]*$/.test(line)) {
          return line;
        }
      }
      ancestor = ancestor.parentElement;
    }
    return null;
  }
  let el;
  try { el = document.querySelector(selector); }
  catch { return { ok: false, reason: "invalid-selector" }; }
  const text = el ? (el.innerText || el.textContent || "").trim() : "";
  if (anchor) {
    const candidates = [];
    const all = document.querySelectorAll("*");
    for (const c of all) {
      if (!c.children.length) {
        const t = (c.innerText || c.textContent || "").trim();
        if (t && /^(?:[\s$€£+-]*|[+-]?(?:USD\s+|R\$\s*))\d[\d.,]*\s*[a-z%]{0,12}(\s+[a-z]{1,12})?$/i.test(t) && ebtAnchor(c) === anchor) {
          candidates.push(c);
        }
      }
    }
    if (candidates.length > 1) {
      if (candidates.includes(el)) {
        const alternatives = candidates.filter(c => c !== el).map(c => (c.innerText || c.textContent || "").trim());
        return { ok: false, reason: "anchor-ambiguous", selectedText: text, alternatives };
      }
      return { ok: false, reason: "anchor-ambiguous" };
    }
    if (el && text && ebtAnchor(el) === anchor && (candidates.length === 0 || (candidates.length === 1 && candidates[0] === el))) {
      return { ok: true, text, verified: true };
    }
    if (candidates.length === 1) {
      return { ok: true, text: (candidates[0].innerText || candidates[0].textContent || "").trim(), verified: true, healed: true };
    }
    return { ok: false, reason: el ? "anchor-mismatch" : "selector-not-found" };
  }
  if (!el) return { ok: false, reason: "selector-not-found" };
  if (!text) return { ok: false, reason: "empty" };
  return { ok: true, text, verified: false };
}

function pageTextFunc(maxChars, origin) {
  if (location.origin !== origin) return "";
  const t = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
  return t.slice(0, maxChars);
}

const normalizedBalanceUnit = unit =>
  unit?.toLowerCase().replace(/^(credit|point|token|hr|hour|minute)s$/, "$1") || null;

// Merge per-frame reads: conflicting hits are ambiguous, and a hit beats a miss.
export function pickFrameResult(results, anchorUnit = null) {
  if (!Array.isArray(results) || results.length === 0) return { ok: false, reason: "no-frames" };
  if (results[0]?.frameId === 0 && results[0]?.result?.reason === "sign-in-required") return results[0].result;
  const unitOf = text => normalizedBalanceUnit(parseBalance(text).unit);
  const reads = results.map(frame => {
    const result = frame?.result;
    if (result?.selectedText) {
      if (anchorUnit && unitOf(result.selectedText) === anchorUnit && result.alternatives.every(text => {
        const unit = unitOf(text);
        return unit && unit !== anchorUnit;
      })) {
        return { ok: true, text: result.selectedText, verified: true };
      }
      return { ok: false, reason: "anchor-ambiguous" };
    }
    if (anchorUnit && result?.ok && result.healed) {
      const unit = unitOf(result.text);
      if (unit && unit !== anchorUnit) return { ok: false, reason: "anchor-mismatch" };
    }
    return result;
  });
  const hits = reads.filter(result => result?.ok);
  if (hits.length) {
    const [first] = hits;
    if (hits.some((hit) => hit.text !== first.text)) return { ok: false, reason: "anchor-ambiguous" };
    return { ok: true, text: first.text, verified: !!first.verified, healed: !!first.healed };
  }
  const other = reads.find((x) => x && !x.ok && !["selector-not-found", "origin-changed"].includes(x.reason));
  if (other) return { ok: false, reason: other.reason || "read-failed" };
  return { ok: false, reason: "selector-not-found" };
}

// Pure: combine per-frame visible text for the Ember fallback. A frame's
// innerText never includes child frames, so concatenation does not duplicate.
// Exported for tests.
export function joinFrameTexts(results, maxChars = 4000) {
  const seen = new Set();
  let out = "";
  for (const r of results || []) {
    const t = typeof r?.result === "string" ? r.result.trim() : "";
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out = out ? out + "\n" + t : t;
    if (out.length >= maxChars) break;
  }
  return out.slice(0, maxChars);
}

// Checked immediately before each scripted read: the tab may have navigated to
// another site since the balance was trained, and that page must not be read.
async function tabStillOnTrainedOrigin(t, tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return matchesTab(t, tab?.url);
}

async function readTracker(trackerId, tabId, auto = false, background = false, waitForPage = false) {
  const trackers = await getStore(TRACKERS_KEY, []);
  const t = trackers.find((x) => x.id === trackerId);
  if (!t) return { ok: false, reason: "unknown-tracker" };

  // A changed origin is a failed read, so the balance shows as stale, never fresh.
  const origin = new URL(t.urlPattern).origin;
  const deadline = Date.now() + (waitForPage ? 8_000 : 0);
  let res;
  do {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) {
      res = { ok: false, reason: "page-load-failed" };
      break;
    }
    const url = tab.url || tab.pendingUrl;
    if (waitForPage && tab.status !== "complete") {
      res = { ok: false, reason: "page-load-failed" };
    } else if (!matchesTab(t, url)) {
      const authRedirect = url && /(?:^|[./_-])(?:login|signin|sign-in|auth|oauth2?|captcha|challenge)(?:[./_?#:-]|$)/i.test(url.split(/[?#]/)[0]);
      res = { ok: false, reason: authRedirect ? "sign-in-required" : "origin-changed" };
      break;
    } else {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId, allFrames: true }, func: readAtFunc, args: [t.selector, t.anchor || null, origin],
        });
        res = pickFrameResult(results, t.anchorUnit);
      } catch {
        res = { ok: false, reason: "inject-failed" };
      }
      if (res.ok || res.reason === "sign-in-required" || res.reason === "invalid-selector") break;
    }
    if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < deadline);

  if (res?.ok) {
    // Deterministic read first, Ember fallback last - the shared, tested
    // orchestration in lib/fallback.js owns precedence and the consent gate.
    const stored = await getStore(SETTINGS_KEY, {});
    const settings = auto ? localOnlySettings(stored) : stored;
    let pageText;
    const result = await readWithFallback({
      text: res.text,
      pattern: t.pattern,
      settings,
      label: t.label,
      preSend: reserveForSend,
      lastUnit: [...(t.history || [])].reverse().find((h) => h && h.unit)?.unit ?? null,
      getPageText: async () => {
        if (pageText === undefined) {
          // Page text goes to the paid fallback, so it is read only from the trained site.
          const samples = (await tabStillOnTrainedOrigin(t, tabId))
            ? await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageTextFunc, args: [4000, origin] }).catch(() => [])
            : [];
          pageText = joinFrameTexts(samples, 4000);
        }
        return pageText;
      },
    });
    await settleReservation(result, { trackerId });
    if (!result.ok) {
      await recordFailure(trackerId, result.reason || "read-failed");
      return result;
    }
    await recordReading(trackerId, { value: result.parsed.value, unit: result.parsed.unit, raw: result.parsed.raw, source: result.source, verified: res.verified, healed: res.healed, ...(result.parsed.kind ? { kind: result.parsed.kind } : {}), ...(typeof result.parsed.total === "number" ? { total: result.parsed.total } : {}), ...(background ? { background: true, temporaryTab: waitForPage } : {}) });
    return { ok: true, source: result.source, parsed: result.parsed, verified: res.verified, healed: res.healed };
  }

  await recordFailure(trackerId, res?.reason || "read-failed");
  if (res.reason === "origin-changed" || res.reason === "inject-failed") return res;
  return { ok: false, reason: res?.reason || "read-failed", needsRefresh: res?.reason === "selector-not-found" || res?.reason === "anchor-mismatch" };
}



// Label the toolbar icon when the tab's tracked balances are due. Label only: no read
// happens without a click.
export async function updateBadge(tabId, url) {
  if (!chrome.action?.setBadgeText || typeof url !== "string") return;
  const { text, title } = badgeFor(await getStore(TRACKERS_KEY, []), url);
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (text) await chrome.action.setBadgeBackgroundColor?.({ tabId, color: "#b45309" }).catch(() => {});
  await chrome.action.setTitle?.({ tabId, title }).catch(() => {});
}
chrome.tabs?.onActivated?.addListener(async ({ tabId }) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) await updateBadge(tabId, tab.url);
});
chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {
  if (info.status === "complete") updateBadge(tabId, tab.url);
});

export const REFRESH_ALARM = "ebt-background-refresh";

const activeRefreshes = new Map();
const temporaryRefreshTabs = new Set();

function refreshTracker(id) {
  if (!activeRefreshes.has(id)) {
    activeRefreshes.set(id, refreshApprovedTracker(id).finally(() => activeRefreshes.delete(id)));
  }
  return activeRefreshes.get(id);
}

async function refreshApprovedTracker(id) {
  const trackers = await getStore(TRACKERS_KEY, []);
  const tracker = trackers.find(t => t.id === id);
  if (!tracker) return { ok: false, reason: "unknown-tracker" };
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find(t => matchesTab(tracker, t.url) && !temporaryRefreshTabs.has(t.id));
  const { origins: granted = [] } = await chrome.permissions.getAll();
  const [plan] = planBackgroundRefresh([tracker], tabs, granted);
  if (!plan) return { ok: false, reason: "permission-required" };
  if (tab) return readTracker(id, tab.id, true, true);
  let temporary;
  try {
    temporary = await chrome.tabs.create({ url: refreshPage(tracker), active: false });
    temporaryRefreshTabs.add(temporary.id);
  } catch {
    await recordFailure(id, "page-load-failed");
    return { ok: false, reason: "page-load-failed" };
  }
  try {
    return await readTracker(id, temporary.id, true, true, true);
  } finally {
    try {
      await chrome.tabs.remove(temporary.id).catch(async error => {
        if (await chrome.tabs.get(temporary.id).catch(() => null)) throw error;
      });
    } finally {
      temporaryRefreshTabs.delete(temporary.id);
    }
  }
}

export async function backgroundRefresh() {
  const trackers = await getStore(TRACKERS_KEY, []);
  if (!trackers.length) return [];
  const openTabs = (await chrome.tabs.query({})).filter((x) => x.url && x.id !== undefined).map((x) => ({ id: x.id, url: x.url }));
  const { origins: granted = [] } = await chrome.permissions.getAll();
  const results = [];
  for (const p of planBackgroundRefresh(trackers, openTabs, granted)) {
    results.push({ id: p.id, res: await refreshTracker(p.id) });
  }
  return results;
}
// Create only if missing: creating an alarm with an existing name restarts its
// period, and a service worker that wakes more often than that would never tick.
chrome.alarms?.get?.(REFRESH_ALARM).then((a) => { if (!a) return chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: 10 }); })
  .catch(() => console.error("Could not schedule Ember background refresh."));
chrome.alarms?.onAlarm?.addListener((a) => {
  if (a.name === REFRESH_ALARM) backgroundRefresh().catch(() => console.error("Ember background refresh failed."));
});

async function syncCredits() {
  const settings = await getStore(SETTINGS_KEY, {});
  const enabled = settings.twtCredits?.enabled === true;
  const endpoint = normalizeCreditsEndpoint(settings.twtCredits?.endpoint);
  if (!enabled) return { ok: false, reason: "disabled" };
  if (!endpoint) return { ok: false, reason: "unknown" };
  const stored = await getStore(CREDITS_CACHE_KEY, null);
  const previous = stored?.endpoint === endpoint ? stored : null;
  const attemptedAt = new Date().toISOString();
  const allowed = await chrome.permissions.contains({
    origins: [creditsOriginPattern(endpoint)],
  }).catch(() => false);
  const result = allowed ? await fetchCredits(endpoint) : { ok: false, reason: "unauthorized" };
  const cache = result.ok ? {
    endpoint,
    state: result.grants.length ? "ok" : "empty",
    credits: result.grants,
    syncedAt: attemptedAt,
    attemptedAt,
    retained: false,
  } : {
    endpoint,
    state: result.reason,
    credits: Array.isArray(previous?.credits) ? previous.credits : [],
    syncedAt: previous?.syncedAt || null,
    attemptedAt,
    retained: Boolean(previous?.syncedAt),
  };
  await setStore(CREDITS_CACHE_KEY, cache);
  return { ok: result.ok, ...(!result.ok ? { reason: result.reason } : {}) };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
    if (chrome.runtime.id && !sender?.url?.startsWith(chrome.runtime.getURL("/")) &&
        !["ebt:picked", "ebt:pick-cancelled"].includes(msg?.type)) {
      sendResponse({ ok: false, reason: "untrusted-sender" });
      return;
    }
    switch (msg?.type) {
      case "ebt:list":
        sendResponse({ ok: true, trackers: await getStore(TRACKERS_KEY, []) });
        break;
      case "ebt:version":
        sendResponse({ ok: true, build: BUILD_ID });
        break;
      case "ebt:sync-credits":
        sendResponse(await syncCredits());
        break;
      case "ebt:arm-training": {
        // Await arming before acknowledging success. The popup stays open on
        // failure; session storage survives worker restarts after a real arm.
        const prev = await getSession(PENDING_KEY, null);
        if (prev && prev.tabId !== msg.tabId) {
          await chrome.tabs.sendMessage(prev.tabId, { type: "ebt:cancel-training" }).catch(() => {});
        }
        await setSession(PENDING_KEY, { tabId: msg.tabId, label: msg.label, trackerId: msg.trackerId || null, ts: Date.now() });
        const armResult = await armAllFrames(msg.tabId);
        if (!armResult.armed) await setSession(PENDING_KEY, null);
        sendResponse({ ok: armResult.armed, ...armResult, ...(!armResult.armed ? { reason: "no-accessible-frame" } : {}) });
        break;
      }
      case "ebt:picked": {
        const pending = await getSession(PENDING_KEY, null);
        if (!pending || sender?.tab?.id !== pending.tabId || !msg.picked) {
          sendResponse({ ok: false, reason: "stale-pick" });
          break;
        }
        await setSession(PENDING_KEY, null);
        const parsed = parseBalance(msg.picked.text);
        if (!parsed.ok) {
          await chrome.tabs.sendMessage(pending.tabId, { type: "ebt:cancel-training" }).catch(() => {});
          sendResponse({ ok: false, reason: "that text is not a number, nothing was saved" });
          break;
        }
        const anchorUnit = normalizedBalanceUnit(parsed.unit);
        if (pending.trackerId) {
          const trackers = await getStore(TRACKERS_KEY, []);
          const tracker = trackers.find(t => t.id === pending.trackerId);
          if (!tracker) {
            await chrome.tabs.sendMessage(pending.tabId, { type: "ebt:cancel-training" }).catch(() => {});
            sendResponse({ ok: false, reason: "unknown-tracker" });
            break;
          }
          if (new URL(msg.picked.url).origin !== tracker.urlPattern) {
            await chrome.tabs.sendMessage(pending.tabId, { type: "ebt:cancel-training" }).catch(() => {});
            sendResponse({ ok: false, reason: "origin-mismatch" });
            break;
          }
          const canReusePattern = await updateTrackers((trackers) => {
            const existing = trackers.find(t => t.id === pending.trackerId);
            if (!existing) return; // should not happen due to earlier check
            existing.selector = msg.picked.selector;
            existing.anchor = msg.picked.anchor || null;
            existing.anchorUnit = anchorUnit;
            existing.pageUrl = trackedPage(msg.picked.url);
            delete existing.lastFailure;
            if (existing.pattern && validatePattern(existing.pattern, msg.picked.text, parsed.value).accepted) return true;
            delete existing.pattern;
            delete existing.emberStatus;
            return false;
          });
          let derivation = null;
          await recordReading(tracker.id, {
            value: parsed.value, unit: parsed.unit,
            raw: msg.picked.text, source: "retrain",
            verified: !!tracker.anchor, healed: false,
          });
          if (!canReusePattern) {
            derivation = await derivePattern(tracker.id, msg.picked.text);
          }
          await chrome.tabs.sendMessage(pending.tabId, {
            type: "ebt:trained", label: pending.label, pattern: derivation && derivation.ok ? derivation.pattern : null,
          }, { frameId: 0 }).catch(() => {});
          await chrome.tabs.sendMessage(pending.tabId, { type: "ebt:cancel-training" }).catch(() => {});
          sendResponse({ ok: true, trackerId: tracker.id });
        } else {
          const tracker = await addTracker({ label: pending.label, selector: msg.picked.selector, anchor: msg.picked.anchor || null, url: msg.picked.url },
            anchorUnit);
          await recordReading(tracker.id, {
            value: parsed.value, unit: parsed.unit,
            raw: msg.picked.text, source: "training",
          });
          const derivation = await derivePattern(tracker.id, msg.picked.text);
          await chrome.tabs.sendMessage(pending.tabId, {
            type: "ebt:trained", label: pending.label, pattern: derivation.ok ? derivation.pattern : null,
          }, { frameId: 0 }).catch(() => {});
          await chrome.tabs.sendMessage(pending.tabId, { type: "ebt:cancel-training" }).catch(() => {});
          sendResponse({ ok: true, trackerId: tracker.id });
        }
        break;
      }
      case "ebt:pick-cancelled": {
        const pending = await getSession(PENDING_KEY, null);
        if (pending && sender?.tab?.id === pending.tabId) {
          await setSession(PENDING_KEY, null);
          await chrome.tabs.sendMessage(pending.tabId, { type: "ebt:cancel-training" }).catch(() => {});
        }
        sendResponse({ ok: true });
        break;
      }
      // No ebt:add-tracker handler: production trackers come from the training
      // flow (ebt:picked); tests seed via the exported addTracker instead.
      case "ebt:delete-tracker": {
        await updateTrackers((trackers) => {
          const idx = trackers.findIndex((t) => t.id === msg.id);
          if (idx !== -1) trackers.splice(idx, 1);
        });
        sendResponse({ ok: true });
        break;
      }
      case "ebt:restore-tracker": {
        const result = await enqueueStoreUpdate(async () => {
          const trackers = await getStore(TRACKERS_KEY, []);
          const res = restoreTracker(trackers, msg.tracker);
          if (res.ok) {
            await setStore(TRACKERS_KEY, res.trackers);
          }
          return res;
        });
        sendResponse(result);
        break;
      }
      case "ebt:rename-tracker": {
        const name = typeof msg.label === "string" ? msg.label.trim().slice(0, 60) : "";
        if (!name) { sendResponse({ ok: false, reason: "empty-name" }); break; }
        const out = await enqueueStoreUpdate(async () => {
          const trackers = await getStore(TRACKERS_KEY, []);
          const t = trackers.find((x) => x.id === msg.id);
          if (!t) return { ok: false, reason: "not-found" };
          t.label = name;
          await setStore(TRACKERS_KEY, trackers);
          return { ok: true };
        });
        sendResponse(out);
        break;
      }
      case "ebt:set-meta": {
        const out = await enqueueStoreUpdate(async () => {
          const trackers = await getStore(TRACKERS_KEY, []);
          const t = trackers.find((x) => x.id === msg.id);
          if (!t) return { ok: false, reason: "not-found" };
          const change = {};
          if (msg.capabilities !== undefined) change.capabilities = msg.capabilities;
          if (msg.expires !== undefined) change.expires = msg.expires;
          const v = validateMeta(change);
          if (!v.ok) return v;
          Object.assign(t, change);
          if (!t.capabilities?.length) delete t.capabilities;
          if (!t.expires) delete t.expires;
          await setStore(TRACKERS_KEY, trackers);
          return { ok: true };
        });
        sendResponse(out);
        break;
      }
      case "ebt:set-display": {
        const out = await enqueueStoreUpdate(async () => {
          const trackers = await getStore(TRACKERS_KEY, []);
          const t = trackers.find((x) => x.id === msg.id);
          if (!t) return { ok: false, reason: "not-found" };
          const change = {};
          if (msg.display !== undefined) change.display = msg.display;
          if (msg.total !== undefined) change.total = msg.total;
          const v = validateDisplay(t, change);
          if (!v.ok) return v;
          Object.assign(t, change);
          if (t.total === null) delete t.total;
          await setStore(TRACKERS_KEY, trackers);
          return { ok: true };
        });
        sendResponse(out);
        break;
      }
      case "ebt:frames": {
        const res = await chrome.scripting.executeScript({
          target: { tabId: msg.tabId }, func: () => [...document.querySelectorAll("iframe[src]")].map((f) => f.src),
        }).catch(() => null);
        sendResponse({ ok: true, srcs: res?.[0]?.result || [] });
        break;
      }
      case "ebt:read-tracker":
        sendResponse(await readTracker(msg.id, msg.tabId, msg.auto === true));
        break;
      case "ebt:refresh-tracker":
        sendResponse(await refreshTracker(msg.id));
        break;
      // No ebt:derive-pattern handler: derivation runs inside the training flow
      // (ebt:picked); tests call the exported derivePattern directly.
      case "ebt:trace":
        sendResponse({ ok: true, trace: await getStore(TRACE_KEY, []) });
        break;
      default:
        sendResponse({ ok: false, reason: "unknown-message" });
    }
    } catch (e) {
      // Never fail silently: a throwing handler used to leave picks unsaved
      // with no signal anywhere. Respond with the reason and log it.
      console.error("ebt handler error", msg?.type, e);
      try { sendResponse({ ok: false, reason: "handler-error: " + String(e?.message || e) }); } catch {}
    }
  })();
  return true;
});
