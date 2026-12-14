import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

import { createStorageShim } from "../web/storage-shim.js";
import { mountDashboard } from "../web/dashboard.js";
import { readFromDocument } from "../web/engine.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const contentScriptSrc = fs.readFileSync(path.join(root, "src", "content", "content.js"), "utf8");
const selectorFileUrl = pathToFileURL(path.join(root, "src", "lib", "selector.js")).href;
const dashboardHtml = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
const seedTrackers = JSON.parse(fs.readFileSync(path.join(root, "web", "seed.json"), "utf8"));

function loadFixtureDom(fixturePath) {
  const filename = path.basename(fixturePath);
  const html = fs.readFileSync(path.join(root, "demo", filename), "utf8");
  return new JSDOM(html, {
    url: `http://127.0.0.1:8797/${filename}`,
    runScripts: "outside-only",
  });
}

function injectRealContentScript(fixtureDom) {
  const win = fixtureDom.window;
  if (win.__ebt) return win.__ebt;
  win.__ebtSelectorUrl = selectorFileUrl;
  const ctx = fixtureDom.getInternalVMContext();
  const script = new vm.Script(contentScriptSrc, {
    filename: "src/content/content.js",
    importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  });
  script.runInContext(ctx);
  assert.ok(win.__ebt, "real src/content/content.js must expose window.__ebt");
  return win.__ebt;
}

test("web dashboard smoke: seed, teach on ambiguous fixture, read back, refuse on redesigned fixture, export JSON", async () => {
  const dashDom = new JSDOM(dashboardHtml, {
    url: "http://127.0.0.1:8797/web/",
    runScripts: "outside-only",
  });
  const { document: dashDoc, window: dashWin } = dashDom.window;

  // Wire the dashboard's #fixture-frame to swap real JSDOM documents for demo fixtures.
  const iframeEl = dashDoc.getElementById("fixture-frame");
  const openDoms = [dashDom];
  let currentFixtureDom = loadFixtureDom("/index.html");
  openDoms.push(currentFixtureDom);
  Object.defineProperty(iframeEl, "contentDocument", {
    configurable: true,
    get: () => currentFixtureDom.window.document,
  });
  Object.defineProperty(iframeEl, "contentWindow", {
    configurable: true,
    get: () => currentFixtureDom.window,
  });
  const setFixture = (fixturePath) => {
    currentFixtureDom = loadFixtureDom(fixturePath);
    openDoms.push(currentFixtureDom);
  };

  try {
    const storage = createStorageShim({ storage: dashWin.localStorage });
    const app = await mountDashboard({
      doc: dashDoc,
      win: dashWin,
      storage,
      seedTrackers,
      origin: "http://127.0.0.1:8797",
      injectContentScript: async () => injectRealContentScript(currentFixtureDom),
    });

    // 1. Seeded trackers render from seed.json + localStorage.
    const initialRows = dashDoc.querySelectorAll("#tracker-list .tracker-row");
    assert.equal(initialRows.length, seedTrackers.length);
    assert.ok(dashDoc.body.textContent.includes("Acme available balance"));

    // 2. Load ambiguous fixture and teach via real src/content/content.js picker.
    setFixture("/ambiguous.html");
    dashDoc.getElementById("label").value = "Ambiguous balance";
    const teachPromise = app.startTeach();

    // Wait one microtask for the picker listeners to attach, then click #labeled-balance.
    await new Promise((r) => setTimeout(r, 10));
    const targetEl = currentFixtureDom.window.document.getElementById("labeled-balance");
    assert.ok(targetEl, "ambiguous fixture must contain #labeled-balance");
    targetEl.dispatchEvent(new currentFixtureDom.window.MouseEvent("click", { bubbles: true, cancelable: true }));

    const teachResult = await teachPromise;
    assert.equal(teachResult.ok, true);
    assert.equal(teachResult.tracker.label, "Ambiguous balance");
    assert.equal(teachResult.tracker.selector, "#labeled-balance");
    assert.equal(teachResult.tracker.anchor, "available balance:");
    assert.equal(teachResult.tracker.history.length, 1);
    assert.equal(teachResult.tracker.history[0].value, 100.05);
    assert.equal(teachResult.tracker.history[0].unit, "$");

    // 3. Read it back on the ambiguous fixture -> succeeds and ignores distractors.
    const readOk = await app.readNow(teachResult.tracker);
    assert.equal(readOk.ok, true);
    assert.equal(readOk.verified, true);
    assert.equal(readOk.reading.value, 100.05);
    assert.equal(readOk.reading.raw, "$100.05");
    assert.equal(readOk.tracker.history.length, 2);

    const okRow = dashDoc.querySelector(`[data-tracker-id="${teachResult.tracker.id}"]`);
    assert.ok(okRow.classList.contains("row-ok"));
    assert.equal(okRow.querySelector(".t-value").textContent, "$100.05");

    // 4. Switch to redesigned fixture -> Read now must refuse honestly and mark stale.
    setFixture("/redesigned.html");
    const readRefused = await app.readNow(readOk.tracker);
    assert.equal(readRefused.ok, false);
    assert.equal(readRefused.reason, "selector-not-found");

    const staleRow = dashDoc.querySelector(`[data-tracker-id="${teachResult.tracker.id}"]`);
    assert.ok(staleRow.classList.contains("row-stale"));
    assert.ok(staleRow.querySelector(".t-refusal").textContent.includes("could not find"));
    // Last good value is preserved as stale, not overwritten.
    assert.equal(staleRow.querySelector(".t-value").textContent, "$100.05");

    // 5. Export JSON includes the taught tracker, its history, and lastFailure.
    const exportedRaw = await app.exportJson();
    const exported = JSON.parse(exportedRaw);
    assert.equal(exported.version, 2);
    assert.ok(exported.exportedAt);
    assert.deepEqual(exported.grants, [], "fixture dashboard exports no user grants");
    const exportedTracker = exported.trackers.find((t) => t.id === teachResult.tracker.id);
    assert.ok(exportedTracker);
    assert.equal(exportedTracker.history.length, 2);
    assert.equal(exportedTracker.lastFailure.reason, "selector-not-found");
    assert.equal(dashDoc.getElementById("export-preview").textContent, exportedRaw);
  } finally {
    for (const d of openDoms) d.window.close();
  }
});

test("web engine refuses anchor-mismatch and anchor-ambiguous without guessing", () => {
  const mismatchDom = new JSDOM(`
    <main>
      <p>Pending charge: <strong id="labeled-balance">$7.50</strong></p>
    </main>
  `);
  const mismatch = readFromDocument(mismatchDom.window.document, {
    selector: "#labeled-balance",
    anchor: "available balance:",
    anchorUnit: "$",
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "anchor-mismatch");

  const ambiguousDom = new JSDOM(`
    <main>
      <p>Available balance: <strong>$24.00</strong></p>
      <p>Available balance: <strong id="labeled-balance">$100.05</strong></p>
    </main>
  `);
  const ambiguous = readFromDocument(ambiguousDom.window.document, {
    selector: "#labeled-balance",
    anchor: "available balance:",
    anchorUnit: "$",
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, "anchor-ambiguous");
});

test("web/ has no chrome.* references outside web/storage-shim.js", () => {
  const webDir = path.join(root, "web");
  const files = fs.readdirSync(webDir, { recursive: true });
  for (const rel of files) {
    const full = path.join(webDir, rel);
    if (fs.statSync(full).isDirectory()) continue;
    if (rel === "storage-shim.js") continue;
    const content = fs.readFileSync(full, "utf8");
    assert.equal(
      /\bchrome\./.test(content),
      false,
      `web/${rel} must not reference chrome.* directly`,
    );
  }
});
