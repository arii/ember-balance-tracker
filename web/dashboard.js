// Web-first tracker dashboard UI controller.
// Reuses src/content/content.js in the same-origin fixture iframe and imports
// src/lib/* modules directly. Uses web/storage-shim.js instead of extension storage.

import { formatValue, formatMeta, titleFor, isStale, rowState } from "../src/lib/format.js";
import { displayValue } from "../src/lib/display.js";
import { describeReadFailure } from "../src/lib/messages.js";
import { createStorageShim } from "./storage-shim.js";
import { FIXTURES, createDashboardStore } from "./engine.js";

export async function ensureIframeContentScript(iframe) {
  const win = iframe?.contentWindow;
  const doc = iframe?.contentDocument;
  if (!win || !doc) throw new Error("Fixture iframe is not ready.");
  if (win.__ebt) return win.__ebt;
  win.__ebtSelectorUrl = new URL("/src/lib/selector.js", win.location.href).href;
  await new Promise((resolve, reject) => {
    const script = doc.createElement("script");
    script.src = "/src/content/content.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Failed to load /src/content/content.js into fixture iframe."));
    (doc.head || doc.documentElement).appendChild(script);
  });
  if (!win.__ebt) throw new Error("Content script did not expose window.__ebt.");
  return win.__ebt;
}

export async function mountDashboard({
  doc = globalThis.document,
  win = globalThis.window,
  storage = createStorageShim(),
  seedTrackers = [],
  origin = win?.location?.origin || "http://127.0.0.1:8797",
  injectContentScript = ensureIframeContentScript,
} = {}) {
  const $ = (sel) => doc.querySelector(sel);
  const store = createDashboardStore({ storage, seedTrackers, origin });

  const listEl = $("#tracker-list");
  const emptyEl = $("#empty");
  const statusEl = $("#status");
  const labelInput = $("#label");
  const teachBtn = $("#teach-btn");
  const exportBtn = $("#export-btn");
  const exportPanel = $("#export-panel");
  const exportPreview = $("#export-preview");
  const resetBtn = $("#reset-btn");
  const undoBtn = $("#undo-btn");
  const fixtureSelect = $("#fixture-select");
  const fixtureUrlEl = $("#fixture-url");
  const iframe = $("#fixture-frame");

  let lastDeletedTracker = null;
  let lastExportJson = null;
  let activeTeachSession = 0;

  function setStatus(msg, isError = false) {
    statusEl.textContent = msg;
    statusEl.classList.toggle("error", Boolean(isError));
  }

  function currentFixtureDoc() {
    return iframe?.contentDocument || null;
  }

  function populateFixturePicker() {
    fixtureSelect.replaceChildren();
    for (const f of FIXTURES) {
      const opt = doc.createElement("option");
      opt.value = f.path;
      opt.textContent = f.label;
      fixtureSelect.appendChild(opt);
    }
  }

  function loadFixture(path) {
    activeTeachSession++;
    teachBtn.disabled = false;
    fixtureSelect.value = path;
    if (fixtureUrlEl) fixtureUrlEl.textContent = path;
    if (iframe) iframe.src = path;
  }

  async function startTeach({ trackerId = null, label = "" } = {}) {
    const sessionId = ++activeTeachSession;
    teachBtn.disabled = true;
    undoBtn.hidden = true;
    setStatus("Click the balance number inside the billing page on the right (Esc to cancel).");

    let ebt;
    try {
      ebt = await injectContentScript(iframe);
    } catch (err) {
      if (sessionId !== activeTeachSession) return { ok: false, reason: "cancelled" };
      teachBtn.disabled = false;
      setStatus(`Could not start picker: ${err?.message || err}`, true);
      return { ok: false, reason: "inject-failed" };
    }

    const picked = await ebt.startTraining();
    if (sessionId !== activeTeachSession) return { ok: false, reason: "cancelled" };
    teachBtn.disabled = false;

    if (!picked) {
      setStatus("Training cancelled.");
      return { ok: false, reason: "cancelled" };
    }

    const res = await store.savePick({
      picked,
      label: trackerId ? undefined : (label || labelInput.value),
      trackerId,
      doc: currentFixtureDoc(),
    });
    if (!res.ok) {
      setStatus(
        res.reason === "not-a-balance"
          ? `Could not parse a balance from "${picked.text}". Pick a number on the page.`
          : `Could not save tracker: ${res.reason}.`,
        true,
      );
      return res;
    }

    if (!trackerId) labelInput.value = "";
    await render();
    setStatus(
      trackerId
        ? `Re-tracked "${res.tracker.label}" (${formatValue(res.tracker.history[res.tracker.history.length - 1])}).`
        : `Now tracking "${res.tracker.label}" (${formatValue(res.tracker.history[res.tracker.history.length - 1])}).`,
    );
    return res;
  }

  async function handleReadNow(tracker) {
    undoBtn.hidden = true;
    const fixtureDoc = currentFixtureDoc();
    const res = await store.readNow(tracker.id, fixtureDoc);
    await render();
    if (res.ok) {
      const note = res.healed ? " (anchor-healed)" : res.verified ? " (anchor-verified)" : "";
      setStatus(`Read "${res.tracker.label}": ${formatValue(res.reading)}${note}.`);
    } else {
      setStatus(describeReadFailure(res.reason, tracker.label), true);
    }
    return res;
  }

  async function handleExport() {
    const json = await store.exportJson();
    lastExportJson = json;
    if (exportPreview) exportPreview.textContent = json;
    if (exportPanel) {
      exportPanel.hidden = false;
      exportPanel.open = true;
    }
    if (typeof Blob !== "undefined" && win?.URL?.createObjectURL) {
      try {
        const blob = new Blob([json], { type: "application/json" });
        const url = win.URL.createObjectURL(blob);
        const a = doc.createElement("a");
        a.href = url;
        a.download = "ember-trackers-export.json";
        a.click();
        win.URL.revokeObjectURL(url);
      } catch {
        // Preview still shows the full exported JSON even if download is blocked.
      }
    }
    setStatus("Exported trackers and reading history as JSON.");
    return json;
  }

  function renderHistoryList(tracker) {
    const details = doc.createElement("details");
    details.className = "t-history";
    const summary = doc.createElement("summary");
    const count = tracker.history?.length || 0;
    summary.textContent = `History (${count})`;
    details.appendChild(summary);

    const ul = doc.createElement("ul");
    ul.className = "history-list";
    const entries = [...(tracker.history || [])].reverse();
    if (!entries.length) {
      const li = doc.createElement("li");
      li.className = "hint";
      li.textContent = "No readings yet.";
      ul.appendChild(li);
    } else {
      for (const h of entries) {
        const li = doc.createElement("li");
        const val = formatValue(h);
        const flags = [h.source || "dom"];
        if (h.verified) flags.push("verified");
        if (h.healed) flags.push("healed");
        li.textContent = `${val} — ${h.ts} (${flags.join(", ")})`;
        ul.appendChild(li);
      }
    }
    details.appendChild(ul);
    return details;
  }

  async function render() {
    const trackers = await store.loadTrackers();
    listEl.replaceChildren();
    emptyEl.hidden = trackers.length > 0;

    for (const t of trackers) {
      const li = doc.createElement("li");
      li.dataset.trackerId = t.id;
      li.title = titleFor(t);
      const state = rowState(t);
      li.className = `tracker-row row-${state}`;

      const head = doc.createElement("div");
      head.className = "t-head";

      const label = doc.createElement("span");
      label.className = "t-label";
      label.textContent = t.label;

      const badge = doc.createElement("span");
      badge.className = `t-badge badge-${state}`;
      badge.textContent = state === "stale" ? "Stale" : state === "unverified" ? "Unverified" : state === "empty" ? "Empty" : "Verified";

      head.append(label, badge);

      const value = doc.createElement("div");
      value.className = "t-value";
      const last = t.history?.[t.history.length - 1];
      value.textContent = displayValue(t) ?? formatValue(last);
      if (!last) value.classList.add("no-reading");

      const meta = doc.createElement("div");
      meta.className = "t-meta";
      if (isStale(t)) meta.classList.add("stale");
      meta.textContent = formatMeta(t);

      const detail = doc.createElement("div");
      detail.className = "t-selector";
      detail.textContent = `Selector: ${t.selector}${t.anchor ? ` · Anchor: "${t.anchor}"` : ""}`;

      li.append(head, value, meta, detail);

      if (isStale(t)) {
        const refusal = doc.createElement("div");
        refusal.className = "t-refusal";
        refusal.textContent = describeReadFailure(t.lastFailure.reason, t.label);
        li.appendChild(refusal);
      }

      const actions = doc.createElement("div");
      actions.className = "t-actions";

      const readBtn = doc.createElement("button");
      readBtn.type = "button";
      readBtn.className = "read-now-btn";
      readBtn.textContent = "Read now";
      readBtn.addEventListener("click", () => handleReadNow(t));

      const retrackBtn = doc.createElement("button");
      retrackBtn.type = "button";
      retrackBtn.className = "secondary retrack-btn";
      retrackBtn.textContent = "Re-track";
      retrackBtn.addEventListener("click", () => startTeach({ trackerId: t.id }));

      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "secondary delete-btn";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        const res = await store.deleteTracker(t.id);
        await render();
        if (res.ok) {
          lastDeletedTracker = res.removed;
          undoBtn.hidden = false;
          setStatus(`Deleted "${t.label}".`);
        }
      });

      actions.append(readBtn, retrackBtn, delBtn);
      li.append(actions, renderHistoryList(t));
      listEl.appendChild(li);
    }
    return trackers;
  }

  populateFixturePicker();
  fixtureSelect.addEventListener("change", () => {
    loadFixture(fixtureSelect.value);
    setStatus(`Loaded fixture ${fixtureSelect.value}.`);
  });

  teachBtn.addEventListener("click", () => startTeach());
  exportBtn.addEventListener("click", () => handleExport());
  resetBtn.addEventListener("click", async () => {
    lastDeletedTracker = null;
    undoBtn.hidden = true;
    await store.resetToSeed();
    await render();
    setStatus("Reset trackers to seed demo data.");
  });
  undoBtn.addEventListener("click", async () => {
    if (!lastDeletedTracker) return;
    const t = lastDeletedTracker;
    const res = await store.undoDelete(t);
    undoBtn.hidden = true;
    lastDeletedTracker = null;
    await render();
    if (res.ok) setStatus(`Restored "${t.label}".`);
    else setStatus(`Could not restore: ${res.reason}.`, true);
  });

  if (iframe && !iframe.getAttribute("src")) {
    loadFixture(FIXTURES[0].path);
  }
  await render();

  return {
    store,
    render,
    loadFixture,
    startTeach,
    readNow: handleReadNow,
    exportJson: handleExport,
    getLastExportJson: () => lastExportJson,
  };
}

// Auto-bootstrap when opened in a browser tab.
if (typeof document !== "undefined" && document.getElementById("tracker-list")) {
  (async () => {
    let seedTrackers = [];
    try {
      const resp = await fetch("./seed.json");
      if (resp.ok) seedTrackers = await resp.json();
    } catch {
      seedTrackers = [];
    }
    window.__ebtDashboard = await mountDashboard({ seedTrackers });
  })();
}
