// Pure orchestration for consent-gated, teach-once AI fallback.
import { deriveRegexWithEmber, findBalanceWithEmber } from "../ember/client.js";
import { extractWithPattern, validatePattern } from "./regexcheck.js";
import { parseBalance } from "./parse.js";
import { validateSelection } from "./selection.js";
import { boundApiBase } from "./api-destination.js";

// The validated selection is built once per operation from settings and
// threaded through the call, the pre-send gate and settlement. Anything
// invalid, stale or ineligible fails here, before any AI call.
function selectionFrom(settings) {
  const v = validateSelection(settings?.selection);
  return v.ok ? { ok: true, selection: v.selection } : { ok: false, reason: v.reason };
}

export async function learnPattern({ settings, selection, label, trainingText, call = deriveRegexWithEmber, preSend }) {
  if (!settings?.emberEnabled || !settings.apiKey) return { ok: false, reason: "ember-disabled" };
  const built = selection ? validateSelection(selection) : selectionFrom(settings);
  if (!built.ok) return { ok: false, reason: built.reason };
  const expected = parseBalance(trainingText);
  let ai;
  try {
    ai = await call({
      apiKey: settings.apiKey,
      credentialBase: settings.credentialBase,
      selection: built.selection,
      label,
      sampleText: trainingText,
      preSend,
    });
  } catch {
    // A throwing AI call reserved nothing (the reservation id never came
    // back), so there is nothing to settle: report the failure and let the
    // caller surface it without raw internals.
    return { ok: false, reason: "ember-call-failed" };
  }
  if (!ai.ok) return ai;
  const check = validatePattern(ai.pattern, trainingText, expected.ok ? expected.value : null);
  if (!check.accepted) return { ok: false, reason: `pattern-rejected-${check.reason}`, pattern: ai.pattern, trace: ai.trace };
  return { ok: true, pattern: check.pattern, trace: ai.trace };
}

export async function readWithFallback({ text, pageText, getPageText, pattern, settings, selection, label, lastUnit = null, call = findBalanceWithEmber, preSend }) {
  if (pattern) {
    const learned = extractWithPattern(text, pattern, { unit: lastUnit });
    if (learned.ok) return { ok: true, source: "pattern", parsed: learned };
  }
  const parsed = parseBalance(text);
  if (parsed.ok) return { ok: true, source: "dom", parsed };
  if (!settings?.emberEnabled || !settings.apiKey || !settings.allowPageText) {
    return { ok: false, reason: "unparseable" };
  }
  const built = selection ? validateSelection(selection) : selectionFrom(settings);
  if (!built.ok) return { ok: false, reason: built.reason };
  if (!boundApiBase(built.selection.apiBase, settings.credentialBase)) {
    return { ok: false, reason: "credential-destination-mismatch" };
  }
  const sample = typeof getPageText === "function" ? await getPageText() : pageText;
  let ai;
  try {
    ai = await call({ apiKey: settings.apiKey, credentialBase: settings.credentialBase, selection: built.selection, label, pageText: sample, preSend });
  } catch {
    return { ok: false, reason: "ember-call-failed" };
  }
  if (!ai.ok) return ai;
  const fallback = parseBalance(ai.text);
  return fallback.ok
    ? { ok: true, source: "ember", parsed: fallback, trace: ai.trace }
    : { ok: false, reason: "ai-unparseable", trace: ai.trace };
}
