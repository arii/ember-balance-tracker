# Ember Balance Tracker

A Chrome Manifest V3 extension that reads balances from pages you can already see. Teach it where a number appears, then check that balance from the popup. The core flow runs locally and needs no API key.

Built for the [Muse Ember Hackathon](https://cerebralvalley.ai/e/muse-ember-hackathon).

## Chrome extension quick start

1. Extract the reviewed extension archive (or use the repository checkout for development). In Chrome, open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**. Choose the folder containing `manifest.json`. There is no store install documented for this project.
2. Open a page showing your balance. Sign in on the site itself if needed. From Chrome's Extensions menu, open **Ember Balance Tracker**. Leave **Ember AI** off; no key is needed.
3. Enter a tracker name, click **Start training**, then click the visible balance on the page. Open the popup again to see the recorded value.
4. Opening the popup on the tracked tab reads it locally. Use the row's **Refresh** button to read it again. For eligible HTTPS trackers, **Refresh all** can offer **Allow <site>**; Chrome asks you to grant access. With approval, explicit refreshes and the ten-minute alarm can read the open tab or briefly open the tracked page in an inactive tab. Background reads never call the optional AI. Meta pages stay manual. Older trackers may need **Re-track** once before closed-tab refresh can work.
5. To show live TwT credit offers, run the gateway on loopback, then open **Settings → TwT credits**. Enable **Show live TwT credits in the popup**, verify the loopback credits URL, save, and allow the requested loopback access. The popup syncs when opened; **Sync TwT credits** retries manually. It shows each provider/source, native remaining amount, known expiry, verification time, and last sync. Empty, stale, unauthorized, unreachable, expired, and unknown data stay distinct. A failed refresh retains the last successful snapshot only with a stale label. Manual grants and trackers continue to work offline.

### If a balance is missing or out of date

- **Site access not granted:** use the extension on the open balance tab, or grant that individual site's access from **Refresh all** if you want background refresh. You can remove site access from the extension's details in Chrome.
- **Sign in required:** choose **Open page**, complete sign-in or CAPTCHA on the site, and refresh again. A new tab shares the browser session but not tab-scoped session storage; leave the signed-in tab open if the site needs it.
- **Unknown or out of date:** no reading is not zero. If a read fails, the last successful value stays marked out of date; a reading older than five minutes may also be marked out of date. If the page changed or the number is now ambiguous, open the original balance page and choose **More → Re-track** on that row, then click the number again. This keeps the existing tracker and history; **Start training** makes a separate tracker.
- **Balance in a cross-origin frame:** if the popup offers to open the frame as its own tab, do that and train there. Pages without readable balance text are not supported. **Set total** is manual; the extension does not infer a starting balance to calculate a percentage.
- **Extension updated but still running old code:** reload it on `chrome://extensions`, then reopen the popup on the balance tab.

### Permissions and privacy

Chrome permissions: `activeTab` grants temporary access when you click the toolbar action; `scripting` runs the picker and reader; `tabs` finds tracked pages and manages refresh tabs; `storage` saves tracker state locally; `alarms` schedules refresh. There are no host grants at install and no `cookies` permission. The manifest permits optional HTTPS access and optional HTTP access to `127.0.0.1` and `localhost`; the extension asks for an individual site when you choose **Allow <site>**, or for loopback access when you enable TwT credits. The browser uses its normal session on tracked sites; Ember does not read its cookies. TwT credit syncs omit credentials and cookies. Trackers save the page origin and path, not query strings or fragments.

Trackers, history, settings, and usage traces stay in local storage restricted to trusted extension contexts. Web pages and content scripts cannot read the stored API key. No key is bundled or synced.

With AI off, the extension sends no tracked page text to a model API. Opted-in training sends the tracker label and picked sample to derive a rule. Only if you separately allow last-resort page-text reads can a manual refresh send the label and up to 4,000 characters of visible page text. Do not enable it on pages containing data you cannot share. Local reads use the saved rule; the extension accepts a derived rule only if it reproduces the number you picked.

Verify your provider's exact HTTPS API base yourself before entering a key in Options. The extension binds the key to that base, including its port and path, and sends it in the authorization header only to the corresponding `/chat/completions` endpoint. It sends no browser cookies and does not follow redirects. Custom test endpoints require HTTPS in the extension and should use synthetic keys and data only. A legacy unbound key cannot send requests; re-enter it for the verified destination. To rotate a key, enter its replacement and save. Changing the destination requires a different key; **Remove key and turn off AI** clears the saved key and binding without deleting trackers. Revoke old keys at the provider when appropriate. Usage exports contain call metadata, not destination credentials or prompt text; review them before sharing. Synthetic checks do not establish live provider support.

For support, [open a GitHub issue](https://github.com/arii/ember-balance-tracker/issues/new) with the extension version, Chrome version, reproduction steps, and expected and actual behavior. Do not include keys, account data, private URLs, or unredacted traces.

## Local demo (synthetic data only)

With Node.js 24, run `npm run demo` from the checkout. Open [the mock billing page](http://127.0.0.1:8797/) if you want to try the extension's quick start without an account. Open [the web dashboard](http://127.0.0.1:8797/web/) to try **Teach from page**, click a balance in the embedded fixture, and read it again without installing the extension. Use only the bundled sample pages.

The dashboard runs against same-origin fixtures and uses browser-local demo storage, separate from the extension. It does not read signed-in tabs, test Chrome permissions or background refresh, or call a live provider. Live TwT credit snapshots are popup-only: they are not added to exports or consumed by this dashboard, so demo fixtures are never presented as live data. The fixture server is for local use, not public deployment.

## Developer checks

The extension has no compile step or runtime npm dependencies. To run the browser checks used in CI, use Node.js 24 and OpenSSL (for the synthetic HTTPS fixture). On Linux, install any missing Chromium system dependencies with Playwright's `--with-deps` option, as CI does.

```sh
PUPPETEER_SKIP_DOWNLOAD=1 npm ci
npm test
npm audit --package-lock-only --audit-level=high
npx playwright install chromium
npm run e2e:mv3
browser="$(node -p 'require("playwright").chromium.executablePath()')"
PUPPETEER_EXECUTABLE_PATH="$browser" npm run e2e
```

CI audits the full lockfile, including developer dependencies, and fails on newly reported high or critical advisories. Review advisory output when updating browser tooling; it does not by itself establish that the unpacked extension is affected.

The extension and demo checks do not establish live-site or provider compatibility. See the [staging and release checklist](HARDWARE-TESTING.md) for packaging, fresh-profile verification, rollback, and separately authorized live smoke. The historical third-party notice in [NOTICE](NOTICE) is not a project license.
