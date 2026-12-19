"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { downloadTablePng, rankingDownloadTable, rankingTitles, reportPercentages, reportQuantities } from "../lib/report-downloads";
import { rankingFilter, type RankingKind, type ReturnFilters } from "../lib/report-return-filters";
import { loadRankingChoices } from "../lib/report-requests";
import type { ReturnRanking, ReturnRankingsReport } from "../lib/return-rankings";
import { ReportDownloadButton } from "./report-download-button";

function RankingPicker({ model, kind, filters, onSelect, onClose }: {
  model: string;
  kind: RankingKind;
  filters: ReturnFilters;
  onSelect: (value: string) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim();
  const request = JSON.stringify([model, kind, filters, query]);
  const [state, setState] = useState<{ request: string; choices?: ReturnRanking[]; error?: string } | null>(null);
  const choices = state?.request === request ? state.choices : undefined;
  const error = state?.request === request ? state.error : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const delay = setTimeout(() => {
      loadRankingChoices(model, filters, kind, query, controller.signal)
      .then(({ choices }) => {
        if (!controller.signal.aborted) setState({ request, choices });
      })
      .catch((problem) => {
        if (!controller.signal.aborted) setState({ request, error: problem.message ?? "Could not load filter choices." });
      });
    }, query ? 200 : 0);
    return () => {
      clearTimeout(delay);
      controller.abort();
    };
  }, [model, filters, kind, query, request]);

  const label = kind === "problems" ? "Search problem categories" : "Search spare parts";
  return (
    <div id={`report-pick-${kind}`} className="report-ranking-picker" onKeyDown={(event) => {
      if (event.key === "Escape") onClose();
    }}>
      <input type="search" placeholder={label} aria-label={label} value={search} autoFocus
        onChange={(event) => setSearch(event.target.value)} />
      {error ? <p role="alert">{error}</p> : !choices ? <p role="status">Loading choices…</p>
        : !choices.length ? <p role="status">No matching choices.</p>
        : <ul>{choices.map(({ label, count }) => (
          <li key={label}>
            <button type="button" aria-pressed={filters[rankingFilter[kind]] === label} onClick={() => onSelect(label)}>
              <span>{label}</span><span>{reportQuantities.format(count)}</span>
            </button>
          </li>
        ))}</ul>}
    </div>
  );
}

export function ReturnRankingPanel({ kind, model, report, filters, pending, pickerOpen, onTogglePicker, onSelect }: {
  kind: RankingKind;
  model: string;
  report: ReturnRankingsReport | null;
  filters: ReturnFilters;
  pending: boolean;
  pickerOpen: boolean;
  onTogglePicker: () => void;
  onSelect: (value: string) => void;
}) {
  const title = rankingTitles[kind];
  const trigger = useRef<HTMLButtonElement>(null);

  function select(label: string) {
    onSelect(label);
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <section className="handset-age-table return-ranking" aria-label={title}>
      <div className="return-ranking-heading">
        <h3><button ref={trigger} type="button" className="return-ranking-trigger" aria-expanded={pickerOpen}
          aria-controls={pickerOpen ? `report-pick-${kind}` : undefined} onClick={onTogglePicker}>
          {title} <ChevronDown size={15} aria-hidden="true" />
        </button></h3>
        <ReportDownloadButton format="png" label={`Download ${title} PNG`}
          disabled={pending || !report?.[kind].length}
          onDownload={async () => { if (report) await downloadTablePng(model, filters, rankingDownloadTable(report, kind)); }} />
      </div>
      {pickerOpen && <RankingPicker model={model} filters={filters} kind={kind} onSelect={select} onClose={() => {
        onTogglePicker();
        trigger.current?.focus({ preventScroll: true });
      }} />}
      {!report ? <p className="return-ranking-status" role="status">{pending ? "Loading…" : "Unavailable"}</p>
        : !report[kind].length ? <p className="return-ranking-status">No entries for {model}.</p>
        : (
          <div className="table-scroll return-ranking-scroll" tabIndex={0} role="region" aria-label={`${title} for ${model}`}>
            <table aria-label={title}>
              <thead>
                <tr>
                  <th scope="col">{kind === "problems" ? "Category" : "Spare part"}</th>
                  <th scope="col" aria-label="Service-ticket count" title="Service-ticket count">SRs</th>
                  <th scope="col" aria-label="Percentage of activations" title="Percentage of activations">Act. %</th>
                  <th scope="col" aria-label="Percentage of service-ticket rows" title="Percentage of service-ticket rows">SR %</th>
                </tr>
              </thead>
              <tbody>
                {report[kind].map(({ label, count }) => (
                  <tr key={label}>
                    <th scope="row"><button type="button" className="return-ranking-choice" disabled={pending}
                      aria-pressed={filters[rankingFilter[kind]] === label} onClick={() => select(label)}>{label}</button></th>
                    <td>{reportQuantities.format(count)}</td>
                    <td>{report.activationTotal > 0 ? reportPercentages.format(count / report.activationTotal) : "—"}</td>
                    <td>{reportPercentages.format(count / report.srTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}
