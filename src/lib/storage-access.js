export const trustedLocalStorage = (async () => {
  if (!globalThis.chrome?.runtime?.id) return true;
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    return true;
  } catch {
    return false;
  }
})();
