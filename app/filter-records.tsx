"use client";

import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { CalendarCheck2, ListFilter, Merge } from "lucide-react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  loadFilterOptionsFromFirestore,
  runActivationRepairMergeInFirestore,
  saveWorkflowToFirestore,
} from "../lib/firestore-store";
import { emptyFilters, filterInputLimit, type MergeProgress, type RecordFilters, type SavedWorkflow, type WorkflowSettings } from "../lib/record-filters";
import { useFirebaseAuth } from "./firebase-provider";
import { WorkbookTable } from "./workbook-table";
import { StepUpdated } from "./step-updated";
import { Slots } from "./slots";

type Options = { models: string[]; orders: string[] };

const fields = [
  { key: "model", label: "Model", placeholder: "All models", list: "filter-model-options" },
  { key: "order", label: "Activation order", placeholder: "All orders", list: "filter-order-options" },
  { key: "problem", label: "Repair problem category", placeholder: "All categories" },
  { key: "part", label: "Repair spare part", placeholder: "All spare parts" },
] as const;
const numbers = new Intl.NumberFormat("en-US");

export function FilterRecords({ refresh, workflow, onWorkflowChange, children }: {
  refresh: number;
  workflow: SavedWorkflow | null;
  onWorkflowChange: (workflow: SavedWorkflow) => void;
  children?: ReactNode;
}) {
  const { uid } = useFirebaseAuth();
  const [draft, setDraft] = useState<RecordFilters>(workflow?.filters ?? emptyFilters);
  const [run, setRun] = useState(0);
  const [showOptions, setShowOptions] = useState(false);
  const [options, setOptions] = useState<Options>({ models: [], orders: [] });
  const [optionsError, setOptionsError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeFinished, setMergeFinished] = useState(false);
  const [mergeProgress, setMergeProgress] = useState<MergeProgress | null>(workflow?.mergeProgress ?? null);
  const [saveError, setSaveError] = useState("");
  const applied = workflow?.filters;
  const createdDatesEnabled = workflow?.createdDatesEnabled ?? false;
  const mergeEnabled = workflow?.mergeEnabled ?? false;
  const progressText = mergeProgress
    ? `${numbers.format(mergeProgress.checked)} of ${numbers.format(mergeProgress.total)} activation rows checked`
    : merging ? "Counting activation rows…" : "Merge paused";

  useEffect(() => {
    if (!showOptions || !uid) return;
    let cancelled = false;
    loadFilterOptionsFromFirestore(uid)
      .then((data) => {
        if (!cancelled) {
          setOptions(data);
          setOptionsError(false);
        }
      })
      .catch(() => {
        if (!cancelled) setOptionsError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [showOptions, refresh, uid]);

  function apply(event: FormEvent) {
    event.preventDefault();
    void save({ filters: draft, createdDatesEnabled, mergeEnabled }, true);
  }

  async function save(next: WorkflowSettings, applyFilters = false) {
    if (saving || !uid) return;
    setSaving(true);
    setSaveError("");
    try {
      const saved = await saveWorkflowToFirestore(uid, next, applyFilters);
      onWorkflowChange(saved);
      setRun((current) => current + 1);
    } catch (problem) {
      setSaveError(formatFirestoreErrorMessage(problem, "Could not save your settings."));
    } finally {
      setSaving(false);
    }
  }

  async function merge() {
    if (merging || saving || !uid) return;
    setMerging(true);
    setMergeFinished(false);
    setMergeProgress(workflow?.mergeProgress ?? null);
    setSaveError("");
    try {
      const result = await runActivationRepairMergeInFirestore(uid, (nextWorkflow, nextProgress) => {
        onWorkflowChange(nextWorkflow);
        setMergeProgress(nextProgress);
      });
      if (result.blocked) {
        throw new Error("Finish calculating slots before running the repair merge.");
      }
      if (!result.workflow) {
        throw new Error("Could not save repair matches.");
      }
      setMergeProgress(result.completed ?? null);
      onWorkflowChange(result.workflow);
      setMergeFinished(true);
    } catch (problem) {
      setSaveError(formatFirestoreErrorMessage(problem, "Could not save repair matches."));
    } finally {
      setMerging(false);
    }
  }

  function clear() {
    setDraft(emptyFilters);
    if (applied) void save({ filters: emptyFilters, createdDatesEnabled, mergeEnabled }, true);
  }

  return (
    <div className="workbook-panel">
      <section className="panel import-panel" aria-labelledby="filter-heading">
        <div className="filter-header">
          <div className="folder-icon"><ListFilter size={24} strokeWidth={1.6} /></div>
          <div>
            <h2 className="import-heading" id="filter-heading">Filter Repair and Activation</h2>
            <StepUpdated at={workflow?.updates.filters ?? null} alreadyUsed={!!workflow} />
            <p>Model applies to both lists. Leave a field blank or enter ALL to include every value.</p>
          </div>
        </div>
        <form onSubmit={apply} onFocusCapture={() => setShowOptions(true)}>
          <div className="filter-fields">
            {fields.map((field) => (
              <label key={field.key}>
                {field.label}
                <input
                  name={field.key}
                  list={"list" in field ? field.list : undefined}
                  placeholder={field.placeholder}
                  maxLength={filterInputLimit}
                  value={draft[field.key]}
                  onChange={(event) => setDraft((current) => ({ ...current, [field.key]: event.target.value }))}
                />
              </label>
            ))}
            <datalist id="filter-model-options">
              {options.models.map((name) => <option key={name} value={name} />)}
            </datalist>
            <datalist id="filter-order-options">
              {options.orders.map((name) => <option key={name} value={name} />)}
            </datalist>
          </div>
          <p className="filter-hint">
            Enter the problem category before the underscore and the full spare part name, including its code if shown.
          </p>
          {optionsError && <p className="filter-hint" role="status">Suggestions are unavailable. You can still type a model or order.</p>}
          <div className="filter-actions">
            <button className="button secondary" type="button" disabled={saving || merging} onClick={clear}>Clear Filters</button>
            <button className="button primary" type="submit" disabled={saving || merging}>Apply Filters</button>
          </div>
        </form>
      </section>
      {children}
      <section className="panel import-panel" aria-labelledby="created-dates-heading">
        <div className="import-top">
          <div className="folder-icon"><CalendarCheck2 size={24} strokeWidth={1.6} /></div>
          <div>
            <h2 className="import-heading" id="created-dates-heading">Created Date from SR No.</h2>
            <StepUpdated at={workflow?.updates.createdDates ?? null} alreadyUsed={createdDatesEnabled} />
            <p>Fill missing or invalid Created Dates in Repair Filter. Keep valid imported dates and flag date mismatches.</p>
          </div>
          <div className="import-actions">
            <button type="button" className="button primary" disabled={createdDatesEnabled || saving || merging}
              onClick={() => void save({ filters: applied ?? draft, createdDatesEnabled: true, mergeEnabled })}>
              {createdDatesEnabled ? "Created Dates Enabled" : "Fill Created Dates"}
            </button>
          </div>
        </div>
      </section>
      <section className="panel import-panel" aria-labelledby="merge-repair-heading">
        <div className="import-top">
          <div className="folder-icon"><Merge size={24} strokeWidth={1.6} /></div>
          <div>
            <h2 className="import-heading" id="merge-repair-heading">Merge Repair into Activation</h2>
            <StepUpdated at={workflow?.updates.merge ?? null} alreadyUsed={mergeEnabled} />
            <p>Save the first repair that matches BarCode1 and the applied filters directly in the Activation Table. Run again after new imports or filter changes to update the saved matches.</p>
          </div>
          <div className="import-actions">
            <button type="button" className="button primary" disabled={saving || merging || workflow?.slotsInProgress} onClick={merge}>
              {merging ? "Saving repair matches…" : workflow?.mergeInProgress ? "Resume Repair Merge"
                : workflow?.updates.merge ? "Update Repair Matches" : "Merge Repair into Activation"}
            </button>
          </div>
        </div>
        {(merging || workflow?.mergeInProgress || mergeFinished) && (
          <div className="merge-progress">
            <p role="status">
              {mergeFinished ? (mergeProgress ? `${progressText}. Repair matches saved.` : "Repair matches saved.")
                : !merging && mergeProgress ? `${progressText} · Paused` : progressText}
            </p>
            {!mergeFinished && (merging || mergeProgress) && <progress aria-label="Activation rows checked"
              max={mergeProgress ? Math.max(1, mergeProgress.total) : undefined}
              value={mergeProgress ? mergeProgress.checked : undefined} />}
          </div>
        )}
        {workflow?.slotsInProgress && <p className="import-note">Finish calculating slots before running the repair merge.</p>}
      </section>
      {saveError && <p className="notice" role="alert">{saveError}</p>}
      <Slots workflow={workflow} onWorkflowChange={onWorkflowChange} mergeRunning={merging} />
      {applied && (
        <>
          <WorkbookTable key={`repair-${run}-${createdDatesEnabled}`} kind="repair" filters={applied} refresh={refresh} fillCreatedDates={createdDatesEnabled} initiallyOpen={run > 0} />
        </>
      )}
    </div>
  );
}
