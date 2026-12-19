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
import { parseMonthlyReportTables, type MonthlyReportTables } from "./monthly-report-tables";

export const DEFAULT_SNAPSHOT_FOLDER_NAME = "Product Database Snapshots";
export const DEFAULT_SNAPSHOT_FILENAME = "product-database-snapshot.json";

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
