// HARNESS-ONLY SHIM (not product code).
// Replaces chrome.storage.local with a localStorage-backed async store so the
// web-first dashboard runs in an ordinary browser tab and under jsdom without
// the MV3 extension installed. No other file in web/ may reference chrome.*.

export function createStorageShim({ storage = globalThis.localStorage, prefix = "ebt:web:" } = {}) {
  const fullKey = (k) => `${prefix}${k}`;

  function readRaw(key) {
    const raw = storage.getItem(fullKey(key));
    if (raw === null) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }

  // The only operations the dashboard store uses: single string-key reads
  // and object writes. No enumeration, defaults, remove, or clear branches.
  return {
    async get(keys) {
      const out = {};
      if (typeof keys === "string") {
        const val = readRaw(keys);
        if (val !== undefined) out[keys] = val;
      }
      return out;
    },

    async set(items) {
      for (const [k, v] of Object.entries(items || {})) {
        storage.setItem(fullKey(k), JSON.stringify(v));
      }
    },
  };
}
