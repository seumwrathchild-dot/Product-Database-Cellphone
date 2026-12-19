"use client";

import { useState } from "react";
import { Download, ImageDown, LoaderCircle } from "lucide-react";

export function ReportDownloadButton({ format, label, disabled, onDownload }: {
  format: "excel" | "png";
  label: string;
  disabled?: boolean;
  onDownload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const Icon = busy ? LoaderCircle : format === "excel" ? Download : ImageDown;
  return (
    <span className="report-download">
      <button type="button" className="button secondary report-download-button"
        aria-label={label} aria-busy={busy} title={label} disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            await onDownload();
          } catch (problem) {
            setError(problem instanceof Error ? problem.message : "Could not create the download.");
          } finally {
            setBusy(false);
          }
        }}>
        <Icon size={16} aria-hidden="true" />
      </button>
      {error && <span className="report-download-error" role="alert">{error}</span>}
    </span>
  );
}
