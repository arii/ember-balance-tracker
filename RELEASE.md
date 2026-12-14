# Release checklist (owner: Ari)

Every release is a versioned staging directory built by `npm run package`,
never a hand copy. The `dist/` output is gitignored build output; the
versioned directory IS the release artifact.

## Before every release

- [ ] `npm ci`, `npm test`, `npx playwright install chromium`, `npm run e2e:mv3`, `npm run e2e` all green on the release commit.
- [ ] `npm audit --package-lock-only --audit-level=high` reports 0 vulnerabilities.
- [ ] Bump `manifest.json` version (rollback relies on old versioned dirs; packaging refuses to overwrite).
- [ ] `npm run package`, then the fresh-profile walkthrough below on the new `dist/` directory.
- [ ] Previous versioned `dist/` directory kept until the new one is confirmed in daily use (rollback = Load unpacked on the old directory).

## Fresh-profile walkthrough (synthetic data only)

1. New Chrome profile, Developer mode, Load unpacked on the release directory.
2. No-key onboarding: `npm run demo`, train on the mock billing page, read back, re-track on redesigned/ambiguous fixtures.
3. Denied access: revoke the demo tab, confirm "Sign in required" + Open page link; failures keep the last good reading.
4. Unknown/stale: confirm an unread tracker says "never read" and an aged one "Out of date".
5. Popup, Options, and the usage trace all open; no console errors on the release directory.

## Opt-in live smoke (NEVER in CI)

Only with your own key and a known cap, before making any live claim:

```bash
EMBER_TEST_KEY=... EMBER_TEST_MODEL=... EMBER_TEST_API_BASE=... \
  EMBER_TEST_PRICE_PROMPT_PER_1M=... EMBER_TEST_PRICE_COMPLETION_PER_1M=... \
  EMBER_TEST_CAP_USD=2 node scripts/live-meta-test.mjs
```

Rates must be the provider's real rates for the named model; the ledger at
`scripts/live-ledger.json` records what was actually billed. Demo and
checked-in tests use only synthetic data and the local mock.

## Open owner decisions

- [ ] **License**: no LICENSE file ships yet. Owner picks the license (recommendation: a permissive license for the extension code) before any distribution beyond unpacked developer installs.
- [ ] **Distribution**: Chrome Web Store listing vs. unpacked-only vs. private link. No store listing and no public demo exist; none until the license decision lands.
- [ ] No claims of Tokens-with-Taste or live provider support until a live smoke above verifies them; checked-in tests cover the mock path only.
