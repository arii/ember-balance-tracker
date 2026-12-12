// Core web-first dashboard engine: reuses src/lib modules directly (no copies).
// Works both in a real Chrome tab and under Node/jsdom.

import { ebtAnchor } from "../src/lib/anchor.js";
import { parseBalance } from "../src/lib/parse.js";
import { appendReading, trackedPage } from "../src/lib/autoread.js";
import { serializeTrackersExport } from "../src/lib/export.js";
import { restoreTracker } from "../src/lib/restore.js";

export const TRACKERS_KEY = "trackers";

export const FIXTURES = [
  { id: "index", label: "Acme Billing (index.html)", path: "/index.html" },
  { id: "ambiguous", label: "Ambiguous Billing (ambiguous.html)", path: "/ambiguous.html" },
  { id: "redesigned", label: "Redesigned Billing (redesigned.html)", path: "/redesigned.html" },
];

const CANDIDATE_RE = /^(?:[\s$€£+-]*|[+-]?(?:USD\s+|R\$\s*))\d[\d.,]*\s*[a-z%]{0,12}(\s+[a-z]{1,12})?$/i;

export function normalizedBalanceUnit(unit) {
  return unit?.toLowerCase().replace(/^(credit|point|token|hr|hour|minute)s$/, "$1") || null;
}

function resolveOrigin(urlOrPath, fallbackOrigin) {
  try {
    return new URL(urlOrPath, fallbackOrigin).origin;
  } catch {
    return fallbackOrigin || "";
  }
}

function resolvePageUrl(urlOrPath, fallbackOrigin) {
  try {
    const abs = new URL(urlOrPath, fallbackOrigin).href;
    return trackedPage(abs) || abs;
  } catch {
    return urlOrPath || null;
  }
}

export function normalizeSeedTrackers(seedList, origin) {
  return (Array.isArray(seedList) ? seedList : []).map((t) => ({
    ...t,
    urlPattern: resolveOrigin(t.urlPattern || t.pageUrl || "/", origin),
    pageUrl: resolvePageUrl(t.pageUrl || t.urlPattern || "/", origin),
    history: Array.isArray(t.history) ? t.history.map((h) => ({ ...h })) : [],
  }));
}

/**
 * Re-read a saved tracker from a same-origin Document using selector + anchor.
 * Mirrors the extension's verification, healing, and refusal rules using the
 * real src/lib/anchor.js and src/lib/parse.js modules.
 */
export function readFromDocument(doc, { selector, anchor = null, anchorUnit = null }) {
  if (!doc || typeof doc.querySelector !== "function") {
    return { ok: false, reason: "page-load-failed" };
  }
  let el;
  try {
    el = doc.querySelector(selector);
  } catch {
    return { ok: false, reason: "invalid-selector" };
  }
  const text = el ? (el.innerText || el.textContent || "").trim() : "";

  if (anchor) {
    const candidates = [];
    const all = doc.querySelectorAll("*");
    for (const c of all) {
      if (!c.children.length) {
        const t = (c.innerText || c.textContent || "").trim();
        if (t && CANDIDATE_RE.test(t) && ebtAnchor(c) === anchor) {
          candidates.push(c);
        }
      }
    }
    if (candidates.length > 1) {
      if (el && candidates.includes(el) && anchorUnit) {
        const unitOf = (s) => normalizedBalanceUnit(parseBalance(s).unit);
        const alternatives = candidates
          .filter((c) => c !== el)
          .map((c) => (c.innerText || c.textContent || "").trim());
        if (
          unitOf(text) === anchorUnit &&
          alternatives.every((alt) => {
            const u = unitOf(alt);
            return u && u !== anchorUnit;
          })
        ) {
          return { ok: true, text, verified: true, healed: false };
        }
      }
      return { ok: false, reason: "anchor-ambiguous" };
    }
    if (
      el &&
      text &&
      ebtAnchor(el) === anchor &&
      (candidates.length === 0 || (candidates.length === 1 && candidates[0] === el))
    ) {
      return { ok: true, text, verified: true, healed: false };
    }
    if (candidates.length === 1) {
      const healedText = (candidates[0].innerText || candidates[0].textContent || "").trim();
      if (anchorUnit) {
        const u = normalizedBalanceUnit(parseBalance(healedText).unit);
        if (u && u !== anchorUnit) return { ok: false, reason: "anchor-mismatch" };
      }
      return { ok: true, text: healedText, verified: true, healed: true };
    }
    return { ok: false, reason: el ? "anchor-mismatch" : "selector-not-found" };
  }

  if (!el) return { ok: false, reason: "selector-not-found" };
  if (!text) return { ok: false, reason: "empty" };
  return { ok: true, text, verified: false, healed: false };
}

export function createDashboardStore({ storage, seedTrackers = [], origin = "http://127.0.0.1:8797" }) {
  async function loadTrackers() {
    const stored = await storage.get(TRACKERS_KEY);
    if (Array.isArray(stored[TRACKERS_KEY])) {
      return stored[TRACKERS_KEY];
    }
    const seeded = normalizeSeedTrackers(seedTrackers, origin);
    await storage.set({ [TRACKERS_KEY]: seeded });
    return seeded;
  }

  async function saveTrackers(trackers) {
    await storage.set({ [TRACKERS_KEY]: trackers });
    return trackers;
  }

  async function resetToSeed() {
    const seeded = normalizeSeedTrackers(seedTrackers, origin);
    await storage.set({ [TRACKERS_KEY]: seeded });
    return seeded;
  }

  async function savePick({ picked, label, trackerId = null, doc = null }) {
    if (!picked || !picked.selector) {
      return { ok: false, reason: "invalid-pick" };
    }
    const parsed = parseBalance(picked.text);
    if (!parsed.ok) {
      return { ok: false, reason: "not-a-balance" };
    }

    let anchor = picked.anchor ?? null;
    if (doc) {
      try {
        const el = doc.querySelector(picked.selector);
        if (el) anchor = ebtAnchor(el);
      } catch {
        // Keep picked.anchor if selector lookup fails.
      }
    }
    const anchorUnit = normalizedBalanceUnit(parsed.unit);
    const nowIso = new Date().toISOString();
    const reading = {
      ts: nowIso,
      value: parsed.value,
      unit: parsed.unit,
      ...(parsed.total != null ? { total: parsed.total } : {}),
      kind: parsed.kind,
      raw: picked.text,
      source: "teach",
      verified: Boolean(anchor),
      healed: false,
    };

    const trackers = await loadTrackers();
    const url = picked.url || `${origin}/index.html`;
    const urlPattern = resolveOrigin(url, origin);
    const pageUrl = resolvePageUrl(url, origin);

    if (trackerId) {
      const existing = trackers.find((t) => t.id === trackerId);
      if (!existing) return { ok: false, reason: "unknown-tracker" };
      existing.selector = picked.selector;
      existing.anchor = anchor;
      if (anchorUnit) existing.anchorUnit = anchorUnit;
      else delete existing.anchorUnit;
      existing.urlPattern = urlPattern;
      existing.pageUrl = pageUrl;
      existing.history = appendReading(existing.history || [], reading);
      delete existing.lastFailure;
      await saveTrackers(trackers);
      return { ok: true, tracker: existing, parsed };
    }

    const cleanLabel = (label || "").trim() || (anchor ? anchor : `Balance on ${new URL(url, origin).hostname}`);
    const tracker = {
      id: globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `t-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      label: cleanLabel,
      selector: picked.selector,
      anchor,
      ...(anchorUnit ? { anchorUnit } : {}),
      urlPattern,
      pageUrl,
      createdAt: nowIso,
      history: appendReading([], reading),
    };
    trackers.push(tracker);
    await saveTrackers(trackers);
    return { ok: true, tracker, parsed };
  }

  async function readNow(trackerId, doc) {
    const trackers = await loadTrackers();
    const t = trackers.find((x) => x.id === trackerId);
    if (!t) return { ok: false, reason: "unknown-tracker" };

    const res = readFromDocument(doc, {
      selector: t.selector,
      anchor: t.anchor ?? null,
      anchorUnit: t.anchorUnit ?? null,
    });
    if (!res.ok) {
      t.lastFailure = { ts: new Date().toISOString(), reason: res.reason };
      await saveTrackers(trackers);
      return { ok: false, reason: res.reason, tracker: t };
    }

    const parsed = parseBalance(res.text);
    if (!parsed.ok) {
      t.lastFailure = { ts: new Date().toISOString(), reason: "unparseable" };
      await saveTrackers(trackers);
      return { ok: false, reason: "unparseable", tracker: t };
    }

    const reading = {
      ts: new Date().toISOString(),
      value: parsed.value,
      unit: parsed.unit,
      ...(parsed.total != null ? { total: parsed.total } : {}),
      kind: parsed.kind,
      raw: res.text,
      source: res.healed ? "dom-healed" : "dom",
      verified: Boolean(res.verified),
      healed: Boolean(res.healed),
    };
    t.history = appendReading(t.history || [], reading);
    delete t.lastFailure;
    await saveTrackers(trackers);
    return { ok: true, tracker: t, reading, verified: Boolean(res.verified), healed: Boolean(res.healed) };
  }

  async function deleteTracker(trackerId) {
    const trackers = await loadTrackers();
    const idx = trackers.findIndex((t) => t.id === trackerId);
    if (idx === -1) return { ok: false, reason: "unknown-tracker" };
    const [removed] = trackers.splice(idx, 1);
    await saveTrackers(trackers);
    return { ok: true, removed };
  }

  async function undoDelete(tracker) {
    const trackers = await loadTrackers();
    const res = restoreTracker(trackers, tracker);
    if (!res.ok) return res;
    await saveTrackers(res.trackers);
    return { ok: true, trackers: res.trackers };
  }

  async function exportJson(opts) {
    const trackers = await loadTrackers();
    return serializeTrackersExport(trackers, opts);
  }

  return {
    loadTrackers,
    saveTrackers,
    resetToSeed,
    savePick,
    readNow,
    deleteTracker,
    undoDelete,
    exportJson,
  };
}
