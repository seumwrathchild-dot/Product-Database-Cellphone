"use client";

import { useEffect, useState } from "react";
import { returnDetailColumns, returnDetailPageSize, type ReturnDetailsPage } from "../lib/return-details";
import { loadReturnDetails } from "../lib/report-requests";
import type { ReturnFilters } from "../lib/report-return-filters";

type LoadResult = { page: ReturnDetailsPage; error?: never } | { page?: never; error: string };

export function ReturnDetails({ model, filters }: { model: string; filters: ReturnFilters }) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [result, setResult] = useState<LoadResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const cursor = cursors[cursors.length - 1];

  useEffect(() => {
    const controller = new AbortController();
    loadReturnDetails(model, filters, cursor, { signal: controller.signal })
      .then((page) => {
        if (!controller.signal.aborted) setResult({ page });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ error: error instanceof Error ? error.message : "Could not load full details." });
        }
      });
    return () => controller.abort();
  }, [model, filters, cursor, attempt]);

  function changePage(nextCursors: (string | null)[]) {
    setResult(null);
    setCursors(nextCursors);
  }

  const page = result?.page;
  const firstRow = (cursors.length - 1) * returnDetailPageSize + 1;
  const next = page?.next;

  return (
    <section id="report-return-details" className="handset-age-table report-return-details"
      aria-labelledby="report-return-details-title" aria-busy={!result}>
      <h3 id="report-return-details-title">Repair + Replacement Details</h3>
      {!result && <p className="return-details-status" role="status">Loading full details for {model}…</p>}
      {result?.error && (
        <div className="return-details-status">
          <p role="alert">{result.error}</p>
          <button type="button" className="button secondary compact" onClick={() => {
            setResult(null);
            setAttempt((current) => current + 1);
          }}>Try again</button>
        </div>
      )}
      {page?.rows.length === 0 && (
        <p className="return-details-status" role="status">No repair or replacement records match this report.</p>
      )}
      {page && page.rows.length > 0 && (
        <div className="table-scroll return-details-scroll" tabIndex={0}
          role="region" aria-label={`${model} repair and replacement records`}>
          <table aria-label="Repair + Replacement Details">
            <thead>
              <tr>{returnDetailColumns.map(([key, label]) => <th key={key} scope="col">{label}</th>)}</tr>
            </thead>
            <tbody>{page.rows.map((row) => (
              <tr key={`${row.record_type}-${row.id}`}>
                <th scope="row" className="identifier">{row.sr_no || "—"}</th>
                {returnDetailColumns.slice(1).map(([key]) => <td key={key}>{row[key] || "—"}</td>)}
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {(next || cursors.length > 1) && (
        <div className="handset-age-pages return-details-pages">
          {page && page.rows.length > 0 && <span role="status">Records {firstRow}–{firstRow + page.rows.length - 1}</span>}
          <button type="button" className="button secondary compact" disabled={!result || cursors.length === 1}
            onClick={() => changePage(cursors.slice(0, -1))}>Previous</button>
          <button type="button" className="button secondary compact" disabled={!next}
            onClick={() => { if (next) changePage([...cursors, next]); }}>Next</button>
        </div>
      )}
    </section>
  );
}
