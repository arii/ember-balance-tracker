import { chromium } from "@playwright/test";
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const demoUrl = "http://127.0.0.1:8797/";
let serverProc = null;
let contexts = [];

function startServer() {
  return new Promise((resolve, reject) => {
    try {
      execSync(`curl -s -o /dev/null -w "%{http_code}" ${demoUrl}`);
      resolve(null); // already running
    } catch {
      serverProc = spawn("node", ["demo/serve.mjs"], { cwd: root, stdio: "ignore" });
      const timeout = setTimeout(() => reject(new Error("server timeout")), 10000);
      const check = () => {
        try {
          execSync(`curl -s -o /dev/null -w "%{http_code}" ${demoUrl}`);
          clearTimeout(timeout);
          resolve(serverProc);
        } catch {
          setTimeout(check, 200);
        }
      };
      check();
    }
  });
}

function copyExtension(modifyBackground = false) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ebt-ext-"));
  const filter = (src) => !src.includes("node_modules") && !src.includes(".git") && !src.includes("test");
  fs.cpSync(root, tmp, { recursive: true, filter });
  const manifestPath = path.join(tmp, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.host_permissions = ["<all_urls>"];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  if (modifyBackground) {
    const bgPath = path.join(tmp, "src/background.js");
    fs.writeFileSync(bgPath, `
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg.type === "ebt:arm-training") {
          (async () => {
            try {
              await chrome.scripting.executeScript({
                target: { tabId: msg.tabId, allFrames: true },
                files: ["src/content/content.js"]
              });
              await chrome.tabs.sendMessage(msg.tabId, { type: "ebt:start-training" });
            } catch (e) {
              // ignore errors
            }
            sendResponse({ ok: true, armed: true });
          })();
          return true; // keep channel open for async response
        }
        sendResponse({ ok: false, reason: "unknown-message" });
      });
    `);
  }
  return tmp;
}

async function launchBrowser(extPath) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const context = await chromium.launchPersistentContext("", {
      ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chromium" }),
      headless: process.env.EBT_HEADFUL ? false : true,
      // Playwright launches with --disable-extensions by default; the except
      // flag re-enables just this extension (same pattern as mv3-refresh.spec.js).
      args: [`--load-extension=${extPath}`, `--disable-extensions-except=${extPath}`, "--enable-unsafe-extension-debugging", "--no-sandbox"]
    });
    contexts.push(context);
    try {
      // First check existing service workers
      const existing = context.serviceWorkers().find(w => w.url().startsWith("chrome-extension://"));
      if (existing) {
        return { context, id: new URL(existing.url()).host };
      }
      // Wait for service worker with longer timeout
      const sw = await context.waitForEvent("serviceworker", { timeout: 20000 });
      if (sw.url().startsWith("chrome-extension://")) {
        return { context, id: new URL(sw.url()).host };
      }
      throw new Error("service worker is not the extension worker: " + sw.url());
    } catch (err) {
      lastError = err;
      await context.close().catch(() => {});
      // Remove from contexts array to avoid double-close
      contexts = contexts.filter(c => c !== context);
    }
  }
  throw lastError || new Error("Failed to launch extension service worker after 3 attempts");
}

async function getDemoTab(popupPage) {
  return await popupPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: "http://127.0.0.1:8797/*" });
    return tabs[0].id;
  });
}

async function runCaseA(context, id) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 900, height: 650 });
  await page.goto(demoUrl, { waitUntil: "load" });
  const pop = await context.newPage();
  await pop.goto(`chrome-extension://${id}/src/popup/popup.html`);
  await page.bringToFront();
  const tabId = await getDemoTab(pop);
  const arm = await pop.evaluate((tabId) => chrome.runtime.sendMessage({ type: "ebt:arm-training", tabId, label: "demo" }), tabId);
  if (!arm?.ok || !arm.armed) throw new Error("arm failed: " + JSON.stringify(arm));
  await new Promise(r => setTimeout(r, 800));
  await page.hover("#balance");
  await page.click("#balance");
  await new Promise(r => setTimeout(r, 1500));
  const list = await pop.evaluate(() => chrome.runtime.sendMessage({ type: "ebt:list" }));
  const tracker = list?.trackers?.find(t => t.label === "demo");
  if (!tracker || tracker.history[0]?.raw !== "$100.05") throw new Error("tracker missing or wrong raw");
  const ver = await pop.evaluate(() => chrome.runtime.sendMessage({ type: "ebt:version" }));
  if (!ver?.ok || typeof ver.build !== "string") throw new Error("version failed");
  console.log("PASS case A");
  await page.close();
  await pop.close();
}

async function runCaseB(context, id) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 900, height: 650 });
  await page.goto(demoUrl, { waitUntil: "load" });
  const pop = await context.newPage();
  await pop.goto(`chrome-extension://${id}/src/popup/popup.html`);
  await page.bringToFront();
  const tabId = await getDemoTab(pop);
  const ver = await pop.evaluate(() => chrome.runtime.sendMessage({ type: "ebt:version" }));
  if (ver?.ok || ver?.reason !== "unknown-message") throw new Error("version should fail");
  const arm = await pop.evaluate((tabId) => chrome.runtime.sendMessage({ type: "ebt:arm-training", tabId, label: "demo" }), tabId);
  if (!arm?.ok || !arm.armed) throw new Error("arm should succeed");
  await new Promise(r => setTimeout(r, 800));
  await page.hover("#balance");
  await page.click("#balance");
  await new Promise(r => setTimeout(r, 1500));
  // Poll for up to 4000ms for the toast text in documentElement.textContent
  const found = await new Promise((resolve) => {
    const start = Date.now();
    const check = async () => {
      const text = await page.evaluate(() => document.documentElement.textContent);
      if (text.includes("Ember is out of date")) {
        resolve(true);
      } else if (Date.now() - start >= 4000) {
        resolve(false);
      } else {
        setTimeout(check, 200);
      }
    };
    check();
  });
  if (!found) throw new Error("toast not found");
  const list = await pop.evaluate(() => chrome.runtime.sendMessage({ type: "ebt:list" }));
  if (!(list?.ok === false && list?.reason === "unknown-message")) throw new Error("expected unknown-message for list");
  console.log("PASS case B");
  await page.close();
  await pop.close();
}

async function main() {
  const timeout = setTimeout(() => { console.error("FAIL global timeout"); process.exit(1); }, 150000);
  try {
    await startServer();
    const extA = copyExtension(false);
    const { context: cA, id: idA } = await launchBrowser(extA);
    await runCaseA(cA, idA);
    await cA.close();
    const extB = copyExtension(true);
    const { context: cB, id: idB } = await launchBrowser(extB);
    await runCaseB(cB, idB);
    await cB.close();
    console.log("ALL PASS");
  } catch (e) {
    console.error("FAIL", e.message);
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    for (const c of contexts) await c.close().catch(() => {});
    if (serverProc) serverProc.kill();
  }
}

main();
