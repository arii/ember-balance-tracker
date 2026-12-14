// Single source for "looks like a balance" matching and unit comparison.
// Used by the background module scope and the web dashboard engine. The
// serialized readAtFunc injected into pages keeps its own inline copies
// (a function passed to scripting.executeScript cannot close over module
// scope); test/anchor.test.js locks those copies textually identical.
export const CANDIDATE_RE = /^(?:[\s$€£+-]*|[+-]?(?:USD\s+|R\$\s*))\d[\d.,]*\s*[a-z%]{0,12}(\s+[a-z]{1,12})?$/i;

export function normalizedBalanceUnit(unit) {
  return unit?.toLowerCase().replace(/^(credit|point|token|hr|hour|minute)s$/, "$1") || null;
}
