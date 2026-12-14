import { summarizeTrace } from "../lib/trace.js";
import { validateSelection } from "../lib/selection.js";

const SETTINGS_KEY = "settings";
// Display-only default, matching background.js DEFAULT_MAX_SPEND_USD.
const DEFAULT_MAX_SPEND_USD = 2;

const validCap = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;

// Manual credit grants being edited. Saved with the rest of settings;
// each entry is validated by validateGrants on the read paths, so a bad
// draft here can never authorize spend - it only fails closed later.
let draftGrants = [];

function renderGrants() {
  const list = document.querySelector("#grant-list");
  list.textContent = "";
  if (draftGrants.length === 0) {
    const li = document.createElement("li");
    li.className = "note";
    li.textContent = "No grants recorded.";
    list.appendChild(li);
    return;
  }
  for (const [i, g] of draftGrants.entries()) {
    const li = document.createElement("li");
    const exp = typeof g.expiresAt === "number" ? `expires ${new Date(g.expiresAt).toISOString().slice(0, 10)}` : "no expiry stated";
    li.textContent = `${g.label}: ${g.amount} ${g.unit} (${exp}) `;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "secondary";
    rm.textContent = "Remove";
    rm.addEventListener("click", () => { draftGrants.splice(i, 1); renderGrants(); });
    li.appendChild(rm);
    list.appendChild(li);
  }
}

async function load() {
  const { settings } = await chrome.storage.local.get(SETTINGS_KEY);
  document.querySelector("#enabled").checked = !!settings?.emberEnabled;
  document.querySelector("#allowPageText").checked = !!settings?.allowPageText;
  document.querySelector("#model").value = settings?.selection?.model || "";
  document.querySelector("#apiBase").value = settings?.selection?.apiBase || "";
  document.querySelector("#apiKey").value = settings?.apiKey || "";
  const pricing = settings?.selection?.pricing || {};
  document.querySelector("#promptPer1m").value = Number.isFinite(pricing.promptPer1m) ? String(pricing.promptPer1m) : "";
  document.querySelector("#completionPer1m").value = Number.isFinite(pricing.completionPer1m) ? String(pricing.completionPer1m) : "";
  document.querySelector("#maxInputTokens").value = Number.isInteger(settings?.selection?.maxInputTokens) ? String(settings.selection.maxInputTokens) : "";
  document.querySelector("#freeAvailable").checked = settings?.selection?.eligibility?.freeAvailable === true;
  document.querySelector("#paidAvailable").checked = settings?.selection?.eligibility?.paidAvailable === true;
  const stamp = settings?.selection?.retrievedAt;
  const ageNote = document.querySelector("#selection-age");
  if (ageNote) {
    ageNote.textContent = typeof stamp === "number" && Number.isFinite(stamp)
      ? `Model facts attested ${new Date(stamp).toISOString()}; re-confirm after 7 days.`
      : "No model facts saved yet: AI fallback stays off until you attest them.";
  }
  // Never inject the default into the field: if a stored cap turned invalid
  // (corruption, old bug), showing 2 here would let an unrelated save WRITE 2
  // and silently raise what may have been a lower cap. Blank shows "unset or
  // untrustworthy"; the background guard fails closed on an untrustworthy cap.
  document.querySelector("#maxSpend").value = validCap(settings?.maxSpendUsd) ? String(settings.maxSpendUsd) : "";
  const capForDisplay = validCap(settings?.maxSpendUsd) ? settings.maxSpendUsd : DEFAULT_MAX_SPEND_USD;

  const { emberTrace } = await chrome.storage.local.get("emberTrace");
  const s = summarizeTrace(emberTrace || [], { includeReservations: false });
  const settled = s.calls
    ? `${s.calls} AI calls (${s.failedCalls} failed) · ${s.totalTokens} tokens · ${s.costUsd == null ? "cost unknown (usage missing)" : `≈ $${s.costUsd.toFixed(6)} of your $${capForDisplay} cap`}`
    : "No AI calls yet.";
  const pending = s.pendingReservations ? ` · ${s.pendingReservations} pending against the cap (not settled spend)` : "";
  document.querySelector("#trace-summary").textContent = settled + pending;
  draftGrants = Array.isArray(settings?.grants) ? settings.grants.map((g) => ({ ...g })) : [];
  renderGrants();
}

document.querySelector("#grant-add").addEventListener("click", () => {
  const label = document.querySelector("#grant-label").value.trim();
  const amountRaw = document.querySelector("#grant-amount").value.trim();
  const amount = Number(amountRaw);
  const unit = document.querySelector("#grant-unit").value.trim();
  const expiryRaw = document.querySelector("#grant-expiry").value;
  const expiryMs = expiryRaw ? Date.parse(`${expiryRaw}T00:00:00Z`) : NaN;
  if (!label || amountRaw === "" || !Number.isFinite(amount) || amount < 0 || !unit) return;
  draftGrants.push({
    id: `grant-${Date.now()}`,
    label,
    amount,
    unit,
    expiresAt: Number.isFinite(expiryMs) ? expiryMs : null,
    retrievedAt: Date.now(),
  });
  document.querySelector("#grant-label").value = "";
  document.querySelector("#grant-amount").value = "";
  document.querySelector("#grant-unit").value = "";
  document.querySelector("#grant-expiry").value = "";
  renderGrants();
});

document.querySelector("#save").addEventListener("click", async () => {
  const status = document.querySelector("#saved");
  const { settings: prior = {} } = await chrome.storage.local.get(SETTINGS_KEY);
  const rawCap = document.querySelector("#maxSpend").value.trim();
  const capNum = Number(rawCap);
  const capValid = rawCap !== "" && validCap(capNum);
  const numOrNull = (id) => {
    const raw = document.querySelector(id).value.trim();
    const n = Number(raw);
    return raw !== "" && Number.isFinite(n) ? n : null;
  };
  const maxInputRaw = document.querySelector("#maxInputTokens").value.trim();
  const maxInputNum = Number(maxInputRaw);
  const promptRate = numOrNull("#promptPer1m");
  const completionRate = numOrNull("#completionPer1m");
  const settings = {
    emberEnabled: document.querySelector("#enabled").checked,
    allowPageText: document.querySelector("#allowPageText").checked,
    apiKey: document.querySelector("#apiKey").value.trim(),
    grants: draftGrants.map((g) => ({ ...g })),
    selection: {
      model: document.querySelector("#model").value.trim(),
      apiBase: document.querySelector("#apiBase").value.trim(),
      pricing: {
        promptPer1m: promptRate,
        completionPer1m: completionRate,
        currency: "USD",
      },
      maxInputTokens: maxInputRaw !== "" && Number.isInteger(maxInputNum) ? maxInputNum : null,
      eligibility: {
        freeAvailable: document.querySelector("#freeAvailable").checked,
        paidAvailable: document.querySelector("#paidAvailable").checked,
      },
      retrievedAt: Date.now(),
    },
  };
  // Save-time binding check: the key is only ever sent to the attested base
  // URL, so refuse to store a selection that could not be sent. The loopback
  // exception exists for local test servers (see selection.js); anything
  // else must be https. Only runs when AI is enabled or any model field was
  // touched, so cap-only saves stay clean; prior valid settings are
  // preserved on refusal, like the cap.
  const aiTouched = settings.emberEnabled
    || settings.selection.model !== "" || settings.selection.apiBase !== ""
    || settings.selection.pricing.promptPer1m != null || settings.selection.pricing.completionPer1m != null
    || settings.selection.maxInputTokens != null;
  if (aiTouched) {
    const checked = validateSelection(settings.selection);
    if (!checked.ok) {
      if (prior.selection !== undefined) settings.selection = prior.selection;
      else delete settings.selection;
      status.textContent = `Model settings not saved: ${checked.reason}. Fix the model, URL, rates, or eligibility and save again.`;
      if (capValid) {
        settings.maxSpendUsd = capNum;
      } else if (prior.maxSpendUsd !== undefined) {
        settings.maxSpendUsd = prior.maxSpendUsd;
      }
      await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
      setTimeout(() => (status.textContent = ""), 4000);
      return;
    }
    settings.selection = checked.selection;
  } else if (prior.selection !== undefined) {
    settings.selection = prior.selection;
  } else {
    delete settings.selection;
  }
  if (capValid) {
    settings.maxSpendUsd = capNum;
    status.textContent = "Saved.";
  } else {
    // Reject the cap change, preserve the prior one: silently writing the
    // default could RAISE a cap the user had set lower. With no prior value,
    // the field stays unset and the guard's built-in default applies.
    if (prior.maxSpendUsd !== undefined) settings.maxSpendUsd = prior.maxSpendUsd;
    status.textContent = "Saved other settings; spend cap unchanged (enter a positive number to change it).";
  }
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  setTimeout(() => (status.textContent = ""), 4000);
});

document.querySelector("#export").addEventListener("click", async () => {
  const { emberTrace } = await chrome.storage.local.get("emberTrace");
  const blob = new Blob([JSON.stringify(emberTrace || [], null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "ember-usage-trace.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

load();
