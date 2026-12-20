import type {
  LocalActivationRecord,
  LocalRepairRecord,
  LocalReplacementRecord,
} from "./local-workbook-store";
import { isIsoCalendarDate, releaseDateModelKey } from "./release-dates";
import { importedCalendarDate, resolveRepairCreatedDate } from "./repair-created-date";

export const MONTH_LABELS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export type YearMonthRow = {
  year: string;
  months: number[];
  total: number;
};

export type MonthlyMatrixTable = {
  rows: YearMonthRow[];
  totals: number[];
  grandTotal: number;
  undatedCount: number;
};

export type SeriesMonthlyEntry = {
  series: string;
  repair: MonthlyMatrixTable;
  replacement: MonthlyMatrixTable;
  activation: MonthlyMatrixTable;
  grandTotal: number;
};

export type MonthlyReportTables = {
  repair: MonthlyMatrixTable;
  replacement: MonthlyMatrixTable;
  activation: MonthlyMatrixTable;
  seriesList: SeriesMonthlyEntry[];
  allYears: string[];
};

const pad2 = (part: string) => part.padStart(2, "0");
const timeSuffix = /[ T]([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d(?:\.\d+)?))?(?:\s?(AM|PM|Z|[+-]\d{2}:?\d{2}))?$/i;
const fullMonthNames = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

type YearMonth = { year: string; monthIndex: number };

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidCalendarYmd(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1) return false;
  let maxDay: number = DAYS_IN_MONTH[month - 1];
  if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) {
    maxDay = 29;
  }
  return day <= maxDay;
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function fastParseIsoPrefix(text: string): YearMonth | null | undefined {
  const len = text.length;
  if (len < 10) return undefined;
  // Check YYYY-MM-DD with pure charCode checks (zero regex / Date allocations)
  if (text.charCodeAt(4) !== 45 || text.charCodeAt(7) !== 45) return undefined;
  const y0 = text.charCodeAt(0);
  const y1 = text.charCodeAt(1);
  const y2 = text.charCodeAt(2);
  const y3 = text.charCodeAt(3);
  const m0 = text.charCodeAt(5);
  const m1 = text.charCodeAt(6);
  const d0 = text.charCodeAt(8);
  const d1 = text.charCodeAt(9);
  if (
    !isDigitCode(y0) || !isDigitCode(y1) || !isDigitCode(y2) || !isDigitCode(y3) ||
    !isDigitCode(m0) || !isDigitCode(m1) || !isDigitCode(d0) || !isDigitCode(d1)
  ) {
    return undefined;
  }
  if (len > 10) {
    const sep = text.charCodeAt(10);
    if (sep !== 32 && sep !== 84 && sep !== 116) return undefined;
    // Ensure a time component starts right after the separator (e.g. " 14:22:00" or "T00:00:00Z")
    if (len < 15 || !isDigitCode(text.charCodeAt(11))) return undefined;
  }
  const yearNum = (y0 - 48) * 1000 + (y1 - 48) * 100 + (y2 - 48) * 10 + (y3 - 48);
  const monthNum = (m0 - 48) * 10 + (m1 - 48);
  const dayNum = (d0 - 48) * 10 + (d1 - 48);
  if (!isValidCalendarYmd(yearNum, monthNum, dayNum)) return null;
  return { year: text.slice(0, 4), monthIndex: monthNum - 1 };
}

function parseFallbackCalendarDate(text: string): string | null {
  const yearFirst = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (yearFirst) {
    const iso = `${yearFirst[1]}-${pad2(yearFirst[2])}-${pad2(yearFirst[3])}`;
    return isIsoCalendarDate(iso) ? iso : null;
  }
  const monthFirst = text.match(/^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/);
  if (monthFirst && Number(monthFirst[3]) > 12) {
    const iso = `${monthFirst[4]}-${pad2(monthFirst[1])}-${pad2(monthFirst[3])}`;
    return isIsoCalendarDate(iso) ? iso : null;
  }
  const named = text.match(/^(\d{1,2})[- ]([a-z]{3,9})[- ](\d{4}|\d{2})$/i);
  const namedFirst = text.match(/^([a-z]{3,9})[- ](\d{1,2}),?[- ](\d{4}|\d{2})$/i);
  const monthToken = named?.[2] ?? namedFirst?.[1];
  if (!monthToken) return null;
  const lower = monthToken.toLowerCase();
  const idx = fullMonthNames.findIndex((m) => m === lower || m.slice(0, 3) === lower);
  if (idx < 0) return null;
  const day = named?.[1] ?? namedFirst![2];
  const rawYear = named?.[3] ?? namedFirst![3];
  const year = rawYear.length === 2 ? `20${rawYear}` : rawYear;
  const iso = `${year}-${pad2(String(idx + 1))}-${pad2(day)}`;
  return isIsoCalendarDate(iso) ? iso : null;
}

export function extractYearMonth(
  rawDate: string | null | undefined,
): YearMonth | null {
  const text = rawDate?.trim();
  if (!text) return null;
  const fastIso = fastParseIsoPrefix(text);
  if (fastIso !== undefined) return fastIso;
  const timeMatch = text.match(timeSuffix);
  const datePart = timeMatch ? text.slice(0, timeMatch.index).trim() : text;
  const iso = importedCalendarDate(datePart) ?? parseFallbackCalendarDate(datePart);
  if (!iso) return null;
  const year = iso.slice(0, 4);
  const monthIndex = Number(iso.slice(5, 7)) - 1;
  if (monthIndex < 0 || monthIndex > 11) return null;
  return { year, monthIndex };
}

const KNOWN_SERIES_PREFIXES: readonly [RegExp, string][] = [
  [/^walpad/i, "WALPAD"],
  [/^primo\b/i, "Primo"],
  [/^olvio\b/i, "Olvio"],
  [/^p\d+\b/i, "Olvio"],
  [/^axino\b/i, "Axino"],
  [/^a(?:1100|2500|2700|7700)\b/i, "Axino"],
  [/^i(?:500|700)\b/i, "Axino"],
  [/^x300\b/i, "Axino"],
  [/^nexg\b/i, "NEXG"],
  [/^n(?:27|28|75|76|77)\b/i, "NEXG"],
  [/^z3\b/i, "ZenX"],
  [/^orbit\b/i, "Orbit"],
  [/^xanon\b/i, "Xanon"],
  [/^x(?:1|2|22|50)\b/i, "Xanon"],
  [/^zenx\b/i, "ZenX"],
  [/^hello\b/i, "Hello"],
  [/^xboom\b/i, "Axion"],
  [/^xplay\b/i, "Axion"],
];

export const LEGACY_SERIES_REMAP: Readonly<Record<string, string>> = {
  "N-Series": "NEXG",
  "Z-Series": "ZenX",
  "I-Series": "Axino",
  "A-Series": "Axino",
  "Walpad": "WALPAD",
  "ZENX": "ZenX",
  "X-Series": "Xanon",
  "P-Series": "Olvio",
  "Xboom": "Axion",
  "Xplay": "Axion",
};

function mergeMatrixTables(target: MonthlyMatrixTable, source: MonthlyMatrixTable): MonthlyMatrixTable {
  const byYear = new Map<string, number[]>();
  for (const row of target.rows) byYear.set(row.year, [...row.months]);
  for (const row of source.rows) {
    const existing = byYear.get(row.year) ?? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 12; i++) existing[i] += row.months[i] ?? 0;
    byYear.set(row.year, existing);
  }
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
    return { year, months, total };
  });
  return {
    rows,
    totals,
    grandTotal,
    undatedCount: (target.undatedCount ?? 0) + (source.undatedCount ?? 0),
  };
}

export function remapSeriesList(seriesList: readonly SeriesMonthlyEntry[]): SeriesMonthlyEntry[] {
  const merged = new Map<string, SeriesMonthlyEntry>();
  for (const entry of seriesList) {
    const canonical = LEGACY_SERIES_REMAP[entry.series] ?? entry.series;
    const prev = merged.get(canonical);
    if (!prev) {
      merged.set(canonical, {
        series: canonical,
        repair: entry.repair,
        replacement: entry.replacement,
        activation: entry.activation,
        grandTotal: entry.grandTotal,
      });
    } else {
      const repair = mergeMatrixTables(prev.repair, entry.repair);
      const replacement = mergeMatrixTables(prev.replacement, entry.replacement);
      const activation = mergeMatrixTables(prev.activation, entry.activation);
      merged.set(canonical, {
        series: canonical,
        repair,
        replacement,
        activation,
        grandTotal: repair.grandTotal + replacement.grandTotal + activation.grandTotal,
      });
    }
  }
  return [...merged.values()].sort((a, b) => b.grandTotal - a.grandTotal || a.series.localeCompare(b.series));
}

export function extractModelSeries(
  model: string | null | undefined,
  seriesByModel?: ReadonlyMap<string, string>,
): string {
  const cleaned = (model ?? "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "Unknown";

  if (seriesByModel && seriesByModel.size > 0) {
    const mapped = seriesByModel.get(releaseDateModelKey(cleaned));
    if (mapped && mapped.trim()) return mapped.trim();
  }

  for (const [pattern, canonical] of KNOWN_SERIES_PREFIXES) {
    if (pattern.test(cleaned)) return canonical;
  }

  const firstToken = cleaned.split(/[\s(/-]+/)[0] ?? "";
  if (!firstToken) return "Unknown";

  // Pure alphabetic brand/series word (length >= 2)
  if (/^[a-zA-Z]{2,}$/.test(firstToken)) {
    if (firstToken.length <= 4 && firstToken === firstToken.toUpperCase()) {
      return firstToken;
    }
    return firstToken.charAt(0).toUpperCase() + firstToken.slice(1).toLowerCase();
  }

  // Leading letter(s) followed by digits (e.g. N27, A1100, I500, P18, X50)
  const letterPrefix = firstToken.match(/^([a-zA-Z]{1,2})\d/);
  if (letterPrefix) {
    return `${letterPrefix[1].toUpperCase()}-Series`;
  }

  return "Other";
}

type MatrixAccumulator = {
  byYear: Map<string, number[]>;
  undatedCount: number;
};

function createAccumulator(): MatrixAccumulator {
  return { byYear: new Map(), undatedCount: 0 };
}

function addCount(acc: MatrixAccumulator, ym: YearMonth | null): void {
  if (!ym) {
    acc.undatedCount += 1;
    return;
  }
  let months = acc.byYear.get(ym.year);
  if (!months) {
    months = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    acc.byYear.set(ym.year, months);
  }
  months[ym.monthIndex] += 1;
}

function finalizeMatrix(acc: MatrixAccumulator): MonthlyMatrixTable {
  const years = [...acc.byYear.keys()].sort((a, b) => b.localeCompare(a));
  const totals = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let grandTotal = 0;

  const rows: YearMonthRow[] = years.map((year) => {
    const months = acc.byYear.get(year)!;
    let total = 0;
    for (let m = 0; m < 12; m += 1) {
      total += months[m];
      totals[m] += months[m];
    }
    grandTotal += total;
    return { year, months: [...months], total };
  });

  return {
    rows,
    totals,
    grandTotal,
    undatedCount: acc.undatedCount,
  };
}

export function buildMonthlyReportTables(
  dataset: {
    repairs: readonly LocalRepairRecord[];
    replacements: readonly LocalReplacementRecord[];
    activations: readonly LocalActivationRecord[];
  },
  seriesByModel?: ReadonlyMap<string, string>,
): MonthlyReportTables {
  const repairAcc = createAccumulator();
  const replacementAcc = createAccumulator();
  const activationAcc = createAccumulator();

  const seriesAccumulators = new Map<
    string,
    {
      repair: MatrixAccumulator;
      replacement: MatrixAccumulator;
      activation: MatrixAccumulator;
    }
  >();

  // Memoize repeated model strings & date strings across hundreds of thousands of rows.
  const modelSeriesCache = new Map<string, string>();
  const yearMonthCache = new Map<string, YearMonth | null>();
  const importedOnlyDateCache = new Map<string, YearMonth | null>();

  function getSeriesCached(model: string | null | undefined): string {
    if (!model) return "Unknown";
    let cached = modelSeriesCache.get(model);
    if (cached === undefined) {
      cached = extractModelSeries(model, seriesByModel);
      if (modelSeriesCache.size < 25_000) modelSeriesCache.set(model, cached);
    }
    return cached;
  }

  function extractYearMonthCached(rawDate: string | null | undefined): YearMonth | null {
    if (!rawDate) return null;
    const text = rawDate.trim();
    if (!text) return null;
    const fastIso = fastParseIsoPrefix(text);
    if (fastIso !== undefined) return fastIso;
    let cached = yearMonthCache.get(text);
    if (cached === undefined) {
      cached = extractYearMonth(text);
      if (yearMonthCache.size < 25_000) yearMonthCache.set(text, cached);
    }
    return cached;
  }

  function extractImportedRepairDateCached(rawDate: string | null | undefined): YearMonth | null {
    if (!rawDate) return null;
    const text = rawDate.trim();
    if (!text) return null;
    const fastIso = fastParseIsoPrefix(text);
    if (fastIso !== undefined) return fastIso;
    let cached = importedOnlyDateCache.get(text);
    if (cached === undefined) {
      const iso = importedCalendarDate(text);
      if (iso) {
        const monthIndex = Number(iso.slice(5, 7)) - 1;
        cached = monthIndex >= 0 && monthIndex <= 11 ? { year: iso.slice(0, 4), monthIndex } : null;
      } else {
        cached = null;
      }
      if (importedOnlyDateCache.size < 25_000) importedOnlyDateCache.set(text, cached);
    }
    return cached;
  }

  function getSeriesAcc(series: string) {
    let entry = seriesAccumulators.get(series);
    if (!entry) {
      entry = {
        repair: createAccumulator(),
        replacement: createAccumulator(),
        activation: createAccumulator(),
      };
      seriesAccumulators.set(series, entry);
    }
    return entry;
  }

  // 1. Repairs (exclude appended replacement rows so repairs and replacements stay distinct)
  for (let i = 0; i < dataset.repairs.length; i += 1) {
    const row = dataset.repairs[i];
    if (row.replacement_id !== null) continue;
    // Fast path: if imported created_date is valid, resolveRepairCreatedDate always chooses it without SR fallback.
    let ym = extractImportedRepairDateCached(row.created_date);
    if (!ym) {
      const resolved = resolveRepairCreatedDate(row.created_date, row.sr_no);
      ym = extractYearMonthCached(resolved.value) ?? extractYearMonthCached(row.qc_end_date);
    }
    addCount(repairAcc, ym);
    const series = getSeriesCached(row.model);
    addCount(getSeriesAcc(series).repair, ym);
  }

  // 2. Replacements
  for (let i = 0; i < dataset.replacements.length; i += 1) {
    const row = dataset.replacements[i];
    const ym =
      extractYearMonthCached(row.created_date) ??
      extractYearMonthCached(row.action_date) ??
      extractYearMonthCached(row.product_receive_date) ??
      extractYearMonthCached(row.approval_date);
    addCount(replacementAcc, ym);
    const series = getSeriesCached(row.model);
    addCount(getSeriesAcc(series).replacement, ym);
  }

  // 3. Activations
  for (let i = 0; i < dataset.activations.length; i += 1) {
    const row = dataset.activations[i];
    const ym = extractYearMonthCached(row.registration_date);
    addCount(activationAcc, ym);
    const series = getSeriesCached(row.model);
    addCount(getSeriesAcc(series).activation, ym);
  }

  const repair = finalizeMatrix(repairAcc);
  const replacement = finalizeMatrix(replacementAcc);
  const activation = finalizeMatrix(activationAcc);

  const yearSet = new Set<string>();
  for (const r of repair.rows) yearSet.add(r.year);
  for (const r of replacement.rows) yearSet.add(r.year);
  for (const r of activation.rows) yearSet.add(r.year);
  const allYears = [...yearSet].sort((a, b) => b.localeCompare(a));

  const seriesList: SeriesMonthlyEntry[] = [...seriesAccumulators.entries()]
    .map(([series, acc]) => {
      const rep = finalizeMatrix(acc.repair);
      const repl = finalizeMatrix(acc.replacement);
      const act = finalizeMatrix(acc.activation);
      return {
        series,
        repair: rep,
        replacement: repl,
        activation: act,
        grandTotal: rep.grandTotal + repl.grandTotal + act.grandTotal,
      };
    })
    .filter((entry) => entry.grandTotal > 0)
    .sort((a, b) => {
      if (a.series === "Unknown" && b.series !== "Unknown") return 1;
      if (b.series === "Unknown" && a.series !== "Unknown") return -1;
      if (b.grandTotal !== a.grandTotal) return b.grandTotal - a.grandTotal;
      return a.series.localeCompare(b.series);
    });

  return {
    repair,
    replacement,
    activation,
    seriesList,
    allYears,
  };
}

function escapeCsvCell(value: string | number): string {
  const text = String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function downloadCsvFile(filename: string, rows: (string | number)[][]): void {
  const csv = rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function exportMonthlyMatrixCsv(title: string, table: MonthlyMatrixTable): void {
  const header: (string | number)[] = ["Year", ...MONTH_LABELS, "Total"];
  const body = table.rows.map((row) => [row.year, ...row.months, row.total]);
  const footer: (string | number)[] = ["Grand Total", ...table.totals, table.grandTotal];
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  downloadCsvFile(`${slug}-year-month.csv`, [header, ...body, footer]);
}

export function exportSeriesMonthlyCsv(
  rows: {
    series: string;
    metric?: string;
    year: string;
    months: number[];
    total: number;
  }[],
  includeMetricColumn: boolean,
  filenameSlug: string,
): void {
  const header: (string | number)[] = includeMetricColumn
    ? ["Series", "Metric", "Year", ...MONTH_LABELS, "Total"]
    : ["Series", "Year", ...MONTH_LABELS, "Total"];
  const body = rows.map((row) =>
    includeMetricColumn
      ? [row.series, row.metric ?? "", row.year, ...row.months, row.total]
      : [row.series, row.year, ...row.months, row.total],
  );
  downloadCsvFile(`${filenameSlug}.csv`, [header, ...body]);
}

export function parseMonthlyReportTables(raw: unknown): MonthlyReportTables | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;

  function parseMatrix(input: unknown): MonthlyMatrixTable | null {
    if (!input || typeof input !== "object") return null;
    const m = input as Record<string, unknown>;
    if (!Array.isArray(m.rows) || !Array.isArray(m.totals) || m.totals.length !== 12) return null;
    const rows: YearMonthRow[] = [];
    for (const r of m.rows) {
      if (!r || typeof r !== "object") continue;
      const rr = r as Record<string, unknown>;
      if (typeof rr.year !== "string" || !Array.isArray(rr.months) || rr.months.length !== 12) continue;
      const months = rr.months.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0));
      const total = typeof rr.total === "number" && Number.isFinite(rr.total)
        ? rr.total
        : months.reduce((sum, v) => sum + v, 0);
      rows.push({ year: rr.year, months, total });
    }
    const totals = m.totals.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0));
    const grandTotal =
      typeof m.grandTotal === "number" && Number.isFinite(m.grandTotal)
        ? m.grandTotal
        : totals.reduce((sum, v) => sum + v, 0);
    const undatedCount =
      typeof m.undatedCount === "number" && Number.isFinite(m.undatedCount) ? m.undatedCount : 0;
    return { rows, totals, grandTotal, undatedCount };
  }

  const repair = parseMatrix(obj.repair);
  const replacement = parseMatrix(obj.replacement);
  const activation = parseMatrix(obj.activation);
  if (!repair || !replacement || !activation) return undefined;

  const seriesList: SeriesMonthlyEntry[] = [];
  if (Array.isArray(obj.seriesList)) {
    for (const item of obj.seriesList) {
      if (!item || typeof item !== "object") continue;
      const s = item as Record<string, unknown>;
      if (typeof s.series !== "string" || !s.series) continue;
      const sRep = parseMatrix(s.repair);
      const sRepl = parseMatrix(s.replacement);
      const sAct = parseMatrix(s.activation);
      if (!sRep || !sRepl || !sAct) continue;
      const grandTotal =
        typeof s.grandTotal === "number" && Number.isFinite(s.grandTotal)
          ? s.grandTotal
          : sRep.grandTotal + sRepl.grandTotal + sAct.grandTotal;
      seriesList.push({
        series: s.series,
        repair: sRep,
        replacement: sRepl,
        activation: sAct,
        grandTotal,
      });
    }
  }

  const allYears = Array.isArray(obj.allYears)
    ? obj.allYears.filter((y): y is string => typeof y === "string")
    : [
        ...new Set([
          ...repair.rows.map((r) => r.year),
          ...replacement.rows.map((r) => r.year),
          ...activation.rows.map((r) => r.year),
        ]),
      ].sort((a, b) => b.localeCompare(a));

  return {
    repair,
    replacement,
    activation,
    seriesList,
    allYears,
  };
}
