// Popup: train a new tracker on the active tab, read existing trackers.
import { summarizeTrace } from "../lib/trace.js";
import { BUILD_ID } from "../lib/build.js";
import { formatValue, formatMeta, titleFor, isStale, isUnverified, rowState } from "../lib/format.js";
import { displayValue, readingView, foreignSameSiteFrames } from "../lib/display.js";
import { parseTags, tagProblem, toolsForTask, fitRows, FIT_NOTE } from "../lib/task-fit.js";
import { describeReadFailure } from "../lib/messages.js";
import { boundApiBase } from "../lib/api-destination.js";
import { trustedLocalStorage } from "../lib/storage-access.js";
import { trackersForTab, matchesTab, readButtonLabel, autoReadSummary, planRefreshAll, refreshOutcomes, formatRefreshOutcome, trackedPage, refreshPage } from "../lib/autoread.js";
import { validateGrants, grantStatus } from "../lib/selection.js";
import { CREDITS_CACHE_KEY, LIVE_CREDIT_MAX_AGE_MS, normalizeCreditsEndpoint } from "../lib/credits.js";

const $ = (sel) => document.querySelector(sel);
const status = (msg, isError = false) => {
  const el = $("#status");
  el.textContent = msg;
  el.classList.toggle("error", isError);
};

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function openPageLink(tracker) {
  const href = trackedPage(matchesTab(tracker, tracker.pageUrl) ? tracker.pageUrl : tracker.urlPattern);
  const link = document.createElement("a");
  link.textContent = "Open page";
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

let reading = new Set();
let trainTouched = false;

async function render() {
  const { trackers } = await chrome.runtime.sendMessage({ type: "ebt:list" });
  const tabNow = await activeTab();
  const list = $("#tracker-list");
  list.innerHTML = "";
  $("#empty").style.display = trackers.length ? "none" : "block";
  $("#refresh-all").hidden = trackers.length === 0;
  if (!trainTouched) $("#train-details").open = trackers.length === 0;
  $("#fit").hidden = trackers.length === 0;
  for (const t of trackers) {
    const li = document.createElement("li");
    li.title = titleFor(t);
    li.classList.add(`row-${rowState(t)}`);
    const label = document.createElement("span");
    label.className = "t-label";
    label.textContent = t.label;
    const value = document.createElement("span");
    value.className = "t-value";
    const last = t.history?.[t.history.length - 1];
    value.textContent = displayValue(t) ?? formatValue(last);
    if (!last) {
      value.classList.add("no-reading");
      if (reading.has(t.id)) value.textContent = "Reading...";
    }
    const meta = document.createElement("span");
    meta.className = "t-meta";
    if (t.lastFailure && last && t.lastFailure.ts > last.ts) meta.classList.add("stale");
    const needsSignIn = t.lastFailure?.reason === "sign-in-required";
    meta.textContent = last ? formatMeta(t) : "";
    if (needsSignIn) {
      meta.classList.add("stale");
      meta.append(meta.textContent ? " Sign in required. " : "Sign in required. ", openPageLink(t));
    }
    const actions = document.createElement("span");
    actions.className = "t-actions";
    const readBtn = document.createElement("button");
    readBtn.className = "secondary";
    readBtn.textContent = reading.has(t.id) ? "Reading..." : readButtonLabel(t, tabNow?.url);
    readBtn.disabled = reading.has(t.id);
    readBtn.addEventListener("click", () => readTracker(t));
    const retrainBtn = document.createElement("button");
    retrainBtn.className = "secondary";
    retrainBtn.textContent = "Re-track";
    retrainBtn.title = "Pick the number on the page again (use this after the page layout changed)";
    retrainBtn.addEventListener("click", async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!matchesTab(t, tab?.url)) {
        status(`Open ${t.urlPattern} first, then click Re-track.`, true);
        return;
      }
      try {
        const v = await chrome.runtime.sendMessage({ type: "ebt:version" });
        if (v.build !== BUILD_ID) {
          status("The extension is still running old code. Reload it from chrome://extensions and try again.", true);
          return;
        }
      } catch {
        status("Could not verify extension version.", true);
        return;
      }
      const res = await chrome.runtime.sendMessage({ type: "ebt:arm-training", tabId: tab.id, label: t.label, trackerId: t.id }).catch(() => null);
      if (!res?.ok) {
        status(`Could not start picker: ${res?.reason || "unknown error"}`, true);
        return;
      }
      window.close();
    });
    const delBtn = document.createElement("button");
    delBtn.className = "secondary";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => {
      const res = await chrome.runtime.sendMessage({ type: "ebt:delete-tracker", id: t.id });
      render();
      if (res?.ok) {
        lastDeletedTracker = t;
        status(`Deleted ${t.label}.`);
        $("#undo-btn").hidden = false;
      } else {
        status(`Could not delete: ${res?.reason || "unknown"}.`, true);
      }
    });
    // Balance first: the row shows the value; actions live in a closed menu.
    // Only an action the row needs right now stays inline: a failed (stale) read
    // offers Re-track; an unverified but working read is labelled, not nagged.
    const onTab = matchesTab(t, tabNow?.url);
    const needsFix = isStale(t); // unverified rows keep their label; Re-track is in the menu, not forced
    const menu = document.createElement("details");
    menu.className = "more";
    const sum = document.createElement("summary");
    sum.textContent = "More";
    sum.title = "Refresh, re-track, rename or delete";
    const menuItems = document.createElement("span");
    menuItems.className = "more-items";
    const retrainInline = onTab && needsFix;
    if (!retrainInline) menuItems.append(retrainBtn);
    const view = readingView(t);
    if (view) {
      const modeBtn = document.createElement("button");
      modeBtn.className = "secondary";
      const inPercent = t.display === "percent";
      modeBtn.textContent = inPercent ? "Show amount" : "Show % left";
      modeBtn.addEventListener("click", async () => {
        const res = await chrome.runtime.sendMessage({ type: "ebt:set-display", id: t.id, display: inPercent ? "amount" : "percent" });
        if (res?.ok) { status(""); return render(); }
        status(res?.reason === "no-total"
          ? "Percent needs a total. This page does not show one: use Set total and enter the starting amount."
          : `Could not change the display: ${res?.reason || "unknown"}.`, true);
      });
      const totalIn = document.createElement("input");
      totalIn.type = "number"; totalIn.min = "0"; totalIn.step = "any";
      totalIn.className = "total-in";
      totalIn.placeholder = view.total === null ? "Start $" : String(view.total);
      totalIn.title = "Starting amount, used only to show percent left. Not read from the page.";
      totalIn.setAttribute("aria-label", `Starting amount for ${t.label}`);
      const totalBtn = document.createElement("button");
      totalBtn.className = "secondary";
      totalBtn.textContent = "Set total";
      totalBtn.addEventListener("click", async () => {
        const n = Number(totalIn.value);
        const res = await chrome.runtime.sendMessage({ type: "ebt:set-display", id: t.id, total: totalIn.value === "" ? null : n });
        if (res?.ok) { status(""); return render(); }
        status("Enter a starting amount greater than zero.", true);
      });
      menuItems.append(modeBtn);
      if (view.totalSource !== "page") menuItems.append(totalIn, totalBtn);
    }
    const nameIn = document.createElement("input");
    nameIn.type = "text"; nameIn.maxLength = 60; nameIn.className = "total-in";
    nameIn.placeholder = "New name";
    nameIn.setAttribute("aria-label", `New name for ${t.label}`);
    const nameBtn = document.createElement("button");
    nameBtn.className = "secondary";
    nameBtn.textContent = "Rename";
    nameBtn.addEventListener("click", async () => {
      const res = await chrome.runtime.sendMessage({ type: "ebt:rename-tracker", id: t.id, label: nameIn.value });
      if (res?.ok) { status(""); return render(); }
      status("Type a name first.", true);
    });
    const tagsIn = document.createElement("input");
    tagsIn.type = "text"; tagsIn.className = "total-in"; tagsIn.maxLength = 120;
    tagsIn.value = (t.capabilities || []).join(", ");
    tagsIn.placeholder = "Good for (tags)";
    tagsIn.title = "What you use this tool for, comma separated. Your words; Ember does not know what a tool can do.";
    tagsIn.setAttribute("aria-label", `Tags for ${t.label}`);
    const expIn = document.createElement("input");
    expIn.type = "date"; expIn.className = "total-in"; expIn.value = t.expires || "";
    expIn.title = "Optional: the last usable day (UTC)";
    expIn.setAttribute("aria-label", `Expiry date for ${t.label}`);
    const metaBtn = document.createElement("button");
    metaBtn.className = "secondary";
    metaBtn.textContent = "Save tags";
    metaBtn.addEventListener("click", async () => {
      const problem = tagProblem(tagsIn.value);
      if (problem) { status(problem, true); return; }
      const res = await chrome.runtime.sendMessage({ type: "ebt:set-meta", id: t.id, capabilities: parseTags(tagsIn.value), expires: expIn.value || null });
      if (res?.ok) { status(""); return render(); }
      status(res?.reason === "bad-expiry" ? "Enter the expiry as a real date." : "Use up to 8 short tags.", true);
    });
    menuItems.append(tagsIn, expIn, metaBtn, nameIn, nameBtn, delBtn);
    menu.append(sum, menuItems);
    const inline = [];
    if (!onTab) inline.push(readBtn);
    else { inline.push(readBtn); if (retrainInline) inline.push(retrainBtn); }
    actions.append(...inline, menu);
    li.append(label, value, meta, actions);
    list.appendChild(li);
  }
}

let lastDeletedTracker = null;
function hideUndo() { $("#undo-btn").hidden = true; }
$("#undo-btn").addEventListener("click", async () => {
  const t = lastDeletedTracker;
  if (!t) return;
  const res = await chrome.runtime.sendMessage({ type: "ebt:restore-tracker", tracker: t });
  if (res?.ok) {
    $("#undo-btn").hidden = true;
    render();
    status(`Restored ${t.label}.`);
  } else {
    $("#undo-btn").hidden = true;
    status(`Could not restore: ${res?.reason || "unknown"}.`, true);
  }
});
// The Refresh all report describes one run. Any later read makes it obsolete.
function clearRefreshReport() {
  const report = $("#refresh-report");
  report.replaceChildren();
  report.hidden = true;
}

async function readTracker(t) {
  hideUndo();
  clearRefreshReport();
  status(`Reading ${t.label}...`);
  const tab = await activeTab();
  const direct = matchesTab(t, tab?.url);
  if (!direct && !refreshPage(t)) {
    // Find the dashboard's already-open tab instead of making the user hunt
    // for it. Page access still needs a click on that tab (activeTab grants
    // cover only the tab the extension was invoked on), so switch there and
    // ask for one more click; the notice below survives the popup closing.
    const tabs = await chrome.tabs.query({});
    const found = tabs.find((x) => matchesTab(t, x.url));
    if (!found?.id) return status(`Open ${t.urlPattern} first (sign in if needed), then read again.`, true);
    await chrome.storage.session.set({ ebtNotice: `Found your ${t.label} tab. Click the Ember icon there and it reads automatically.` });
    await chrome.tabs.update(found.id, { active: true });
    if (found.windowId !== undefined) await chrome.windows.update(found.windowId, { focused: true }).catch(() => {});
    return;
  }
  const res = await chrome.runtime.sendMessage(direct
    ? { type: "ebt:read-tracker", id: t.id, tabId: tab.id }
    : { type: "ebt:refresh-tracker", id: t.id });
  if (res?.ok) {
    status(""); // the row already shows the new value and "just now"
    render();
  } else if (res?.reason === "anchor-mismatch" || res?.reason === "anchor-ambiguous") {
    status(describeReadFailure(res.reason, t.label), true);
    render();
  } else if (res?.needsRefresh) {
    status("Balance selector not found. Check the page or use Re-track.", true);
    render();
  } else {
    status(describeReadFailure(res?.reason, t.label), true);
    render();
  }
}

$("#train-details").addEventListener("toggle", () => { trainTouched = true; });
$("#train-btn").addEventListener("click", async () => {
  hideUndo();
  const tab = await activeTab();
  if (!tab?.id || !/^https?:/.test(tab.url || "")) return status("Open a regular web page first.", true);
  // No name typed: "Balance on <site>", so the first try is one click. Rename is in the row's More menu.
  const label = $("#label").value.trim() || `Balance on ${new URL(tab.url).hostname}`;
  // Arm and close: the background completes the pick, stores the tracker,
  // and (if enabled) asks the model for a reusable extraction regex.
  try {
    const version = await chrome.runtime.sendMessage({ type: "ebt:version" });
    if (!version?.ok || version.build !== BUILD_ID) return status("Ember was updated but is still running old code. Open chrome://extensions, click reload on Ember, then try again.", true);
    const result = await chrome.runtime.sendMessage({ type: "ebt:arm-training", tabId: tab.id, label });
    if (!result?.ok || !result.armed) return status(`Could not start picker: ${result?.reason || "no accessible frame"}.`, true);
    window.close();
  } catch (e) {
    status(`Could not start picker: ${e?.message || e}.`, true);
  }
});

async function renderEmberLine() {
  const line = $("#ember-line");
  const { settings, emberTrace } = await trustedLocalStorage
    ? await chrome.storage.local.get(["settings", "emberTrace"]) : {};
  const s = summarizeTrace(emberTrace || [], { includeReservations: false });
  const spend = s.calls
    ? ` · ${s.calls} call${s.calls === 1 ? "" : "s"}${s.costUsd == null ? " (cost unknown)" : ` · ≈$${s.costUsd.toFixed(6)}`}`
    : "";
  line.textContent = settings?.emberEnabled && settings.apiKey && boundApiBase(settings.selection?.apiBase, settings.credentialBase)
    ? `Ember AI: on${spend} · ` : "Ember AI: off · ";
  const link = document.createElement("a");
  link.href = "#";
  link.textContent = "Settings";
  link.addEventListener("click", (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  line.appendChild(link);
}

async function showNotice() {
  const { ebtNotice } = await chrome.storage.session.get("ebtNotice");
  if (ebtNotice) {
    status(ebtNotice);
    await chrome.storage.session.remove("ebtNotice");
  }
}

// Read on open: the icon click granted this tab, so every tracker for it is
// read now without another click. Other tabs stay unread until opened.
// Same-site frames the extension cannot read (activeTab covers this page's
// origin only). Offer to open the frame itself, which then reads like any page.
async function showFrameNote() {
  const note = $("#frame-note");
  note.hidden = true;
  const tab = await activeTab();
  if (!tab?.id || !tab.url) return;
  const res = await chrome.runtime.sendMessage({ type: "ebt:frames", tabId: tab.id }).catch(() => null);
  const frames = foreignSameSiteFrames(tab.url, res?.srcs);
  if (!frames.length) return;
  note.textContent = "";
  const msg = document.createElement("span");
  msg.textContent = `This page embeds ${frames[0].host} (a subdomain of this site) in a frame Ember cannot read. If that is where the number is, open it on its own, then click the Ember icon there. `;
  const open = document.createElement("button");
  open.className = "secondary";
  open.type = "button";
  open.textContent = `Open ${frames[0].host}`;
  open.addEventListener("click", async () => { await chrome.tabs.create({ url: frames[0].url }); window.close(); });
  note.append(msg, open);
  note.hidden = false;
}

async function autoRead() {
  const tab = await activeTab();
  const { trackers } = await chrome.runtime.sendMessage({ type: "ebt:list" });
  const mine = trackersForTab(trackers, tab?.url);
  if (!tab?.id || !mine.length) return;
  reading = new Set(mine.map((t) => t.id));
  status(`Reading ${mine.length} balance${mine.length === 1 ? "" : "s"}...`);
  await render();
  const results = [];
  for (const t of mine) {
    results.push((await chrome.runtime.sendMessage({ type: "ebt:read-tracker", id: t.id, tabId: tab.id, auto: true })) || { ok: false });
    reading.delete(t.id);
    await render();
  }
  reading = new Set();
  await render();
  const failedIdx = results.findIndex((r) => !r.ok);
  const failed = failedIdx >= 0 ? results[failedIdx] : null;
  if (failed) {
    const hint = failed.reason === "unparseable" ? " Automatic reads are local only; press Refresh to let Ember AI try if you turned it on." : "";
    status(`${autoReadSummary(results)} ${describeReadFailure(failed.reason, mine[failedIdx].label)}${hint}`, true);
  }
  else status(""); // success is visible in the rows
}

$("#fit-btn").addEventListener("click", async () => {
  const { trackers } = await chrome.runtime.sendMessage({ type: "ebt:list" });
  const task = $("#fit-task").value;
  const out = $("#fit-out");
  out.innerHTML = "";
  const note = $("#fit-note");
  if (!parseTags(task).length) { note.textContent = "Type the tag of the task first."; note.hidden = false; return; }
  if (parseTags(task).length > 1) { note.textContent = "One task tag at a time."; note.hidden = false; return; }
  const r = toolsForTask(trackers, task);
  for (const row of fitRows(r, task)) {
    const li = document.createElement("li");
    const strong = document.createElement("strong");
    strong.textContent = row.title;
    li.append(strong);
    if (row.detail) { li.append(document.createElement("br"), row.detail); }
    out.append(li);
  }
  note.textContent = r.items.length ? FIT_NOTE : "";
  note.hidden = !r.items.length;
});

const GRANT_STATE_LABEL = {
  active: "",
  "expiring-soon": " · expiring soon",
  expired: " · expired",
  "expiry-unknown": " · expiry unknown",
  stale: " · stale",
};

async function renderGrants() {
  const stored = await chrome.storage.local.get(["settings", CREDITS_CACHE_KEY]);
  const settings = stored.settings;
  const list = $("#grant-list");
  const v = validateGrants(settings?.grants);
  list.textContent = "";
  if (!v.ok || v.grants.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No manual credit grants recorded. Add them in Settings to watch expiry here.";
    list.appendChild(li);
  } else {
    for (const g of v.grants) {
      const li = document.createElement("li");
      const state = grantStatus(g);
      const synced = new Date(g.retrievedAt).toISOString().slice(0, 10);
      const exp = typeof g.expiresAt === "number" ? `expires ${new Date(g.expiresAt).toISOString().slice(0, 10)}` : "no expiry stated";
      li.className = state;
      li.textContent = `${g.label}: ${g.amount} ${g.unit} (${exp}; synced ${synced}, manual)${GRANT_STATE_LABEL[state] ?? ""}`;
      list.appendChild(li);
    }
  }

  const enabled = settings?.twtCredits?.enabled === true;
  $("#live-credits").hidden = !enabled;
  if (!enabled) return false;
  const endpoint = normalizeCreditsEndpoint(settings.twtCredits?.endpoint);
  const cache = stored[CREDITS_CACHE_KEY];
  const current = endpoint && cache?.endpoint === endpoint ? cache : null;
  const statusEl = $("#credits-status");
  const liveList = $("#live-credit-list");
  liveList.textContent = "";
  statusEl.classList.remove("error");
  if (!endpoint) {
    statusEl.textContent = "TwT credit data unknown.";
    statusEl.classList.add("error");
    return true;
  }
  if (!current) {
    statusEl.textContent = "Not synced yet.";
    return true;
  }
  const credits = Array.isArray(current.credits) ? current.credits : [];
  const failed = !["ok", "empty"].includes(current.state);
  const stateText = {
    ok: `Last sync ${current.syncedAt}.`,
    empty: `Empty. Last sync ${current.syncedAt}.`,
    unauthorized: "TwT credits unauthorized.",
    unreachable: "TwT gateway unreachable.",
    unknown: "TwT credit data unknown.",
  }[current.state] || "TwT credit data unknown.";
  statusEl.textContent = stateText;
  statusEl.classList.toggle("error", failed);
  if (failed && current.retained && current.syncedAt) {
    statusEl.textContent += ` Last successful sync ${current.syncedAt}.`;
    if (credits.length) statusEl.textContent += " Values are stale.";
  }
  if (!credits.length && current.state === "empty") {
    const li = document.createElement("li");
    li.textContent = "No live credit grants.";
    liveList.appendChild(li);
  }
  for (const g of credits) {
    const li = document.createElement("li");
    const states = new Set([grantStatus(g, Date.now(), LIVE_CREDIT_MAX_AGE_MS)]);
    if (failed && current.retained) states.add("stale");
    const verified = new Date(g.retrievedAt).toISOString();
    const exp = typeof g.expiresAt === "number" ? `expires ${new Date(g.expiresAt).toISOString()}` : "no expiry stated";
    li.className = [...states].join(" ");
    li.textContent = `${g.label}: ${g.amount} ${g.unit} (source ${g.source || "unknown"}; ${exp}; verified ${verified})${[...states].map((state) => GRANT_STATE_LABEL[state] ?? "").join("")}`;
    liveList.appendChild(li);
  }
  return true;
}

async function syncCredits() {
  const button = $("#credits-sync");
  button.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: "ebt:sync-credits" });
  } catch {
    status("Could not sync TwT credits.", true);
  } finally {
    await renderGrants();
    button.disabled = false;
  }
}

$("#credits-sync").addEventListener("click", syncCredits);
render();
renderEmberLine();
void renderGrants().then((enabled) => { if (enabled) return syncCredits(); });
showFrameNote();
showNotice().then(autoRead);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.trackers) void render();
  if (area === "local" && (changes.settings || changes[CREDITS_CACHE_KEY])) void renderGrants();
});

async function refreshAll() {
  hideUndo();
  clearRefreshReport();
  const { trackers } = await chrome.runtime.sendMessage({ type: "ebt:list" });
  const tab = await activeTab();
  const openTabs = (await chrome.tabs.query({})).filter((x) => x.url && x.id !== undefined).map((x) => ({ id: x.id, url: x.url }));
  const { origins: granted = [] } = await chrome.permissions.getAll();
  const plan = planRefreshAll(trackers, tab?.url, openTabs, granted);
  status(`Refreshing ${plan.length} balance${plan.length === 1 ? "" : "s"}...`);
  const results = {};
  for (const p of plan) {
    if (p.action !== "read") continue;
    reading.add(p.id);
    const isActive = matchesTab(trackers.find(t => t.id === p.id), tab?.url);
    results[p.id] = (await chrome.runtime.sendMessage(isActive
      ? { type: "ebt:read-tracker", id: p.id, tabId: tab.id, auto: true }
      : { type: "ebt:refresh-tracker", id: p.id })) || { ok: false };
    reading.delete(p.id);
  }
  const outcomes = refreshOutcomes(plan, results);
  const report = $("#refresh-report");
  // Only what needs attention is listed; refreshed rows show their new value in the list below.
  // Visibility and counts derive from each outcome's status, never from rendered text.
  report.replaceChildren(...outcomes.map((o) => {
    if (o.ok) return null;
    const li = document.createElement("li"); li.textContent = formatRefreshOutcome(o);
    li.className = "error";
    const tracker = trackers.find(t => t.id === o.id);
    if (o.reason === "sign-in-required" || o.action === "open") {
      li.append(" ", openPageLink(tracker));
    }
    if (o.action === "switch") {
      const sw = document.createElement("button"); sw.className = "secondary"; sw.textContent = "Switch to tab";
      sw.addEventListener("click", async () => {
        const t = trackers.find((x) => x.id === o.id);
        const found = (await chrome.tabs.query({})).find((x) => matchesTab(t, x.url));
        if (found?.id) { await chrome.tabs.update(found.id, { active: true }); if (found.windowId !== undefined) await chrome.windows.update(found.windowId, { focused: true }).catch(() => {}); }
      });
      li.append(" ", sw);
    }
    if (o.action === "allow") {
      const al = document.createElement("button"); al.className = "secondary"; al.textContent = `Allow ${o.host}`;
      // chrome.permissions.request must run inside this click, one site per click.
      al.addEventListener("click", async () => {
        al.disabled = true;
        let ok = false;
        try { ok = await chrome.permissions.request({ origins: [o.origin] }); } catch { ok = false; }
        if (!ok) {
          li.textContent = `${o.label}: not refreshed (you did not allow ${o.host}).`;
          return;
        }
        const res = (await chrome.runtime.sendMessage({ type: "ebt:refresh-tracker", id: o.id })) || { ok: false };
        li.textContent = formatRefreshOutcome({ id: o.id, label: o.label, action: "read", ok: res.ok === true, reason: res.reason ?? null });
        if (res.reason === "sign-in-required") li.append(" ", openPageLink(tracker));
        li.className = res.ok ? "" : "error";
        await render();
      });
      li.append(" ", al);
    }
    return li;
  }).filter(Boolean));
  report.hidden = report.children.length === 0;
  const bad = outcomes.filter((o) => !o.ok).length;
  await render();
  status(bad ? "" : `Refreshed all ${outcomes.length}.`);
}

$("#refresh-all").addEventListener("click", async () => {
  const button = $("#refresh-all");
  button.disabled = true;
  try { await refreshAll(); }
  catch { status("Refresh failed. Try again or open the tracked page.", true); }
  finally { button.disabled = false; }
});
