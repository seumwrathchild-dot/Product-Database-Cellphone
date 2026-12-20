"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import { Download } from "lucide-react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import { loadMonthlyReportTablesFromFirestore } from "../lib/firestore-store";
import {
  exportMonthlyMatrixCsv,
  exportSeriesMonthlyCsv,
  MONTH_LABELS,
  remapSeriesList,
  type MonthlyMatrixTable,
  type MonthlyReportTables,
  type SeriesMonthlyEntry,
} from "../lib/monthly-report-tables";
import { useFirebaseAuth } from "./firebase-provider";

const numbers = new Intl.NumberFormat("en-US");

type TablesFetchState = {
  requestKey: string;
  tables: MonthlyReportTables | null;
  source: "snapshot" | "local" | "snapshot-missing";
  error: string;
};

type SeriesMetricView = "all" | "repair" | "replacement" | "activation";

function formatCell(value: number): string {
  return value > 0 ? numbers.format(value) : "—";
}

function YearMonthMatrixPanel({
  id,
  heading,
  subtitle,
  table,
  emptyMessage,
}: {
  id: string;
  heading: string;
  subtitle: string;
  table: MonthlyMatrixTable;
  emptyMessage: string;
}) {
  const hasRows = table.rows.length > 0;
  return (
    <section className="panel monthly-table-panel" aria-labelledby={id}>
      <div className="monthly-table-header">
        <div>
          <h2 id={id}>{heading}</h2>
          <p className="monthly-table-meta">
            <span>{subtitle}</span>
            {hasRows && (
              <>
                <span aria-hidden="true">·</span>
                <span>{numbers.format(table.grandTotal)} total rows</span>
                <span aria-hidden="true">·</span>
                <span>
                  {table.rows.length} {table.rows.length === 1 ? "year" : "years"}
                </span>
              </>
            )}
            {table.undatedCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>{numbers.format(table.undatedCount)} without valid date</span>
              </>
            )}
          </p>
        </div>
        {hasRows && (
          <button
            type="button"
            className="button secondary compact"
            onClick={() => exportMonthlyMatrixCsv(heading, table)}
          >
            <Download size={15} aria-hidden="true" /> Export CSV
          </button>
        )}
      </div>

      <div className="table-scroll monthly-table-scroll">
        <table className="monthly-matrix-table" aria-labelledby={id}>
          <thead>
            <tr>
              <th scope="col" className="monthly-col-sticky">
                Year
              </th>
              {MONTH_LABELS.map((month) => (
                <th key={month} scope="col">
                  {month}
                </th>
              ))}
              <th scope="col" className="monthly-col-total">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {!hasRows ? (
              <tr>
                <td colSpan={14}>
                  <div className="report-empty">
                    <p role="status">{emptyMessage}</p>
                  </div>
                </td>
              </tr>
            ) : (
              table.rows.map((row) => (
                <tr key={row.year}>
                  <th scope="row" className="monthly-col-sticky">
                    {row.year}
                  </th>
                  {row.months.map((count, monthIdx) => (
                    <td
                      key={MONTH_LABELS[monthIdx]}
                      className={count === 0 ? "monthly-zero" : undefined}
                      title={`${MONTH_LABELS[monthIdx]} ${row.year}: ${numbers.format(count)}`}
                    >
                      {formatCell(count)}
                    </td>
                  ))}
                  <td className="monthly-col-total">{numbers.format(row.total)}</td>
                </tr>
              ))
            )}
          </tbody>
          {hasRows && (
            <tfoot>
              <tr>
                <th scope="row" className="monthly-col-sticky">
                  Total
                </th>
                {table.totals.map((count, monthIdx) => (
                  <td key={MONTH_LABELS[monthIdx]} className={count === 0 ? "monthly-zero" : undefined}>
                    {formatCell(count)}
                  </td>
                ))}
                <td className="monthly-col-total">{numbers.format(table.grandTotal)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </section>
  );
}

type FlatSeriesRow = {
  key: string;
  series: string;
  metric: "Repair" | "Replacement" | "Activation";
  year: string;
  months: number[];
  total: number;
  isSeriesStart: boolean;
  isYearStart: boolean;
};

function getRowMonthsForYear(table: MonthlyMatrixTable, year: string): { months: number[]; total: number } {
  const found = table.rows.find((row) => row.year === year);
  if (!found) {
    return { months: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], total: 0 };
  }
  return { months: found.months, total: found.total };
}

function getSeriesYears(entry: SeriesMonthlyEntry): string[] {
  const yearSet = new Set<string>();
  for (const r of entry.repair.rows) yearSet.add(r.year);
  for (const r of entry.replacement.rows) yearSet.add(r.year);
  for (const r of entry.activation.rows) yearSet.add(r.year);
  return [...yearSet].sort((a, b) => b.localeCompare(a));
}

function SeriesWisePanel({ tables }: { tables: MonthlyReportTables }) {
  const [metricView, setMetricView] = useState<SeriesMetricView>("all");
  const [selectedSeries, setSelectedSeries] = useState<string>("all");
  const [selectedYear, setSelectedYear] = useState<string>("all");

  const remappedSeriesList = useMemo(
    () => remapSeriesList(tables.seriesList),
    [tables.seriesList],
  );

  const effectiveSeries =
    selectedSeries !== "all" && !remappedSeriesList.some((s) => s.series === selectedSeries)
      ? "all"
      : selectedSeries;
  const effectiveYear =
    selectedYear !== "all" && !tables.allYears.includes(selectedYear) ? "all" : selectedYear;

  const filteredSeries = useMemo(() => {
    if (effectiveSeries === "all") return remappedSeriesList;
    return remappedSeriesList.filter((s) => s.series === effectiveSeries);
  }, [remappedSeriesList, effectiveSeries]);

  const { rows, footerRows } = useMemo(() => {
    const out: FlatSeriesRow[] = [];
    const totalsByMetric: Record<"Repair" | "Replacement" | "Activation", number[]> = {
      Repair: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      Replacement: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      Activation: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    };
    const grandByMetric: Record<"Repair" | "Replacement" | "Activation", number> = {
      Repair: 0,
      Replacement: 0,
      Activation: 0,
    };

    const metricsToShow: ("Repair" | "Replacement" | "Activation")[] =
      metricView === "all"
        ? ["Repair", "Replacement", "Activation"]
        : metricView === "repair"
          ? ["Repair"]
          : metricView === "replacement"
            ? ["Replacement"]
            : ["Activation"];

    for (const entry of filteredSeries) {
      const seriesYears = getSeriesYears(entry).filter(
        (year) => effectiveYear === "all" || year === effectiveYear,
      );
      let firstRowForSeries = true;

      for (const year of seriesYears) {
        const yearRows: FlatSeriesRow[] = [];
        let yearHasAnyValue = false;

        for (const metric of metricsToShow) {
          const table =
            metric === "Repair"
              ? entry.repair
              : metric === "Replacement"
                ? entry.replacement
                : entry.activation;
          const data = getRowMonthsForYear(table, year);
          if (data.total > 0) yearHasAnyValue = true;

          // In single-metric mode skip years where that specific metric has 0 rows.
          if (metricView !== "all" && data.total === 0) continue;

          for (let m = 0; m < 12; m += 1) {
            totalsByMetric[metric][m] += data.months[m];
          }
          grandByMetric[metric] += data.total;

          yearRows.push({
            key: `${entry.series}|${year}|${metric}`,
            series: entry.series,
            metric,
            year,
            months: data.months,
            total: data.total,
            isSeriesStart: false,
            isYearStart: false,
          });
        }

        if (!yearRows.length || (metricView === "all" && !yearHasAnyValue)) continue;
        yearRows[0].isYearStart = true;
        if (firstRowForSeries) {
          yearRows[0].isSeriesStart = true;
          firstRowForSeries = false;
        }
        out.push(...yearRows);
      }
    }

    const footer = metricsToShow.map((metric) => ({
      metric,
      months: totalsByMetric[metric],
      total: grandByMetric[metric],
    }));

    return { rows: out, footerRows: footer };
  }, [filteredSeries, metricView, effectiveYear]);

  const includeMetricColumn = metricView === "all";
  const columnCount = includeMetricColumn ? 16 : 15;

  function handleExportCsv() {
    const slugParts = ["series-wise", metricView === "all" ? "repair-replacement-activation" : metricView];
    if (effectiveSeries !== "all") {
      slugParts.push(effectiveSeries.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    }
    if (effectiveYear !== "all") {
      slugParts.push(effectiveYear);
    }
    const exportRows = [
      ...rows.map((r) => ({
        series: r.series,
        metric: r.metric,
        year: r.year,
        months: r.months,
        total: r.total,
      })),
      ...footerRows.map((f) => ({
        series: "Grand Total",
        metric: f.metric,
        year: effectiveYear === "all" ? "All Years" : effectiveYear,
        months: f.months,
        total: f.total,
      })),
    ];
    exportSeriesMonthlyCsv(exportRows, includeMetricColumn, slugParts.join("-"));
  }

  return (
    <section className="panel monthly-table-panel" aria-labelledby="series-monthly-table-heading">
      <div className="monthly-table-header">
        <div>
          <h2 id="series-monthly-table-heading">4. Series-wise Repair, Replacement and Activation</h2>
          <p className="monthly-table-meta">
            <span>Grouped by model series with years in rows and months in columns</span>
            {remappedSeriesList.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {numbers.format(filteredSeries.length)} of {numbers.format(remappedSeriesList.length)} series
                </span>
              </>
            )}
          </p>
        </div>
        {rows.length > 0 && (
          <button type="button" className="button secondary compact" onClick={handleExportCsv}>
            <Download size={15} aria-hidden="true" /> Export CSV
          </button>
        )}
      </div>

      <div className="series-toolbar" role="region" aria-label="Series table filters">
        <div className="reports-segmented" role="group" aria-label="Metric view">
          {(
            [
              ["all", "All 3"],
              ["repair", "Repair"],
              ["replacement", "Replacement"],
              ["activation", "Activation"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`reports-segment-btn${metricView === value ? " is-active" : ""}`}
              aria-pressed={metricView === value}
              onClick={() => setMetricView(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="series-select-group">
          <label className="series-select-field">
            <span>Series</span>
            <select
              value={effectiveSeries}
              onChange={(event) => setSelectedSeries(event.target.value)}
            >
              <option value="all">All series ({numbers.format(remappedSeriesList.length)})</option>
              {remappedSeriesList.map((entry) => (
                <option key={entry.series} value={entry.series}>
                  {entry.series} ({numbers.format(entry.grandTotal)})
                </option>
              ))}
            </select>
          </label>
          <label className="series-select-field">
            <span>Year</span>
            <select
              value={effectiveYear}
              onChange={(event) => setSelectedYear(event.target.value)}
            >
              <option value="all">All years</option>
              {tables.allYears.map((year) => (
                <option key={year} value={year}>
                  {year}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="table-scroll monthly-table-scroll">
        <table className="monthly-matrix-table series-matrix-table" aria-labelledby="series-monthly-table-heading">
          <thead>
            <tr>
              <th scope="col" className="monthly-col-sticky monthly-col-series">
                Series
              </th>
              <th scope="col" className="monthly-col-year">
                Year
              </th>
              {includeMetricColumn && (
                <th scope="col" className="monthly-col-metric">
                  Type
                </th>
              )}
              {MONTH_LABELS.map((month) => (
                <th key={month} scope="col">
                  {month}
                </th>
              ))}
              <th scope="col" className="monthly-col-total">
                Total
              </th>
            </tr>
          </thead>
          <tbody>
            {!rows.length ? (
              <tr>
                <td colSpan={columnCount}>
                  <div className="report-empty">
                    <p role="status">
                      {remappedSeriesList.length === 0
                        ? "No dated Repair, Replacement, or Activation records are loaded yet."
                        : "No rows match the selected series, year, and metric filters."}
                    </p>
                  </div>
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr
                  key={row.key}
                  className={
                    row.isSeriesStart
                      ? "series-group-start"
                      : row.isYearStart && includeMetricColumn
                        ? "series-year-start"
                        : undefined
                  }
                >
                  <th scope="row" className="monthly-col-sticky monthly-col-series">
                    {row.isSeriesStart || !includeMetricColumn ? (
                      row.series
                    ) : (
                      <span className="series-repeat-muted">{row.series}</span>
                    )}
                  </th>
                  <td className="monthly-col-year">
                    {row.isYearStart ? row.year : <span className="series-repeat-muted">{row.year}</span>}
                  </td>
                  {includeMetricColumn && (
                    <td className={`monthly-col-metric metric-${row.metric.toLowerCase()}`}>
                      {row.metric}
                    </td>
                  )}
                  {row.months.map((count, monthIdx) => (
                    <td
                      key={MONTH_LABELS[monthIdx]}
                      className={count === 0 ? "monthly-zero" : undefined}
                      title={`${row.series} · ${row.metric} · ${MONTH_LABELS[monthIdx]} ${row.year}: ${numbers.format(count)}`}
                    >
                      {formatCell(count)}
                    </td>
                  ))}
                  <td className="monthly-col-total">{numbers.format(row.total)}</td>
                </tr>
              ))
            )}
          </tbody>
          {rows.length > 0 && (
            <tfoot>
              {footerRows.map((footer, idx) => (
                <tr key={footer.metric}>
                  <th scope="row" className="monthly-col-sticky monthly-col-series">
                    {idx === 0 ? "Total" : ""}
                  </th>
                  <td className="monthly-col-year">
                    {idx === 0 ? (effectiveYear === "all" ? "All" : effectiveYear) : ""}
                  </td>
                  {includeMetricColumn && (
                    <td className={`monthly-col-metric metric-${footer.metric.toLowerCase()}`}>
                      {footer.metric}
                    </td>
                  )}
                  {footer.months.map((count, monthIdx) => (
                    <td key={MONTH_LABELS[monthIdx]} className={count === 0 ? "monthly-zero" : undefined}>
                      {formatCell(count)}
                    </td>
                  ))}
                  <td className="monthly-col-total">{numbers.format(footer.total)}</td>
                </tr>
              ))}
            </tfoot>
          )}
        </table>
      </div>
    </section>
  );
}

export function ReportTables({
  active,
  revision,
  snapshotRevision,
  snapshotHydrated,
}: {
  active: boolean;
  revision: number;
  snapshotRevision: number;
  snapshotHydrated: boolean;
}) {
  const { uid } = useFirebaseAuth();
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${uid ?? ""}|${revision}|${snapshotRevision}|${attempt}`;
  const [fetchState, setFetchState] = useState<TablesFetchState | null>(null);

  useEffect(() => {
    if (!active || !uid || !snapshotHydrated) return;
    let cancelled = false;
    loadMonthlyReportTablesFromFirestore(uid)
      .then((result) => {
        if (!cancelled) {
          setFetchState({
            requestKey,
            tables: result.tables,
            source: result.source,
            error: "",
          });
        }
      })
      .catch((problem) => {
        if (!cancelled) {
          setFetchState({
            requestKey,
            tables: null,
            source: "local",
            error: formatFirestoreErrorMessage(problem, "Could not calculate monthly report tables."),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, uid, snapshotHydrated, requestKey]);

  const loading = active && (!snapshotHydrated || fetchState?.requestKey !== requestKey);
  const error = fetchState?.requestKey === requestKey ? fetchState.error : "";
  const tables = fetchState?.requestKey === requestKey ? fetchState.tables : null;
  const source = fetchState?.requestKey === requestKey ? fetchState.source : "local";

  if (loading) {
    return (
      <section className="panel monthly-table-panel" aria-busy="true">
        <div className="report-empty">
          <p role="status">Calculating year-by-month tables…</p>
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className="panel monthly-table-panel">
        <div className="report-empty">
          <p role="alert">{error}</p>
          <button
            type="button"
            className="button secondary compact"
            onClick={() => setAttempt((current) => current + 1)}
          >
            Try again
          </button>
        </div>
      </section>
    );
  }

  if (!tables && source === "snapshot-missing") {
    return (
      <section className="panel monthly-table-panel">
        <div className="report-empty">
          <p role="status">
            This Google Drive snapshot was created before monthly tables were added. Re-save the snapshot from a computer with loaded data (or switch to live local data) to view the 4 Year × Month tables.
          </p>
        </div>
      </section>
    );
  }

  const safeTables: MonthlyReportTables = tables ?? {
    repair: { rows: [], totals: new Array(12).fill(0), grandTotal: 0, undatedCount: 0 },
    replacement: { rows: [], totals: new Array(12).fill(0), grandTotal: 0, undatedCount: 0 },
    activation: { rows: [], totals: new Array(12).fill(0), grandTotal: 0, undatedCount: 0 },
    seriesList: [],
    allYears: [],
  };

  return (
    <Fragment>
      <YearMonthMatrixPanel
        id="repair-monthly-table-heading"
        heading="1. Repair Table"
        subtitle="Count of repair records by Created Date (excludes appended replacements)"
        table={safeTables.repair}
        emptyMessage="No dated repair records loaded yet. Load Repair workbooks in Quick Loading or Data Loading."
      />
      <YearMonthMatrixPanel
        id="replacement-monthly-table-heading"
        heading="2. Replacement Table"
        subtitle="Count of replacement records by Created / Action Date"
        table={safeTables.replacement}
        emptyMessage="No dated replacement records loaded yet. Load Replacement workbooks in Quick Loading or Data Loading."
      />
      <YearMonthMatrixPanel
        id="activation-monthly-table-heading"
        heading="3. Activation Table"
        subtitle="Count of activated handsets by Registration Date"
        table={safeTables.activation}
        emptyMessage="No dated activation records loaded yet. Load Activation workbooks in Quick Loading or Data Loading."
      />
      <SeriesWisePanel tables={safeTables} />
    </Fragment>
  );
}
