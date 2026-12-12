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

  return {
    async get(keys) {
      const out = {};
      if (keys == null) {
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          if (k && k.startsWith(prefix)) {
            const shortKey = k.slice(prefix.length);
            const val = readRaw(shortKey);
            if (val !== undefined) out[shortKey] = val;
          }
        }
        return out;
      }
      if (typeof keys === "string") {
        const val = readRaw(keys);
        if (val !== undefined) out[keys] = val;
        return out;
      }
      if (Array.isArray(keys)) {
        for (const k of keys) {
          const val = readRaw(k);
          if (val !== undefined) out[k] = val;
        }
        return out;
      }
      if (typeof keys === "object") {
        for (const [k, fallback] of Object.entries(keys)) {
          const val = readRaw(k);
          out[k] = val !== undefined ? val : fallback;
        }
        return out;
      }
      return out;
    },

    async set(items) {
      for (const [k, v] of Object.entries(items || {})) {
        storage.setItem(fullKey(k), JSON.stringify(v));
      }
    },

    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        storage.removeItem(fullKey(k));
      }
    },

    async clear() {
      const toDelete = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (k && k.startsWith(prefix)) toDelete.push(k);
      }
      for (const k of toDelete) storage.removeItem(k);
    },
  };
}
