"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { handsetAgeRows, handsetAgeTotals, type HandsetAgeGrouping, type HandsetAgeReport } from "../lib/handset-age-report";
import { handsetAgeThreshold } from "../lib/handset-age-thresholds";
import type { PhoneType } from "../lib/release-dates";
import { emptyReturnFilters, rankingFilter, type RankingKind, type ReturnFilters } from "../lib/report-return-filters";
import { downloadReportWorkbook, downloadTablePng, fullDetailsDownloadTable, matrixDownloadTable, rankingDownloadTable, reportPercentages, reportQuantities } from "../lib/report-downloads";
import { loadHandsetAge, loadReturnRankings } from "../lib/report-requests";
import type { ReturnRankingsReport } from "../lib/return-rankings";
import { ReportDownloadButton } from "./report-download-button";
import { ReturnDetails } from "./return-details";
import { ReturnRankingPanel } from "./return-rankings";

const monthsPerPage = 24;

type HandsetAgeDetailsProps = { model: string; phoneType: PhoneType | null; slotsUpdatedAt: string | null };
type ReportResult = {
  request: string;
  age: HandsetAgeReport | null;
  rankings: ReturnRankingsReport | null;
  error?: string;
};

export function HandsetAgeDetails(props: HandsetAgeDetailsProps) {
  const [showOrders, setShowOrders] = useState(false);
  const [showFullDetails, setShowFullDetails] = useState(false);
  const [filters, setFilters] = useState(emptyReturnFilters);
  const hasFilters = Boolean(filters.problem || filters.part);

  function selectFilter(kind: RankingKind, label: string) {
    const field = rankingFilter[kind];
    setFilters((current) => ({ ...current, [field]: current[field] === label ? "" : label }));
  }

  return (
    <div className="handset-age-details">
      {hasFilters && (
        <div className="report-active-filters" aria-label="Active report filters">
          {filters.problem && <span>Problem · {filters.problem}</span>}
          {filters.part && <span>Spare part · {filters.part}</span>}
          <button type="button" className="button secondary compact" onClick={() => setFilters(emptyReturnFilters)}>Clear filters</button>
        </div>
      )}
      <HandsetAgeTables {...props} grouping="month" filters={filters} onSelect={selectFilter} />
      <div className="handset-age-actions">
        <button type="button" className="button secondary compact"
          aria-expanded={showOrders} aria-controls={showOrders ? "report-handset-age-orders" : undefined}
          onClick={() => setShowOrders((current) => !current)}>
          {showOrders ? "Hide Handset Age by Order" : "Show Handset Age by Order"}
        </button>
        <button type="button" className="button secondary compact"
          aria-expanded={showFullDetails} aria-controls={showFullDetails ? "report-return-details" : undefined}
          onClick={() => setShowFullDetails((current) => !current)}>
          {showFullDetails ? "Hide Full Details" : "Show Full Details"}
        </button>
      </div>
      {showOrders && (
        <div id="report-handset-age-orders"><HandsetAgeTables {...props} grouping="order" filters={filters} onSelect={selectFilter} /></div>
      )}
      {showFullDetails && <ReturnDetails key={JSON.stringify([props.model, filters])} model={props.model} filters={filters} />}
    </div>
  );
}

function HandsetAgeTables({ model, phoneType, slotsUpdatedAt, grouping, filters, onSelect }: HandsetAgeDetailsProps & {
  grouping: HandsetAgeGrouping;
  filters: ReturnFilters;
  onSelect: (kind: RankingKind, label: string) => void;
}) {
  const byOrder = grouping === "order";
  const [result, setResult] = useState<ReportResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(0);
  const [picker, setPicker] = useState<RankingKind | null>(null);
  const request = JSON.stringify([model, slotsUpdatedAt, grouping, filters, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      loadHandsetAge(model, filters, grouping, controller.signal),
      byOrder ? null : loadReturnRankings(model, filters, controller.signal),
    ])
      .then(([age, rankings]) => {
        if (!controller.signal.aborted) setResult({ request, age, rankings });
      })
      .catch((problem) => {
        if (!controller.signal.aborted) {
          setResult({ request, age: null, rankings: null, error: problem.message ?? "Could not load report data." });
        }
      });
    return () => controller.abort();
  }, [model, grouping, byOrder, filters, request]);

  const pending = result?.request !== request;
  const report = result?.age ?? null;
  const rankings = result?.rankings ?? null;
  const error = !pending ? result?.error : undefined;
  const lastMonth = report?.lastMonth ?? 1;
  const hasReport = Boolean(report?.cohorts.length);
  const lastPage = Math.floor((lastMonth - 1) / monthsPerPage);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * monthsPerPage + 1;
  const end = Math.min(start + monthsPerPage - 1, lastMonth);
  const months = Array.from({ length: end - start + 1 }, (_, offset) => start + offset);
  const matrixColumns = { "--handset-month-count": months.length } as CSSProperties;
  const rows = report ? handsetAgeRows(report, months) : [];
  const totals = byOrder ? null : handsetAgeTotals(rows, months.length);

  async function downloadExcel() {
    if (pending || !report || !rankings) return;
    const [orders, fullDetails] = await Promise.all([
      loadHandsetAge(model, filters, "order"),
      fullDetailsDownloadTable(model, filters),
    ]);
    await downloadReportWorkbook(model, filters, [
      matrixDownloadTable(report, "month", "quantity", phoneType),
      matrixDownloadTable(report, "month", "cumulative", phoneType),
      rankingDownloadTable(rankings, "problems"),
      rankingDownloadTable(rankings, "parts"),
      matrixDownloadTable(orders, "order", "quantity", phoneType),
      matrixDownloadTable(orders, "order", "cumulative", phoneType),
      fullDetails,
    ]);
  }

  function rankingPanel(kind: RankingKind) {
    return <ReturnRankingPanel kind={kind} model={model} report={rankings} filters={filters} pending={pending}
      pickerOpen={picker === kind} onTogglePicker={() => setPicker((current) => current === kind ? null : kind)}
      onSelect={(label) => { setPicker(null); onSelect(kind, label); }} />;
  }

  function matrix(measure: "quantity" | "cumulative") {
    const cumulative = measure === "cumulative";
    const totalKey = cumulative ? "totalRate" : "totalReturns";
    const format = cumulative ? reportPercentages : reportQuantities;
    const showThresholds = cumulative && !byOrder;
    const title = `Handset Age ${cumulative ? "%" : "Qty"}${byOrder ? " by Order" : ""}`;
    const totalColumnHint = cumulative ? "Total return rate across all handset ages" : "Total returns across all handset ages";
    const formatTotal = (value: number | null) => value === null ? "—" : format.format(value);
    return (
      <div className="handset-age-table">
        <div className="handset-age-heading">
          <div className="handset-age-heading-title">
            <h3>{title}</h3>
            <ReportDownloadButton format="png" label={`Download ${title} PNG`} disabled={pending}
              onDownload={async () => {
                if (report) await downloadTablePng(model, filters, matrixDownloadTable(report, grouping, measure, phoneType));
              }} />
          </div>
          {showThresholds && (
            <div className="handset-age-thresholds">
              {phoneType ? (
                <>
                  <span>{phoneType} thresholds</span>
                  <span className="threshold-label"><span className="threshold-yellow" aria-hidden="true" />Yellow</span>
                  <span className="threshold-label"><span className="threshold-pink" aria-hidden="true" />Pink</span>
                </>
              ) : <span>Phone type unavailable</span>}
            </div>
          )}
        </div>
        <div className="table-scroll handset-age-scroll" tabIndex={0} role="region" aria-label={`${model} ${title}`}>
          <table aria-label={title} className={totals ? "handset-age-with-totals" : undefined} style={byOrder ? undefined : matrixColumns}>
            <thead>
              <tr>
                <th scope="col">{byOrder ? "Order" : "Activation Month"}</th>
                <th scope="col">{byOrder ? "Orders Qty" : "Activation Qty"}</th>
                {totals && <th scope="col" className="handset-age-total-column" title={totalColumnHint}>Total</th>}
                {months.map((month) => <th key={month} scope="col">{month}m</th>)}
              </tr>
              {totals && (
                <tr className="handset-age-total-row">
                  <th scope="row">Total</th>
                  <td>{reportQuantities.format(totals.activated)}</td>
                  <td>{formatTotal(totals[totalKey])}</td>
                  {totals.months.map((cell, index) => <td key={months[index]}>{formatTotal(cell[measure])}</td>)}
                </tr>
              )}
            </thead>
            <tbody>{rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                <td>{reportQuantities.format(row.activated)}</td>
                {totals && <td className="handset-age-total-column">{formatTotal(row[totalKey])}</td>}
                {row.cells.map((cell, index) => {
                  const month = months[index];
                  const value = cell[measure];
                  const display = value ? format.format(value) : "";
                  const threshold = showThresholds && phoneType
                    ? handsetAgeThreshold(phoneType, month, cell.cumulative) : null;
                  const hint = threshold ? `Reached the ${threshold.color} threshold of ${threshold.cutoff}%` : undefined;
                  return <td key={month} className={threshold ? `threshold-${threshold.color}` : undefined}
                    title={hint} aria-label={hint ? `${display}. ${hint}` : undefined}>{display}</td>;
                })}
              </tr>
            ))}</tbody>
          </table>
        </div>
      </div>
    );
  }

  let quantityTable;
  if (pending && !report) {
    quantityTable = <p className="handset-age-status" role="status">Loading handset age{byOrder ? " by order" : ""} for {model}…</p>;
  } else if (error) {
    quantityTable = (
      <div className="handset-age-status">
        <p role="alert">{error}</p>
        <button type="button" className="button secondary compact" onClick={() => setAttempt((current) => current + 1)}>Try again</button>
      </div>
    );
  } else if (!hasReport) {
    quantityTable = <p className="handset-age-status">
      {byOrder ? `No activations with an order number for ${model}.` : `No saved activation slots for ${model}.`}
    </p>;
  } else {
    quantityTable = matrix("quantity");
  }

  return (
    <div className="handset-age-details" role="region" aria-label={`${model} handset age${byOrder ? " by order" : ""}`} aria-busy={pending}>
      <div className="handset-age-toolbar">
        <p>{pending && report ? "Updating report…"
          : byOrder ? "Orders Qty counts activations in each order. Percentages are cumulative."
          : "Rows group activations by month after model release. Columns show handset age at repair. Percentages are cumulative."}</p>
        {!byOrder && <ReportDownloadButton format="excel" label={`Download ${model} report as Excel`}
          disabled={pending || !report || !rankings} onDownload={downloadExcel} />}
      </div>
      {hasReport && lastPage > 0 && (
        <div className="handset-age-pages">
          <span>Handset months {start}–{end} of {lastMonth}</span>
          <button type="button" className="button secondary compact" disabled={currentPage === 0}
            onClick={() => setPage(currentPage - 1)}>Previous months</button>
          <button type="button" className="button secondary compact" disabled={currentPage === lastPage}
            onClick={() => setPage(currentPage + 1)}>Next months</button>
        </div>
      )}
      {byOrder ? (
        <>{quantityTable}{hasReport && matrix("cumulative")}</>
      ) : (
        <>
          <div className="handset-age-matrix-layout">
            {rankingPanel("problems")}
            {quantityTable}
          </div>
          <div className="handset-age-matrix-layout">
            {rankingPanel("parts")}
            {hasReport && matrix("cumulative")}
          </div>
        </>
      )}
    </div>
  );
}
