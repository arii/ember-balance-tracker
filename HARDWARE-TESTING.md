# Extension staging and release

This is a local, unpacked Chrome release candidate. It does not publish a store listing or public demo. Developer tooling and local demo instructions are in the [README](README.md).

## Package a clean revision

From a clean checkout at the candidate commit, with Git and unzip available:

```sh
test -z "$(git status --porcelain)" &&
revision="$(git rev-parse HEAD)" &&
archive="../ember-balance-tracker-$revision.zip" &&
git archive --format=zip --output="$archive" "$revision" manifest.json src NOTICE &&
unzip -l "$archive"
```

There is no compile step. Chrome needs `manifest.json` at the extracted root, with `src/` beside it. The archive includes the historical `NOTICE`; it excludes tests, demo files, dependencies, local settings and credentials. If the maintainer adds a project license, include it and any required notices in the reviewed package. Record the commit, manifest version and SHA-256 checksum (`sha256sum "$archive"` on Linux).

## Stage the archive before release

Extract that exact archive to a fresh directory. Start Chrome with a new profile, not a personal or existing extension profile. Load the extracted directory using the [quick start](README.md#chrome-extension-quick-start) and use only synthetic balances. Do not enter or import a key.

| Check | Expected result |
| --- | --- |
| Install and first open | The popup opens, has no trackers, and shows **Ember AI: off**. No site access was granted at install. |
| Track and refresh | On the mock billing page, train on **$100.05** and verify the popup records it. Change the fixture balance and refresh on its tab; confirm the new value. |
| Denied access and sign-in | On a synthetic HTTPS tracker, decline site access when prompted and confirm background refresh does not read it. With access granted, make the fixture require sign-in; confirm **Sign in required**, **Open page**, and the last good value retained. |
| Unknown or stale | A tracker without a successful read must not display a confirmed zero. Remove the trained number from the fixture and refresh; the last good value must be clearly marked out of date. |
| Re-track recovery | Move the balance on the fixture, open **More → Re-track**, and pick the new number. Refresh; the new reading must show on the same tracker with history retained. |

The existing real Chromium suites can use the extracted artifact via `EBT_EXTENSION_DIR` after the README's developer setup:

```sh
export EBT_EXTENSION_DIR="/absolute/path/to/extracted-extension"
npm run e2e:mv3
browser="$(node -p 'require("playwright").chromium.executablePath()')"
PUPPETEER_EXECUTABLE_PATH="$browser" npm run e2e
unset EBT_EXTENSION_DIR
```

The MV3 suite opens fresh profiles. Its HTTPS scenario copies the extracted files and grants only fixture hosts in the copy because headless Chromium cannot accept Chrome's native permission prompt. The suite checks that an unapproved origin is not read. The native **Allow** / denial dialog remains a manual release check in Chrome. Verify the separate web dashboard with synthetic data only; it is not part of the extension archive.

**Rollback:** keep the last verified archive and checksum alongside the candidate. If staging fails, stop distribution and load the last known-good extracted archive in a separate fresh profile. Recheck onboarding and refresh there. Do not uninstall over a user's existing profile to roll back: removal can delete extension-local tracker data. In-place storage migration and rollback on a used profile are not verified.

## Release checklist

- [ ] Release reviewer records commit, manifest version, archive checksum, Chrome version, and fresh-profile staging results. Retain the tested artifact and previous known-good artifact.
- [ ] Repository owner (Ariel Anders, `@arii`) confirms the project license and rights to distribute all bundled files. There is no project LICENSE in this checkout; `NOTICE` covers historical third-party material only.
- [ ] Repository owner chooses the distribution channel and names the publisher and support owner before distributing. No store or public demo publication is part of this issue.
- [ ] Release reviewer confirms the permission and privacy instructions match the manifest and app, and the GitHub Issues support path is usable.
- [ ] Publish no live-site, provider, or TwT compatibility claim without separately authorized evidence. If there is none, mark the result **not verified**.

## Opt-in live smoke (outside CI)

1. Get explicit authorization **from the account owner** for the site and profile, and for any data that could be sent to a provider. Start with AI off. Using the staged build, sign in on the approved site; train, refresh and re-track. If you test expiry or access denial, use a disposable profile and do not disrupt a working session.
2. For API smoke, get separately authorized credentials and spend approval. Verify the exact endpoint, model, token rates, maximum input budget, account eligibility and cap before making calls. Use the repository's `scripts/live-meta-test.mjs` on synthetic text only. Supply `EMBER_TEST_KEY` privately in the environment, with explicit `EMBER_TEST_CAP_USD`, `EMBER_TEST_MODEL`, `EMBER_TEST_API_BASE`, `EMBER_TEST_PRICE_PROMPT_PER_1M`, `EMBER_TEST_PRICE_COMPLETION_PER_1M`, `EMBER_TEST_MAX_INPUT_TOKENS`, `EMBER_TEST_FREE_AVAILABLE` and `EMBER_TEST_PAID_AVAILABLE`. Set both eligibility flags deliberately (`1` allowed, `0` not allowed). Run `node scripts/live-meta-test.mjs` once from the checkout with the persistent ledger intact; do not reset the ledger or retry by raising the cap. Skip if the key, limits, or rates cannot be verified.
3. The script requires an HTTPS endpoint and checks the real API client, not the Chrome Options experience. To claim the latter, separately approve a cap covering the extension calls too, set a hard cap in Options, and test with an authorized fixture and the matching endpoint/model. Keep full-page fallback off unless separately consented. Record pass/fail, build, browser, endpoint/model, capped and observed spend, and sanitized evidence. Use **Remove key and turn off AI** or discard the test profile when done; never publish account details, keys, page text, or a raw trace.
