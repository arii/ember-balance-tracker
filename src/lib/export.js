// Pure JSON export helpers for trackers and reading history. No DOM, no chrome.*.

export function buildTrackersExport(trackers, { exportedAt = new Date().toISOString() } = {}) {
  const list = Array.isArray(trackers) ? trackers : [];
  return {
    version: 1,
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
  };
}

export function serializeTrackersExport(trackers, opts) {
  return JSON.stringify(buildTrackersExport(trackers, opts), null, 2);
}
