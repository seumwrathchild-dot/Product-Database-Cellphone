"use client";

import { useState } from "react";
import { CalendarRange } from "lucide-react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import { runActivationSlotsInFirestore } from "../lib/firestore-store";
import type { MergeProgress, SavedWorkflow } from "../lib/record-filters";
import { useFirebaseAuth } from "./firebase-provider";
import { StepUpdated } from "./step-updated";

const numbers = new Intl.NumberFormat("en-US");

export function Slots({ workflow, onWorkflowChange, mergeRunning }: {
  workflow: SavedWorkflow | null;
  onWorkflowChange: (workflow: SavedWorkflow) => void;
  mergeRunning: boolean;
}) {
  const { uid } = useFirebaseAuth();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<MergeProgress | null>(workflow?.slotsProgress ?? null);
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState("");
  const paused = workflow?.slotsInProgress && !running;
  const mergeBusy = mergeRunning || workflow?.mergeInProgress;

  async function calculate() {
    if (running || mergeBusy || !uid) return;
    setRunning(true);
    setFinished(false);
    setError("");
    setProgress(workflow?.slotsProgress ?? null);
    try {
      const result = await runActivationSlotsInFirestore(uid, (nextWorkflow, nextProgress) => {
        onWorkflowChange(nextWorkflow);
        setProgress(nextProgress);
      });
      if (result.blocked) {
        throw new Error("Finish the repair merge before calculating slots.");
      }
      if (!result.workflow) {
        throw new Error("Could not save slots.");
      }
      setProgress(result.completed ?? null);
      onWorkflowChange(result.workflow);
      setFinished(true);
    } catch (problem) {
      setError(formatFirestoreErrorMessage(problem, "Could not save slots."));
    } finally {
      setRunning(false);
    }
  }

  const count = progress ? `${numbers.format(progress.checked)} of ${numbers.format(progress.total)} activation rows checked` : "";

  return (
    <section className="panel import-panel" aria-labelledby="slots-heading">
      <div className="import-top">
        <div className="folder-icon"><CalendarRange size={24} strokeWidth={1.6} /></div>
        <div>
          <h2 className="import-heading" id="slots-heading">Slots and Column Order</h2>
          <StepUpdated at={workflow?.updates.slots ?? null} />
          <p>Save Activation Slot, Repair Slot, and Age Slot for the applied model and order. The Activation Table opens with the VBA column order.</p>
        </div>
        <div className="import-actions">
          <button type="button" className="button primary" onClick={calculate} disabled={running || mergeBusy}>
            {running ? "Saving slots…" : paused ? "Resume Slots" : workflow?.updates.slots ? "Recalculate Slots" : "Calculate Slots"}
          </button>
        </div>
      </div>
      {(running || paused || finished) && (
        <div className="merge-progress">
          <p role="status">
            {finished ? (count ? `${count}. Slots saved.` : "Slots saved.")
              : count ? (paused ? `${count} · Paused` : count)
                : paused ? "Slots paused" : "Counting activation rows…"}
          </p>
          {!finished && (running || progress) && <progress aria-label="Activation rows checked for slots"
            max={progress ? Math.max(1, progress.total) : undefined} value={progress?.checked} />}
        </div>
      )}
      {mergeBusy && <p className="import-note">Finish the repair merge before calculating slots.</p>}
      {error && <p className="notice" role="alert">{error}</p>}
    </section>
  );
}
