"use client";

import { useEffect, useState } from "react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import { loadDatabaseSpaceFromFirestore, type StorageSummary } from "../lib/firestore-store";
import { useFirebaseAuth } from "./firebase-provider";

const sizes = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const counts = new Intl.NumberFormat("en-US");

function formatBytes(bytes: number) {
  if (bytes >= 1_000_000_000) return `${sizes.format(bytes / 1_000_000_000)} GB`;
  if (bytes >= 1_000_000) return `${sizes.format(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${sizes.format(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

export function DatabaseSpace({ revision }: { revision: number }) {
  const { uid } = useFirebaseAuth();
  const [storage, setStorage] = useState<StorageSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [errorDetail, setErrorDetail] = useState("");

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    loadDatabaseSpaceFromFirestore(uid)
      .then((data) => {
        if (!cancelled) {
          setStorage(data);
          setFailed(false);
          setErrorDetail("");
        }
      })
      .catch((problem) => {
        if (!cancelled) {
          setFailed(true);
          setErrorDetail(formatFirestoreErrorMessage(problem, "Loaded dataset status is unavailable."));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [uid, revision]);

  return (
    <div className="database-space" aria-live="polite">
      {storage && !failed ? (
        <div
          className="drive-dataset-summary"
          title={`Direct Drive dataset · ${counts.format(storage.repairCount)} repairs · ${counts.format(storage.activationCount)} activations · ${counts.format(storage.replacementCount)} replacements`}
        >
          <div className="database-space-title">
            <strong>{counts.format(storage.totalRows)} rows</strong>
            <span>{formatBytes(storage.usedBytes)} local</span>
          </div>
          <div className="drive-dataset-breakdown">
            {counts.format(storage.repairCount)} rep · {counts.format(storage.activationCount)} act · {counts.format(storage.replacementCount)} repl
          </div>
        </div>
      ) : (
        <span className="database-space-status" title={failed ? errorDetail || undefined : undefined}>
          {failed ? "Dataset unavailable" : "Loading dataset…"}
        </span>
      )}
    </div>
  );
}
