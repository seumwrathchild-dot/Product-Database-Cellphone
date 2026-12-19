"use client";

import { type ClipboardEvent, type FormEvent, type RefObject, useState } from "react";
import { ClipboardPaste, X } from "lucide-react";
import { extractDriveFileOrFolderId, extractDriveFolderId } from "../lib/google-drive";
import {
  copyPathToClipboardSync,
  normalizeLocalPathInput,
  readClipboardText,
  type LocalLocationTarget,
  type SavedLocalLocation,
} from "../lib/local-locations";
import { isRepairWorkbook } from "../lib/repair-folders";

export function LocalLocationDialog({
  dialogRef,
  openKey,
  kindLabel,
  target,
  savedLocation,
  allowDriveUrl = true,
  isReleaseDates = false,
  onSavePath,
  onSaveDriveUrl,
  onPastedFiles,
  onClear,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  openKey: number;
  kindLabel: string;
  target: LocalLocationTarget;
  savedLocation: SavedLocalLocation | null;
  allowDriveUrl?: boolean;
  isReleaseDates?: boolean;
  onSavePath: (cleanedPath: string, openPickerAfter: boolean) => void | Promise<void>;
  onSaveDriveUrl?: (driveUrl: string) => Promise<void>;
  onPastedFiles?: (files: File[]) => void;
  onClear: () => Promise<void>;
}) {
  const syncToken = `${openKey}:${kindLabel}:${target}:${savedLocation?.path ?? ""}`;
  const [prevSyncToken, setPrevSyncToken] = useState(syncToken);
  const [draft, setDraft] = useState(savedLocation?.path ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  if (prevSyncToken !== syncToken) {
    setPrevSyncToken(syncToken);
    setDraft(savedLocation?.path ?? "");
    setError("");
  }

  function isDriveLinkCandidate(text: string): boolean {
    if (!allowDriveUrl || !onSaveDriveUrl) return false;
    if (!/^https?:\/\/(?:drive|docs)\.google\.com\//i.test(text)) return false;
    return isReleaseDates ? Boolean(extractDriveFileOrFolderId(text)) : Boolean(extractDriveFolderId(text));
  }

  async function handlePasteClick() {
    setError("");
    try {
      const text = await readClipboardText();
      const cleaned = normalizeLocalPathInput(text);
      if (!cleaned) {
        setError("Clipboard is empty. Copy a folder path, file path, or Google Drive link first.");
        return;
      }
      setDraft(cleaned);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Could not read clipboard.");
    }
  }

  function handleInputPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pastedFiles = Array.from(event.clipboardData?.files ?? []).filter((file) => isRepairWorkbook(file));
    if (pastedFiles.length > 0 && onPastedFiles) {
      event.preventDefault();
      onPastedFiles(pastedFiles);
      dialogRef.current?.close();
      return;
    }
    const text = event.clipboardData?.getData("text");
    if (text) {
      event.preventDefault();
      setDraft(normalizeLocalPathInput(text));
      if (error) setError("");
    }
  }

  async function submitValue(openPickerAfter: boolean) {
    if (saving) return;
    const cleaned = normalizeLocalPathInput(draft);
    if (!cleaned) {
      setError(
        target === "folder"
          ? "Paste or enter a folder path (for example C:\\Data\\Repairs)."
          : "Paste or enter a file path (for example C:\\Data\\workbook.xlsx).",
      );
      return;
    }
    setError("");
    if (isDriveLinkCandidate(cleaned) && onSaveDriveUrl) {
      setSaving(true);
      try {
        await onSaveDriveUrl(cleaned);
        dialogRef.current?.close();
      } catch (problem) {
        setError(problem instanceof Error ? problem.message : "Could not save Google Drive link.");
      } finally {
        setSaving(false);
      }
      return;
    }

    if (openPickerAfter) {
      // Copy path and close the modal synchronously inside the click event so user activation
      // stays intact for opening the OS file/folder picker immediately.
      copyPathToClipboardSync(cleaned);
      dialogRef.current?.close();
      void Promise.resolve(onSavePath(cleaned, true)).catch(() => {
        // Parent displays any picker error notice.
      });
      return;
    }

    setSaving(true);
    try {
      await onSavePath(cleaned, false);
      dialogRef.current?.close();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Could not save default location.");
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submitValue(false);
  }

  async function handleClear() {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onClear();
      setDraft("");
      dialogRef.current?.close();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Could not clear saved location.");
    } finally {
      setSaving(false);
    }
  }

  const title =
    target === "folder"
      ? `Default Folder Location — ${kindLabel}`
      : `Default File Location — ${kindLabel}`;

  return (
    <dialog
      ref={dialogRef}
      onClose={() => {
        setError("");
      }}
      aria-labelledby="local-location-dialog-title"
    >
      <form onSubmit={handleSubmit}>
        <header className="detail-header">
          <h2 id="local-location-dialog-title">{title}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={`Close ${title}`}
            onClick={() => dialogRef.current?.close()}
          >
            <X size={21} />
          </button>
        </header>
        <div className="folder-options">
          <p>
            {target === "folder"
              ? `Paste your default local folder path for ${kindLabel.toLowerCase()} (saved automatically for future sessions). You can also paste a Google Drive folder URL.`
              : `Paste your default local file path for ${kindLabel.toLowerCase()} (saved automatically for future sessions), or press Ctrl+V with a copied Excel file.`}
          </p>
          <label className="drive-link-field">
            <span>{target === "folder" ? "Folder location" : "File location"}</span>
            <div className="input-with-paste">
              <input
                type="text"
                maxLength={1500}
                value={draft}
                placeholder={
                  target === "folder"
                    ? "C:\\Users\\Name\\Documents\\Repairs"
                    : "C:\\Users\\Name\\Documents\\workbook.xlsx"
                }
                onPaste={handleInputPaste}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (error) setError("");
                }}
              />
              <button
                type="button"
                className="button secondary compact"
                disabled={saving}
                onClick={() => void handlePasteClick()}
              >
                <ClipboardPaste size={15} aria-hidden="true" /> Paste
              </button>
            </div>
          </label>
          <p className="muted location-helper-note">
            Web browsers block apps from jumping directly to a typed disk path. Clicking Save &amp; browse copies this path to your clipboard and opens the picker—press Ctrl+V then Enter (or Cmd+Shift+G on Mac) to open it. Once picked once in a standalone browser tab, the folder is remembered directly.
          </p>
          {error && (
            <p className="notice" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="drive-link-actions">
          {savedLocation && (
            <button
              type="button"
              className="button secondary"
              disabled={saving}
              onClick={() => void handleClear()}
            >
              Clear default
            </button>
          )}
          <div className="drive-link-actions-end">
            <button
              type="button"
              className="button secondary"
              disabled={saving}
              onClick={() => dialogRef.current?.close()}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={saving || !draft.trim()}
              onClick={() => void submitValue(true)}
            >
              Save &amp; browse
            </button>
            <button className="button primary" type="submit" disabled={saving || !draft.trim()}>
              {saving ? "Saving…" : "Save default"}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
