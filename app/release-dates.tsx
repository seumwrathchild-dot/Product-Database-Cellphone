"use client";

import { type FormEvent, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CalendarDays, ClipboardPaste, FilePlus, FileSpreadsheet, HardDrive, Pencil, X } from "lucide-react";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  loadReleaseDatesFromFirestore,
  normalizeDriveUrl,
  saveDriveLinkToFirestore,
  saveReleaseDatesToFirestore,
} from "../lib/firestore-store";
import {
  downloadDriveWorkbook,
  DriveAuthError,
  extractDriveFileOrFolderId,
  resolveDriveWorkbookSource,
  type DriveWorkbookFile,
} from "../lib/google-drive";
import {
  canUseNativeFileSystemPicker,
  clearDefaultLocalLocation,
  copyPathToClipboardSync,
  getSavedLocalLocationsSnapshot,
  getServerLocalLocationsSnapshot,
  normalizeLocalPathInput,
  pickNativeFileWithMemory,
  preloadLocalLocationHandles,
  readClipboardText,
  reopenSavedHandleForFile,
  saveDefaultLocalLocation,
  saveDefaultLocalLocationSync,
  subscribeLocalLocations,
} from "../lib/local-locations";
import {
  loadSavedSeriesMap,
  releaseDateImportLimit,
  releaseDateModelKey,
  saveSeriesMapEntries,
  type ReleaseDateImportRow,
  type ReleaseDateRow,
} from "../lib/release-dates";
import { isRepairWorkbook } from "../lib/repair-folders";
import { useFirebaseAuth } from "./firebase-provider";
import { LocalLocationDialog } from "./local-location-dialog";
import { StepUpdated } from "./step-updated";

const number = new Intl.NumberFormat();
const releaseDateDisplay = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "2-digit",
  timeZone: "UTC",
});

function readReleaseWorkbook(file: File): Promise<ReleaseDateImportRow[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker("/read-workbook.js");
    worker.onmessage = ({ data }) => {
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data.rows);
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error("Could not read the release date workbook."));
    };
    worker.postMessage({ file, kind: "releaseDates" });
  });
}

type ListFetchState = {
  requestKey: string;
  rows: ReleaseDateRow[] | null;
  error: string;
};

export function ReleaseDates({
  updatedAt,
  alreadyUsed,
  driveUrl,
  onDriveUrlChange,
  onSaved,
}: {
  updatedAt: string | null | undefined;
  alreadyUsed: boolean;
  driveUrl: string | null;
  onDriveUrlChange: (url: string | null) => void;
  onSaved: () => void;
}) {
  const { uid, requestDriveAccessToken, clearDriveAccessToken } = useFirebaseAuth();
  const picker = useRef<HTMLInputElement>(null);
  const driveLinkDialog = useRef<HTMLDialogElement>(null);
  const driveFileDialog = useRef<HTMLDialogElement>(null);
  const [pending, setPending] = useState<{ filename: string; rows: ReleaseDateImportRow[] } | null>(null);
  const [state, setState] = useState<"reading" | "saving" | "loading-drive" | "idle">("idle");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [listOpen, setListOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [modelFilter, setModelFilter] = useState("");
  const [yearFilter, setYearFilter] = useState("");
  const [driveDraft, setDriveDraft] = useState(driveUrl ?? "");
  const [driveDialogError, setDriveDialogError] = useState("");
  const [savingDriveUrl, setSavingDriveUrl] = useState(false);
  const [reopenDriveAfterSave, setReopenDriveAfterSave] = useState(false);
  const [driveRootName, setDriveRootName] = useState("");
  const [driveFiles, setDriveFiles] = useState<{ driveFile: DriveWorkbookFile; path: string }[]>([]);
  const localLocationDialog = useRef<HTMLDialogElement>(null);
  const [localDialogOpenKey, setLocalDialogOpenKey] = useState(0);
  const savedFileLoc = useSyncExternalStore(
    subscribeLocalLocations,
    () => getSavedLocalLocationsSnapshot(uid),
    getServerLocalLocationsSnapshot,
  ).releaseDates.file;
  const listScroll = useRef<HTMLDivElement>(null);

  const requestKey = `${uid ?? ""}:${revision}`;
  const [listState, setListState] = useState<ListFetchState | null>(null);

  useEffect(() => {
    if (!listOpen || !uid) return;
    let cancelled = false;
    loadReleaseDatesFromFirestore(uid)
      .then((rows) => {
        if (!cancelled) setListState({ requestKey, rows, error: "" });
      })
      .catch((problem) => {
        if (!cancelled) {
          setListState({
            requestKey,
            rows: null,
            error: formatFirestoreErrorMessage(problem, "Could not load saved release dates."),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [listOpen, uid, requestKey]);

  useEffect(() => {
    if (uid) void preloadLocalLocationHandles(uid);
  }, [uid]);

  const savedRows = listState?.requestKey === requestKey ? listState.rows : null;
  const listError = listState?.requestKey === requestKey ? listState.error : "";

  const years = [...new Set((savedRows ?? []).flatMap(({ releaseDate }) =>
    releaseDate ? [releaseDate.slice(0, 4)] : [],
  ))].sort((a, b) => b.localeCompare(a));
  const hasUndated = savedRows?.some(({ releaseDate }) => releaseDate === null);
  const selectedYear = (yearFilter === "undated" && hasUndated) || years.includes(yearFilter) ? yearFilter : "";
  const modelQuery = modelFilter.trim().toLowerCase();
  const visibleRows = savedRows?.filter(({ model, releaseDate }) =>
    model.toLowerCase().includes(modelQuery) &&
    (!selectedYear || (selectedYear === "undated" ? releaseDate === null : releaseDate?.slice(0, 4) === selectedYear)),
  );

  async function withDriveToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
    let token = await requestDriveAccessToken();
    try {
      return await operation(token);
    } catch (problem) {
      if (problem instanceof DriveAuthError) {
        clearDriveAccessToken();
        token = await requestDriveAccessToken({ forceConsent: true });
        return await operation(token);
      }
      throw problem;
    }
  }

  function openDriveLinkDialog(reopenAfter = false) {
    setReopenDriveAfterSave(reopenAfter);
    setDriveDraft(driveUrl ?? "");
    setDriveDialogError("");
    driveLinkDialog.current?.showModal();
  }

  async function chooseFile(file?: File) {
    if (!file) return;
    setPending(null);
    setStatus("");
    setError("");
    if (!isRepairWorkbook(file)) {
      setError("Choose an Excel workbook with Model and ReleaseDate columns.");
      return;
    }
    setState("reading");
    try {
      const rows = await readReleaseWorkbook(file);
      if (rows.length > releaseDateImportLimit) {
        throw new Error(`Choose a workbook with up to ${number.format(releaseDateImportLimit)} model rows.`);
      }
      setPending({ filename: file.name, rows });
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Could not read the workbook.");
    } finally {
      setState("idle");
    }
  }

  async function loadDriveWorkbookFile(driveFile: DriveWorkbookFile) {
    setError("");
    setStatus("");
    setPending(null);
    setState("loading-drive");
    try {
      const localFile = await withDriveToken((token) => downloadDriveWorkbook(driveFile, token));
      driveFileDialog.current?.close();
      await chooseFile(localFile);
    } catch (problem) {
      if (problem instanceof DriveAuthError) clearDriveAccessToken();
      setError(problem instanceof Error ? problem.message : "Could not download the Google Drive workbook.");
      setState("idle");
    }
  }

  async function openGoogleDriveReleaseDates(targetUrl = driveUrl) {
    if (state !== "idle") return;
    if (!targetUrl) {
      openDriveLinkDialog(true);
      return;
    }
    setError("");
    setStatus("");
    setState("loading-drive");
    try {
      const resolved = await withDriveToken((token) => resolveDriveWorkbookSource(targetUrl, token));
      if (resolved.kind === "file") {
        const localFile = await withDriveToken((token) => downloadDriveWorkbook(resolved.file, token));
        await chooseFile(localFile);
        return;
      }
      if (!resolved.files.length) {
        setError("No Excel workbooks or Google Sheets were found in that Google Drive folder.");
        setState("idle");
        return;
      }
      if (resolved.files.length === 1) {
        const localFile = await withDriveToken((token) =>
          downloadDriveWorkbook(resolved.files[0].driveFile, token),
        );
        await chooseFile(localFile);
        return;
      }
      setDriveRootName(resolved.rootName);
      setDriveFiles(resolved.files);
      setState("idle");
      driveFileDialog.current?.showModal();
    } catch (problem) {
      if (problem instanceof DriveAuthError) clearDriveAccessToken();
      setError(problem instanceof Error ? problem.message : "Could not open the Google Drive release dates file.");
      setState("idle");
    }
  }

  async function handleSaveDriveLink(event: FormEvent) {
    event.preventDefault();
    if (savingDriveUrl || !uid) return;
    const rawTrimmed = driveDraft.trim();
    const candidate = /^[a-zA-Z0-9_-]{10,128}$/.test(rawTrimmed)
      ? `https://drive.google.com/file/d/${rawTrimmed}/view`
      : rawTrimmed;
    const normalized = normalizeDriveUrl(candidate);
    if (!normalized || !extractDriveFileOrFolderId(normalized)) {
      setDriveDialogError(
        "Enter a valid Google Drive file, Google Sheet, or folder URL.",
      );
      return;
    }
    setSavingDriveUrl(true);
    setDriveDialogError("");
    try {
      const saved = await saveDriveLinkToFirestore(uid, "releaseDates", normalized);
      onDriveUrlChange(saved);
      setDriveDraft(saved ?? "");
      const shouldOpen = reopenDriveAfterSave;
      setReopenDriveAfterSave(false);
      driveLinkDialog.current?.close();
      if (shouldOpen && saved) {
        await openGoogleDriveReleaseDates(saved);
      }
    } catch (problem) {
      setDriveDialogError(formatFirestoreErrorMessage(problem, "Could not save Google Drive link."));
    } finally {
      setSavingDriveUrl(false);
    }
  }

  async function save() {
    if (!pending || state !== "idle" || !uid) return;
    setState("saving");
    setError("");
    try {
      const result = await saveReleaseDatesToFirestore(uid, pending.rows);
      const seriesUpdated = saveSeriesMapEntries(uid, pending.rows);
      const seriesNote = seriesUpdated > 0 ? ` Updated ${number.format(seriesUpdated)} series names.` : "";
      setStatus(`Saved release date entries for ${number.format(result.models)} models. ${number.format(result.changed)} entries changed.${seriesNote}`);
      setPending(null);
      setRevision((current) => current + 1);
      setListOpen(true);
      onSaved();
    } catch (problem) {
      setError(formatFirestoreErrorMessage(problem, "Could not save release dates."));
    } finally {
      setState("idle");
    }
  }

  return (
    <section className="panel import-panel" aria-labelledby="release-dates-heading">
      <div className="import-top">
        <div className="folder-icon"><CalendarDays size={24} strokeWidth={1.6} /></div>
        <div>
          <h2 className="import-heading" id="release-dates-heading">Model Release Dates</h2>
          <StepUpdated at={updatedAt} alreadyUsed={alreadyUsed} />
          <p>Import a workbook from Google Drive or your device with Model and ReleaseDate columns. Add a Smart or Phone Type column for handset-age thresholds.</p>
        </div>
        <div className="import-actions">
          <div className="drive-action-row">
            <button
              type="button"
              className="button primary"
              disabled={state !== "idle"}
              title={driveUrl ? `Load release dates from ${driveUrl}` : "Set Google Drive release dates file or folder link"}
              onClick={() => void openGoogleDriveReleaseDates()}
            >
              <HardDrive size={17} /> {state === "loading-drive" ? "Loading Drive…" : "Google Drive"}
            </button>
            <button
              type="button"
              className="button secondary drive-edit-button"
              aria-label="Edit Google Drive release dates link"
              title="Edit Google Drive release dates link"
              disabled={state !== "idle"}
              onClick={() => openDriveLinkDialog(false)}
            >
              <Pencil size={15} />
            </button>
          </div>
          <div className="drive-action-row">
            <button
              className="button secondary"
              type="button"
              disabled={state !== "idle"}
              title={savedFileLoc ? `Choose workbook (default: ${savedFileLoc.path})` : "Choose release date workbook"}
              onClick={() => {
                const targetPath = savedFileLoc?.path;
                if (targetPath) {
                  const copied = copyPathToClipboardSync(targetPath);
                  setStatus(
                    copied
                      ? `Path copied (${targetPath}) — press Ctrl+V then Enter in the file dialog to open it.`
                      : `Default file: ${targetPath} — paste it into the file dialog to jump there.`,
                  );
                }
                if (uid && canUseNativeFileSystemPicker()) {
                  void (async () => {
                    const native = await pickNativeFileWithMemory(uid, "releaseDates");
                    if (native) {
                      if (native.file) await chooseFile(native.file);
                      return;
                    }
                    picker.current?.click();
                  })();
                  return;
                }
                picker.current?.click();
              }}
            >
              <FilePlus size={17} /> {state === "reading" ? "Reading workbook…" : "Choose Workbook"}
            </button>
            <button
              type="button"
              className={`button secondary drive-edit-button${savedFileLoc ? " quick-icon-active" : ""}`}
              aria-label="Paste or set default release dates file location"
              title={savedFileLoc ? `Default file: ${savedFileLoc.path}` : "Paste default release dates file location"}
              disabled={state !== "idle"}
              onClick={() => {
                setLocalDialogOpenKey((prev) => prev + 1);
                localLocationDialog.current?.showModal();
              }}
            >
              <ClipboardPaste size={15} />
            </button>
          </div>
        </div>
        <input ref={picker} type="file" aria-label="Choose release date workbook" accept=".xlsx,.xlsm,.xlsb,.xls" hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (uid && file && isRepairWorkbook(file) && !savedFileLoc?.path) {
              void saveDefaultLocalLocation(uid, "releaseDates", "file", file.name);
            }
            void chooseFile(file);
          }} />
      </div>
      {savedFileLoc && (
        <div className="saved-local-defaults">
          <div className="saved-local-line">
            <span>Default file:</span>
            <span className="saved-local-path" title={savedFileLoc.path}>{savedFileLoc.path}</span>
            {savedFileLoc.handleName && (
              <button
                type="button"
                className="quick-text-action quick-text-action-accent"
                disabled={state !== "idle"}
                onClick={() => {
                  if (!uid) return;
                  void reopenSavedHandleForFile(uid, "releaseDates")
                    .then((file) => {
                      if (file) return chooseFile(file);
                      picker.current?.click();
                      return undefined;
                    })
                    .catch((err) => {
                      setError(err instanceof Error ? err.message : "Could not open remembered file.");
                    });
                }}
              >
                Open saved
              </button>
            )}
            <button
              type="button"
              className="quick-text-action"
              disabled={state !== "idle"}
              onClick={() => {
                const copied = copyPathToClipboardSync(savedFileLoc.path);
                setStatus(
                  copied
                    ? `File path copied (${savedFileLoc.path}).`
                    : "Could not copy automatically — select the path in Edit.",
                );
              }}
            >
              Copy
            </button>
            <button
              type="button"
              className="quick-text-action"
              disabled={state !== "idle"}
              onClick={() => {
                setLocalDialogOpenKey((prev) => prev + 1);
                localLocationDialog.current?.showModal();
              }}
            >
              Edit
            </button>
          </div>
        </div>
      )}
      {pending && (
        <div className="queue-actions release-date-actions">
          <p>{pending.filename} · {number.format(pending.rows.length)} model rows · {number.format(pending.rows.filter((row) => row.releaseDate === null).length)} blank dates</p>
          <button className="button primary" type="button" onClick={save} disabled={state !== "idle"}>
            {state === "saving" ? "Saving…" : "Save Release Dates"}
          </button>
        </div>
      )}
      {error && <p className="notice" role="alert">{error}</p>}
      {status && <p className="import-note" role="status">{status}</p>}
      <div className="release-date-list">
        <div className="release-date-toolbar">
          <button className="button secondary" type="button" aria-expanded={listOpen} aria-controls="saved-release-dates"
            onClick={() => setListOpen((current) => !current)}>
            {listOpen ? "Hide Saved Dates" : "View Saved Dates"}
          </button>
          {listOpen && !!savedRows?.length && (
            <>
              <input type="search" aria-label="Filter saved dates by model" placeholder="Search model"
                value={modelFilter} onChange={(event) => {
                  setModelFilter(event.target.value);
                  if (listScroll.current) listScroll.current.scrollTop = 0;
                }} />
              <div className="release-year-control">
                <select aria-label="Release year" value={selectedYear} onChange={(event) => {
                  setYearFilter(event.target.value);
                  if (listScroll.current) listScroll.current.scrollTop = 0;
                }}>
                  <option value="">All years</option>
                  {years.map((year) => <option key={year} value={year}>{year}</option>)}
                  {hasUndated && <option value="undated">No release date</option>}
                </select>
              </div>
            </>
          )}
        </div>
        <div id="saved-release-dates" hidden={!listOpen}>
          {listError ? <p className="notice" role="alert">{listError}</p> : !savedRows ? (
            <p className="import-note">Loading saved dates…</p>
          ) : visibleRows?.length ? (
            <div className="table-scroll release-date-scroll" ref={listScroll}>
              <table>
                <thead><tr><th scope="col">Model</th><th scope="col">Release Date</th><th scope="col">Phone Type</th><th scope="col">Series</th></tr></thead>
                <tbody>{visibleRows.map(({ model, releaseDate, phoneType, series }) => {
                  const displaySeries = series || loadSavedSeriesMap(uid).get(releaseDateModelKey(model)) || "";
                  return (
                  <tr key={model}>
                    <td>{model}</td>
                    <td>{releaseDate && <time dateTime={releaseDate}>{releaseDateDisplay.format(new Date(releaseDate))}</time>}</td>
                    <td>{phoneType ?? ""}</td>
                    <td>{displaySeries}</td>
                  </tr>
                  );
                })}</tbody>
              </table>
            </div>
          ) : savedRows.length ? (
            <p className="import-note" role="status">No models match these filters.</p>
          ) : <p className="import-note">No release dates saved yet.</p>}
        </div>
      </div>

      <dialog
        ref={driveLinkDialog}
        onClose={() => {
          setDriveDialogError("");
          setReopenDriveAfterSave(false);
        }}
        aria-labelledby="release-dates-drive-dialog-title"
      >
        <form onSubmit={handleSaveDriveLink}>
          <header className="detail-header">
            <h2 id="release-dates-drive-dialog-title">Google Drive Release Dates Link</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close Google Drive release dates link settings"
              onClick={() => driveLinkDialog.current?.close()}
            >
              <X size={21} />
            </button>
          </header>
          <div className="folder-options">
            <p>Paste a Google Drive Excel file URL, Google Sheet URL, or Google Drive folder URL containing your Model Release Dates workbook.</p>
            <label className="drive-link-field">
              <span>Google Drive file, Sheet, or folder URL</span>
              <div className="input-with-paste">
                <input
                  type="url"
                  required
                  maxLength={2000}
                  value={driveDraft}
                  placeholder="https://drive.google.com/file/d/... or https://docs.google.com/spreadsheets/d/..."
                  onChange={(event) => {
                    setDriveDraft(event.target.value);
                    if (driveDialogError) setDriveDialogError("");
                  }}
                />
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={savingDriveUrl}
                  onClick={() => {
                    void readClipboardText()
                      .then((text) => {
                        const cleaned = normalizeLocalPathInput(text);
                        if (!cleaned) {
                          setDriveDialogError("Clipboard is empty.");
                          return;
                        }
                        setDriveDraft(cleaned);
                        setDriveDialogError("");
                      })
                      .catch((err) => {
                        setDriveDialogError(err instanceof Error ? err.message : "Could not read clipboard.");
                      });
                  }}
                >
                  <ClipboardPaste size={15} aria-hidden="true" /> Paste
                </button>
              </div>
            </label>
            {driveDialogError && <p className="notice" role="alert">{driveDialogError}</p>}
          </div>
          <div className="drive-link-actions">
            <div className="drive-link-actions-end">
              <button
                type="button"
                className="button secondary"
                disabled={savingDriveUrl}
                onClick={() => driveLinkDialog.current?.close()}
              >
                Cancel
              </button>
              <button className="button primary" type="submit" disabled={savingDriveUrl}>
                {savingDriveUrl ? "Saving…" : reopenDriveAfterSave ? "Save & load file" : "Save link"}
              </button>
            </div>
          </div>
        </form>
      </dialog>

      <dialog
        ref={driveFileDialog}
        onClose={() => setDriveFiles([])}
        aria-labelledby="release-dates-drive-files-title"
      >
        <header className="detail-header">
          <h2 id="release-dates-drive-files-title">Choose Release Dates File from Google Drive</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close file selection"
            onClick={() => driveFileDialog.current?.close()}
          >
            <X size={21} />
          </button>
        </header>
        <div className="folder-options">
          <div className="folder-source-bar">
            <span>Folder: <strong>{driveRootName || "Google Drive"}</strong></span>
            <button
              type="button"
              className="button secondary compact"
              onClick={() => {
                driveFileDialog.current?.close();
                openDriveLinkDialog(true);
              }}
            >
              Change link
            </button>
          </div>
          <ul className="folder-list snapshot-file-list">
            {driveFiles.map((entry) => (
              <li key={entry.driveFile.id}>
                <div className="snapshot-file-row">
                  <span className="release-drive-file-label">
                    <FileSpreadsheet size={17} className="file-icon" aria-hidden="true" />
                    <span className="folder-path">{entry.path}</span>
                  </span>
                  <button
                    type="button"
                    className="button primary compact"
                    disabled={state !== "idle"}
                    onClick={() => void loadDriveWorkbookFile(entry.driveFile)}
                  >
                    {state === "loading-drive" ? "Loading…" : "Load file"}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div className="drive-link-actions">
          <div className="drive-link-actions-end">
            <button
              type="button"
              className="button secondary"
              onClick={() => driveFileDialog.current?.close()}
            >
              Cancel
            </button>
          </div>
        </div>
      </dialog>
      <LocalLocationDialog
        dialogRef={localLocationDialog}
        openKey={localDialogOpenKey}
        kindLabel="Model Release Dates"
        target="file"
        savedLocation={savedFileLoc}
        isReleaseDates
        onSavePath={(cleanedPath, openPickerAfter) => {
          if (!uid) return;
          if (openPickerAfter) {
            saveDefaultLocalLocationSync(uid, "releaseDates", "file", cleanedPath);
            const copied = copyPathToClipboardSync(cleanedPath);
            setStatus(
              copied
                ? `Path copied (${cleanedPath}) — press Ctrl+V then Enter in the file dialog to open it.`
                : `Default file: ${cleanedPath} — paste it into the file dialog to jump there.`,
            );
            if (canUseNativeFileSystemPicker()) {
              void (async () => {
                const native = await pickNativeFileWithMemory(uid, "releaseDates", cleanedPath);
                if (native) {
                  if (native.file) await chooseFile(native.file);
                  return;
                }
                picker.current?.click();
              })();
              return;
            }
            picker.current?.click();
            return;
          }
          return saveDefaultLocalLocation(uid, "releaseDates", "file", cleanedPath).then(() => {
            setStatus("Default Model Release Dates file location saved.");
          });
        }}
        onSaveDriveUrl={async (url) => {
          if (!uid) return;
          const normalized = normalizeDriveUrl(url);
          if (!normalized) throw new Error("Enter a valid Google Drive URL.");
          const saved = await saveDriveLinkToFirestore(uid, "releaseDates", normalized);
          onDriveUrlChange(saved);
          setDriveDraft(saved ?? "");
          setStatus("Google Drive release dates link saved.");
        }}
        onPastedFiles={(files) => {
          if (files[0]) void chooseFile(files[0]);
        }}
        onClear={async () => {
          if (!uid) return;
          await clearDefaultLocalLocation(uid, "releaseDates", "file");
        }}
      />
    </section>
  );
}
