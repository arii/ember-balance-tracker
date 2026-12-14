# Ember Balance Tracker

A Chrome MV3 extension that shows your credit balances in one popup. Click a number once on a page you are signed in to, and from then on opening the popup on that page re-reads it locally, free and instant.

**How Muse Ember is used:** one model call per site, at training time, to write a deterministic extraction pattern for that site's balance text. The pattern is accepted only if it reproduces the exact number you clicked. After that, every read is local: no model call, no cost. The model is optional and off by default; without it, the extension still re-reads the spot you clicked using a built-in number parser.

It works on pages whose balance is readable text in the page you click on. It does not work everywhere: balances inside cross-origin frames (for example Muse's billing page) need that frame opened as its own tab first.

Built for the [Muse Ember Hackathon](https://cerebralvalley.ai/e/muse-ember-hackathon) (Nov 23 - Dec 2, 2026).

## Quick start (users)

1. `chrome://extensions` > Developer mode > **Load unpacked** > this folder (or a [release package](RELEASE.md)).
2. Open a page where you're already signed in. No separate login, no cookies touched — the extension just reads the visible page in your current tab.
3. Click the extension icon, enter a label ("Runware credits"), click **Start training**, then click the number on the page.
4. Later, open the popup on that tab (it reads automatically, locally) or click **Refresh**. **Refresh all** can ask Chrome for read access to an individual HTTPS site when you click **Allow <site>**. Once approved, Refresh and the ten-minute alarm can read the site's open tab, or briefly open the tracked page in an inactive tab and wait for its balance to render.

To try it with no accounts at all: run `npm run demo` and train on the mock billing page at `http://127.0.0.1:8797/` — every number there is synthetic.

## If a read fails

Background refresh uses Chrome's normal navigation, so the provider can use its own cookies and origin-local storage without Ember accessing them. Tab-scoped session storage is not shared with a new tab; if the provider requires it, sign in again or leave the authenticated tab open. Ember saves only the page origin and path, not query strings or fragments.

A tracker saves the number's visible label as an anchor. On every read the extension re-finds that label; if the page layout changes and the number moves, it either heals to the right number (label found once) or refuses and shows the last value marked "Out of date: needs attention" (label missing or more than one match). It never silently shows a different number.

- A sign-in or CAPTCHA page shows **Sign in required** and an **Open page** link; failures keep the last good reading. Meta pages stay manual.
- A reading older than 5 minutes is labelled "may be out of date". After a failed read the row says "Out of date: last good read X ago."
- When you switch to or load a tab whose tracked balance is due, the toolbar icon shows a "↻" badge and a tooltip; Chrome gives the extension no page access until you click the icon, so the badge only prompts: nothing is read in the background and there is no timer.
- To enable closed-tab refresh for an older tracker, use **Re-track** on the balance page once. Trackers created before anchors keep their history but show "unverified"; re-tracking keeps the tracker id, label and history, installs the anchor, and is rejected if the page origin differs. "Start training" still creates a separate new tracker; nothing is merged by label.

## Web dashboard and demo limits

The `web/` dashboard reuses the extension's reading modules against same-origin pages you serve it; it cannot reach arbitrary signed-in tabs — only a page you open hands it a document. The `demo/` mock billing page and `test/fixtures/` pages are synthetic (no real accounts or sites) and exercise parsing only through the checked-in tests. Anything touching a real account or a live API is an opt-in manual step, never CI — see [RELEASE.md](RELEASE.md).

## The Muse Ember role (hybrid by design)

Deterministic first, AI once:

- During training, the extension can ask **Muse Ember** (Meta Model API) for a
  **deterministic extraction regex** for that site's balance text. The pattern is
  treated as data, compiled safely, and **accepted only if it reproduces the exact
  value you just clicked**. One AI call per site, at a fraction of a cent.
- Every later read uses the saved selector + regex. No AI call, no cost, instant.
- If the element still exists but deterministic parsing fails, a separately
  consented Ember call can read visible page text. A missing selector asks you to
  refresh/re-teach instead.

The AI fallback is **off by default**. Enable it in Options with your own Meta Model
API key. Every call is recorded with token usage and estimated cost in a local
**usage trace** (Options > Export trace JSON) - the hackathon's proof-of-usage artifact.

## What is verified and what is not

Unit tests pass (`npm test`). Real-Chromium smoke and the MV3 refresh suite pass in CI (`npm run e2e`, `npm run e2e:mv3`) on a replica of a billing page (swapped tiles heal, an inserted second Balance card is refused as stale). NOT verified: live Muse Ember calls from this repo's checked-in tests (they run against a local mock, demo/mock-meta.mjs; live calls were reported in development test reports on 2026-11-24 and 2026-11-26, but their exported usage trace is not checked in and has not been re-verified, so they are not reproducible from this repo); live provider sites (the cloud browser cannot load the extension), so a real Chrome session is the live check; two numbers with the same label cause a refusal by design.

## Muse and other cross-origin frames

Muse shows its credits inside an embedded billing frame on another origin, which the extension cannot read from the parent page without host access. The popup detects this and offers to open the frame's address as its own tab, where you track the balance as usual. The page shows a "Free credits in use" amount, not a total, so **% left** needs you to enter the starting amount (**Set total**); the extension never derives a total from the displayed balance. **Show amount** switches back to the raw value. Verified in real Chrome on a replica built from the captured page; the final click on the live signed-in site is a manual check (see HARDWARE-TESTING.md).

## For reviewers and judges

- No key is bundled, and nothing needs one to try the core flow. Load the unpacked folder, run `npm run demo`, and train on the mock billing page: the learned read is local and makes no model call.
- The Ember fallback is off by default and needs your own Meta Model API key in Options. Without a key you can read the code and the mock-API tests but cannot reproduce a live Ember call from this repo.
- The checked-in tests use a mock, not live Ember. Live calls were reported in development test reports (see above); no exported usage trace or Meta usage screenshot is included in this repo.

## Permissions and privacy

- Permissions: `activeTab`, `storage`, `scripting`, `tabs`, `alarms`. No host permissions are granted at install and no `cookies`. The manifest lists optional https access, which Ember can only ask for one site at a time when you click **Allow <site>** in Refresh all; Chrome shows its own prompt, and you can remove a site in chrome://extensions. Meta pages are never asked. `tabs` is used to find your dashboards' already-open tabs; `alarms` fires the ten-minute background refresh. Without an Allow, page content is only read after your click via `activeTab`.
- Nothing leaves the browser unless you enable the Ember fallback, and then only the
  page's visible text (capped at 4,000 chars) is sent to Meta's API. Never cookies,
  never credentials.
- All trackers, history, settings and the usage trace live in `chrome.storage.local`.
- Bound destination: the API key is only ever sent to the saved model URL. Options refuses to save a selection that is unreachable, undecodable, or ineligible, and keeps the last good one; page-content scripts cannot read stored data at all.

## Support

File issues at [arii/ember-balance-tracker](https://github.com/arii/ember-balance-tracker/issues) — one defect per issue, with the page shape (redacted), expected vs. actual text, and the exported usage trace when the AI fallback is involved. No account access is ever needed or asked for.

## Development

Zero-dependency vanilla MV3 - no build step; judges read the source as-is. Same commands CI runs:

```bash
npm ci
npm test        # unit tests: parsing, selectors, regex safety, consent, mock API, trace math, multi-frame reads, fixture-driven extraction, anchor verification, stale handling, Re-track
npm audit --package-lock-only --audit-level=high   # fail on new high-severity advisories
npx playwright install chromium
npm run e2e:mv3 # real MV3 refresh in Chromium (requires OpenSSL for the local HTTPS fixture)
npm run e2e     # real Chromium: loads the unpacked extension, runs the train/read flow
npm run demo    # serves demo/index.html (mock billing page) on :8797
npm run package # clean versioned release directory under dist/ (see RELEASE.md)
```

### Test fixtures

`test/fixtures/adaption-balance-pages.json` holds 98 synthetic billing and usage page texts,
generated with Adaption for evaluation. They are fictional (no real accounts or sites), each with
the expected balance, unit and label. `test/adaption-fixtures.test.js` runs them through
`parseBalance`, `extractWithPattern` and `validatePattern`. They test the text parsing and regex
layers only. They do not exercise the browser DOM, selector learning, or a live Ember call.

Historical third-party guidance was removed from the source tree; its license notice is retained in `NOTICE`.

See [HARDWARE-TESTING.md](HARDWARE-TESTING.md) for local setup and the remaining real-API checks, and [RELEASE.md](RELEASE.md) for packaging, the release checklist, and the open license/distribution decisions.
