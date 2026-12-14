const nodeRuntime = typeof process !== "undefined" && process.release?.name === "node";

export function normalizeApiBase(value, { allowLoopbackHttp = false } = {}) {
  const raw = typeof value === "string" ? value.trim() : "";
  const parts = /^(https?):\/\/([^/?#\\\s@]+)(\/[\w.~/\-]*)?$/.exec(raw);
  if (!parts || parts[3]?.split("/").some((segment) => segment === "." || segment === "..")) return null;
  try {
    const url = new URL(raw);
    const loopback = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.protocol !== "https:" && !(allowLoopbackHttp && nodeRuntime && loopback)) return null;
    if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export const normalizeTransportBase = (value) => normalizeApiBase(value, { allowLoopbackHttp: true });

export function boundApiBase(apiBase, credentialBase) {
  const destination = normalizeTransportBase(apiBase);
  // The command-line client takes an endpoint and a key together for one run.
  // An extension call must carry the separately stored destination binding.
  const bound = credentialBase === undefined && nodeRuntime ? destination : normalizeTransportBase(credentialBase);
  return destination && destination === bound ? destination : null;
}
