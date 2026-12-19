"use client";

import { useState } from "react";
import { CopyPlus } from "lucide-react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  appendReplacementsBatchInFirestore,
  getAppendReplacementScopeFromFirestore,
} from "../lib/firestore-store";
import { useFirebaseAuth } from "./firebase-provider";
import { StepUpdated } from "./step-updated";

const numbers = new Intl.NumberFormat();

export function AppendReplacements({ updatedAt, onFinished }: {
  updatedAt: string | null | undefined;
  onFinished: () => void;
}) {
  const { uid } = useFirebaseAuth();
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);

  async function append() {
    if (running || !uid) return;
    setRunning(true);
    setFailed(false);
    setMessage("Checking the Replacement Table…");
    let added = 0;
    let attemptedCopy = false;

    try {
      const scope = await getAppendReplacementScopeFromFirestore(uid);
      if (!scope.total) {
        setMessage("No replacement records are saved yet. Import them above first.");
        return;
      }
      if (!scope.pending) {
        setMessage("All saved replacement records are already in the Repair Table.");
        return;
      }

      let after: number | null = 0;
      while (after !== null) {
        setMessage(`Appending ${numbers.format(added)} of ${numbers.format(scope.pending)} rows…`);
        attemptedCopy = true;
        const batch = await appendReplacementsBatchInFirestore(uid, after, scope.through);
        added += batch.added;
        after = batch.next;
      }

      setMessage(added
        ? `Appended ${numbers.format(added)} replacement ${added === 1 ? "row" : "rows"} to the Repair Table.`
        : "All saved replacement records are already in the Repair Table.");
    } catch (error) {
      setFailed(true);
      const detail = formatFirestoreErrorMessage(error, "Could not append replacements. Try again.");
      setMessage(added ? `${numbers.format(added)} saved so far. ${detail}` : detail);
    } finally {
      setRunning(false);
      if (attemptedCopy) onFinished();
    }
  }

  return (
    <section className="panel import-panel" aria-labelledby="append-replacement-heading">
      <div className="import-top">
        <div className="folder-icon"><CopyPlus size={24} strokeWidth={1.6} /></div>
        <div>
          <h2 className="import-heading" id="append-replacement-heading">Append Replacement into Repair</h2>
          <StepUpdated at={updatedAt} />
          <p>Copy matching columns from the Replacement Table into the Repair Table. Each replacement record is copied once.</p>
        </div>
        <div className="import-actions">
          <button className="button primary" disabled={running} onClick={append}>
            {running ? "Appending…" : "Append to Repair"}
          </button>
        </div>
      </div>
      {message && <p className={failed ? "notice" : "import-note"} role="status">{message}</p>}
    </section>
  );
}
