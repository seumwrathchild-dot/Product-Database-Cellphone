"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import { FileSpreadsheet, Search, Table2, X } from "lucide-react";
import { activationFields, activationVisibleFields, fields, type ImportKind, replacementFields, replacementVisibleFields, slotFields, type WorkbookRow, visibleFields } from "../lib/fields";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import { readWorkbookRowsFromFirestore } from "../lib/firestore-store";
import type { RecordFilters } from "../lib/record-filters";
import type { RepairCreatedDate } from "../lib/repair-created-date";
import { useFirebaseAuth } from "./firebase-provider";

type WorkbookPage = { rows: WorkbookRow[]; next: number | null };

const activationLeadingColumns = [
  "sr_no", "created_date", "registration_date", "release_date", "activation_slot", "repair_slot",
] as const;
const remainingActivationColumns = activationVisibleFields.filter((key) => key !== "registration_date");

export const panels = {
  repair: {
    name: "Repair", columns: fields, visible: visibleFields,
    searchHint: "SR No, barcode, or model", rowLabel: "sr_no",
  },
  activation: {
    name: "Activation", columns: activationFields, visible: activationVisibleFields,
    searchHint: "Barcode, model, or order", rowLabel: "barcode_1",
  },
  replacement: {
    name: "Replacement", columns: replacementFields, visible: replacementVisibleFields,
    searchHint: "SR No, barcode, new IMEI, or model", rowLabel: "sr_no",
  },
} as const;

function CreatedDateCell({ date }: { date: RepairCreatedDate }) {
  const note = date.mismatch ? "Date mismatch"
    : date.source === "sr" ? "From SR No."
    : date.source === "missing" ? "No valid date"
    : date.srIssue === "calendar" ? "Invalid SR date"
    : null;
  return (
    <>
      {date.value ?? "—"}
      {note && <span className={date.source === "sr" ? "created-date-note" : "created-date-note created-date-warning"}>{note}</span>}
    </>
  );
}

const srIssues = {
  missing: "SR No. is blank.",
  length: "SR No. does not contain 10 or 11 digits.",
  calendar: "SR No. contains an invalid calendar date.",
};

function CreatedDateDetails({ date }: { date: RepairCreatedDate }) {
  return (
    <>
      <div><dt>Created Date used</dt><dd><CreatedDateCell date={date} /></dd></div>
      <div><dt>Date from SR No.</dt><dd>{date.srDate ?? "—"}</dd></div>
      {date.invalidImported && <div><dt>Imported date issue</dt><dd>Imported Created Date is invalid.</dd></div>}
      {date.srIssue && <div><dt>SR date issue</dt><dd>{srIssues[date.srIssue]}</dd></div>}
    </>
  );
}

type FetchState = {
  requestKey: string;
  page: WorkbookPage;
  error: string;
};

export function WorkbookTable({ kind, refresh = 0, externalRevision = 0, filters, fillCreatedDates = false, mergeRepair = false, initiallyOpen }: {
  kind: ImportKind;
  refresh?: number;
  externalRevision?: number;
  filters?: RecordFilters;
  fillCreatedDates?: boolean;
  mergeRepair?: boolean;
  initiallyOpen?: boolean;
}) {
  const { uid } = useFirebaseAuth();
  const { name, columns, visible, searchHint, rowLabel } = panels[kind];
  const filteredRepair = kind === "repair" && Boolean(filters);
  const heading = `${name} ${filteredRepair ? "Filter" : "Table"}`;
  const panelId = filteredRepair ? "repair-filtered" : kind;
  const labels: Record<string, string> = {
    ...Object.fromEntries(columns), ...Object.fromEntries(slotFields),
    registration_date: "Registration Date", release_date: "Release Date",
    sr_no: "SR No", created_date: "Created Date", problems: "Problems",
  };
  const baseColumns = filters
    ? visible.flatMap((key) => key === "model" ? [key, "release_date" as const] : [key])
    : visible;
  const displayedColumns = kind === "activation"
    ? [...activationLeadingColumns, ...remainingActivationColumns, ...(mergeRepair ? ["problems"] as const : []), "age_slot"] as const
    : baseColumns;
  const details = useRef<HTMLDialogElement>(null);
  const [search, setSearch] = useState("");
  const [queryText, setQueryText] = useState("");
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const [revision, setRevision] = useState(0);
  const [tableOpen, setTableOpen] = useState(initiallyOpen ?? Boolean(filters));
  const [selected, setSelected] = useState<WorkbookRow | null>(null);
  const cursor = cursors.at(-1) ?? null;

  const requestKey = JSON.stringify([uid, kind, queryText, cursor, revision, refresh, externalRevision, filters, fillCreatedDates, mergeRepair]);
  const [fetchState, setFetchState] = useState<FetchState | null>(null);

  useEffect(() => {
    if (!tableOpen || !uid) return;
    let cancelled = false;
    readWorkbookRowsFromFirestore(uid, kind, {
      query: queryText,
      filters,
      includeReleaseDate: Boolean(filters || mergeRepair),
      fillCreatedDate: fillCreatedDates,
      before: cursor,
    })
      .then((page) => {
        if (!cancelled) setFetchState({ requestKey, page, error: "" });
      })
      .catch((error) => {
        if (!cancelled) {
          setFetchState({
            requestKey,
            page: { rows: [], next: null },
            error: formatFirestoreErrorMessage(error, `Could not load ${kind} records.`),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tableOpen, uid, kind, queryText, cursor, filters, fillCreatedDates, mergeRepair, requestKey]);

  const loading = tableOpen && fetchState?.requestKey !== requestKey;
  const result = fetchState?.requestKey === requestKey ? fetchState.page : { rows: [], next: null };
  const loadError = fetchState?.requestKey === requestKey ? fetchState.error : "";

  function submitSearch(event: FormEvent) {
    event.preventDefault();
    setCursors([null]);
    setQueryText(search.trim());
  }

  function renderCell(row: WorkbookRow, key: typeof displayedColumns[number]) {
    if (kind === "activation" && key === "created_date") {
      return row.matched_repair ? <CreatedDateCell date={row.matched_repair.created_date_resolution} /> : "";
    }
    if (kind === "activation" && (key === "sr_no" || key === "problems")) return row.matched_repair?.[key] ?? "";
    if (key === "created_date" && row.created_date_resolution) return <CreatedDateCell date={row.created_date_resolution} />;
    return row[key] ?? (key === "release_date" || key.endsWith("_slot") ? "" : "—");
  }

  return (
    <>
      <section className="panel repair-panel" aria-labelledby={`${panelId}-table-heading`}>
          <div className="table-top">
            <div className="table-title">
              <h2 id={`${panelId}-table-heading`}><Table2 size={21} /> {heading}</h2>
              <button className="button secondary compact" aria-expanded={tableOpen} aria-controls={`${panelId}-table-content`}
                onClick={() => setTableOpen(!tableOpen)}>
                {tableOpen ? "See Less" : "See More"}
              </button>
            </div>
            {tableOpen && (
              <form className="search" onSubmit={submitSearch}>
                <Search size={17} />
                <input aria-label={`Search ${kind} by ${searchHint.toLowerCase()}`} placeholder={searchHint} value={search} maxLength={120} onChange={(event) => setSearch(event.target.value)} />
                <button className="button secondary" type="submit">Search</button>
              </form>
            )}
          </div>
          <div id={`${panelId}-table-content`} hidden={!tableOpen} className="table-scroll" aria-busy={loading}>
            <table>
              <thead><tr>{displayedColumns.map((key) => <th key={key} scope="col">{labels[key]}</th>)}<th scope="col">Details</th></tr></thead>
              <tbody>
                {!loading && !loadError && result.rows.map((row) => (
                  <tr key={row.id}>
                    {displayedColumns.map((key) => (
                      <td className={key === "sr_no" || key.startsWith("barcode") || key === "new_imei" ? "identifier" : undefined} key={key}>
                        {renderCell(row, key)}
                      </td>
                    ))}
                    <td><button className="button secondary compact" onClick={() => { setSelected(row); details.current?.showModal(); }} aria-label={`View ${kind} ${row[rowLabel] ?? row.id}`}>View</button></td>
                  </tr>
                ))}
                {(loading || loadError || !result.rows.length) && (
                  <tr><td colSpan={displayedColumns.length + 1}><div className="empty">
                    {loading ? `Loading ${kind} records…` : loadError ? (
                      <><p role="alert">{loadError}</p><button className="button secondary" onClick={() => setRevision((current) => current + 1)}>Try again</button></>
                    ) : filters ? "No records match these filters." : queryText ? "No records match your search." : (
                      <><FileSpreadsheet size={25} /><strong>No {kind} records yet</strong><span>Use Add Folders to start your first import.</span></>
                    )}
                  </div></td></tr>
                )}
              </tbody>
            </table>
          </div>
          {tableOpen && !loading && !loadError && !!result.rows.length && (
            <div className="pagination">
              <span>Page {cursors.length} · {result.rows.length} records{mergeRepair && ` · ${result.rows.filter((row) => row.matched_repair).length} with a repair match`}</span>
              <button className="button secondary" disabled={cursors.length === 1} onClick={() => setCursors((old) => old.slice(0, -1))}>Previous</button>
              <button className="button secondary" disabled={!result.next} onClick={() => setCursors((old) => [...old, result.next])}>Next</button>
            </div>
          )}
      </section>
      <dialog ref={details} onClose={() => setSelected(null)} aria-labelledby={`${panelId}-detail-heading`}>
      {selected && <>
          <header className="detail-header"><h2 id={`${panelId}-detail-heading`}>{name} details</h2><button className="icon-button" aria-label="Close details" onClick={() => details.current?.close()}><X size={21} /></button></header>
          <dl className="detail-grid">
            {kind === "repair" && <div><dt>Record source</dt><dd>{selected.replacement_id ? "Replacement Table" : "Repair import"}</dd></div>}
            {selected.created_date_resolution && <CreatedDateDetails date={selected.created_date_resolution} />}
            {columns.map(([key]) => <div key={key}><dt>{key === "created_date" && selected.created_date_resolution ? "Imported Created Date" : labels[key]}</dt><dd>{selected[key] ?? "—"}</dd></div>)}
            {mergeRepair && selected.matched_repair && selected.activation_model !== selected.model &&
              <div><dt>Original Activation Model</dt><dd>{selected.activation_model ?? "—"}</dd></div>}
            {(kind === "activation" || filters) && <div><dt>Release Date</dt><dd>{selected.release_date ?? ""}</dd></div>}
            {kind === "activation" && slotFields.map(([key, label]) => (
              <div key={key}><dt>{label}</dt><dd>{selected[key] ?? ""}</dd></div>
            ))}
            <div><dt>Source file</dt><dd>{selected.source_path}</dd></div>
            {selected.source_sheet && <div><dt>Worksheet</dt><dd>{selected.source_sheet}</dd></div>}
            <div><dt>Worksheet row</dt><dd>{selected.source_row}</dd></div>
          </dl>
          {mergeRepair && (
            <section className="matched-repair-details" aria-label="Matched Repair">
              <h3>Matched Repair</h3>
              {selected.matched_repair ? (
                <dl className="detail-grid">
                  <div><dt>Record source</dt><dd>{selected.matched_repair.replacement_id ? "Replacement Table" : "Repair import"}</dd></div>
                  <CreatedDateDetails date={selected.matched_repair.created_date_resolution} />
                  {fields.filter(([key]) => key !== "barcode" && key !== "model").map(([key, label]) => (
                    <div key={key}><dt>{key === "created_date" ? "Imported Created Date" : label}</dt><dd>{selected.matched_repair?.[key] ?? "—"}</dd></div>
                  ))}
                  <div><dt>Repair source file</dt><dd>{selected.matched_repair.source_path}</dd></div>
                  <div><dt>Repair worksheet row</dt><dd>{selected.matched_repair.source_row}</dd></div>
                </dl>
              ) : <p>No repair match is saved for this activation.</p>}
            </section>
          )}
      </>}
      </dialog>
    </>
  );
}
