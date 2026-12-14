// Pure JSON export helpers for trackers and reading history. No DOM, no chrome.*.

export function buildTrackersExport(trackers, { exportedAt = new Date().toISOString(), grants = [] } = {}) {
  const list = Array.isArray(trackers) ? trackers : [];
  return {
    version: 2,
    exportedAt,
    trackers: list.map((t) => ({
      id: t.id,
      label: t.label,
      selector: t.selector,
      anchor: t.anchor ?? null,
      ...(t.anchorUnit ? { anchorUnit: t.anchorUnit } : {}),
      urlPattern: t.urlPattern,
      pageUrl: t.pageUrl ?? null,
      createdAt: t.createdAt ?? null,
      ...(t.lastFailure ? { lastFailure: { ...t.lastFailure } } : {}),
      history: Array.isArray(t.history) ? t.history.map((h) => ({ ...h })) : [],
    })),
    // Manual credit-grant attestations (issue #76). The web dashboard is a
    // seeded fixture harness and deliberately does NOT consume these: mixing
    // user-attested live data into demo fixtures would present fixtures as
    // live. Grants travel only in exports and the popup's read-only view.
    grants: grants.map((g) => ({ ...g })),
  };
}

export function serializeTrackersExport(trackers, opts) {
  return JSON.stringify(buildTrackersExport(trackers, opts), null, 2);
}
