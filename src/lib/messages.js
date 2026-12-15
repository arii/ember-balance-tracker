// AI fallback failures get actionable recovery text, never raw response
// bodies, headers, or reason codes: the trace keeps the codes for audit.
const AI_REASONS = new Set([
  "timeout", "network-error", "ember-call-failed", "http-401", "http-429",
  "http-500", "http-502", "http-503", "bad-response", "ai-unparseable",
  "model-empty", "model-empty-output-limit", "model-none", "budget-exceeded",
  "budget-cost-unknown", "budget-cap-invalid", "budget-denied",
  "budget-tier-bound-exceeded", "budget-request-invalid", "selection-invalid",
  "invalid-selection", "budget-gate-error", "derive-failed",
  "reservation-interrupted", "ember-disabled",
]);

const HTTP_REASON = /^http-\d+$/;

export function isAiFailureReason(reason) {
  return AI_REASONS.has(reason) || (typeof reason === "string" && HTTP_REASON.test(reason));
}

export function describeAiFailure(reason) {
  if (typeof reason === "string" && HTTP_REASON.test(reason) && !AI_REASONS.has(reason)) {
    return "Ember AI returned a provider error. Try again; the trace on the Options page has the detail.";
  }
  switch (reason) {
    case "timeout":
      return "Ember AI timed out. Nothing was charged beyond the reserved bound; try again.";
    case "network-error":
    case "ember-call-failed":
      return "Ember AI could not be reached. Check your connection and try again.";
    case "http-401":
    case "credential-destination-mismatch":
      return "Ember AI rejected the key. Check the key on the Options page.";
    case "http-429":
      return "Ember AI is rate-limited. Wait a minute and try again.";
    case "http-500":
    case "http-502":
    case "http-503":
      return "Ember AI had a provider error. Try again in a bit.";
    case "bad-response":
    case "ai-unparseable":
      return "Ember AI answered in a form Ember could not use. The deterministic read is unchanged; try again.";
    case "model-empty":
    case "model-empty-output-limit":
    case "model-none":
      return "Ember AI returned no usable answer. The saved value is unchanged; try again or retrain.";
    case "budget-exceeded":
      return "Ember AI is paused: the spend cap is reached. Raise the cap on the Options page to continue.";
    case "budget-cost-unknown":
      return "Ember AI is paused: a past call's cost is unknown, so the cap cannot be verified. Check the trace on the Options page.";
    case "budget-cap-invalid":
      return "Ember AI is paused: the spend cap is invalid. Set a positive cap on the Options page.";
    case "budget-denied":
    case "budget-tier-bound-exceeded":
    case "budget-request-invalid":
    case "selection-invalid":
    case "invalid-selection":
      return "Ember AI refused this call before sending. Check the selection on the Options page.";
    case "budget-gate-error":
    case "derive-failed":
      return "Ember AI hit an internal error before sending. The saved value is unchanged; try again.";
    case "reservation-interrupted":
      return "Ember AI was interrupted (the worker restarted mid-call). It was charged at its reserved bound; try again.";
    case "ember-disabled":
      return "Ember AI is off. Turn it on in Settings to let it help with this read.";
    default:
      return null;
  }
}

export function describeReadFailure(reason, label) {
  if (reason === "sign-in-required") return "Sign in required";
  if (reason === "permission-required") return "Site access is not approved. Use Refresh all to allow it.";
  if (reason === "page-load-failed") return "Could not load the tracked page.";
  if (reason === "origin-changed") return "This tab left the tracked site. Open the tracked page and try again.";
  if (isAiFailureReason(reason)) return describeAiFailure(reason);
  const displayLabel =
    typeof label === "string" && label.length > 0 ? label : "this balance";

  switch (reason) {
    case "anchor-ambiguous":
      return `The page now shows more than one "${displayLabel}" number, so Ember will not guess. Showing the last good value as stale. Open the right page and use Re-track to pick the correct number.`;
    case "anchor-mismatch":
      return `The "${displayLabel}" label is no longer next to the tracked number, so the layout changed. Showing the last good value as stale. Use Re-track to pick the number again.`;
    case "selector-not-found":
      return `Ember could not find the "${displayLabel}" number on this page. Refresh the page (sign in if asked), then read again.`;
    case "empty":
      return `The "${displayLabel}" number on this page is empty right now. Refresh the page and read again.`;
    case "stale-pick":
      return `The number you clicked changed before it was saved. Try picking it again.`;
    default:
      return `Could not read "${displayLabel}" (${reason || "unknown error"}).`;
  }
}
