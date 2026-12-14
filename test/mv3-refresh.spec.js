import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test } from "@playwright/test";

const root = fileURLToPath(new URL("../", import.meta.url));
const extensionDir = resolve(process.env.EBT_EXTENSION_DIR || root);
const alarmName = "ebt-background-refresh";

test("real MV3 popup separates expired and exhausted credits from uncertain readings", async () => {
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    args: ["--load-extension=" + extensionDir, "--disable-extensions-except=" + extensionDir],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const popup = await context.newPage();
    await popup.clock.setFixedTime(new Date("2026-01-12T23:59:59.999Z"));
    await popup.goto(new URL("/src/popup/popup.html", worker.url()).href);
    await expect(popup.locator("#ember-line")).toContainText("Ember AI: off");
    await expect(popup.locator("#tracker-list > li")).toHaveCount(0);
    await worker.evaluate(async () => {
      const tracker = (label, value, extra = {}) => ({
        id: label, label, pageUrl: "https://example.test/", capabilities: ["images"],
        history: [{ value, unit: "credits", ts: "2026-01-12T12:00:00Z" }], ...extra,
      });
      await chrome.storage.local.set({ trackers: [
        tracker("UTC cutoff", 8, { expires: "2026-01-12" }),
        tracker("Fresh zero", 0),
        tracker("Stale zero", 0, { lastFailure: { ts: "2026-01-12T13:00:00Z" } }),
        tracker("Unread", 0, { history: [] }),
        tracker("Positive", 5),
      ] });
    });
    await popup.getByRole("textbox", { name: "Task tag" }).fill("images");
    const lookup = popup.getByRole("button", { name: "Which tools?" });
    const results = popup.locator("#fit-out > li");
    await lookup.click();
    await expect(results).toHaveText([
      "UTC cutoff: 8 creditsexpires 2026-01-12 (1 day)",
      "Positive: 5 creditsno expiry set",
      "Stale zero: 0 creditsno expiry set · last read failed",
      "Fresh zero: not consideredbalance exhausted",
      "Unread: not considerednever read",
    ]);
    for (const time of ["2026-01-13T00:00:00.000Z", "2026-01-13T12:00:00.000Z"]) {
      await popup.clock.setFixedTime(new Date(time));
      await lookup.click();
      await expect(results.filter({ hasText: "UTC cutoff" })).toHaveText("UTC cutoff: not consideredexpired 2026-01-12");
    }
  } finally {
    await context.close();
  }
});

test("real MV3 refresh uses the browser session, reports failures, and closes its tab", async () => {
  test.setTimeout(60_000);
  const artifacts = join(root, "test", "artifacts");
  await mkdir(artifacts, { recursive: true });
  const dir = await mkdtemp(join(artifacts, "refresh-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
    "-keyout", keyPath, "-out", certPath, "-days", "1"], { stdio: "ignore" });
  let balance = 50;
  let renderBalance = true;
  let redesigned = false;
  let showFrames = false;
  let showMixedBalance = false;
  let showSelectedBalance = true;
  let requestCount = 0;
  let unauthorizedRequests = 0;
  let rejectedCalls = 0;
  const server = createServer({ key: await readFile(keyPath), cert: await readFile(certPath) }, (req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/chat/completions" && req.method === "POST") {
      rejectedCalls++;
      res.writeHead(401).end();
    } else if (req.url === "/paid") {
      res.end('<strong id="credits">Balance unavailable</strong>');
    } else if (req.url === "/frame-parent") {
      res.end(`<iframe src="https://sub.localhost:${server.address().port}/frame"></iframe>`);
    } else if (req.url === "/start") {
      res.setHeader("set-cookie", "fixture=authorized; Path=/; Secure; HttpOnly; SameSite=Lax");
      res.end('<script>localStorage.setItem("ready", "yes")</script>');
    } else if (req.url === "/billing" || req.url === "/other-balance") {
      if (req.headers.host.startsWith("127.0.0.1")) unauthorizedRequests++;
      requestCount++;
      if (req.headers.cookie !== "fixture=authorized") {
        res.writeHead(302, { location: "/login" }).end();
        return;
      }
      const amount = req.url === "/other-balance" ? 90 : balance;
      res.end('<h1>Credit dashboard</h1><p>Credits left</p><script>' +
        'if (localStorage.getItem("ready") === "yes") setTimeout(() => {' +
        (renderBalance ? 'document.body.insertAdjacentHTML("beforeend", ' +
          JSON.stringify(showMixedBalance
            ? (showSelectedBalance ? '<strong id="credits">USD ' + amount + '</strong>' : '') + '<strong id="included">1,200 credits</strong>'
            : '<strong id="credits">$' + amount + (redesigned ? ' remaining (previously 50)' : '') + '</strong>') + ');' : '') +
        '}, 350);</script>' +
        (showFrames && req.url === "/billing" ? '<iframe src="/other-balance"></iframe>' : ''));
    } else if (req.url === "/login") {
      res.end('<h1>Sign in</h1><form><input type="password" aria-label="Password"></form><strong id="credits">$999</strong>');
    } else {
      res.end("<title>Fixture</title>");
    }
  });

  let context;
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, resolve);
    });
    const port = server.address().port;
    const origin = "https://localhost:" + port;
    const unapproved = "https://127.0.0.1:" + port;
    const unpacked = join(dir, "extension");
    await cp(join(extensionDir, "src"), join(unpacked, "src"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(extensionDir, "manifest.json"), "utf8"));
    expect(manifest.host_permissions).toEqual([]);
    // Headless Chromium cannot accept the browser's native confirmation dialog.
    // Give the fixture origin a real browser host grant; no extension API is replaced.
    manifest.host_permissions = [origin + "/*", "https://localhost/*"];
    await writeFile(join(unpacked, "manifest.json"), JSON.stringify(manifest));
    context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      ignoreHTTPSErrors: true,
      args: ["--ignore-certificate-errors", "--load-extension=" + unpacked, "--disable-extensions-except=" + unpacked],
    });
    const errors = [];
    context.on("weberror", event => errors.push(event.error().message));
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const popup = await context.newPage();
    await popup.goto(new URL("/src/popup/popup.html", worker.url()).href);
    await expect(popup).toHaveTitle("Ember Balance Tracker");
    const provider = await context.newPage();
    await provider.goto(origin + "/start");
    await provider.goto(origin + "/billing");
    await expect(provider.locator("#credits")).toHaveText("$50");
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url?.endsWith("/billing")).id);
    const message = data => popup.evaluate(msg => chrome.runtime.sendMessage(msg), data);
    const trackers = async () => (await message({ type: "ebt:list" })).trackers;
    expect(await message({ type: "ebt:arm-training", tabId, label: "Fixture credits" })).toMatchObject({ ok: true });
    await provider.locator("#credits").click();
    await expect.poll(async () => (await trackers())[0]?.history[0]?.value).toBe(50);
    const [trained] = await trackers();
    expect(trained.pageUrl).toBe(origin + "/billing");
    expect(await message({ type: "ebt:set-display", id: trained.id, display: "percent", total: 100 })).toMatchObject({ ok: true });
    await provider.close();
    await expect(popup.locator(".t-value")).toHaveText("50% left");
    const openTabs = () => worker.evaluate(async () => (await chrome.tabs.query({})).map(t => t.url));
    const baselineTabs = await openTabs();

    balance = 42;
    await popup.locator("#refresh-all").click();
    await expect(popup.locator(".t-value")).toHaveText("42% left");
    await expect(popup.locator(".t-meta")).toContainText("background read of the tracked page");
    await expect(popup.locator("#status")).toHaveText("Refreshed all 1.");
    const good = (await trackers())[0].history.at(-1);
    expect(good.value).toBe(42);
    expect(Date.parse(good.ts)).toBeGreaterThan(Date.parse(trained.history[0].ts));
    expect(await openTabs()).toEqual(baselineTabs);

    const denied = await message({ type: "ebt:add-tracker", label: "Not approved", selector: "#credits", url: unapproved + "/billing" });
    expect(await message({ type: "ebt:refresh-tracker", id: denied.tracker.id })).toMatchObject({ ok: false, reason: "permission-required" });
    expect(unauthorizedRequests).toBe(0);
    await message({ type: "ebt:delete-tracker", id: denied.tracker.id });

    const otherPort = "https://localhost:" + (port === 8443 ? 9443 : 8443);
    const coveredButNotApproved = await message({ type: "ebt:add-tracker", label: "Other port", selector: "#credits", url: otherPort + "/billing" });
    expect(await message({ type: "ebt:refresh-tracker", id: coveredButNotApproved.tracker.id })).toMatchObject({ ok: false, reason: "permission-required" });
    await message({ type: "ebt:delete-tracker", id: coveredButNotApproved.tracker.id });

    await expect.poll(() => worker.evaluate(name => chrome.alarms.get(name), alarmName)).toMatchObject({ name: alarmName, periodInMinutes: 10 });
    const beforeTick = requestCount;
    balance = 35;
    await worker.evaluate(name => chrome.alarms.create(name, { when: Date.now() + 100 }), alarmName);
    await expect(popup.locator(".t-value")).toHaveText("35% left", { timeout: 10_000 });
    expect(requestCount).toBeGreaterThan(beforeTick);
    await expect.poll(openTabs).toEqual(baselineTabs);
    const lastGood = (await trackers())[0].history;

    await context.clearCookies();
    await popup.locator("#refresh-all").click();
    await expect(popup.locator("#refresh-report")).toContainText("Sign in required");
    await expect(popup.locator(".t-meta").getByRole("link", { name: "Open page" })).toHaveAttribute("href", origin + "/billing");
    expect((await trackers())[0].history).toEqual(lastGood);
    expect(await openTabs()).toEqual(baselineTabs);

    const signIn = await context.newPage();
    await signIn.goto(origin + "/start");
    await signIn.close();
    renderBalance = false;
    await popup.locator("#refresh-all").click();
    await expect(popup.locator("#refresh-report")).toContainText("number not found", { timeout: 12_000 });
    await expect(popup.locator(".t-meta")).toContainText("Out of date");
    expect((await trackers())[0].history).toEqual(lastGood);
    expect((await trackers())[0].lastFailure.reason).toBe("selector-not-found");
    expect(await openTabs()).toEqual(baselineTabs);

    await worker.evaluate(async () => {
      const { trackers } = await chrome.storage.local.get("trackers");
      trackers[0].pattern = "(50)";
      trackers[0].emberStatus = { ok: true, reason: null };
      await chrome.storage.local.set({ trackers });
    });
    redesigned = true;
    renderBalance = true;
    balance = 30;
    const newProvider = await context.newPage();
    await newProvider.goto(origin + "/billing");
    const newTabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url?.endsWith("/billing")).id);
    expect(await message({ type: "ebt:arm-training", tabId: newTabId, label: trained.label, trackerId: trained.id })).toMatchObject({ ok: true });
    await newProvider.locator("#credits").click();
    await expect.poll(async () => (await trackers())[0].history.at(-1)?.value).toBe(30);
    await newProvider.close();
    await popup.locator("#refresh-all").click();
    await expect(popup.locator(".t-value")).toHaveText("30% left");
    await expect.poll(async () => (await trackers())[0].history.at(-1)?.source).toBe("dom");
    const [retrained] = await trackers();
    expect(retrained.history.at(-1)).toMatchObject({ value: 30, source: "dom" });
    expect(retrained.pattern).toBeFalsy();
    expect(retrained.emberStatus).toBeFalsy();

    redesigned = false;
    showFrames = true;
    balance = 70;
    const framedProvider = await context.newPage();
    await framedProvider.goto(origin + "/billing");
    await expect(framedProvider.locator("#credits")).toHaveText("$70");
    await expect(framedProvider.frameLocator("iframe").locator("#credits")).toHaveText("$90");
    await popup.locator("#refresh-all").click();
    await expect(popup.locator("#refresh-report")).toContainText("more than one matching number");
    await expect(popup.locator(".t-value")).toHaveText("30% left");
    expect((await trackers())[0].history).toEqual(retrained.history);
    expect((await trackers())[0].lastFailure.reason).toBe("anchor-ambiguous");
    await framedProvider.close();

    showFrames = false;
    showMixedBalance = true;
    balance = 44.99;
    const mixedProvider = await context.newPage();
    await mixedProvider.goto(origin + "/billing");
    const mixedTabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url?.endsWith("/billing")).id);
    expect(await message({ type: "ebt:arm-training", tabId: mixedTabId, label: trained.label, trackerId: trained.id })).toMatchObject({ ok: true });
    await mixedProvider.locator("#credits").click();
    await expect.poll(async () => (await trackers())[0].history.at(-1)?.value).toBe(44.99);
    await mixedProvider.close();

    balance = 41.25;
    await popup.locator("#refresh-all").click();
    await expect.poll(async () => (await trackers())[0].history.at(-1)?.value).toBe(41.25);
    expect((await trackers())[0].history.at(-1)).toMatchObject({ value: 41.25, source: "dom" });
    expect(await openTabs()).toEqual(baselineTabs);
    await popup.screenshot({ path: join(root, "test", "artifacts", "mv3-mixed-balance.png") });
    const mixedHistory = (await trackers())[0].history;
    showSelectedBalance = false;
    await popup.locator("#refresh-all").click();
    await expect.poll(async () => (await trackers())[0].lastFailure?.reason, { timeout: 12_000 }).toBe("anchor-mismatch");
    expect((await trackers())[0].history).toEqual(mixedHistory);
    await expect.poll(openTabs).toEqual(baselineTabs);
    expect(errors).toEqual([]);

    const paidPage = await context.newPage();
    await paidPage.goto(origin + "/paid");
    const paidTabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url?.endsWith("/paid")).id);
    const paid = await message({ type: "ebt:add-tracker", label: "Paid fallback fixture", selector: "#credits", url: paidPage.url() });
    await worker.evaluate(apiBase => chrome.storage.local.set({
      settings: {
        apiKey: "fixture-rejected", emberEnabled: true, allowPageText: true,
        selection: {
          model: "test-model-a", apiBase,
          pricing: { promptPer1m: 0.4, completionPer1m: 2.0, currency: "USD" },
          maxInputTokens: 500_000,
          eligibility: { freeAvailable: false, paidAvailable: true },
          retrievedAt: Date.now(),
        },
      },
    }), origin);
    const results = [];
    for (let i = 0; i < 8; i++) {
      results.push((await message({ type: "ebt:read-tracker", id: paid.tracker.id, tabId: paidTabId })).reason);
    }
    expect(results).toEqual(Array(8).fill("http-401"));
    expect(rejectedCalls).toBe(8);
    const options = await context.newPage();
    await options.goto(new URL("/src/options/options.html", worker.url()).href);
    await expect(options.locator("#trace-summary")).toHaveText("8 AI calls (8 failed) · 0 tokens · ≈ $0.000000 of your $2 cap");
    await options.screenshot({ path: join(artifacts, "mv3-budget-401.png") });

    const parent = await context.newPage();
    await parent.goto(origin + "/frame-parent");
    const newPopupPromise = context.waitForEvent("page");
    await worker.evaluate(url => chrome.tabs.create({ url, active: false }), popup.url());
    const framePopup = await newPopupPromise;
    await expect(framePopup.getByRole("button", { name: "Open sub.localhost" })).toBeVisible();
    const newTab = context.waitForEvent("page", { timeout: 5_000 });
    await framePopup.getByRole("button", { name: "Open sub.localhost" }).click();
    await expect(await newTab).toHaveURL(`https://sub.localhost:${port}/frame`);
    expect(parent.url()).toBe(origin + "/frame-parent");

    const lookalike = await context.newPage();
    await lookalike.goto(`https://localhost.localhost:${port}/paid`);
    await worker.evaluate(async () => {
      const { trackers } = await chrome.storage.local.get("trackers");
      await chrome.storage.local.set({
        trackers: [...trackers, { id: "exact-origin", label: "Exact origin fixture", urlPattern: "https://localhost", selector: "#credits", history: [] }],
      });
    });
    const lookalikePopupPromise = context.waitForEvent("page");
    await worker.evaluate(url => chrome.tabs.create({ url, active: false }), popup.url());
    const lookalikePopup = await lookalikePopupPromise;
    const exactRow = lookalikePopup.locator("#tracker-list > li").filter({ hasText: "Exact origin fixture" });
    await expect(exactRow.getByRole("button", { name: "Go to tab" })).toBeVisible();
    await exactRow.locator(".more summary").click();
    await exactRow.getByRole("button", { name: "Re-track" }).click({ timeout: 5_000 });
    await expect(lookalikePopup.locator("#status")).toContainText("Open https://localhost first");
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
