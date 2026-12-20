import {
  buildHandsetAgeReport,
  type HandsetAgeBucket,
  type HandsetAgeGrouping,
  type HandsetAgeReport,
} from "./handset-age-report";
import { completedMonths, reportDate, type ModelReport, type ModelReportRow } from "./model-report";
import { modelPhoneType } from "./released-model-phone-types";
import { releaseDateModelKey, releaseDateModelLimit, type PhoneType } from "./release-dates";
import { rankingFilter, type RankingKind, type ReturnFilters } from "./report-return-filters";
import { returnDetailPageSize, type ReturnDetailRow, type ReturnDetailsPage } from "./return-details";
import type { ReturnRanking, ReturnRankingsReport } from "./return-rankings";
import { loadCachedSnapshotFromIdb, saveCachedSnapshotToIdb } from "./local-workbook-store";
import {
  extractModelSeries,
  parseMonthlyReportTables,
  type MonthlyMatrixTable,
  type MonthlyReportTables,
  type SeriesMonthlyEntry,
  type YearMonthRow,
} from "./monthly-report-tables";
import { importedCalendarDate, resolveRepairCreatedDate } from "./repair-created-date";

export const DEFAULT_SNAPSHOT_FOLDER_NAME = "Product Database Snapshots";
export const DEFAULT_SNAPSHOT_FILENAME = "product-database-snapshot.json";
export const RECENT_SNAPSHOT_FILENAME = "product-database-recent-snapshot.json";

export type SnapshotMatchedActivationTuple = [
  activationSlot: string | null,
  orderKey: string,
  ageSlot: string | null,
  repairModelMatches: 0 | 1,
  hasSr: 0 | 1,
  problems: string | null,
  usedSpareParts: string | null,
];

export type SnapshotModelEntry = {
  model: string;
  modelKey: string;
  releaseDate: string;
  phoneType: PhoneType | null;
  activated: number;
  repairs: number;
  replacements: number;
  handsetAgeByMonth: HandsetAgeReport;
  handsetAgeByOrder: HandsetAgeReport;
  activationBarcodeTotal: number;
  srTotal: number;
  problems: ReturnRanking[];
  parts: ReturnRanking[];
  activationGroupTotalsByMonth: [groupKey: string, count: number][];
  activationGroupTotalsByOrder: [groupKey: string, count: number][];
  matchedRepairActivations: SnapshotMatchedActivationTuple[];
  returnRows: ReturnDetailRow[];
};

export type ReportSnapshotV1 = {
  schemaVersion: 1;
  generatedAt: string;
  generatedBy: "web-app" | "google-apps-script";
  slotsUpdatedAt: string | null;
  sourceCounts: {
    repairs: number;
    activations: number;
    replacements: number;
    models: number;
  };
  years: string[];
  models: SnapshotModelEntry[];
  monthlyTables?: MonthlyReportTables;
};

export type ActiveDriveSnapshot = {
  fileId: string;
  fileName: string;
  folderName: string;
  modifiedTime: string | null;
  snapshot: ReportSnapshotV1;
  source?: "cached" | "drive";
  recentFileId?: string | null;
  recentFileName?: string | null;
  recentModifiedTime?: string | null;
  recentGeneratedAt?: string | null;
  recentModelsCount?: number | null;
  overlapReplacedCount?: number | null;
  mergeVersion?: number | null;
};

const activeSnapshots = new Map<string, ActiveDriveSnapshot>();

export function getActiveReportSnapshot(uid: string): ActiveDriveSnapshot | null {
  return activeSnapshots.get(uid) ?? null;
}

export function setActiveReportSnapshot(uid: string, entry: ActiveDriveSnapshot): void {
  activeSnapshots.set(uid, entry);
}

export async function persistActiveReportSnapshot(uid: string, entry: ActiveDriveSnapshot): Promise<void> {
  activeSnapshots.set(uid, entry);
  await saveCachedSnapshotToIdb(uid, {
    fileId: entry.fileId,
    fileName: entry.fileName,
    folderName: entry.folderName,
    modifiedTime: entry.modifiedTime,
    snapshot: entry.snapshot,
    recentFileId: entry.recentFileId ?? null,
    recentFileName: entry.recentFileName ?? null,
    recentModifiedTime: entry.recentModifiedTime ?? null,
    recentGeneratedAt: entry.recentGeneratedAt ?? null,
    recentModelsCount: entry.recentModelsCount ?? null,
    overlapReplacedCount: entry.overlapReplacedCount ?? null,
    mergeVersion: entry.mergeVersion ?? null,
  });
}

export async function loadCachedReportSnapshot(uid: string): Promise<ActiveDriveSnapshot | null> {
  const existing = activeSnapshots.get(uid);
  if (existing) return existing;
  const cached = await loadCachedSnapshotFromIdb<ActiveDriveSnapshot>(uid);
  if (!cached || typeof cached !== "object" || typeof cached.fileId !== "string") {
    return null;
  }
  try {
    const validated = parseReportSnapshot(cached.snapshot);
    return {
      fileId: cached.fileId,
      fileName: typeof cached.fileName === "string" && cached.fileName ? cached.fileName : DEFAULT_SNAPSHOT_FILENAME,
      folderName:
        typeof cached.folderName === "string" && cached.folderName
          ? cached.folderName
          : DEFAULT_SNAPSHOT_FOLDER_NAME,
      modifiedTime: typeof cached.modifiedTime === "string" ? cached.modifiedTime : null,
      snapshot: validated,
      source: "cached",
      recentFileId: typeof cached.recentFileId === "string" ? cached.recentFileId : null,
      recentFileName: typeof cached.recentFileName === "string" ? cached.recentFileName : null,
      recentModifiedTime: typeof cached.recentModifiedTime === "string" ? cached.recentModifiedTime : null,
      recentGeneratedAt: typeof cached.recentGeneratedAt === "string" ? cached.recentGeneratedAt : null,
      recentModelsCount: typeof cached.recentModelsCount === "number" ? cached.recentModelsCount : null,
      overlapReplacedCount: typeof cached.overlapReplacedCount === "number" ? cached.overlapReplacedCount : null,
      mergeVersion: typeof cached.mergeVersion === "number" ? cached.mergeVersion : null,
    };
  } catch {
    return null;
  }
}

export function clearActiveReportSnapshot(uid: string): void {
  activeSnapshots.delete(uid);
}

function isValidHandsetAgeReport(value: unknown): value is HandsetAgeReport {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.lastMonth === "number" && Array.isArray(candidate.cohorts);
}

export function parseReportSnapshot(raw: unknown): ReportSnapshotV1 {
  if (!raw || typeof raw !== "object") {
    throw new Error("The selected Google Drive file is not a valid report snapshot JSON.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.models) || !Array.isArray(obj.years)) {
    throw new Error("Unsupported or incomplete report snapshot format.");
  }
  const generatedAt = typeof obj.generatedAt === "string" ? obj.generatedAt : new Date().toISOString();
  const generatedBy =
    obj.generatedBy === "google-apps-script" ? "google-apps-script" : "web-app";
  const slotsUpdatedAt = typeof obj.slotsUpdatedAt === "string" ? obj.slotsUpdatedAt : null;
  const counts = (obj.sourceCounts && typeof obj.sourceCounts === "object"
    ? obj.sourceCounts
    : {}) as Record<string, unknown>;

  const models: SnapshotModelEntry[] = [];
  for (const item of obj.models) {
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (typeof m.model !== "string" || typeof m.releaseDate !== "string") continue;
    const modelKey =
      typeof m.modelKey === "string" && m.modelKey
        ? m.modelKey
        : releaseDateModelKey(m.model).slice(0, releaseDateModelLimit);
    models.push({
      model: m.model,
      modelKey,
      releaseDate: m.releaseDate,
      phoneType:
        m.phoneType === "Feature Phone" || m.phoneType === "Smart Phone" ? m.phoneType : null,
      activated: typeof m.activated === "number" ? m.activated : 0,
      repairs: typeof m.repairs === "number" ? m.repairs : 0,
      replacements: typeof m.replacements === "number" ? m.replacements : 0,
      handsetAgeByMonth: isValidHandsetAgeReport(m.handsetAgeByMonth)
        ? m.handsetAgeByMonth
        : { lastMonth: 1, cohorts: [] },
      handsetAgeByOrder: isValidHandsetAgeReport(m.handsetAgeByOrder)
        ? m.handsetAgeByOrder
        : { lastMonth: 1, cohorts: [] },
      activationBarcodeTotal:
        typeof m.activationBarcodeTotal === "number" ? m.activationBarcodeTotal : 0,
      srTotal: typeof m.srTotal === "number" ? m.srTotal : 0,
      problems: Array.isArray(m.problems) ? (m.problems as ReturnRanking[]) : [],
      parts: Array.isArray(m.parts) ? (m.parts as ReturnRanking[]) : [],
      activationGroupTotalsByMonth: Array.isArray(m.activationGroupTotalsByMonth)
        ? (m.activationGroupTotalsByMonth as [string, number][])
        : [],
      activationGroupTotalsByOrder: Array.isArray(m.activationGroupTotalsByOrder)
        ? (m.activationGroupTotalsByOrder as [string, number][])
        : [],
      matchedRepairActivations: Array.isArray(m.matchedRepairActivations)
        ? (m.matchedRepairActivations as SnapshotMatchedActivationTuple[])
        : [],
      returnRows: Array.isArray(m.returnRows) ? (m.returnRows as ReturnDetailRow[]) : [],
    });
  }

  return {
    schemaVersion: 1,
    generatedAt,
    generatedBy,
    slotsUpdatedAt,
    sourceCounts: {
      repairs: typeof counts.repairs === "number" ? counts.repairs : 0,
      activations: typeof counts.activations === "number" ? counts.activations : 0,
      replacements: typeof counts.replacements === "number" ? counts.replacements : 0,
      models: typeof counts.models === "number" ? counts.models : models.length,
    },
    years: obj.years.filter((y): y is string => typeof y === "string" && /^\d{4}$/.test(y)),
    models,
    monthlyTables: parseMonthlyReportTables(obj.monthlyTables),
  };
}

function extractProblemLabelsLocal(problems: string | null | undefined): string[] {
  if (!problems || !problems.trim()) return [];
  const out: string[] = [];
  for (const part of problems.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const underscore = token.indexOf("_");
    const label = underscore > 0 ? token.slice(0, underscore) : token;
    if (label) out.push(label);
  }
  return out;
}

function extractSparePartLabelsLocal(usedSpareParts: string | null | undefined): string[] {
  if (!usedSpareParts || !usedSpareParts.trim()) return [];
  const out: string[] = [];
  for (const part of usedSpareParts.split("),")) {
    const token = part.trim();
    if (!token) continue;
    const label = token.endsWith(")") ? token : `${token})`;
    if (label) out.push(label);
  }
  return out;
}

function matchesReturnFiltersLocal(
  row: { problems?: string | null; used_spare_parts?: string | null },
  filters: { problem?: string; part?: string },
): boolean {
  if (filters.problem) {
    const target = filters.problem.toLowerCase();
    const labels = extractProblemLabelsLocal(row.problems);
    if (!labels.some((label) => label.toLowerCase() === target)) return false;
  }
  if (filters.part) {
    const normalized = (filters.part.endsWith(")") ? filters.part : `${filters.part})`).toLowerCase();
    const labels = extractSparePartLabelsLocal(row.used_spare_parts);
    if (!labels.some((label) => label.toLowerCase() === normalized)) return false;
  }
  return true;
}

function compareNoCaseAsc(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function findSnapshotModel(snapshot: ReportSnapshotV1, model: string): SnapshotModelEntry | null {
  const targetKey = releaseDateModelKey(model).slice(0, releaseDateModelLimit);
  return snapshot.models.find((entry) => entry.modelKey === targetKey) ?? null;
}

export function queryModelSummaryFromSnapshot(
  snapshot: ReportSnapshotV1,
  selectedYears: string[],
): ModelReport {
  const validYears = new Set(selectedYears.filter((y) => /^\d{4}$/.test(y)));
  if (!validYears.size) {
    return { years: snapshot.years, rows: [] };
  }
  const today = reportDate();
  const rows: ModelReportRow[] = snapshot.models
    .filter((entry) => validYears.has(entry.releaseDate.slice(0, 4)))
    .sort((a, b) => {
      const cmp = compareNoCaseAsc(a.model, b.model);
      return cmp !== 0 ? cmp : a.modelKey < b.modelKey ? -1 : a.modelKey > b.modelKey ? 1 : 0;
    })
    .map((entry) => ({
      model: entry.model,
      releaseDate: entry.releaseDate,
      phoneType: modelPhoneType(entry.model, entry.phoneType),
      activated: entry.activated,
      repairs: entry.repairs,
      replacements: entry.replacements,
      ageMonths: completedMonths(entry.releaseDate, today),
    }));

  return { years: snapshot.years, rows };
}

export function queryHandsetAgeFromSnapshot(
  snapshot: ReportSnapshotV1,
  model: string,
  filters: ReturnFilters,
  grouping: HandsetAgeGrouping,
): HandsetAgeReport {
  const entry = findSnapshotModel(snapshot, model);
  if (!entry) return { lastMonth: 1, cohorts: [] };

  const filterActive = Boolean(filters.problem || filters.part);
  if (!filterActive) {
    return grouping === "order" ? entry.handsetAgeByOrder : entry.handsetAgeByMonth;
  }

  const byOrder = grouping === "order";
  const groupTotals = byOrder ? entry.activationGroupTotalsByOrder : entry.activationGroupTotalsByMonth;
  const remainingByGroup = new Map<string, number>();
  const groupOrder: string[] = [];
  for (const [groupKey, count] of groupTotals) {
    remainingByGroup.set(groupKey, count);
    groupOrder.push(groupKey);
  }

  const bucketMap = new Map<
    string,
    { groupKey: string; ageSlot: string | null; quantity: number; maxAgeMonth: number | null; orderIdx: number }
  >();
  const groupIndex = new Map<string, number>(groupOrder.map((k, idx) => [k, idx]));

  for (const tuple of entry.matchedRepairActivations) {
    const [activationSlot, orderKey, ageSlot, repairModelMatches, hasSr, problems, usedSpareParts] = tuple;
    if (!byOrder && activationSlot === null) continue;
    const groupKey = byOrder ? orderKey : activationSlot!;

    const rawAgeInt = ageSlot ? parseInt(ageSlot, 10) : NaN;
    const rowMaxAge = Number.isFinite(rawAgeInt) ? rawAgeInt : null;

    let effectiveAgeSlot: string | null = null;
    if (
      repairModelMatches === 1 &&
      hasSr === 1 &&
      matchesReturnFiltersLocal({ problems, used_spare_parts: usedSpareParts }, filters)
    ) {
      effectiveAgeSlot = ageSlot;
    }

    const prevRemaining = remainingByGroup.get(groupKey) ?? 0;
    if (prevRemaining > 0) remainingByGroup.set(groupKey, prevRemaining - 1);

    const mapKey = `${groupKey}::${effectiveAgeSlot ?? "\0"}`;
    const existing = bucketMap.get(mapKey);
    if (existing) {
      existing.quantity++;
      if (rowMaxAge !== null) {
        existing.maxAgeMonth = existing.maxAgeMonth === null ? rowMaxAge : Math.max(existing.maxAgeMonth, rowMaxAge);
      }
    } else {
      bucketMap.set(mapKey, {
        groupKey,
        ageSlot: effectiveAgeSlot,
        quantity: 1,
        maxAgeMonth: rowMaxAge,
        orderIdx: groupIndex.get(groupKey) ?? groupOrder.length,
      });
    }
  }

  // Add unmatched activations back with ageSlot = null to preserve exact denominators.
  for (const [groupKey, remaining] of remainingByGroup.entries()) {
    if (remaining <= 0) continue;
    const mapKey = `${groupKey}::\0`;
    const existing = bucketMap.get(mapKey);
    if (existing) {
      existing.quantity += remaining;
    } else {
      bucketMap.set(mapKey, {
        groupKey,
        ageSlot: null,
        quantity: remaining,
        maxAgeMonth: null,
        orderIdx: groupIndex.get(groupKey) ?? groupOrder.length,
      });
    }
  }

  const buckets: HandsetAgeBucket[] = [...bucketMap.values()]
    .sort((a, b) => (byOrder ? a.orderIdx - b.orderIdx : 0))
    .map(({ groupKey, ageSlot, quantity, maxAgeMonth }) => ({
      groupKey,
      ageSlot,
      quantity,
      maxAgeMonth,
    }));

  return buildHandsetAgeReport(buckets, grouping);
}

function computeSnapshotRankings(
  rows: ReturnDetailRow[],
  kind: RankingKind,
  search: string | null,
): ReturnRanking[] {
  const groups = new Map<string, { label: string; srs: Set<string> }>();
  const needle = search !== null ? search.toLowerCase() : null;

  for (const row of rows) {
    const srKey = (row.sr_no ?? "").trim().toLowerCase();
    if (!srKey) continue;
    const labels =
      kind === "problems"
        ? extractProblemLabelsLocal(row.problems)
        : extractSparePartLabelsLocal(row.used_spare_parts);
    for (const label of labels) {
      if (!label) continue;
      if (needle !== null && !label.toLowerCase().includes(needle)) continue;
      const key = label.toLowerCase();
      const entry = groups.get(key);
      if (entry) {
        if (label < entry.label) entry.label = label;
        entry.srs.add(srKey);
      } else {
        groups.set(key, { label, srs: new Set([srKey]) });
      }
    }
  }

  return [...groups.values()]
    .map(({ label, srs }) => ({ label, count: srs.size }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return compareNoCaseAsc(a.label, b.label);
    })
    .slice(0, search !== null ? 60 : 10);
}

export function queryReturnRankingsFromSnapshot(
  snapshot: ReportSnapshotV1,
  model: string,
  filters: ReturnFilters,
): ReturnRankingsReport {
  const entry = findSnapshotModel(snapshot, model);
  if (!entry) {
    return { activationTotal: 0, srTotal: 0, problems: [], parts: [] };
  }
  if (!filters.problem && !filters.part) {
    return {
      activationTotal: entry.activationBarcodeTotal,
      srTotal: entry.srTotal,
      problems: entry.problems,
      parts: entry.parts,
    };
  }
  const matching = entry.returnRows.filter(
    (r) => (r.sr_no ?? "").trim() !== "" && matchesReturnFiltersLocal(r, filters),
  );
  return {
    activationTotal: entry.activationBarcodeTotal,
    srTotal: matching.length,
    problems: computeSnapshotRankings(matching, "problems", null),
    parts: computeSnapshotRankings(matching, "parts", null),
  };
}

export function queryRankingChoicesFromSnapshot(
  snapshot: ReportSnapshotV1,
  model: string,
  filters: ReturnFilters,
  kind: RankingKind,
  search: string,
): { choices: ReturnRanking[] } {
  const entry = findSnapshotModel(snapshot, model);
  if (!entry) return { choices: [] };
  const scope: ReturnFilters = { ...filters, [rankingFilter[kind]]: "" };
  const matching = entry.returnRows.filter(
    (r) => (r.sr_no ?? "").trim() !== "" && matchesReturnFiltersLocal(r, scope),
  );
  return { choices: computeSnapshotRankings(matching, kind, search) };
}

export function queryReturnDetailsFromSnapshot(
  snapshot: ReportSnapshotV1,
  model: string,
  filters: ReturnFilters,
  before: string | null,
  exportBatch = false,
): ReturnDetailsPage {
  const entry = findSnapshotModel(snapshot, model);
  if (!entry) return { rows: [], next: null };

  const startOffset = before ? parseInt(before, 10) : 0;
  if (before !== null && (!Number.isSafeInteger(startOffset) || startOffset < 0)) {
    throw new Error("Invalid return details page.");
  }

  const pageSize = exportBatch ? 500 : returnDetailPageSize;
  const filtered = entry.returnRows.filter((row) => matchesReturnFiltersLocal(row, filters));
  const slice = filtered.slice(startOffset, startOffset + pageSize);
  const nextOffset = startOffset + pageSize;

  return {
    rows: slice,
    next: nextOffset < filtered.length ? String(nextOffset) : null,
  };
}

function normalizeSourceFileKey(sourcePath: string | null | undefined): string {
  if (!sourcePath) return "";
  const cleaned = sourcePath.trim().replace(/\\/g, "/").toLowerCase();
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] ?? "";
}

function sortReturnRowsDesc(rows: ReturnDetailRow[]): ReturnDetailRow[] {
  return [...rows].sort((a, b) => {
    const da = (
      (a.created_date ?? "").trim() ||
      (a.record_type === "Replacement" ? (a.action_date ?? "").trim() || (a.product_receive_date ?? "").trim() : (a.qc_end_date ?? "").trim())
    ).slice(0, 40);
    const db = (
      (b.created_date ?? "").trim() ||
      (b.record_type === "Replacement" ? (b.action_date ?? "").trim() || (b.product_receive_date ?? "").trim() : (b.qc_end_date ?? "").trim())
    ).slice(0, 40);
    if (da !== db) return da > db ? -1 : 1;
    const ka = a.record_type === "Replacement" ? 1 : 0;
    const kb = b.record_type === "Replacement" ? 1 : 0;
    if (kb !== ka) return kb - ka;
    return (b.id ?? 0) - (a.id ?? 0);
  });
}

function mergeGroupTotals(
  base: [string, number][],
  recent: [string, number][],
): [string, number][] {
  const map = new Map<string, number>();
  for (const [k, v] of base) map.set(k, (map.get(k) ?? 0) + v);
  for (const [k, v] of recent) map.set(k, (map.get(k) ?? 0) + v);
  return Array.from(map.entries());
}

function mergeHandsetAgeReports(base: HandsetAgeReport, recent: HandsetAgeReport): HandsetAgeReport {
  const lastMonth = Math.max(base.lastMonth || 1, recent.lastMonth || 1);
  const map = new Map<string, HandsetAgeReport["cohorts"][number]>();
  for (const c of base.cohorts) {
    const key = "activationMonth" in c ? `m:${c.activationMonth}` : `o:${c.order.toLowerCase()}`;
    map.set(key, { ...c, repairs: { ...c.repairs } });
  }
  for (const c of recent.cohorts) {
    const key = "activationMonth" in c ? `m:${c.activationMonth}` : `o:${c.order.toLowerCase()}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...c, repairs: { ...c.repairs } });
    } else {
      const repairs = { ...existing.repairs };
      for (const [m, count] of Object.entries(c.repairs)) {
        const num = Number(m);
        repairs[num] = (repairs[num] ?? 0) + count;
      }
      map.set(key, {
        ...existing,
        activated: existing.activated + c.activated,
        repairs,
      });
    }
  }
  const cohorts = Array.from(map.values());
  cohorts.sort((a, b) => {
    if ("activationMonth" in a && "activationMonth" in b) return a.activationMonth - b.activationMonth;
    return 0;
  });
  return { lastMonth, cohorts };
}

function extractYearMonthSimple(value: string | null | undefined): { year: string; monthIndex: number } | null {
  if (!value) return null;
  const iso = importedCalendarDate(value.trim());
  if (!iso) return null;
  const year = iso.slice(0, 4);
  const monthIndex = Number(iso.slice(5, 7)) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return { year, monthIndex };
}

function finalizeSimpleMatrix(
  byYear: Map<string, number[]>,
  undatedCount: number,
): MonthlyMatrixTable {
  const years = [...byYear.keys()].sort((a, b) => b.localeCompare(a));
  const totals = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let grandTotal = 0;
  const rows: YearMonthRow[] = years.map((year) => {
    const months = byYear.get(year)!;
    let total = 0;
    for (let i = 0; i < 12; i++) {
      totals[i] += months[i];
      total += months[i];
    }
    grandTotal += total;
    return { year, months: [...months], total };
  });
  return { rows, totals, grandTotal, undatedCount };
}

function emptySimpleMatrix(): MonthlyMatrixTable {
  return {
    rows: [],
    totals: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    grandTotal: 0,
    undatedCount: 0,
  };
}

function rebuildMonthlyTablesWithMergedRows(
  mergedModels: readonly SnapshotModelEntry[],
  fallbackTables: MonthlyReportTables | undefined,
): MonthlyReportTables {
  const repairByYear = new Map<string, number[]>();
  const replByYear = new Map<string, number[]>();
  let repairUndated = 0;
  let replUndated = 0;

  const seriesRepair = new Map<string, { byYear: Map<string, number[]>; undated: number }>();
  const seriesRepl = new Map<string, { byYear: Map<string, number[]>; undated: number }>();

  const bump = (map: Map<string, number[]>, ym: { year: string; monthIndex: number }) => {
    let arr = map.get(ym.year);
    if (!arr) {
      arr = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      map.set(ym.year, arr);
    }
    arr[ym.monthIndex] += 1;
  };
  const getSeriesAcc = (
    container: Map<string, { byYear: Map<string, number[]>; undated: number }>,
    series: string,
  ) => {
    let entry = container.get(series);
    if (!entry) {
      entry = { byYear: new Map(), undated: 0 };
      container.set(series, entry);
    }
    return entry;
  };

  for (const m of mergedModels) {
    const series = extractModelSeries(m.model);
    for (const row of m.returnRows) {
      if (row.record_type === "Replacement") {
        const ym =
          extractYearMonthSimple(row.created_date) ??
          extractYearMonthSimple(row.action_date) ??
          extractYearMonthSimple(row.product_receive_date) ??
          extractYearMonthSimple(row.approval_date);
        const sAcc = getSeriesAcc(seriesRepl, series);
        if (!ym) {
          replUndated += 1;
          sAcc.undated += 1;
        } else {
          bump(replByYear, ym);
          bump(sAcc.byYear, ym);
        }
      } else {
        const resolved = resolveRepairCreatedDate(row.created_date, row.sr_no);
        const ym =
          extractYearMonthSimple(resolved.value) ??
          extractYearMonthSimple(row.qc_end_date);
        const sAcc = getSeriesAcc(seriesRepair, series);
        if (!ym) {
          repairUndated += 1;
          sAcc.undated += 1;
        } else {
          bump(repairByYear, ym);
          bump(sAcc.byYear, ym);
        }
      }
    }
  }

  const repair = finalizeSimpleMatrix(repairByYear, repairUndated);
  const replacement = finalizeSimpleMatrix(replByYear, replUndated);
  const activation = fallbackTables?.activation ?? emptySimpleMatrix();

  const existingActBySeries = new Map<string, MonthlyMatrixTable>();
  for (const s of fallbackTables?.seriesList ?? []) {
    existingActBySeries.set(s.series, s.activation);
  }

  const allSeriesNames = new Set<string>([
    ...seriesRepair.keys(),
    ...seriesRepl.keys(),
    ...existingActBySeries.keys(),
  ]);
  const seriesList: SeriesMonthlyEntry[] = [];
  for (const series of allSeriesNames) {
    const rAcc = seriesRepair.get(series);
    const pAcc = seriesRepl.get(series);
    const sRepair = rAcc ? finalizeSimpleMatrix(rAcc.byYear, rAcc.undated) : emptySimpleMatrix();
    const sRepl = pAcc ? finalizeSimpleMatrix(pAcc.byYear, pAcc.undated) : emptySimpleMatrix();
    const sAct = existingActBySeries.get(series) ?? emptySimpleMatrix();
    const grandTotal = sRepair.grandTotal + sRepl.grandTotal + sAct.grandTotal;
    if (grandTotal > 0 || sRepair.undatedCount > 0 || sRepl.undatedCount > 0) {
      seriesList.push({
        series,
        repair: sRepair,
        replacement: sRepl,
        activation: sAct,
        grandTotal,
      });
    }
  }
  seriesList.sort((a, b) => b.grandTotal - a.grandTotal || a.series.localeCompare(b.series));

  const yearSet = new Set<string>();
  for (const r of repair.rows) yearSet.add(r.year);
  for (const r of replacement.rows) yearSet.add(r.year);
  for (const r of activation.rows) yearSet.add(r.year);
  const allYears = [...yearSet].sort((a, b) => b.localeCompare(a));

  return {
    repair,
    replacement,
    activation,
    seriesList,
    allYears,
  };
}

export type MergedSnapshotResult = {
  snapshot: ReportSnapshotV1;
  overlapReplacedCount: number;
  overlapFileKeys: string[];
};

export function mergeBaseAndRecentSnapshots(
  base: ReportSnapshotV1,
  recent: ReportSnapshotV1,
): MergedSnapshotResult {
  // Collect normalized "<year>/<filename>" keys present in the recent 2-month snapshot.
  const recentFileKeys = new Set<string>();
  for (const m of recent.models) {
    for (const r of m.returnRows) {
      const key = normalizeSourceFileKey(r.source_path);
      if (key) recentFileKeys.add(key);
    }
  }

  const baseByKey = new Map<string, SnapshotModelEntry>();
  for (const m of base.models) baseByKey.set(m.modelKey, m);
  const recentByKey = new Map<string, SnapshotModelEntry>();
  for (const m of recent.models) recentByKey.set(m.modelKey, m);

  // Detect whether base already overlaps any file covered by recent.
  let overlapReplacedCount = 0;
  const removedRepairsByModel = new Map<string, number>();
  const removedReplacementsByModel = new Map<string, number>();
  if (recentFileKeys.size > 0) {
    for (const m of base.models) {
      for (const r of m.returnRows) {
        const key = normalizeSourceFileKey(r.source_path);
        if (key && recentFileKeys.has(key)) {
          overlapReplacedCount++;
          if (r.record_type === "Replacement") {
            removedReplacementsByModel.set(
              m.modelKey,
              (removedReplacementsByModel.get(m.modelKey) ?? 0) + 1,
            );
          } else {
            removedRepairsByModel.set(
              m.modelKey,
              (removedRepairsByModel.get(m.modelKey) ?? 0) + 1,
            );
          }
        }
      }
    }
  }
  const hasOverlap = overlapReplacedCount > 0;

  const allKeys = new Set<string>([...baseByKey.keys(), ...recentByKey.keys()]);
  const mergedModels: SnapshotModelEntry[] = [];
  let totalRepairs = 0;
  let totalReplacements = 0;
  let totalActivations = 0;

  for (const mk of allKeys) {
    const b = baseByKey.get(mk);
    const r = recentByKey.get(mk);
    if (!b && r) {
      mergedModels.push(r);
      totalRepairs += r.repairs;
      totalReplacements += r.replacements;
      totalActivations += r.activated;
      continue;
    }
    if (b && !r) {
      mergedModels.push(b);
      totalRepairs += b.repairs;
      totalReplacements += b.replacements;
      totalActivations += b.activated;
      continue;
    }
    if (!b || !r) continue;

    // Zero-overlap returnRows: strip any row from base belonging to files refreshed by recent.
    const keptBaseRows =
      recentFileKeys.size > 0
        ? b.returnRows.filter((row) => !recentFileKeys.has(normalizeSourceFileKey(row.source_path)))
        : b.returnRows;
    const mergedRows = sortReturnRowsDesc([...keptBaseRows, ...r.returnRows]);

    const remRep = removedRepairsByModel.get(mk) ?? 0;
    const remRepl = removedReplacementsByModel.get(mk) ?? 0;
    const repairs = Math.max(0, b.repairs - remRep) + r.repairs;
    const replacements = Math.max(0, b.replacements - remRepl) + r.replacements;

    // Recompute top-10 problem & spare-part rankings from the zero-overlap combined rows.
    const srRows = mergedRows.filter((row) => (row.sr_no ?? "").trim() !== "");
    const problems = computeSnapshotRankings(srRows, "problems", "").slice(0, 10);
    const parts = computeSnapshotRankings(srRows, "parts", "").slice(0, 10);

    // Avoid double-counting activations/cohorts when base already overlaps recent's months.
    const activated = hasOverlap ? b.activated : b.activated + r.activated;
    const activationBarcodeTotal = hasOverlap
      ? b.activationBarcodeTotal
      : b.activationBarcodeTotal + r.activationBarcodeTotal;
    const handsetAgeByMonth = hasOverlap
      ? b.handsetAgeByMonth
      : mergeHandsetAgeReports(b.handsetAgeByMonth, r.handsetAgeByMonth);
    const handsetAgeByOrder = hasOverlap
      ? b.handsetAgeByOrder
      : mergeHandsetAgeReports(b.handsetAgeByOrder, r.handsetAgeByOrder);
    const activationGroupTotalsByMonth = hasOverlap
      ? b.activationGroupTotalsByMonth
      : mergeGroupTotals(b.activationGroupTotalsByMonth, r.activationGroupTotalsByMonth);
    const activationGroupTotalsByOrder = hasOverlap
      ? b.activationGroupTotalsByOrder
      : mergeGroupTotals(b.activationGroupTotalsByOrder, r.activationGroupTotalsByOrder);
    const matchedRepairActivations = hasOverlap
      ? b.matchedRepairActivations
      : [...b.matchedRepairActivations, ...r.matchedRepairActivations];

    mergedModels.push({
      model: b.model || r.model,
      modelKey: mk,
      releaseDate: b.releaseDate || r.releaseDate,
      phoneType: b.phoneType ?? r.phoneType ?? null,
      activated,
      repairs,
      replacements,
      handsetAgeByMonth,
      handsetAgeByOrder,
      activationBarcodeTotal,
      srTotal: srRows.length,
      problems,
      parts,
      activationGroupTotalsByMonth,
      activationGroupTotalsByOrder,
      matchedRepairActivations,
      returnRows: mergedRows,
    });
    totalRepairs += repairs;
    totalReplacements += replacements;
    totalActivations += activated;
  }

  mergedModels.sort((a, b) => compareNoCaseAsc(a.model, b.model));
  const years = Array.from(new Set([...base.years, ...recent.years])).sort((a, b) =>
    b.localeCompare(a),
  );

  return {
    snapshot: {
      schemaVersion: 1,
      generatedAt: recent.generatedAt > base.generatedAt ? recent.generatedAt : base.generatedAt,
      generatedBy: recent.generatedBy,
      slotsUpdatedAt: recent.slotsUpdatedAt ?? base.slotsUpdatedAt,
      sourceCounts: {
        repairs: totalRepairs,
        activations: totalActivations,
        replacements: totalReplacements,
        models: mergedModels.length,
      },
      years,
      models: mergedModels,
      monthlyTables: rebuildMonthlyTablesWithMergedRows(
        mergedModels,
        base.monthlyTables ?? recent.monthlyTables,
      ),
    },
    overlapReplacedCount,
    overlapFileKeys: Array.from(recentFileKeys).sort(),
  };
}

export function updateSnapshotModelsOnly(
  existing: ReportSnapshotV1,
  modelsCatalog: readonly {
    model: string;
    modelKey: string;
    releaseDate: string;
    phoneType: PhoneType | null;
  }[],
): { snapshot: ReportSnapshotV1; updatedCount: number; addedCount: number } {
  const existingByKey = new Map<string, SnapshotModelEntry>();
  for (const m of existing.models) existingByKey.set(m.modelKey, m);

  let updatedCount = 0;
  let addedCount = 0;
  const yearsSet = new Set<string>(existing.years);

  for (const item of modelsCatalog) {
    if (!item.model || !item.releaseDate) continue;
    const key = item.modelKey || releaseDateModelKey(item.model).slice(0, releaseDateModelLimit);
    yearsSet.add(item.releaseDate.slice(0, 4));
    const prev = existingByKey.get(key);
    if (prev) {
      const nextPhoneType = item.phoneType ?? prev.phoneType ?? null;
      if (
        prev.model !== item.model ||
        prev.releaseDate !== item.releaseDate ||
        prev.phoneType !== nextPhoneType
      ) {
        updatedCount++;
        existingByKey.set(key, {
          ...prev,
          model: item.model,
          releaseDate: item.releaseDate,
          phoneType: nextPhoneType,
        });
      }
    } else {
      addedCount++;
      existingByKey.set(key, {
        model: item.model,
        modelKey: key,
        releaseDate: item.releaseDate,
        phoneType: item.phoneType ?? null,
        activated: 0,
        repairs: 0,
        replacements: 0,
        handsetAgeByMonth: { lastMonth: 1, cohorts: [] },
        handsetAgeByOrder: { lastMonth: 1, cohorts: [] },
        activationBarcodeTotal: 0,
        srTotal: 0,
        problems: [],
        parts: [],
        activationGroupTotalsByMonth: [],
        activationGroupTotalsByOrder: [],
        matchedRepairActivations: [],
        returnRows: [],
      });
    }
  }

  const nextModels = Array.from(existingByKey.values()).sort((a, b) =>
    compareNoCaseAsc(a.model, b.model),
  );
  const nextYears = Array.from(yearsSet)
    .filter((y) => /^\d{4}$/.test(y))
    .sort((a, b) => b.localeCompare(a));

  return {
    snapshot: {
      ...existing,
      generatedAt: new Date().toISOString(),
      sourceCounts: {
        ...existing.sourceCounts,
        models: nextModels.length,
      },
      years: nextYears,
      models: nextModels,
    },
    updatedCount,
    addedCount,
  };
}
