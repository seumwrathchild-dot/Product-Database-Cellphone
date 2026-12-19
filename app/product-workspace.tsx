"use client";

import { type FormEvent, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChartColumn, ClipboardPaste, Database, FilePlus, FileSpreadsheet, FolderPlus, HardDrive, Menu, Pencil, Table2, Trash2, Upload, X, Zap } from "lucide-react";
import { type ImportKind } from "../lib/fields";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  clearLoadedDriveData,
  DEFAULT_REPAIR_DRIVE_URL,
  flushWorkbookImportCache,
  loadDataStepUpdatesFromFirestore,
  loadDriveLinksFromFirestore,
  normalizeDriveUrl,
  saveDriveLinkToFirestore,
  saveWorkbookBatchToFirestore,
  type DriveLinksMap,
  type SourceRowTuple,
} from "../lib/firestore-store";
import {
  downloadDriveWorkbook,
  DriveAuthError,
  extractDriveFolderId,
  listDriveRepairFolders,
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
  pickNativeFolderWithMemory,
  preloadLocalLocationHandles,
  readClipboardText,
  reopenSavedHandleForFile,
  reopenSavedHandleForFolder,
  saveDefaultLocalLocation,
  saveDefaultLocalLocationSync,
  subscribeLocalLocations,
  type LocalLocationTarget,
} from "../lib/local-locations";
import { groupRepairFolders, isRepairWorkbook } from "../lib/repair-folders";
import { useFirebaseAuth } from "./firebase-provider";
import { DatabaseSpace } from "./database-space";
import { AppendReplacements } from "./append-replacements";
import { panels, WorkbookTable } from "./workbook-table";
import { FilterRecords } from "./filter-records";
import { ReleaseDates } from "./release-dates";
import type { SavedWorkflow } from "../lib/record-filters";
import type { DataStepUpdates } from "../lib/data-step-updates";
import { LocalLocationDialog } from "./local-location-dialog";
import { StepUpdated } from "./step-updated";
import { Reports, type ReportSubTab } from "./reports";
import { QuickLoading } from "./quick-loading";

type SelectableFile = {
  path: string;
  file?: File;
  driveFile?: DriveWorkbookFile;
};

type SelectableFolder = {
  path: string;
  files: SelectableFile[];
};

type QueueItem = {
  file?: File;
  driveFile?: DriveWorkbookFile;
  folder: string;
  path: string;
  key: string;
  state: "ready" | "reading" | "uploading" | "done" | "error";
  message?: string;
};
type ParsedFile = { hash: string; rows: SourceRowTuple[]; sheet?: string };
const formatNumber = new Intl.NumberFormat();

function readWorkbook(file: File, kind: ImportKind): Promise<ParsedFile> {
  return new Promise((resolve, reject) => {
    const reader = new Worker("/read-workbook.js");
    reader.onmessage = ({ data }) => {
      reader.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    reader.onerror = () => {
      reader.terminate();
      reject(new Error("The Excel reader could not open this file."));
    };
    reader.postMessage({ file, kind, fields: panels[kind].columns });
  });
}

async function saveWorkbook(
  uid: string,
  kind: ImportKind,
  path: string,
  { hash, rows, sheet }: ParsedFile,
  onProgress: (done: number, inserted: number, skipped: number) => void,
) {
  let inserted = 0;
  let skipped = 0;
  const chunkSize = 5000;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const batchRows = rows.slice(offset, offset + chunkSize);
    const counts = await saveWorkbookBatchToFirestore(uid, kind, {
      hash,
      path,
      sheet,
      rows: batchRows,
    });
    inserted += counts.inserted;
    skipped += counts.skipped;
    onProgress(offset + batchRows.length, counts.inserted, counts.skipped);
    if (offset + chunkSize < rows.length) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  await flushWorkbookImportCache(uid);
  return { inserted, skipped };
}

export function ProductWorkspace({ initialWorkflow, initialDataUpdates }: {
  initialWorkflow: SavedWorkflow | null;
  initialDataUpdates: DataStepUpdates | null;
}) {
  const { user, uid, logOut } = useFirebaseAuth();
  const [storageRevision, setStorageRevision] = useState(0);
  const [repairRevision, setRepairRevision] = useState(0);
  const [workflowOverride, setWorkflow] = useState<SavedWorkflow | null>(null);
  const [dataUpdatesOverride, setDataUpdates] = useState<DataStepUpdates | null>(null);
  const workflow = workflowOverride ?? initialWorkflow;
  const dataUpdates = dataUpdatesOverride ?? initialDataUpdates;
  const [driveLinks, setDriveLinks] = useState<DriveLinksMap>({
    repair: DEFAULT_REPAIR_DRIVE_URL,
    activation: null,
    replacement: null,
    snapshot: null,
    releaseDates: null,
  });
  const [driveLinksLoaded, setDriveLinksLoaded] = useState(false);
  const [activeSection, setActiveSection] = useState<"quick-loading" | "data-loading" | "reports">("quick-loading");
  const [reportTab, setReportTab] = useState<ReportSubTab>("summary");
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const mobileMenuButton = useRef<HTMLButtonElement>(null);
  const mobileCloseButton = useRef<HTMLButtonElement>(null);
  const refreshStorage = useCallback(() => setStorageRevision((current) => current + 1), []);
  const refreshAfterAppend = useCallback(() => {
    setRepairRevision((current) => current + 1);
    refreshStorage();
  }, [refreshStorage]);

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    loadDriveLinksFromFirestore(uid)
      .then((links) => {
        if (!cancelled) setDriveLinks(links);
      })
      .catch(() => { /* Keep default repair link if reading saved links fails. */ })
      .finally(() => {
        if (!cancelled) setDriveLinksLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  useEffect(() => {
    const syncSection = () => {
      const section = window.location.hash;
      if (section === "#reports-tables") {
        setActiveSection("reports");
        setReportTab("tables");
        window.scrollTo(0, 0);
      } else if (section === "#reports") {
        setActiveSection("reports");
        setReportTab("summary");
        window.scrollTo(0, 0);
      } else if (section === "#data-loading") {
        setActiveSection("data-loading");
        window.scrollTo(0, 0);
      } else if (section === "#quick-loading") {
        setActiveSection("quick-loading");
        window.scrollTo(0, 0);
      } else {
        setActiveSection(window.matchMedia("(max-width: 760px)").matches ? "reports" : "quick-loading");
      }
    };
    syncSection();
    window.addEventListener("hashchange", syncSection);
    return () => window.removeEventListener("hashchange", syncSection);
  }, []);

  useEffect(() => {
    if (!mobileNavigationOpen) return;
    mobileCloseButton.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileNavigationOpen(false);
        mobileMenuButton.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavigationOpen]);

  function closeMobileNavigation() {
    setMobileNavigationOpen(false);
    mobileMenuButton.current?.focus();
  }

  useEffect(() => {
    if (!storageRevision || !uid) return;
    let cancelled = false;
    loadDataStepUpdatesFromFirestore(uid)
      .then((updates) => {
        if (!cancelled) setDataUpdates(updates);
      })
      .catch(() => { /* Keep the last known times if the refresh fails. */ });
    return () => {
      cancelled = true;
    };
  }, [storageRevision, uid]);

  const updateDriveLink = useCallback(
    (kind: ImportKind | "snapshot" | "releaseDates", nextUrl: string | null) => {
      setDriveLinks((prev) => ({
        ...prev,
        [kind]: kind === "repair" ? (nextUrl ?? DEFAULT_REPAIR_DRIVE_URL) : nextUrl,
      }));
    },
    [],
  );

  return (
    <>
      <header className="app-header">
        <div className="topbar">
          <button ref={mobileMenuButton} className="mobile-navigation-toggle" type="button" aria-label="Open navigation" aria-expanded={mobileNavigationOpen} aria-controls="product-navigation" onClick={() => setMobileNavigationOpen(true)}>
            <Menu size={22} aria-hidden="true" />
          </button>
          <div className="brand"><span className="brand-icon"><Database size={20} /></span>Product Database</div>
          <DatabaseSpace revision={storageRevision} />
          <div className="workspace-account">
            <span className="private-label">{user?.email ?? user?.displayName ?? "Private workspace"}</span>
            <button className="workspace-signout" type="button" onClick={() => void logOut()}>Sign out</button>
          </div>
        </div>
      </header>
      <div className={`app-shell${mobileNavigationOpen ? " mobile-navigation-open" : ""}`}>
        <button className="mobile-navigation-backdrop" type="button" aria-label="Close navigation" tabIndex={-1} onClick={closeMobileNavigation} />
        <aside className="app-sidebar" id="product-navigation">
          <button ref={mobileCloseButton} className="mobile-navigation-close" type="button" aria-label="Close navigation" onClick={closeMobileNavigation}>
            <X size={22} aria-hidden="true" />
          </button>
          <nav aria-label="Product Database">
            <a href="#quick-loading" aria-current={activeSection === "quick-loading" ? "page" : undefined} onClick={closeMobileNavigation}>
              <Zap size={19} aria-hidden="true" /> <span>Quick Loading</span>
            </a>
            <a href="#data-loading" aria-current={activeSection === "data-loading" ? "page" : undefined} onClick={closeMobileNavigation}>
              <Upload size={19} aria-hidden="true" /> <span>Data Loading</span>
            </a>
            <a href="#reports" aria-current={activeSection === "reports" && reportTab === "summary" ? "page" : undefined} onClick={closeMobileNavigation}>
              <ChartColumn size={19} aria-hidden="true" /> <span>Reports</span>
            </a>
            <a href="#reports-tables" aria-current={activeSection === "reports" && reportTab === "tables" ? "page" : undefined} onClick={closeMobileNavigation}>
              <Table2 size={19} aria-hidden="true" /> <span>Tables</span>
            </a>
          </nav>
        </aside>
        <div className="app-content">
          <QuickLoading
            active={activeSection === "quick-loading"}
            driveLinks={driveLinks}
            dataUpdates={dataUpdates}
            workflow={workflow}
            onDriveLinkChange={(kind, url) => updateDriveLink(kind, url)}
            onWorkflowChange={setWorkflow}
            onFinished={refreshAfterAppend}
          />
          <main className="workspace" id="data-loading" hidden={activeSection !== "data-loading"} aria-labelledby="data-loading-heading">
            <h1 id="data-loading-heading">Data Loading</h1>
            <WorkbookPanel
              kind="repair"
              updatedAt={dataUpdates?.repair}
              driveUrl={driveLinks.repair}
              onDriveUrlChange={(url) => updateDriveLink("repair", url)}
              onImportFinished={refreshStorage}
              externalRevision={repairRevision}
            />
            <WorkbookPanel
              kind="activation"
              updatedAt={dataUpdates?.activation}
              driveUrl={driveLinks.activation}
              onDriveUrlChange={(url) => updateDriveLink("activation", url)}
              onImportFinished={refreshStorage}
              workflow={workflow}
            />
            <WorkbookPanel
              kind="replacement"
              updatedAt={dataUpdates?.replacement}
              driveUrl={driveLinks.replacement}
              onDriveUrlChange={(url) => updateDriveLink("replacement", url)}
              onImportFinished={refreshStorage}
            />
            <AppendReplacements updatedAt={dataUpdates?.append} onFinished={refreshAfterAppend} />
            <FilterRecords refresh={storageRevision} workflow={workflow} onWorkflowChange={setWorkflow}>
              <ReleaseDates
                updatedAt={dataUpdates?.releaseDates}
                alreadyUsed={dataUpdates?.hasReleaseDates === 1}
                driveUrl={driveLinks.releaseDates}
                onDriveUrlChange={(url) => updateDriveLink("releaseDates", url)}
                onSaved={refreshStorage}
              />
            </FilterRecords>
          </main>
          <Reports
            active={activeSection === "reports"}
            activeTab={reportTab}
            onTabChange={(nextTab) => {
              setReportTab(nextTab);
              const targetHash = nextTab === "tables" ? "#reports-tables" : "#reports";
              if (window.location.hash !== targetHash) {
                window.history.replaceState(null, "", targetHash);
              }
            }}
            revision={storageRevision}
            slotsUpdatedAt={workflow?.updates.slots ?? null}
            driveLinks={driveLinks}
            driveLinksLoaded={driveLinksLoaded}
            onSnapshotUrlChange={(url) => updateDriveLink("snapshot", url)}
          />
        </div>
      </div>
    </>
  );
}

function WorkbookPanel({
  kind,
  updatedAt,
  driveUrl,
  onDriveUrlChange,
  onImportFinished,
  externalRevision = 0,
  workflow,
}: {
  kind: ImportKind;
  updatedAt: string | null | undefined;
  driveUrl: string | null;
  onDriveUrlChange: (url: string | null) => void;
  onImportFinished: () => void;
  externalRevision?: number;
  workflow?: SavedWorkflow | null;
}) {
  const { uid, requestDriveAccessToken, clearDriveAccessToken } = useFirebaseAuth();
  const picker = useRef<HTMLInputElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderDialog = useRef<HTMLDialogElement>(null);
  const driveDialog = useRef<HTMLDialogElement>(null);
  const clearDialog = useRef<HTMLDialogElement>(null);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [folders, setFolders] = useState<SelectableFolder[]>([]);
  const [folderSource, setFolderSource] = useState<"local" | "drive">("local");
  const [driveRootName, setDriveRootName] = useState("");
  const [checkedFolders, setCheckedFolders] = useState<Set<string>>(new Set());
  const [selectionNote, setSelectionNote] = useState("");
  const [running, setRunning] = useState(false);
  const [loadingDrive, setLoadingDrive] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [summary, setSummary] = useState("");
  const [revision, setRevision] = useState(0);
  const [driveDraft, setDriveDraft] = useState(driveUrl ?? "");
  const [driveError, setDriveError] = useState("");
  const [savingDriveUrl, setSavingDriveUrl] = useState(false);
  const [reopenDriveAfterSave, setReopenDriveAfterSave] = useState(false);
  const localLocationDialog = useRef<HTMLDialogElement>(null);
  const [localDialogTarget, setLocalDialogTarget] = useState<LocalLocationTarget>("folder");
  const [localDialogOpenKey, setLocalDialogOpenKey] = useState(0);
  const allLocalLocations = useSyncExternalStore(
    subscribeLocalLocations,
    () => getSavedLocalLocationsSnapshot(uid),
    getServerLocalLocationsSnapshot,
  );
  useEffect(() => {
    if (uid) void preloadLocalLocationHandles(uid);
  }, [uid]);
  const savedFolderLoc = allLocalLocations[kind].folder;
  const savedFileLoc = allLocalLocations[kind].file;
  const pending = queue.filter(({ state }) => state === "ready" || state === "error");
  const folderCount = new Set(queue.map(({ folder }) => folder).filter(Boolean)).size;
  const defaultLinkForKind = kind === "repair" ? DEFAULT_REPAIR_DRIVE_URL : null;
  const kindLabel = kind.charAt(0).toUpperCase() + kind.slice(1);

  function openDriveDialog(reopenAfter = false) {
    setReopenDriveAfterSave(reopenAfter);
    setDriveDraft(driveUrl ?? "");
    setDriveError("");
    driveDialog.current?.showModal();
  }

  async function openGoogleDriveFolders(targetUrl = driveUrl) {
    if (running || loadingDrive) return;
    if (!targetUrl) {
      openDriveDialog(true);
      return;
    }
    setSelectionNote("");
    setLoadingDrive(true);
    try {
      let token = await requestDriveAccessToken();
      let listing;
      try {
        listing = await listDriveRepairFolders(targetUrl, token);
      } catch (error) {
        if (error instanceof DriveAuthError) {
          clearDriveAccessToken();
          token = await requestDriveAccessToken({ forceConsent: true });
          listing = await listDriveRepairFolders(targetUrl, token);
        } else {
          throw error;
        }
      }

      if (!listing.folders.length) {
        setSelectionNote(`No Excel files found directly in this Google Drive ${kind} folder or its immediate subfolders.`);
        return;
      }

      setFolderSource("drive");
      setDriveRootName(listing.rootName);
      setFolders(listing.folders);
      setCheckedFolders(new Set(listing.folders.length === 1 ? [listing.folders[0].path] : []));
      folderDialog.current?.showModal();
    } catch (error) {
      if (error instanceof DriveAuthError) {
        clearDriveAccessToken();
      }
      setSelectionNote(error instanceof Error ? error.message : "Could not open the Google Drive folder.");
    } finally {
      setLoadingDrive(false);
    }
  }

  async function saveDriveLink(event: FormEvent) {
    event.preventDefault();
    if (savingDriveUrl || !uid) return;
    const rawTrimmed = driveDraft.trim();
    const candidate = /^[a-zA-Z0-9_-]{10,128}$/.test(rawTrimmed)
      ? `https://drive.google.com/drive/folders/${rawTrimmed}`
      : rawTrimmed;
    const normalized = normalizeDriveUrl(candidate);
    if (!normalized || !extractDriveFolderId(normalized)) {
      setDriveError("Enter a valid Google Drive folder link (for example https://drive.google.com/drive/folders/...).");
      return;
    }
    setSavingDriveUrl(true);
    setDriveError("");
    try {
      const saved = await saveDriveLinkToFirestore(uid, kind, normalized);
      onDriveUrlChange(saved);
      setDriveDraft(saved ?? "");
      const shouldOpen = reopenDriveAfterSave;
      setReopenDriveAfterSave(false);
      driveDialog.current?.close();
      if (shouldOpen && saved) {
        await openGoogleDriveFolders(saved);
      }
    } catch (error) {
      setDriveError(formatFirestoreErrorMessage(error, "Could not save Google Drive link."));
    } finally {
      setSavingDriveUrl(false);
    }
  }

  async function clearKindData() {
    if (!uid || clearing || running) return;
    setClearing(true);
    try {
      await clearLoadedDriveData(uid, kind);
      setQueue([]);
      setSummary("");
      setSelectionNote(`Cleared loaded ${kind} records from this browser cache. Your Google Drive files are untouched.`);
      setRevision((current) => current + 1);
      onImportFinished();
      clearDialog.current?.close();
    } finally {
      setClearing(false);
    }
  }

  const updateItem = useCallback((key: string, state: QueueItem["state"], message?: string) => {
    setQueue((old) => old.map((item) => item.key === key ? { ...item, state, message } : item));
  }, []);

  function openLocalLocationEditor(target: LocalLocationTarget) {
    if (running || loadingDrive) return;
    setLocalDialogTarget(target);
    setLocalDialogOpenKey((prev) => prev + 1);
    localLocationDialog.current?.showModal();
  }

  async function triggerLocalFolders(explicitPath?: string) {
    if (running || loadingDrive) return;
    const rememberedPath = explicitPath ?? savedFolderLoc?.path;
    if (rememberedPath) {
      const copied = copyPathToClipboardSync(rememberedPath);
      setSelectionNote(
        copied
          ? `Path copied (${rememberedPath}) — press Ctrl+V then Enter in the picker to open it.`
          : `Default folder: ${rememberedPath} — paste it into the picker address bar to jump there.`,
      );
    }
    if (uid && canUseNativeFileSystemPicker()) {
      const native = await pickNativeFolderWithMemory(uid, kind, explicitPath);
      if (native) {
        if (!native.folders.length) {
          if (native.saved) {
            setSelectionNote("No Excel files found directly in this folder or its immediate subfolders.");
          }
          return;
        }
        setSelectionNote("");
        setFolderSource("local");
        setDriveRootName("");
        setFolders(native.folders);
        setCheckedFolders(new Set(native.folders.length === 1 ? [native.folders[0].path] : []));
        folderDialog.current?.showModal();
        return;
      }
    }
    picker.current?.click();
  }

  async function triggerLocalFile(explicitPath?: string) {
    if (running || loadingDrive) return;
    const rememberedPath = explicitPath ?? savedFileLoc?.path;
    if (rememberedPath) {
      const copied = copyPathToClipboardSync(rememberedPath);
      setSelectionNote(
        copied
          ? `Path copied (${rememberedPath}) — press Ctrl+V then Enter in the file dialog to open it.`
          : `Default file: ${rememberedPath} — paste it into the file dialog to jump there.`,
      );
    }
    if (uid && canUseNativeFileSystemPicker()) {
      const native = await pickNativeFileWithMemory(uid, kind, explicitPath);
      if (native) {
        if (native.file) {
          addLocalFiles([native.file]);
        }
        return;
      }
    }
    filePicker.current?.click();
  }

  async function openSavedFolderHandle() {
    if (!uid || running || loadingDrive) return;
    try {
      const foldersList = await reopenSavedHandleForFolder(uid, kind);
      if (!foldersList) {
        await triggerLocalFolders();
        return;
      }
      if (!foldersList.length) {
        setSelectionNote("No Excel files found directly in the remembered folder or its immediate subfolders.");
        return;
      }
      setSelectionNote("");
      setFolderSource("local");
      setDriveRootName("");
      setFolders(foldersList);
      setCheckedFolders(new Set(foldersList.length === 1 ? [foldersList[0].path] : []));
      folderDialog.current?.showModal();
    } catch (error) {
      setSelectionNote(error instanceof Error ? error.message : "Could not open remembered folder.");
    }
  }

  async function openSavedFileHandle() {
    if (!uid || running || loadingDrive) return;
    try {
      const file = await reopenSavedHandleForFile(uid, kind);
      if (!file) {
        await triggerLocalFile();
        return;
      }
      addLocalFiles([file]);
    } catch (error) {
      setSelectionNote(error instanceof Error ? error.message : "Could not open remembered file.");
    }
  }

  function addLocalFiles(files: File[]) {
    const valid = files.filter((file) => isRepairWorkbook(file));
    if (!valid.length) {
      setSelectionNote("Choose an Excel workbook (.xlsx, .xlsm, .xlsb, .xls).");
      return;
    }
    setSelectionNote("");
    queueFiles(valid.map((file) => ({ path: file.name, folder: "", file })));
  }

  function chooseFolders(files: FileList | null) {
    if (!files?.length) return;
    const available = groupRepairFolders(files);
    if (!available.length) {
      setSelectionNote("No Excel files found directly in this folder or its immediate subfolders.");
      return;
    }
    const firstRoot = available[0]?.path.split("/")[0] ?? "";
    if (uid && firstRoot && !savedFolderLoc?.path) {
      void saveDefaultLocalLocation(uid, kind, "folder", firstRoot);
    }
    setSelectionNote("");
    setFolderSource("local");
    setDriveRootName("");
    setFolders(available);
    setCheckedFolders(new Set(available.length === 1 ? [available[0].path] : []));
    folderDialog.current?.showModal();
  }

  function toggleFolder(path: string) {
    setCheckedFolders((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function addSelectedFolders(event: FormEvent) {
    event.preventDefault();
    if (!checkedFolders.size) return;
    queueFiles(folders
      .filter(({ path }) => checkedFolders.has(path))
      .flatMap(({ path: folder, files }) => files.map((entry) => ({ ...entry, folder }))));
    folderDialog.current?.close();
  }

  function addFile(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    if (!isRepairWorkbook(file)) {
      setSelectionNote("Choose an Excel workbook with a supported file extension.");
      return;
    }
    queueFiles([{ file, path: file.name, folder: "" }]);
  }

  function queueFiles(files: Pick<QueueItem, "file" | "driveFile" | "path" | "folder">[]) {
    const selectedFiles = files.map((entry): QueueItem => ({
      ...entry,
      key: entry.driveFile
        ? JSON.stringify(["drive", entry.driveFile.id, entry.path, entry.driveFile.size, entry.driveFile.modifiedTime])
        : JSON.stringify(["local", entry.path, entry.file?.size ?? 0, entry.file?.lastModified ?? 0]),
      state: "ready",
    }))
      .sort((a, b) => a.path.localeCompare(b.path));
    setQueue((old) => {
      const seen = new Set(old.map((item) => item.key));
      return [...old, ...selectedFiles.filter((item) => !seen.has(item.key))];
    });
    setSelectionNote("");
    setSummary("");
  }

  async function importFiles() {
    if (running || !pending.length || !uid) return;
    setRunning(true);
    setSummary("");
    let driveToken: string | null = null;
    if (pending.some((item) => item.driveFile && !item.file)) {
      try {
        driveToken = await requestDriveAccessToken();
      } catch (error) {
        setRunning(false);
        setSelectionNote(error instanceof Error ? error.message : "Connect Google Drive to load selected Drive files.");
        return;
      }
    }

    let added = 0;
    let skipped = 0;
    let failures = 0;
    for (const item of pending) {
      try {
        let localFile = item.file;
        if (!localFile && item.driveFile) {
          updateItem(item.key, "reading", "Downloading from Google Drive…");
          if (!driveToken) {
            throw new DriveAuthError();
          }
          localFile = await downloadDriveWorkbook(item.driveFile, driveToken);
        }
        if (!localFile) {
          throw new Error("Workbook file is unavailable.");
        }
        updateItem(item.key, "reading", kind === "replacement" ? "Reading replacement workbook…" : "Reading first worksheet…");
        const data = await readWorkbook(localFile, kind);
        const total = formatNumber.format(data.rows.length);
        updateItem(item.key, "uploading", `Loading 0 of ${total} rows…`);
        const counts = await saveWorkbook(uid, kind, item.path, data, (done, inserted, alreadySaved) => {
          added += inserted;
          skipped += alreadySaved;
          updateItem(item.key, "uploading", `Loading ${formatNumber.format(done)} of ${total} rows…`);
        });
        updateItem(item.key, "done", `${formatNumber.format(counts.inserted)} loaded · ${formatNumber.format(counts.skipped)} already loaded`);
      } catch (error) {
        failures++;
        if (error instanceof DriveAuthError) {
          clearDriveAccessToken();
          driveToken = null;
        }
        updateItem(item.key, "error", formatFirestoreErrorMessage(error, "Load failed. Try again."));
      }
    }
    setRunning(false);
    setSummary(`${formatNumber.format(added)} rows loaded · ${formatNumber.format(skipped)} already loaded${failures ? ` · ${failures} ${failures === 1 ? "file needs" : "files need"} attention` : ""}`);
    setRevision((current) => current + 1);
    onImportFinished();
  }

  return (
    <div className="workbook-panel">
      <section aria-labelledby={`${kind}-import-heading`} className="panel import-panel">
        <div className="import-top">
          <div className="folder-icon"><FolderPlus size={26} strokeWidth={1.6} /></div>
          <div>
            <h2 className="import-heading" id={`${kind}-import-heading`}>Import {kind} folders</h2>
            <StepUpdated at={updatedAt} />
            <p>Load {kind} workbooks directly from Google Drive or your device to build tables and reports locally—no rows are copied to Firestore.</p>
          </div>
          <div className="import-actions">
            <div className="drive-action-row">
              <button
                type="button"
                className="button primary"
                disabled={running || loadingDrive}
                title={driveUrl ? `Load ${kind} folders from ${driveUrl}` : `Set Google Drive ${kind} folder link`}
                onClick={() => void openGoogleDriveFolders()}
              >
                <HardDrive size={17} /> {loadingDrive ? "Loading Drive…" : "Google Drive"}
              </button>
              <button
                type="button"
                className="button secondary drive-edit-button"
                aria-label={`Edit Google Drive ${kind} folder link`}
                title={`Edit Google Drive ${kind} folder link`}
                disabled={running || loadingDrive}
                onClick={() => openDriveDialog(false)}
              >
                <Pencil size={15} />
              </button>
            </div>
            <div className="drive-action-row">
              <button
                className="button secondary"
                type="button"
                title={savedFolderLoc ? `Add folders (default: ${savedFolderLoc.path})` : `Add ${kind} folders`}
                onClick={() => void triggerLocalFolders()}
                disabled={running || loadingDrive}
              >
                <FolderPlus size={17} /> Add Folders
              </button>
              <button
                type="button"
                className={`button secondary drive-edit-button${savedFolderLoc ? " quick-icon-active" : ""}`}
                aria-label={`Paste or set default ${kind} folder location`}
                title={savedFolderLoc ? `Default folder: ${savedFolderLoc.path}` : `Paste default ${kind} folder location`}
                disabled={running || loadingDrive}
                onClick={() => openLocalLocationEditor("folder")}
              >
                <ClipboardPaste size={15} />
              </button>
            </div>
            <div className="drive-action-row">
              <button
                className="button secondary"
                type="button"
                title={savedFileLoc ? `Add file (default: ${savedFileLoc.path})` : `Add ${kind} file`}
                onClick={() => void triggerLocalFile()}
                disabled={running || loadingDrive}
              >
                <FilePlus size={17} /> Add File
              </button>
              <button
                type="button"
                className={`button secondary drive-edit-button${savedFileLoc ? " quick-icon-active" : ""}`}
                aria-label={`Paste or set default ${kind} file location`}
                title={savedFileLoc ? `Default file: ${savedFileLoc.path}` : `Paste default ${kind} file location`}
                disabled={running || loadingDrive}
                onClick={() => openLocalLocationEditor("file")}
              >
                <ClipboardPaste size={15} />
              </button>
            </div>
          </div>
          <input ref={picker} type="file" aria-label="Open the containing folder" hidden
            {...{ webkitdirectory: "" }}
            onChange={(event) => {
              chooseFolders(event.currentTarget.files);
              event.currentTarget.value = "";
            }} />
          <input ref={filePicker} type="file" aria-label={`Choose one ${kind} workbook`} hidden
            accept=".xlsx,.xlsm,.xlsb,.xls"
            onChange={(event) => {
              const picked = event.currentTarget.files?.[0];
              if (uid && picked && isRepairWorkbook(picked) && !savedFileLoc?.path) {
                void saveDefaultLocalLocation(uid, kind, "file", picked.name);
              }
              addFile(event.currentTarget.files);
              event.currentTarget.value = "";
            }} />
        </div>
        {(savedFolderLoc || savedFileLoc) && (
          <div className="saved-local-defaults">
            {savedFolderLoc && (
              <div className="saved-local-line">
                <span>Default folder:</span>
                <span className="saved-local-path" title={savedFolderLoc.path}>{savedFolderLoc.path}</span>
                {savedFolderLoc.handleName && (
                  <button
                    type="button"
                    className="quick-text-action quick-text-action-accent"
                    disabled={running || loadingDrive}
                    onClick={() => void openSavedFolderHandle()}
                  >
                    Open saved
                  </button>
                )}
                <button
                  type="button"
                  className="quick-text-action"
                  disabled={running || loadingDrive}
                  onClick={() => {
                    const copied = copyPathToClipboardSync(savedFolderLoc.path);
                    setSelectionNote(
                      copied
                        ? `Folder path copied (${savedFolderLoc.path}).`
                        : "Could not copy automatically — select the path in Edit.",
                    );
                  }}
                >
                  Copy
                </button>
                <button
                  type="button"
                  className="quick-text-action"
                  disabled={running || loadingDrive}
                  onClick={() => openLocalLocationEditor("folder")}
                >
                  Edit
                </button>
              </div>
            )}
            {savedFileLoc && (
              <div className="saved-local-line">
                <span>Default file:</span>
                <span className="saved-local-path" title={savedFileLoc.path}>{savedFileLoc.path}</span>
                {savedFileLoc.handleName && (
                  <button
                    type="button"
                    className="quick-text-action quick-text-action-accent"
                    disabled={running || loadingDrive}
                    onClick={() => void openSavedFileHandle()}
                  >
                    Open saved
                  </button>
                )}
                <button
                  type="button"
                  className="quick-text-action"
                  disabled={running || loadingDrive}
                  onClick={() => {
                    const copied = copyPathToClipboardSync(savedFileLoc.path);
                    setSelectionNote(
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
                  disabled={running || loadingDrive}
                  onClick={() => openLocalLocationEditor("file")}
                >
                  Edit
                </button>
              </div>
            )}
          </div>
        )}
        <div className="import-note-row">
          <div className="import-note">
            Supported files: .xlsx, .xlsm, .xlsb, .xls, and Google Sheets. {kind === "repair" && "Include column headers in row 1."}{kind === "activation" && "The first nonempty row is the header."}
          </div>
          {updatedAt && (
            <button
              type="button"
              className="button secondary compact"
              disabled={running || clearing}
              onClick={() => clearDialog.current?.showModal()}
            >
              <Trash2 size={14} /> Clear loaded
            </button>
          )}
        </div>
        {selectionNote && <p className="notice" role="status">{selectionNote}</p>}
        {!!queue.length && (
          <div className="queue">
            <div className="queue-heading">
              {formatNumber.format(queue.length)} {queue.length === 1 ? "file" : "files"}
              {folderCount > 0 && queue.every(({ folder }) => folder) ? ` from ${folderCount} ${folderCount === 1 ? "folder" : "folders"}` : " selected"}
            </div>
            <ul className="file-list">
              {queue.map((item) => (
                <li key={item.key}>
                  <FileSpreadsheet className="file-icon" size={18} />
                  <div className="file-text">
                    <span className="file-name">{item.path}</span>
                    <span className={item.state === "error" ? "error-text" : "muted"}>{item.message ?? "Ready to load"}</span>
                  </div>
                  <button className="icon-button" aria-label={`Remove ${item.path} from the list`} disabled={running} onClick={() => setQueue((old) => old.filter(({ key }) => key !== item.key))}><X size={17} /></button>
                </li>
              ))}
            </ul>
            <div className="queue-actions">
              <p role="status">{summary}</p>
              <button className="button primary" disabled={running || !pending.length} onClick={importFiles}>
                <Upload size={16} /> {running ? "Loading…" : `Load ${pending.length} ${pending.length === 1 ? "file" : "files"}`}
              </button>
            </div>
          </div>
        )}
      </section>

      <WorkbookTable key={JSON.stringify(workflow?.filters)} kind={kind} refresh={revision}
        externalRevision={externalRevision} filters={workflow?.filters}
        mergeRepair={!!workflow?.updates.merge || workflow?.mergeInProgress} initiallyOpen={false} />

      <dialog
        ref={folderDialog}
        onClose={() => {
          if (folderDialog.current?.open) return;
          setFolders([]);
          setCheckedFolders(new Set());
        }}
        aria-labelledby={`${kind}-folder-dialog-title`}
      >
        <form onSubmit={addSelectedFolders}>
          <header className="detail-header">
            <h2 id={`${kind}-folder-dialog-title`}>
              {folderSource === "drive" ? `Choose ${kind} folders from Google Drive` : `Choose ${kind} folders`}
            </h2>
            <button type="button" className="icon-button" aria-label="Close folder selection" onClick={() => folderDialog.current?.close()}><X size={21} /></button>
          </header>
          <div className="folder-options">
            {folderSource === "drive" && (
              <div className="folder-source-bar">
                <span>Folder: <strong>{driveRootName || "Google Drive"}</strong></span>
                <button
                  type="button"
                  className="button secondary compact"
                  onClick={() => {
                    folderDialog.current?.close();
                    openDriveDialog(true);
                  }}
                >
                  Change link
                </button>
              </div>
            )}
            <p>Check the folders you want to add. Only Excel workbooks and Google Sheets directly inside each checked folder will be queued.</p>
            <ul className="folder-list">
              {folders.map((folder) => (
                <li key={folder.path}>
                  <label>
                    <input type="checkbox" checked={checkedFolders.has(folder.path)} onChange={() => toggleFolder(folder.path)} />
                    <span className="folder-path">{folder.path}</span>
                    <span className="muted">{formatNumber.format(folder.files.length)} {folder.files.length === 1 ? "file" : "files"}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
          <div className="folder-actions">
            <span>{checkedFolders.size} selected</span>
            <button className="button primary" disabled={!checkedFolders.size} type="submit">Add selected folders</button>
          </div>
        </form>
      </dialog>

      <dialog
        ref={driveDialog}
        onClose={() => {
          setDriveError("");
          setReopenDriveAfterSave(false);
        }}
        aria-labelledby={`${kind}-drive-dialog-title`}
      >
        <form onSubmit={saveDriveLink}>
          <header className="detail-header">
            <h2 id={`${kind}-drive-dialog-title`}>Google Drive {kind} folder link</h2>
            <button
              type="button"
              className="icon-button"
              aria-label={`Close Google Drive ${kind} folder link settings`}
              onClick={() => driveDialog.current?.close()}
            >
              <X size={21} />
            </button>
          </header>
          <div className="folder-options">
            <p>Set the Google Drive folder URL that the Google Drive button scans for {kind} folders.</p>
            <label className="drive-link-field">
              <span>Google Drive folder URL</span>
              <div className="input-with-paste">
                <input
                  type="url"
                  required
                  maxLength={2000}
                  value={driveDraft}
                  placeholder={defaultLinkForKind ?? "https://drive.google.com/drive/folders/..."}
                  onChange={(event) => {
                    setDriveDraft(event.target.value);
                    if (driveError) setDriveError("");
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
                          setDriveError("Clipboard is empty.");
                          return;
                        }
                        setDriveDraft(cleaned);
                        setDriveError("");
                      })
                      .catch((err) => {
                        setDriveError(err instanceof Error ? err.message : "Could not read clipboard.");
                      });
                  }}
                >
                  <ClipboardPaste size={15} aria-hidden="true" /> Paste
                </button>
              </div>
            </label>
            {driveError && <p className="notice" role="alert">{driveError}</p>}
          </div>
          <div className="drive-link-actions">
            {defaultLinkForKind && (
              <button
                type="button"
                className="button secondary"
                disabled={savingDriveUrl || driveDraft.trim() === defaultLinkForKind}
                onClick={() => {
                  setDriveDraft(defaultLinkForKind);
                  setDriveError("");
                }}
              >
                Reset to default
              </button>
            )}
            <div className="drive-link-actions-end">
              <button
                type="button"
                className="button secondary"
                disabled={savingDriveUrl}
                onClick={() => driveDialog.current?.close()}
              >
                Cancel
              </button>
              <button className="button primary" type="submit" disabled={savingDriveUrl}>
                {savingDriveUrl ? "Saving…" : reopenDriveAfterSave ? "Save & open folders" : "Save link"}
              </button>
            </div>
          </div>
        </form>
      </dialog>

      <dialog ref={clearDialog} aria-labelledby={`${kind}-clear-dialog-title`}>
        <header className="detail-header">
          <h2 id={`${kind}-clear-dialog-title`}>Clear loaded {kind} records?</h2>
          <button type="button" className="icon-button" aria-label="Close confirmation" onClick={() => clearDialog.current?.close()}>
            <X size={21} />
          </button>
        </header>
        <div className="folder-options">
          <p>This removes the locally loaded {kind} rows from your browser cache so you can reload fresh from Google Drive. Your Google Drive files and saved links are not affected.</p>
        </div>
        <div className="drive-link-actions">
          <div className="drive-link-actions-end">
            <button type="button" className="button secondary" disabled={clearing} onClick={() => clearDialog.current?.close()}>
              Cancel
            </button>
            <button type="button" className="button primary" disabled={clearing} onClick={() => void clearKindData()}>
              {clearing ? "Clearing…" : `Clear ${kind} data`}
            </button>
          </div>
        </div>
      </dialog>
      <LocalLocationDialog
        dialogRef={localLocationDialog}
        openKey={localDialogOpenKey}
        kindLabel={kindLabel}
        target={localDialogTarget}
        savedLocation={localDialogTarget === "folder" ? savedFolderLoc : savedFileLoc}
        onSavePath={(cleanedPath, openPickerAfter) => {
          if (!uid) return;
          if (openPickerAfter) {
            saveDefaultLocalLocationSync(uid, kind, localDialogTarget, cleanedPath);
            if (localDialogTarget === "folder") void triggerLocalFolders(cleanedPath);
            else void triggerLocalFile(cleanedPath);
            return;
          }
          return saveDefaultLocalLocation(uid, kind, localDialogTarget, cleanedPath).then(() => {
            setSelectionNote(`Default ${kind} ${localDialogTarget} location saved.`);
          });
        }}
        onSaveDriveUrl={async (url) => {
          if (!uid) return;
          const normalized = normalizeDriveUrl(url);
          if (!normalized) throw new Error("Enter a valid Google Drive folder URL.");
          const saved = await saveDriveLinkToFirestore(uid, kind, normalized);
          onDriveUrlChange(saved);
          setDriveDraft(saved ?? "");
          setSelectionNote(`Google Drive ${kind} folder link saved.`);
        }}
        onPastedFiles={(files) => {
          addLocalFiles(files);
        }}
        onClear={async () => {
          if (!uid) return;
          await clearDefaultLocalLocation(uid, kind, localDialogTarget);
        }}
      />
    </div>
  );
}
