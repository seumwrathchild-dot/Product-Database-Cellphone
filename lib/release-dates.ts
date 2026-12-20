export type PhoneType = "Feature Phone" | "Smart Phone";
export type ReleaseDateRow = {
  model: string;
  releaseDate: string | null;
  phoneType: PhoneType | null;
  series?: string | null;
};
export type ReleaseDateImportRow = Omit<ReleaseDateRow, "phoneType" | "series"> & {
  phoneType?: string;
  series?: string;
};

export const releaseDateImportLimit = 2000;
export const releaseDateModelLimit = 300;

export function releaseDateModelKey(model: string) {
  // SQLite lower() converts ASCII letters only.
  return model.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function seriesMapStorageKey(uid: string): string {
  return `product-db:series-map:${uid}`;
}

export function loadSavedSeriesMap(uid: string | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!uid || typeof window === "undefined") return map;
  try {
    const raw = window.localStorage.getItem(seriesMapStorageKey(uid));
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return map;
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string" && v.trim()) {
        map.set(releaseDateModelKey(k), v.trim());
      }
    }
  } catch {
    // Ignore storage read or parse errors.
  }
  return map;
}

export function saveSeriesMapEntries(
  uid: string | null | undefined,
  rows: readonly { model: string; series?: string | null }[],
): number {
  if (!uid || typeof window === "undefined") return 0;
  const existing = loadSavedSeriesMap(uid);
  let updated = 0;
  for (const row of rows) {
    const model = typeof row?.model === "string" ? row.model.trim() : "";
    const series = typeof row?.series === "string" ? row.series.trim() : "";
    if (!model || !series) continue;
    const key = releaseDateModelKey(model);
    if (existing.get(key) !== series) {
      existing.set(key, series);
      updated++;
    }
  }
  try {
    const obj: Record<string, string> = {};
    for (const [k, v] of existing.entries()) obj[k] = v;
    window.localStorage.setItem(seriesMapStorageKey(uid), JSON.stringify(obj));
  } catch {
    // Ignore storage quota errors.
  }
  return updated;
}

export function getSeriesMapCacheKey(uid: string | null | undefined): string {
  const map = loadSavedSeriesMap(uid);
  if (map.size === 0) return "s0";
  const entries = Array.from(map.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let hash = 2166136261;
  for (const [k, v] of entries) {
    const str = `${k}=${v};`;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `s${map.size}_${(hash >>> 0).toString(36)}`;
}

export function normalizePhoneType(value: unknown): PhoneType | null {
  const type = typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, "") : "";
  switch (type) {
    case "yes":
    case "true":
    case "smartphone":
      return "Smart Phone";
    case "no":
    case "false":
    case "featurephone":
      return "Feature Phone";
    default:
      return null;
  }
}

export function isIsoCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1900-01-01") return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
