// Origin guard, integration-style: drives the real background message listener with
// a stubbed chrome, so matchesTab and the pre-read origin re-check are both exercised
// end to end (no copy of the logic lives in the test).
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

let listener;
let tabUrl;
let store;
let scriptCalls;

globalThis.chrome = {
  runtime: { onMessage: { addListener(fn) { listener = fn; } } },
  storage: {
    local: {
      async get(key) { return { [key]: store[key] }; },
      async set(obj) { Object.assign(store, obj); },
    },
  },
  tabs: {
    async get() { return { id: 7, url: tabUrl }; },
  },
  scripting: {
    async executeScript({ func }) {
      scriptCalls.push(func?.name);
      return [{ frameId: 0, result: { ok: false, reason: "selector-not-found" } }];
    },
  },
};

before(async () => {
  await import("../src/background.js");
});

beforeEach(() => {
  store = { trackers: [{ id: "t1", label: "Balance", urlPattern: "https://ex.co", selector: "#bal", anchor: null, history: [] }] };
  scriptCalls = [];
  tabUrl = "https://ex.co/account";
});

const readOn = (url) => {
  tabUrl = url;
  return new Promise((resolve) => listener({ type: "ebt:read-tracker", id: "t1", tabId: 7 }, {}, resolve));
};
const tracker = () => store.trackers[0];

test("exact origin passes the guard and the page is read", async () => {
  const r = await readOn("https://ex.co/account/billing?x=1");
  assert.equal(r.reason, "selector-not-found", "the read ran and reported the page's own result");
  assert.equal(scriptCalls.length, 1);
  assert.equal(tracker().lastFailure.reason, "selector-not-found");
});

test("a prefix lookalike origin fails the guard and is never read", async () => {
  const r = await readOn("https://ex.co.attacker.test/account");
  assert.deepEqual(r, { ok: false, reason: "origin-changed" });
  assert.equal(scriptCalls.length, 0, "no scripted read on the lookalike site");
});

test("a subdomain of the trained origin fails the guard and is never read", async () => {
  const r = await readOn("https://shop.ex.co/account");
  assert.deepEqual(r, { ok: false, reason: "origin-changed" });
  assert.equal(scriptCalls.length, 0);
});

test("origin changed before the read aborts and marks the balance stale, never fresh", async () => {
  await readOn("https://ex.co/account");
  const historyBefore = tracker().history.length;
  // The tab navigated away before the read: the re-check must stop it.
  const r = await readOn("https://ex.co.attacker.test/account");
  assert.equal(r.reason, "origin-changed");
  assert.equal(scriptCalls.length, 1, "only the first, still-trained read ran");
  assert.equal(tracker().history.length, historyBefore, "no new reading was recorded");
  assert.equal(tracker().lastFailure.reason, "origin-changed");
});
