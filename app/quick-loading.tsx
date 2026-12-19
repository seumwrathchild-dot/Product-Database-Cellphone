"use client";

import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  FilePlus,
  FileSpreadsheet,
  FolderPlus,
  HardDrive,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import type { DataStepUpdates } from "../lib/data-step-updates";
import type { ImportKind } from "../lib/fields";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  appendReplacementsBatchInFirestore,
  DEFAULT_REPAIR_DRIVE_URL,
  flushWorkbookImportCache,
  getAppendReplacementScopeFromFirestore,
  normalizeDriveUrl,
  releaseWorkbookImportIndexes,
  runActivationRepairMergeInFirestore,
  runActivationSlotsInFirestore,
  saveDriveLinkToFirestore,
  saveReleaseDatesToFirestore,
  saveWorkbookBatchToFirestore,
  saveWorkflowToFirestore,
  type DriveLinksMap,
  type SourceRowTuple,
} from "../lib/firestore-store";
import {
  downloadDriveWorkbook,
  DriveAuthError,
  extractDriveFileOrFolderId,
  extractDriveFolderId,
  listDriveRepairFolders,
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
import { emptyFilters, type SavedWorkflow } from "../lib/record-filters";
import { releaseDateImportLimit, type ReleaseDateImportRow } from "../lib/release-dates";
import { groupRepairFolders, isRepairWorkbook } from "../lib/repair-folders";
import { useFirebaseAuth } from "./firebase-provider";
import { LocalLocationDialog } from "./local-location-dialog";
import { StepUpdated } from "./step-updated";
import { panels } from "./workbook-table";

export type QuickRowKey = ImportKind | "releaseDates";

type QueuedSourceFile = {
  key: string;
  path: string;
  folder: string;
  file?: File;
  driveFile?: DriveWorkbookFile;
};

type SelectableFolder = {
  path: string;
  files: { path: string; file?: File; driveFile?: DriveWorkbookFile }[];
};

type RowStatus = "idle" | "scanning" | "running" | "paused" | "done" | "stopped" | "error";

class QuickLoadCancelledError extends Error {
  constructor() {
    super("Quick Load stopped.");
    this.name = "QuickLoadCancelledError";
  }
}

function isCancelledError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof QuickLoadCancelledError) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

type QuickRowState = {
  sourceKind: "none" | "drive-picked" | "local";
  items: QueuedSourceFile[];
  status: RowStatus;
  progressDone: number;
  progressTotal: number;
  message: string;
  error: string;
};

type PipelineStepKey = "append" | "createdDates" | "merge" | "slots";
type PipelineStepStatus = "pending" | "running" | "done" | "skipped" | "error";
type PipelineStepState = {
  status: PipelineStepStatus;
  detail: string;
};

const formatNumber = new Intl.NumberFormat("en-US");

const rowDefinitions: readonly {
  key: QuickRowKey;
  label: string;
  subtitle: string;
  supportsFolders: boolean;
}[] = [
  {
    key: "repair",
    label: "Repair",
    subtitle: "Service requests and spare parts",
    supportsFolders: true,
  },
  {
    key: "activation",
    label: "Activation",
    subtitle: "Device registrations and orders",
    supportsFolders: true,
  },
  {
    key: "replacement",
    label: "Replacement",
    subtitle: "Replacement handsets and IMEIs",
    supportsFolders: true,
  },
  {
    key: "releaseDates",
    label: "Model Release Dates",
    subtitle: "Model launch dates and phone types",
    supportsFolders: false,
  },
];

const pipelineDefinitions: readonly { key: PipelineStepKey; step: string; label: string }[] = [
  { key: "append", step: "01", label: "Append Replacements" },
  { key: "createdDates", step: "02", label: "Created Date from SR No." },
  { key: "merge", step: "03", label: "Merge Repair into Activation" },
  { key: "slots", step: "04", label: "Calculate Slots" },
];

function emptyRowState(): QuickRowState {
  return {
    sourceKind: "none",
    items: [],
    status: "idle",
    progressDone: 0,
    progressTotal: 0,
    message: "",
    error: "",
  };
}

function initialPipelineState(): Record<PipelineStepKey, PipelineStepState> {
  return {
    append: { status: "pending", detail: "Waiting for files" },
    createdDates: { status: "pending", detail: "Waiting for files" },
    merge: { status: "pending", detail: "Waiting for files" },
    slots: { status: "pending", detail: "Waiting for files" },
  };
}

function streamWorkbookInWorker(
  file: File,
  kind: ImportKind,
  signal: AbortSignal,
  activeWorkers: Set<Worker>,
  onChunk: (chunk: { hash: string; sheet?: string; rows: SourceRowTuple[] }) => Promise<void>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new QuickLoadCancelledError());
      return;
    }
    const worker = new Worker("/read-workbook.js");
    activeWorkers.add(worker);
    let settled = false;
    const cleanup = () => {
      activeWorkers.delete(worker);
      signal.removeEventListener("abort", onAbort);
    };
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      if (err !== undefined) reject(err);
      else resolve();
    };
    const onAbort = () => {
      finish(new QuickLoadCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = async ({ data }) => {
      if (settled) return;
      if (data?.type === "chunk") {
        try {
          await onChunk({ hash: data.hash, sheet: data.sheet, rows: data.rows });
          if (settled || signal.aborted) {
            finish(new QuickLoadCancelledError());
            return;
          }
          worker.postMessage({ type: "ack" });
        } catch (error) {
          finish(error);
        }
        return;
      }
      if (data?.type === "done") {
        finish();
        return;
      }
      if (data?.type === "error" || data?.error) {
        finish(new Error(data.error || "The Excel reader could not open this file."));
      }
    };
    worker.onerror = () => {
      finish(new Error("The Excel reader could not open this file."));
    };
    worker.postMessage({ file, kind, fields: panels[kind].columns, stream: true, chunkSize: 5000 });
  });
}

function readReleaseDatesInWorker(
  file: File,
  signal: AbortSignal,
  activeWorkers: Set<Worker>,
): Promise<ReleaseDateImportRow[]> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new QuickLoadCancelledError());
      return;
    }
    const worker = new Worker("/read-workbook.js");
    activeWorkers.add(worker);
    const cleanup = () => {
      activeWorkers.delete(worker);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      worker.terminate();
      reject(new QuickLoadCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = ({ data }) => {
      cleanup();
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data.rows);
    };
    worker.onerror = () => {
      cleanup();
      worker.terminate();
      reject(new Error("Could not read the release date workbook."));
    };
    worker.postMessage({ file, kind: "releaseDates" });
  });
}

function buildQueuedItems(
  entries: { path: string; folder: string; file?: File; driveFile?: DriveWorkbookFile }[],
): QueuedSourceFile[] {
  return entries
    .map((entry) => ({
      ...entry,
      key: entry.driveFile
        ? JSON.stringify(["drive", entry.driveFile.id, entry.path, entry.driveFile.size, entry.driveFile.modifiedTime])
        : JSON.stringify(["local", entry.path, entry.file?.size ?? 0, entry.file?.lastModified ?? 0]),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function QuickLoading({
  active,
  driveLinks,
  dataUpdates,
  workflow,
  onDriveLinkChange,
  onWorkflowChange,
  onFinished,
}: {
  active: boolean;
  driveLinks: DriveLinksMap;
  dataUpdates: DataStepUpdates | null;
  workflow: SavedWorkflow | null;
  onDriveLinkChange: (kind: QuickRowKey, url: string | null) => void;
  onWorkflowChange: (workflow: SavedWorkflow) => void;
  onFinished: () => void;
}) {
  const { uid, requestDriveAccessToken, clearDriveAccessToken } = useFirebaseAuth();

  useEffect(() => {
    if (uid) void preloadLocalLocationHandles(uid);
  }, [uid]);

  const [rows, setRows] = useState<Record<QuickRowKey, QuickRowState>>(() => ({
    repair: emptyRowState(),
    activation: emptyRowState(),
    replacement: emptyRowState(),
    releaseDates: emptyRowState(),
  }));
  const [autoScanOverride, setAutoScanOverride] = useState<Partial<Record<QuickRowKey, boolean>>>({});
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [paused, setPaused] = useState(false);
  const [runComplete, setRunComplete] = useState(false);
  const [globalError, setGlobalError] = useState("");
  const [globalNotice, setGlobalNotice] = useState("");
  const [pipeline, setPipeline] = useState<Record<PipelineStepKey, PipelineStepState>>(initialPipelineState);
  const [pipelineStarted, setPipelineStarted] = useState(false);

  const runningRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeControllersRef = useRef<Set<AbortController>>(new Set());
  const activeWorkersRef = useRef<Set<Worker>>(new Set());
  const pausedRef = useRef(false);
  const pauseWaitersRef = useRef<(() => void)[]>([]);
  const standaloneRowPromisesRef = useRef<Map<QuickRowKey, Promise<void>>>(new Map());
  const retriedSuccessRef = useRef<Set<QuickRowKey>>(new Set());
  const parseBusyRef = useRef(false);
  const parseWaitersRef = useRef<(() => void)[]>([]);
  const activeDownloadsRef = useRef(0);
  const downloadWaitersRef = useRef<(() => void)[]>([]);

  const acquireDownloadSlot = useCallback(async (signal: AbortSignal): Promise<() => void> => {
    const maxBufferedFiles = 2;
    if (signal.aborted) throw new QuickLoadCancelledError();
    while (activeDownloadsRef.current >= maxBufferedFiles) {
      await new Promise<void>((resolve, reject) => {
        const onGrant = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          downloadWaitersRef.current = downloadWaitersRef.current.filter((fn) => fn !== onGrant);
          reject(new QuickLoadCancelledError());
        };
        downloadWaitersRef.current.push(onGrant);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      if (signal.aborted) throw new QuickLoadCancelledError();
    }
    activeDownloadsRef.current += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeDownloadsRef.current = Math.max(0, activeDownloadsRef.current - 1);
      const next = downloadWaitersRef.current.shift();
      if (next) next();
    };
  }, []);

  const acquireParseSlot = useCallback(async (signal: AbortSignal): Promise<() => void> => {
    if (signal.aborted) throw new QuickLoadCancelledError();
    while (parseBusyRef.current) {
      await new Promise<void>((resolve, reject) => {
        const onGrant = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          parseWaitersRef.current = parseWaitersRef.current.filter((fn) => fn !== onGrant);
          reject(new QuickLoadCancelledError());
        };
        parseWaitersRef.current.push(onGrant);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      if (signal.aborted) throw new QuickLoadCancelledError();
    }
    parseBusyRef.current = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      parseBusyRef.current = false;
      const next = parseWaitersRef.current.shift();
      if (next) next();
    };
  }, []);

  const isRowBusy = useCallback(
    (key: QuickRowKey): boolean => {
      const st = rows[key].status;
      return st === "scanning" || st === "running" || st === "paused";
    },
    [rows],
  );

  const isAutoScanEnabled = useCallback(
    (key: QuickRowKey): boolean => {
      if (!driveLinks[key] || rows[key].items.length > 0) return false;
      return autoScanOverride[key] !== undefined ? autoScanOverride[key]! : true;
    },
    [driveLinks, rows, autoScanOverride],
  );

  // Hidden local file/folder inputs (shared, keyed by active picker target)
  const localFolderInput = useRef<HTMLInputElement>(null);
  const localFileInput = useRef<HTMLInputElement>(null);
  const localTargetKind = useRef<QuickRowKey>("repair");

  // Folder picker modal (for Drive or Local folders)
  const folderDialog = useRef<HTMLDialogElement>(null);
  const [folderDialogKind, setFolderDialogKind] = useState<ImportKind>("repair");
  const [folderDialogSource, setFolderDialogSource] = useState<"local" | "drive">("drive");
  const [folderDialogRootName, setFolderDialogRootName] = useState("");
  const [folderOptions, setFolderOptions] = useState<SelectableFolder[]>([]);
  const [checkedFolders, setCheckedFolders] = useState<Set<string>>(new Set());

  // Release dates Drive file picker modal (when Release Dates link points to a folder with multiple files)
  const releaseFileDialog = useRef<HTMLDialogElement>(null);
  const [releaseDriveRootName, setReleaseDriveRootName] = useState("");
  const [releaseDriveFiles, setReleaseDriveFiles] = useState<{ driveFile: DriveWorkbookFile; path: string }[]>([]);

  // Drive link editor modal
  const linkDialog = useRef<HTMLDialogElement>(null);
  const [linkDialogKind, setLinkDialogKind] = useState<QuickRowKey>("repair");
  const [linkDraft, setLinkDraft] = useState("");
  const [linkError, setLinkError] = useState("");
  const [savingLink, setSavingLink] = useState(false);
  const [reopenPickerAfterSave, setReopenPickerAfterSave] = useState(false);

  // Remembered default local folder & file locations + paste dialog
  const localLocations = useSyncExternalStore(
    subscribeLocalLocations,
    () => getSavedLocalLocationsSnapshot(uid),
    getServerLocalLocationsSnapshot,
  );
  const localLocationDialog = useRef<HTMLDialogElement>(null);
  const [localDialogKind, setLocalDialogKind] = useState<QuickRowKey>("repair");
  const [localDialogTarget, setLocalDialogTarget] = useState<LocalLocationTarget>("folder");
  const [localDialogOpenKey, setLocalDialogOpenKey] = useState(0);

  const [scanningRow, setScanningRow] = useState<QuickRowKey | null>(null);

  const updateRow = useCallback((key: QuickRowKey, updater: (prev: QuickRowState) => QuickRowState) => {
    setRows((prev) => ({ ...prev, [key]: updater(prev[key]) }));
  }, []);

  const updatePipelineStep = useCallback((key: PipelineStepKey, state: PipelineStepState) => {
    setPipeline((prev) => ({ ...prev, [key]: state }));
  }, []);

  async function withDriveToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
    let token = await requestDriveAccessToken();
    try {
      return await operation(token);
    } catch (error) {
      if (error instanceof DriveAuthError) {
        clearDriveAccessToken();
        token = await requestDriveAccessToken({ forceConsent: true });
        return await operation(token);
      }
      throw error;
    }
  }

  function openLinkEditor(kind: QuickRowKey, reopenAfter = false) {
    setLinkDialogKind(kind);
    setReopenPickerAfterSave(reopenAfter);
    setLinkDraft(driveLinks[kind] ?? "");
    setLinkError("");
    linkDialog.current?.showModal();
  }

  async function openDrivePicker(kind: QuickRowKey, explicitUrl?: string | null) {
    if (isRowBusy(kind) || scanningRow) return;
    const targetUrl = explicitUrl !== undefined ? explicitUrl : driveLinks[kind];
    if (!targetUrl) {
      openLinkEditor(kind, true);
      return;
    }
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    setGlobalError("");
    setScanningRow(kind);
    updateRow(kind, (prev) => ({ ...prev, error: "" }));
    try {
      if (kind === "releaseDates") {
        const resolved = await withDriveToken((token) =>
          resolveDriveWorkbookSource(targetUrl, token, controller.signal),
        );
        if (controller.signal.aborted) return;
        if (resolved.kind === "file") {
          const queued = buildQueuedItems([{ path: resolved.file.name, folder: "", driveFile: resolved.file }]);
          updateRow("releaseDates", (prev) => ({
            ...prev,
            sourceKind: "drive-picked",
            items: queued,
            status: "idle",
            message: "",
            error: "",
          }));
          return;
        }
        if (!resolved.files.length) {
          updateRow("releaseDates", (prev) => ({
            ...prev,
            error: "No Excel workbooks or Google Sheets found in that Google Drive folder.",
          }));
          return;
        }
        if (resolved.files.length === 1) {
          const entry = resolved.files[0];
          const queued = buildQueuedItems([{ path: entry.path, folder: "", driveFile: entry.driveFile }]);
          updateRow("releaseDates", (prev) => ({
            ...prev,
            sourceKind: "drive-picked",
            items: queued,
            status: "idle",
            message: "",
            error: "",
          }));
          return;
        }
        setReleaseDriveRootName(resolved.rootName);
        setReleaseDriveFiles(resolved.files);
        releaseFileDialog.current?.showModal();
        return;
      }

      const listing = await withDriveToken((token) =>
        listDriveRepairFolders(targetUrl, token, controller.signal),
      );
      if (controller.signal.aborted) return;
      if (!listing.folders.length) {
        updateRow(kind, (prev) => ({
          ...prev,
          error: `No Excel workbooks or Google Sheets found in this Google Drive ${kind} folder.`,
        }));
        return;
      }
      setFolderDialogKind(kind);
      setFolderDialogSource("drive");
      setFolderDialogRootName(listing.rootName);
      setFolderOptions(listing.folders);
      setCheckedFolders(new Set(listing.folders.map((f) => f.path)));
      folderDialog.current?.showModal();
    } catch (error) {
      if (isCancelledError(error, controller.signal)) {
        return;
      }
      if (error instanceof DriveAuthError) clearDriveAccessToken();
      updateRow(kind, (prev) => ({
        ...prev,
        error: error instanceof Error ? error.message : "Could not open Google Drive folder.",
      }));
    } finally {
      activeControllersRef.current.delete(controller);
      setScanningRow(null);
      if (!runningRef.current && activeControllersRef.current.size === 0) {
        setStopping(false);
      }
    }
  }

  async function handleSaveLink(event: FormEvent) {
    event.preventDefault();
    if (!uid || savingLink) return;
    const rawTrimmed = linkDraft.trim();
    const isRelease = linkDialogKind === "releaseDates";
    const candidate = /^[a-zA-Z0-9_-]{10,128}$/.test(rawTrimmed)
      ? isRelease
        ? `https://drive.google.com/file/d/${rawTrimmed}/view`
        : `https://drive.google.com/drive/folders/${rawTrimmed}`
      : rawTrimmed;
    const normalized = normalizeDriveUrl(candidate);
    const validId = normalized
      ? isRelease
        ? extractDriveFileOrFolderId(normalized)
        : extractDriveFolderId(normalized)
      : null;

    if (!normalized || !validId) {
      setLinkError(
        isRelease
          ? "Enter a valid Google Drive file, Google Sheet, or folder URL."
          : "Enter a valid Google Drive folder URL (https://drive.google.com/drive/folders/...).",
      );
      return;
    }

    setSavingLink(true);
    setLinkError("");
    try {
      const saved = await saveDriveLinkToFirestore(uid, linkDialogKind, normalized);
      onDriveLinkChange(linkDialogKind, saved);
      setAutoScanOverride((prev) => ({ ...prev, [linkDialogKind]: Boolean(saved) }));
      updateRow(linkDialogKind, (prev) => ({
        ...prev,
        status: prev.status === "error" || prev.status === "stopped" ? "idle" : prev.status,
        error: "",
      }));
      const shouldOpen = reopenPickerAfterSave;
      const targetKind = linkDialogKind;
      setReopenPickerAfterSave(false);
      linkDialog.current?.close();
      if (shouldOpen && saved) {
        await openDrivePicker(targetKind, saved);
      }
    } catch (error) {
      setLinkError(formatFirestoreErrorMessage(error, "Could not save Google Drive link."));
    } finally {
      setSavingLink(false);
    }
  }

  function openLocalLocationEditor(kind: QuickRowKey, target: LocalLocationTarget) {
    if (isRowBusy(kind) || scanningRow) return;
    setLocalDialogKind(kind);
    setLocalDialogTarget(target);
    setLocalDialogOpenKey((prev) => prev + 1);
    localLocationDialog.current?.showModal();
  }

  async function openSavedFolderHandle(kind: ImportKind) {
    if (!uid || isRowBusy(kind)) return;
    try {
      const folders = await reopenSavedHandleForFolder(uid, kind);
      if (!folders) {
        await triggerLocalFolders(kind);
        return;
      }
      if (!folders.length) {
        updateRow(kind, (prev) => ({
          ...prev,
          error: "No Excel files found directly in the remembered folder or its immediate subfolders.",
        }));
        return;
      }
      setFolderDialogKind(kind);
      setFolderDialogSource("local");
      setFolderDialogRootName("");
      setFolderOptions(folders);
      setCheckedFolders(new Set(folders.map((f) => f.path)));
      folderDialog.current?.showModal();
    } catch (error) {
      updateRow(kind, (prev) => ({
        ...prev,
        error: error instanceof Error ? error.message : "Could not open remembered local folder.",
      }));
    }
  }

  async function openSavedFileHandle(kind: QuickRowKey) {
    if (!uid || isRowBusy(kind)) return;
    try {
      const file = await reopenSavedHandleForFile(uid, kind);
      if (!file) {
        await triggerLocalFile(kind);
        return;
      }
      queueLocalFiles(kind, [file]);
    } catch (error) {
      updateRow(kind, (prev) => ({
        ...prev,
        error: error instanceof Error ? error.message : "Could not open remembered local file.",
      }));
    }
  }

  function queueLocalFiles(kind: QuickRowKey, files: File[]) {
    const valid = files.filter((file) => isRepairWorkbook(file));
    if (!valid.length) {
      updateRow(kind, (prev) => ({
        ...prev,
        error: "Choose an Excel workbook (.xlsx, .xlsm, .xlsb, .xls).",
      }));
      return;
    }
    const targetFiles = kind === "releaseDates" ? [valid[0]] : valid;
    const queued = buildQueuedItems(targetFiles.map((file) => ({ path: file.name, folder: "", file })));
    updateRow(kind, (prev) => ({
      ...prev,
      sourceKind: "local",
      items: queued,
      status: "idle",
      progressDone: 0,
      progressTotal: 0,
      message: "",
      error: "",
    }));
  }

  async function triggerLocalFolders(kind: ImportKind, explicitPath?: string) {
    if (isRowBusy(kind)) return;
    const rememberedPath = explicitPath ?? localLocations[kind].folder?.path;
    if (rememberedPath) {
      const copied = copyPathToClipboardSync(rememberedPath);
      setGlobalNotice(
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
            updateRow(kind, (prev) => ({
              ...prev,
              error: "No Excel files found directly in this folder or its immediate subfolders.",
            }));
          }
          return;
        }
        setFolderDialogKind(kind);
        setFolderDialogSource("local");
        setFolderDialogRootName("");
        setFolderOptions(native.folders);
        setCheckedFolders(new Set(native.folders.map((f) => f.path)));
        folderDialog.current?.showModal();
        return;
      }
    }

    localTargetKind.current = kind;
    localFolderInput.current?.click();
  }

  async function triggerLocalFile(kind: QuickRowKey, explicitPath?: string) {
    if (isRowBusy(kind)) return;
    const rememberedPath = explicitPath ?? localLocations[kind].file?.path;
    if (rememberedPath) {
      const copied = copyPathToClipboardSync(rememberedPath);
      setGlobalNotice(
        copied
          ? `Path copied (${rememberedPath}) — press Ctrl+V then Enter in the file dialog to open it.`
          : `Default file: ${rememberedPath} — paste it into the file dialog to jump there.`,
      );
    }

    if (uid && canUseNativeFileSystemPicker()) {
      const native = await pickNativeFileWithMemory(uid, kind, explicitPath);
      if (native) {
        if (native.file) {
          queueLocalFiles(kind, [native.file]);
        }
        return;
      }
    }

    localTargetKind.current = kind;
    localFileInput.current?.click();
  }

  function handleLocalFolderPicked(files: FileList | null) {
    if (!files?.length) return;
    const kind = localTargetKind.current as ImportKind;
    const grouped = groupRepairFolders(files);
    if (!grouped.length) {
      updateRow(kind, (prev) => ({
        ...prev,
        error: "No Excel files found directly in this folder or its immediate subfolders.",
      }));
      return;
    }
    const firstRoot = grouped[0]?.path.split("/")[0] ?? "";
    if (uid && firstRoot && !localLocations[kind].folder?.path) {
      void saveDefaultLocalLocation(uid, kind, "folder", firstRoot);
    }
    setFolderDialogKind(kind);
    setFolderDialogSource("local");
    setFolderDialogRootName("");
    setFolderOptions(grouped);
    setCheckedFolders(new Set(grouped.map((f) => f.path)));
    folderDialog.current?.showModal();
  }

  function handleLocalFilePicked(files: FileList | null) {
    const file = files?.[0];
    if (!file) return;
    const kind = localTargetKind.current;
    if (uid && isRepairWorkbook(file) && !localLocations[kind].file?.path) {
      void saveDefaultLocalLocation(uid, kind, "file", file.name);
    }
    queueLocalFiles(kind, [file]);
  }

  function confirmCheckedFolders(event: FormEvent) {
    event.preventDefault();
    if (!checkedFolders.size) return;
    const selectedEntries = folderOptions
      .filter((folder) => checkedFolders.has(folder.path))
      .flatMap((folder) => folder.files.map((entry) => ({ ...entry, folder: folder.path })));
    const queued = buildQueuedItems(selectedEntries);
    updateRow(folderDialogKind, (prev) => ({
      ...prev,
      sourceKind: folderDialogSource === "drive" ? "drive-picked" : "local",
      items: queued,
      status: "idle",
      progressDone: 0,
      progressTotal: 0,
      message: "",
      error: "",
    }));
    folderDialog.current?.close();
  }

  function clearRowSelection(kind: QuickRowKey) {
    if (isRowBusy(kind)) return;
    setAutoScanOverride((prev) => ({ ...prev, [kind]: false }));
    updateRow(kind, () => ({
      sourceKind: "none",
      items: [],
      status: "idle",
      progressDone: 0,
      progressTotal: 0,
      message: "",
      error: "",
    }));
  }

  function toggleAutoScan(kind: QuickRowKey, checked: boolean) {
    if (isRowBusy(kind)) return;
    setAutoScanOverride((prev) => ({ ...prev, [kind]: checked }));
    updateRow(kind, (prev) => ({
      ...prev,
      sourceKind: checked ? "none" : prev.sourceKind,
      items: checked ? [] : prev.items,
      status: prev.status === "error" || prev.status === "stopped" ? "idle" : prev.status,
      error: "",
    }));
  }

  const activeRowKeys = useMemo(() => {
    return rowDefinitions
      .map((d) => d.key)
      .filter((key) => rows[key].items.length > 0 || isAutoScanEnabled(key));
  }, [rows, isAutoScanEnabled]);

  const failedRowKeys = useMemo(() => {
    return rowDefinitions.map((d) => d.key).filter((key) => rows[key].status === "error");
  }, [rows]);

  const anyRowBusy = useMemo(() => {
    return rowDefinitions.some((d) => {
      const st = rows[d.key].status;
      return st === "scanning" || st === "running" || st === "paused";
    });
  }, [rows]);

  const waitIfPaused = useCallback(
    async (signal: AbortSignal, rowKey?: QuickRowKey) => {
      if (signal.aborted) throw new QuickLoadCancelledError();
      if (!pausedRef.current) return;

      if (rowKey) {
        updateRow(rowKey, (prev) =>
          prev.status === "running" || prev.status === "scanning" ? { ...prev, status: "paused" } : prev,
        );
      }

      while (pausedRef.current && !signal.aborted) {
        await new Promise<void>((resolve) => {
          const onResume = () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          };
          const onAbort = () => {
            pauseWaitersRef.current = pauseWaitersRef.current.filter((fn) => fn !== onResume);
            resolve();
          };
          pauseWaitersRef.current.push(onResume);
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }

      if (signal.aborted) throw new QuickLoadCancelledError();
      if (rowKey) {
        updateRow(rowKey, (prev) => (prev.status === "paused" ? { ...prev, status: "running" } : prev));
      }
    },
    [updateRow],
  );

  function pauseQuickLoad() {
    if (!runningRef.current || pausedRef.current) return;
    pausedRef.current = true;
    setPaused(true);
    setGlobalNotice("Quick Load paused. Resume anytime, fix any errored row, or click Stop.");
  }

  function resumeQuickLoad() {
    if (!pausedRef.current) return;
    pausedRef.current = false;
    setPaused(false);
    setGlobalNotice("");
    const waiters = pauseWaitersRef.current.splice(0);
    for (const wake of waiters) wake();
  }

  function stopQuickLoad() {
    const hasAnythingActive =
      runningRef.current ||
      activeControllersRef.current.size > 0 ||
      activeWorkersRef.current.size > 0 ||
      standaloneRowPromisesRef.current.size > 0 ||
      anyRowBusy ||
      Boolean(scanningRow);
    if (!hasAnythingActive) return;

    setStopping(true);
    pausedRef.current = false;
    setPaused(false);
    setGlobalError("");
    setGlobalNotice("Stopping all active tasks…");

    for (const controller of activeControllersRef.current) {
      controller.abort();
    }
    abortControllerRef.current?.abort();

    for (const worker of activeWorkersRef.current) {
      worker.terminate();
    }
    activeWorkersRef.current.clear();

    const waiters = pauseWaitersRef.current.splice(0);
    for (const wake of waiters) wake();

    setRows((prev) => {
      const next = { ...prev };
      for (const def of rowDefinitions) {
        const r = prev[def.key];
        if (r.status === "scanning" || r.status === "running" || r.status === "paused") {
          next[def.key] = {
            ...r,
            status: "stopped",
            message: r.progressDone > 0 ? `Stopped (${r.progressDone}/${r.progressTotal})` : "Stopped",
            error: "",
          };
        }
      }
      return next;
    });

    setPipeline((prev) => {
      const next = { ...prev };
      for (const step of pipelineDefinitions) {
        if (prev[step.key].status === "running") {
          next[step.key] = { status: "skipped", detail: "Stopped by user" };
        }
      }
      return next;
    });
  }

  async function runSingleWorkbookRow(
    kind: ImportKind,
    sharedDriveToken: string | null,
    signal: AbortSignal,
  ): Promise<{ inserted: number; skipped: number; filesProcessed: number }> {
    const rowState = rows[kind];
    let itemsToProcess = rowState.items;

    await waitIfPaused(signal, kind);

    if (!itemsToProcess.length && isAutoScanEnabled(kind) && driveLinks[kind]) {
      updateRow(kind, (prev) => ({
        ...prev,
        status: "scanning",
        message: "Scanning Google Drive folder…",
        error: "",
      }));
      if (!sharedDriveToken) throw new DriveAuthError();
      const listing = await listDriveRepairFolders(driveLinks[kind]!, sharedDriveToken, signal);
      await waitIfPaused(signal, kind);
      itemsToProcess = buildQueuedItems(
        listing.folders.flatMap((folder) => folder.files.map((entry) => ({ ...entry, folder: folder.path }))),
      );
      if (!itemsToProcess.length) {
        updateRow(kind, (prev) => ({
          ...prev,
          status: "done",
          progressDone: 0,
          progressTotal: 0,
          message: "No workbooks found in saved Drive folder",
          error: "",
        }));
        return { inserted: 0, skipped: 0, filesProcessed: 0 };
      }
    }

    const totalFiles = itemsToProcess.length;
    updateRow(kind, (prev) => ({
      ...prev,
      status: "running",
      progressDone: 0,
      progressTotal: totalFiles,
      message: `Starting ${formatNumber.format(totalFiles)} ${totalFiles === 1 ? "file" : "files"}…`,
      error: "",
    }));

    let insertedTotal = 0;
    let skippedTotal = 0;
    let fileErrors = 0;
    let lastErrorMessage = "";

    try {
      for (let index = 0; index < itemsToProcess.length; index++) {
        await waitIfPaused(signal, kind);
        const item = itemsToProcess[index];
        const filePos = `${index + 1}/${totalFiles}`;
        let releaseDownload: (() => void) | null = null;
        try {
          let localFile = item.file;
          if (!localFile && item.driveFile) {
            if (activeDownloadsRef.current >= 2) {
              updateRow(kind, (prev) => ({
                ...prev,
                message: `Waiting to download ${filePos} (${item.driveFile!.name})…`,
              }));
            }
            releaseDownload = await acquireDownloadSlot(signal);
            await waitIfPaused(signal, kind);
            updateRow(kind, (prev) => ({
              ...prev,
              message: `Downloading ${filePos} (${item.driveFile!.name})…`,
            }));
            if (!sharedDriveToken) throw new DriveAuthError();
            localFile = await downloadDriveWorkbook(item.driveFile, sharedDriveToken, signal);
          }
          await waitIfPaused(signal, kind);
          if (!localFile) {
            throw new Error("Workbook file is unavailable.");
          }

          const fileName = localFile.name;
          updateRow(kind, (prev) => ({
            ...prev,
            message: parseBusyRef.current
              ? `Waiting to parse ${filePos} (${fileName})…`
              : `Reading ${filePos} (${fileName})…`,
          }));

          const releaseParse = await acquireParseSlot(signal);
          try {
            await waitIfPaused(signal, kind);
            updateRow(kind, (prev) => ({
              ...prev,
              message: `Reading ${filePos} (${fileName})…`,
            }));
            const fileToRead = localFile;
            localFile = undefined;
            await streamWorkbookInWorker(
              fileToRead,
              kind,
              signal,
              activeWorkersRef.current,
              async (chunk) => {
                await waitIfPaused(signal, kind);
                const counts = await saveWorkbookBatchToFirestore(uid!, kind, {
                  hash: chunk.hash,
                  path: item.path,
                  sheet: chunk.sheet,
                  rows: chunk.rows,
                });
                insertedTotal += counts.inserted;
                skippedTotal += counts.skipped;
                if (signal.aborted) throw new QuickLoadCancelledError();
                await new Promise((resolve) => setTimeout(resolve, 0));
              },
            );
            // Release download slot immediately once worker has finished with the file buffer.
            releaseDownload?.();
            releaseDownload = null;
            if (signal.aborted) throw new QuickLoadCancelledError();

            // Incrementally flush only newly added chunks to IndexedDB so progress is preserved
            // without ever serializing the full dataset in one transaction.
            updateRow(kind, (prev) => ({
              ...prev,
              message: `Saving ${filePos} to browser cache…`,
            }));
            await flushWorkbookImportCache(uid!);
            if (signal.aborted) throw new QuickLoadCancelledError();
            await new Promise((resolve) => setTimeout(resolve, 16));
          } finally {
            releaseParse();
          }

          if (signal.aborted) throw new QuickLoadCancelledError();
          updateRow(kind, (prev) => ({
            ...prev,
            progressDone: index + 1,
            message: `${formatNumber.format(insertedTotal)} loaded · ${formatNumber.format(skippedTotal)} skipped (${filePos})`,
          }));
        } catch (problem) {
          if (isCancelledError(problem, signal)) {
            updateRow(kind, (prev) => ({
              ...prev,
              status: "stopped",
              message:
                insertedTotal > 0 || skippedTotal > 0
                  ? `Stopped · ${formatNumber.format(insertedTotal)} loaded`
                  : "Stopped",
              error: "",
            }));
            throw new QuickLoadCancelledError();
          }
          fileErrors++;
          const reason = formatFirestoreErrorMessage(problem, "Could not read workbook");
          lastErrorMessage = `${item.path}: ${reason}`;
          updateRow(kind, (prev) => ({
            ...prev,
            progressDone: index + 1,
          }));
        } finally {
          releaseDownload?.();
        }
      }
    } finally {
      // Free temporary dedup Sets immediately once this dataset row finishes or stops.
      releaseWorkbookImportIndexes(uid!, kind);
    }

    if (signal.aborted) {
      throw new QuickLoadCancelledError();
    }

    if (fileErrors > 0) {
      const summary = `${formatNumber.format(insertedTotal)} loaded · ${fileErrors} ${fileErrors === 1 ? "file failed" : "files failed"}`;
      updateRow(kind, (prev) => ({
        ...prev,
        status: "error",
        message: summary,
        error: lastErrorMessage,
      }));
      throw new Error(lastErrorMessage || summary);
    }

    updateRow(kind, (prev) => ({
      ...prev,
      status: "done",
      progressDone: totalFiles,
      progressTotal: totalFiles,
      message: `${formatNumber.format(insertedTotal)} loaded · ${formatNumber.format(skippedTotal)} already loaded`,
      error: "",
    }));
    return { inserted: insertedTotal, skipped: skippedTotal, filesProcessed: totalFiles };
  }

  async function runReleaseDatesRow(
    sharedDriveToken: string | null,
    signal: AbortSignal,
  ): Promise<{ models: number; changed: number }> {
    const rowState = rows.releaseDates;
    let targetItem = rowState.items[0] ?? null;

    await waitIfPaused(signal, "releaseDates");

    if (!targetItem && isAutoScanEnabled("releaseDates") && driveLinks.releaseDates) {
      updateRow("releaseDates", (prev) => ({
        ...prev,
        status: "scanning",
        message: "Locating Drive release dates file…",
        error: "",
      }));
      if (!sharedDriveToken) throw new DriveAuthError();
      const resolved = await resolveDriveWorkbookSource(driveLinks.releaseDates, sharedDriveToken, signal);
      await waitIfPaused(signal, "releaseDates");
      if (resolved.kind === "file") {
        targetItem = buildQueuedItems([{ path: resolved.file.name, folder: "", driveFile: resolved.file }])[0];
      } else if (resolved.files.length > 0) {
        const first = resolved.files[0];
        targetItem = buildQueuedItems([{ path: first.path, folder: "", driveFile: first.driveFile }])[0];
      } else {
        updateRow("releaseDates", (prev) => ({
          ...prev,
          status: "done",
          message: "No release dates workbook found in Drive link",
          error: "",
        }));
        return { models: 0, changed: 0 };
      }
    }

    if (!targetItem) {
      return { models: 0, changed: 0 };
    }

    updateRow("releaseDates", (prev) => ({
      ...prev,
      status: "running",
      progressDone: 0,
      progressTotal: 3,
      message: targetItem!.driveFile ? `Downloading ${targetItem!.driveFile.name}…` : `Reading ${targetItem!.path}…`,
      error: "",
    }));

    let localFile = targetItem.file;
    if (!localFile && targetItem.driveFile) {
      if (!sharedDriveToken) throw new DriveAuthError();
      localFile = await downloadDriveWorkbook(targetItem.driveFile, sharedDriveToken, signal);
    }
    await waitIfPaused(signal, "releaseDates");
    if (!localFile) throw new Error("Release dates workbook file is unavailable.");

    updateRow("releaseDates", (prev) => ({
      ...prev,
      progressDone: 1,
      message: parseBusyRef.current
        ? `Waiting to parse ${localFile!.name}…`
        : `Reading ${localFile!.name}…`,
    }));

    const releaseParse = await acquireParseSlot(signal);
    let parsedRows: ReleaseDateImportRow[];
    try {
      await waitIfPaused(signal, "releaseDates");
      updateRow("releaseDates", (prev) => ({
        ...prev,
        message: `Reading ${localFile!.name}…`,
      }));
      parsedRows = await readReleaseDatesInWorker(localFile, signal, activeWorkersRef.current);
      localFile = undefined;
    } finally {
      releaseParse();
    }
    await waitIfPaused(signal, "releaseDates");
    if (parsedRows.length > releaseDateImportLimit) {
      throw new Error(`Choose a workbook with up to ${formatNumber.format(releaseDateImportLimit)} model rows.`);
    }

    updateRow("releaseDates", (prev) => ({
      ...prev,
      progressDone: 2,
      message: `Saving ${formatNumber.format(parsedRows.length)} models…`,
    }));

    const result = await saveReleaseDatesToFirestore(uid!, parsedRows, signal);
    if (signal.aborted) throw new QuickLoadCancelledError();
    updateRow("releaseDates", (prev) => ({
      ...prev,
      status: "done",
      progressDone: 3,
      progressTotal: 3,
      message: `${formatNumber.format(result.models)} models · ${formatNumber.format(result.changed)} changed`,
      error: "",
    }));
    return result;
  }

  async function runAutomaticPipeline(signal: AbortSignal): Promise<boolean> {
    if (!uid || signal.aborted) return false;
    setPipelineStarted(true);
    let currentWorkflow: SavedWorkflow | null = workflow;

    // Step 1: Append Replacements into Repair Table
    try {
      await waitIfPaused(signal);
      updatePipelineStep("append", { status: "running", detail: "Checking replacements…" });
      const scope = await getAppendReplacementScopeFromFirestore(uid);
      await waitIfPaused(signal);
      if (scope.pending === 0) {
        updatePipelineStep("append", {
          status: scope.total > 0 ? "done" : "skipped",
          detail: scope.total > 0 ? "All replacements already appended" : "No replacement rows loaded",
        });
      } else {
        let after = 0;
        let appendedTotal = 0;
        while (after < scope.through) {
          await waitIfPaused(signal);
          const batch = await appendReplacementsBatchInFirestore(uid, after, scope.through);
          appendedTotal += batch.added;
          if (!batch.next) break;
          after = batch.next;
        }
        if (signal.aborted) throw new QuickLoadCancelledError();
        updatePipelineStep("append", {
          status: "done",
          detail: `${formatNumber.format(appendedTotal)} replacements appended`,
        });
      }
    } catch (error) {
      if (isCancelledError(error, signal)) {
        updatePipelineStep("append", { status: "skipped", detail: "Stopped by user" });
        return false;
      }
      updatePipelineStep("append", {
        status: "error",
        detail: formatFirestoreErrorMessage(error, "Append replacements failed."),
      });
    }

    // Step 2: Enable Created Date from SR No.
    try {
      await waitIfPaused(signal);
      updatePipelineStep("createdDates", { status: "running", detail: "Enabling SR No. date resolution…" });
      const activeFilters = currentWorkflow?.filters ?? emptyFilters;
      currentWorkflow = await saveWorkflowToFirestore(
        uid,
        {
          filters: activeFilters,
          createdDatesEnabled: true,
          mergeEnabled: currentWorkflow?.mergeEnabled ?? false,
        },
        false,
      );
      if (signal.aborted) throw new QuickLoadCancelledError();
      onWorkflowChange(currentWorkflow);
      updatePipelineStep("createdDates", { status: "done", detail: "Enabled" });
    } catch (error) {
      if (isCancelledError(error, signal)) {
        updatePipelineStep("createdDates", { status: "skipped", detail: "Stopped by user" });
        return false;
      }
      updatePipelineStep("createdDates", {
        status: "error",
        detail: formatFirestoreErrorMessage(error, "Could not enable Created Date from SR No."),
      });
    }

    // Step 3: Merge Repair into Activation
    try {
      await waitIfPaused(signal);
      updatePipelineStep("merge", { status: "running", detail: "Matching repairs to activations…" });
      const mergeResult = await runActivationRepairMergeInFirestore(
        uid,
        (nextWorkflow, progress) => {
          if (signal.aborted) return;
          currentWorkflow = nextWorkflow;
          onWorkflowChange(nextWorkflow);
          updatePipelineStep("merge", {
            status: "running",
            detail: `${formatNumber.format(progress.checked)} of ${formatNumber.format(progress.total)} activations checked`,
          });
        },
        signal,
      );
      if (signal.aborted) throw new QuickLoadCancelledError();
      if (mergeResult.workflow) {
        currentWorkflow = mergeResult.workflow;
        onWorkflowChange(mergeResult.workflow);
      }
      updatePipelineStep("merge", {
        status: "done",
        detail: mergeResult.completed
          ? `${formatNumber.format(mergeResult.completed.checked)} activations matched`
          : "Repair matches saved",
      });
    } catch (error) {
      if (isCancelledError(error, signal)) {
        updatePipelineStep("merge", { status: "skipped", detail: "Stopped by user" });
        return false;
      }
      updatePipelineStep("merge", {
        status: "error",
        detail: formatFirestoreErrorMessage(error, "Merge repair into activation failed."),
      });
    }

    // Step 4: Calculate Slots
    try {
      await waitIfPaused(signal);
      updatePipelineStep("slots", { status: "running", detail: "Calculating activation, repair, and age slots…" });
      const slotsResult = await runActivationSlotsInFirestore(
        uid,
        (nextWorkflow, progress) => {
          if (signal.aborted) return;
          currentWorkflow = nextWorkflow;
          onWorkflowChange(nextWorkflow);
          updatePipelineStep("slots", {
            status: "running",
            detail: `${formatNumber.format(progress.checked)} of ${formatNumber.format(progress.total)} rows calculated`,
          });
        },
        signal,
      );
      if (signal.aborted) throw new QuickLoadCancelledError();
      if (slotsResult.workflow) {
        currentWorkflow = slotsResult.workflow;
        onWorkflowChange(slotsResult.workflow);
      }
      updatePipelineStep("slots", {
        status: "done",
        detail: slotsResult.completed
          ? `${formatNumber.format(slotsResult.completed.checked)} rows calculated`
          : "Slots calculated",
      });
    } catch (error) {
      if (isCancelledError(error, signal)) {
        updatePipelineStep("slots", { status: "skipped", detail: "Stopped by user" });
        return false;
      }
      updatePipelineStep("slots", {
        status: "error",
        detail: formatFirestoreErrorMessage(error, "Slot calculation failed."),
      });
    }

    return !signal.aborted;
  }

  async function retrySingleRow(key: QuickRowKey) {
    if (!uid || isRowBusy(key)) return;
    const row = rows[key];
    const hasSource = row.items.length > 0 || (isAutoScanEnabled(key) && Boolean(driveLinks[key]));
    if (!hasSource) {
      updateRow(key, (prev) => ({
        ...prev,
        status: "error",
        error: "Select a Google Drive or local file/folder first.",
      }));
      return;
    }

    const isEmbeddedInMainRun = runningRef.current && abortControllerRef.current !== null;
    const controller = isEmbeddedInMainRun ? abortControllerRef.current! : new AbortController();
    if (!isEmbeddedInMainRun) {
      activeControllersRef.current.add(controller);
    }

    const needsDrive =
      (row.items.length === 0 && isAutoScanEnabled(key)) || row.items.some((item) => Boolean(item.driveFile));

    let driveToken: string | null = null;
    if (needsDrive) {
      try {
        driveToken = await requestDriveAccessToken();
      } catch (error) {
        if (!isEmbeddedInMainRun) {
          activeControllersRef.current.delete(controller);
        }
        updateRow(key, (prev) => ({
          ...prev,
          status: "error",
          error: error instanceof Error ? error.message : "Connect Google Drive to retry this row.",
        }));
        return;
      }
    }

    if (controller.signal.aborted) {
      if (!isEmbeddedInMainRun) {
        activeControllersRef.current.delete(controller);
        if (activeControllersRef.current.size === 0) setStopping(false);
      }
      updateRow(key, (prev) => ({ ...prev, status: "stopped", message: "Stopped", error: "" }));
      return;
    }

    const task = (async () => {
      try {
        if (key === "releaseDates") {
          await runReleaseDatesRow(driveToken, controller.signal);
        } else {
          await runSingleWorkbookRow(key, driveToken, controller.signal);
        }
        await flushWorkbookImportCache(uid);
        if (controller.signal.aborted) throw new QuickLoadCancelledError();
        retriedSuccessRef.current.add(key);

        if (!runningRef.current) {
          setGlobalError("");
          const completed = await runAutomaticPipeline(controller.signal);
          onFinished();
          if (completed && !controller.signal.aborted) {
            setRunComplete(true);
            setGlobalNotice(`${rowDefinitions.find((d) => d.key === key)?.label ?? key} loaded and report pipeline updated.`);
          } else {
            setGlobalNotice("Quick Load stopped. Any files already read were saved locally.");
          }
        }
      } catch (error) {
        if (isCancelledError(error, controller.signal)) {
          updateRow(key, (prev) => ({
            ...prev,
            status: "stopped",
            message: prev.progressDone > 0 ? `Stopped (${prev.progressDone}/${prev.progressTotal})` : "Stopped",
            error: "",
          }));
          if (!runningRef.current) {
            setGlobalNotice("Quick Load stopped. Any files already read were saved locally.");
          }
          return;
        }
        if (error instanceof DriveAuthError) {
          clearDriveAccessToken();
        }
        const message = formatFirestoreErrorMessage(error, "Could not load this source.");
        updateRow(key, (prev) => ({
          ...prev,
          status: "error",
          error: prev.error || message,
        }));
      } finally {
        standaloneRowPromisesRef.current.delete(key);
        if (!isEmbeddedInMainRun) {
          activeControllersRef.current.delete(controller);
          if (!runningRef.current && activeControllersRef.current.size === 0) {
            setStopping(false);
          }
        }
      }
    })();

    standaloneRowPromisesRef.current.set(key, task);
    await task;
  }

  async function executeQuickLoad(targetKeys: QuickRowKey[]) {
    if (!uid || runningRef.current || !targetKeys.length) return;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    activeControllersRef.current.add(controller);
    pausedRef.current = false;
    runningRef.current = true;
    retriedSuccessRef.current.clear();
    setRunning(true);
    setStopping(false);
    setPaused(false);
    setRunComplete(false);
    setGlobalError("");
    setGlobalNotice("");
    setPipeline(initialPipelineState());
    setPipelineStarted(false);

    try {
      // Acquire a SINGLE Google Drive access token up front if any target row uses Google Drive.
      const needsDrive = targetKeys.some((key) => {
        const r = rows[key];
        return isAutoScanEnabled(key) || r.items.some((item) => Boolean(item.driveFile));
      });

      let sharedDriveToken: string | null = null;
      if (needsDrive) {
        try {
          sharedDriveToken = await requestDriveAccessToken();
        } catch (error) {
          if (!controller.signal.aborted) {
            setGlobalError(
              error instanceof Error ? error.message : "Connect Google Drive before starting Quick Load.",
            );
          }
          return;
        }
      }

      if (controller.signal.aborted) {
        setGlobalNotice("Quick Load stopped.");
        return;
      }

      // Mark all selected rows as queued so the user sees the sequential order clearly.
      for (const key of targetKeys) {
        updateRow(key, (prev) => ({
          ...prev,
          status: "idle",
          progressDone: 0,
          progressTotal: 0,
          message: "Queued…",
          error: "",
        }));
      }

      // Stage 1: Execute active dataset rows strictly in series (one by one)
      // so peak memory stays low and the browser never hangs.
      const failedKeys: QuickRowKey[] = [];
      for (let i = 0; i < targetKeys.length; i += 1) {
        const key = targetKeys[i];
        if (controller.signal.aborted) {
          for (let j = i; j < targetKeys.length; j += 1) {
            const remainingKey = targetKeys[j];
            updateRow(remainingKey, (prev) =>
              prev.status === "idle" || prev.status === "running" || prev.status === "scanning" || prev.status === "paused"
                ? { ...prev, status: "stopped", message: "Stopped", error: "" }
                : prev,
            );
          }
          break;
        }

        try {
          if (key === "releaseDates") {
            await runReleaseDatesRow(sharedDriveToken, controller.signal);
          } else {
            await runSingleWorkbookRow(key, sharedDriveToken, controller.signal);
          }
        } catch (error) {
          if (isCancelledError(error, controller.signal)) {
            updateRow(key, (prev) =>
              prev.status === "running" || prev.status === "scanning" || prev.status === "paused" || prev.status === "idle"
                ? {
                    ...prev,
                    status: "stopped",
                    message: prev.progressDone > 0 ? `Stopped (${prev.progressDone}/${prev.progressTotal})` : "Stopped",
                    error: "",
                  }
                : prev,
            );
            for (let j = i + 1; j < targetKeys.length; j += 1) {
              const remainingKey = targetKeys[j];
              updateRow(remainingKey, (prev) =>
                prev.status === "idle" ? { ...prev, status: "stopped", message: "Stopped", error: "" } : prev,
              );
            }
            break;
          }
          if (error instanceof DriveAuthError) {
            clearDriveAccessToken();
          }
          const message = formatFirestoreErrorMessage(error, "Could not load this source.");
          updateRow(key, (prev) => ({
            ...prev,
            status: "error",
            error: prev.error || message,
          }));
          failedKeys.push(key);
        }

        // Flush and yield briefly between datasets so the UI paints smoothly and memory can be reclaimed.
        if (key !== "releaseDates") {
          try {
            await flushWorkbookImportCache(uid);
          } catch (error) {
            setGlobalError(formatFirestoreErrorMessage(error, "Could not persist loaded rows locally."));
          }
          releaseWorkbookImportIndexes(uid, key);
        }
        if (i + 1 < targetKeys.length && !controller.signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      }

      // Wait for any standalone row retries (already aborted if Stop was clicked).
      if (standaloneRowPromisesRef.current.size > 0) {
        await Promise.allSettled([...standaloneRowPromisesRef.current.values()]);
      }

      // Final flush safeguard (no-op if already flushed).
      try {
        await flushWorkbookImportCache(uid);
      } catch (error) {
        setGlobalError(formatFirestoreErrorMessage(error, "Could not persist loaded rows locally."));
      }

      if (controller.signal.aborted) {
        setPipeline({
          append: { status: "skipped", detail: "Stopped before pipeline" },
          createdDates: { status: "skipped", detail: "Stopped before pipeline" },
          merge: { status: "skipped", detail: "Stopped before pipeline" },
          slots: { status: "skipped", detail: "Stopped before pipeline" },
        });
        onFinished();
        setGlobalNotice("Quick Load stopped. Any rows already read were saved locally.");
        return;
      }

      const failures = failedKeys.filter((key) => !retriedSuccessRef.current.has(key));

      // Stage 2: Automatically run the full 4-step report preparation pipeline!
      const pipelineCompleted = await runAutomaticPipeline(controller.signal);

      onFinished();

      if (!pipelineCompleted || controller.signal.aborted) {
        setGlobalNotice("Quick Load stopped during report pipeline. Loaded files were kept locally.");
        return;
      }

      setRunComplete(true);
      if (failures.length > 0) {
        setGlobalError(
          `${failures.length} ${failures.length === 1 ? "source row" : "source rows"} had an issue. Fix the highlighted row and click Retry.`,
        );
      } else {
        setGlobalNotice("All selected sources loaded in sequence and the full report pipeline is complete. Reports are ready.");
      }
    } finally {
      releaseWorkbookImportIndexes(uid);
      activeControllersRef.current.delete(controller);
      runningRef.current = false;
      abortControllerRef.current = null;
      pausedRef.current = false;
      setPaused(false);
      setRunning(false);
      setStopping(false);
    }
  }

  function renderQueuedSummary(key: QuickRowKey) {
    const row = rows[key];
    if (row.items.length > 0) {
      const folderCount = new Set(row.items.map((i) => i.folder).filter(Boolean)).size;
      const originLabel = row.sourceKind === "drive-picked" ? "Google Drive" : "Local";
      return (
        <div className="quick-selection-cell">
          <span className="quick-selection-text">
            {originLabel}
            {folderCount > 0 ? ` · ${formatNumber.format(folderCount)} ${folderCount === 1 ? "folder" : "folders"}` : ""}
            {" · "}
            {formatNumber.format(row.items.length)} {row.items.length === 1 ? "file" : "files"}
          </span>
          <button
            type="button"
            className="quick-text-action"
            disabled={isRowBusy(key)}
            onClick={() => clearRowSelection(key)}
          >
            Clear
          </button>
        </div>
      );
    }
    if (isAutoScanEnabled(key) && driveLinks[key]) {
      return (
        <div className="quick-selection-cell">
          <span className="quick-selection-text">
            {key === "releaseDates" ? "Saved Drive file/folder · Auto-scan" : "Saved Drive folder · Auto-scan"}
          </span>
        </div>
      );
    }
    return <span className="muted">Not selected</span>;
  }

  function getUpdatedAt(key: QuickRowKey): string | null | undefined {
    if (!dataUpdates) return null;
    if (key === "repair") return dataUpdates.repair;
    if (key === "activation") return dataUpdates.activation;
    if (key === "replacement") return dataUpdates.replacement;
    return dataUpdates.releaseDates;
  }

  const linkDialogMeta = rowDefinitions.find((d) => d.key === linkDialogKind)!;
  const defaultLinkForDialog = linkDialogKind === "repair" ? DEFAULT_REPAIR_DRIVE_URL : null;

  return (
    <main
      className="workspace quick-loading-workspace"
      id="quick-loading"
      hidden={!active}
      aria-labelledby="quick-loading-heading"
    >
      <div className="quick-header">
        <div>
          <h1 id="quick-loading-heading">Quick Loading</h1>
          <p className="quick-subtitle">
            Choose Google Drive or local locations below, then click Start to load each source one by one and run the full report pipeline automatically.
          </p>
        </div>
      </div>

      <section className="panel quick-table-panel" aria-labelledby="quick-sources-heading">
        <div className="quick-table-heading">
          <h2 id="quick-sources-heading">Data Sources</h2>
          <span className="quick-meta-inline">
            {formatNumber.format(activeRowKeys.length)} of {rowDefinitions.length} ready
          </span>
        </div>

        <div className="table-scroll quick-table-scroll">
          <table className="quick-source-table" aria-labelledby="quick-sources-heading">
            <thead>
              <tr>
                <th scope="col">Dataset</th>
                <th scope="col">Location</th>
                <th scope="col">Queued Selection</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {rowDefinitions.map((def) => {
                const row = rows[def.key];
                const savedUrl = driveLinks[def.key];
                const isScanningThis = scanningRow === def.key;
                const rowBusy = isRowBusy(def.key);
                const canRetryThisRow =
                  !rowBusy &&
                  (row.items.length > 0 || (isAutoScanEnabled(def.key) && Boolean(savedUrl))) &&
                  (row.status === "error" || row.status === "stopped" || (running && row.status === "idle"));
                return (
                  <tr key={def.key} className={row.status === "error" ? "quick-row-error" : undefined}>
                    <th scope="row" className="quick-dataset-cell">
                      <span className="quick-dataset-name">{def.label}</span>
                      <span className="quick-dataset-sub">{def.subtitle}</span>
                      <StepUpdated
                        at={getUpdatedAt(def.key)}
                        alreadyUsed={def.key === "releaseDates" && dataUpdates?.hasReleaseDates === 1}
                      />
                    </th>
                    <td className="quick-controls-cell">
                      <div className="quick-row-buttons">
                        <span className="quick-button-group">
                          <button
                            type="button"
                            className="button secondary compact"
                            disabled={rowBusy || Boolean(scanningRow)}
                            title={
                              savedUrl
                                ? `Choose ${def.label.toLowerCase()} from Google Drive`
                                : `Set Google Drive ${def.label.toLowerCase()} link`
                            }
                            onClick={() => void openDrivePicker(def.key)}
                          >
                            <HardDrive size={15} aria-hidden="true" />
                            {isScanningThis ? "Scanning…" : "Google Drive"}
                          </button>
                          <button
                            type="button"
                            className={`button secondary compact quick-icon-only${savedUrl ? " quick-icon-active" : ""}`}
                            aria-label={`Paste or edit Google Drive link for ${def.label}`}
                            title={savedUrl ? `Default Drive link: ${savedUrl}` : `Paste Google Drive link for ${def.label}`}
                            disabled={rowBusy || Boolean(scanningRow)}
                            onClick={() => openLinkEditor(def.key, false)}
                          >
                            <Pencil size={14} aria-hidden="true" />
                          </button>
                        </span>
                        {def.supportsFolders && (
                          <span className="quick-button-group">
                            <button
                              type="button"
                              className="button secondary compact"
                              disabled={rowBusy || Boolean(scanningRow)}
                              title={
                                localLocations[def.key].folder
                                  ? `Browse local folder (default: ${localLocations[def.key].folder!.path})`
                                  : `Browse local ${def.label.toLowerCase()} folder`
                              }
                              onClick={() => void triggerLocalFolders(def.key as ImportKind)}
                            >
                              <FolderPlus size={15} aria-hidden="true" /> Folder
                            </button>
                            <button
                              type="button"
                              className={`button secondary compact quick-icon-only${localLocations[def.key].folder ? " quick-icon-active" : ""}`}
                              aria-label={`Paste or set default folder location for ${def.label}`}
                              title={
                                localLocations[def.key].folder
                                  ? `Default folder: ${localLocations[def.key].folder!.path}`
                                  : `Paste default folder location for ${def.label}`
                              }
                              disabled={rowBusy || Boolean(scanningRow)}
                              onClick={() => openLocalLocationEditor(def.key, "folder")}
                            >
                              <ClipboardPaste size={14} aria-hidden="true" />
                            </button>
                          </span>
                        )}
                        <span className="quick-button-group">
                          <button
                            type="button"
                            className="button secondary compact"
                            disabled={rowBusy || Boolean(scanningRow)}
                            title={
                              localLocations[def.key].file
                                ? `Browse local file (default: ${localLocations[def.key].file!.path})`
                                : `Browse local ${def.label.toLowerCase()} file`
                            }
                            onClick={() => void triggerLocalFile(def.key)}
                          >
                            <FilePlus size={15} aria-hidden="true" /> File
                          </button>
                          <button
                            type="button"
                            className={`button secondary compact quick-icon-only${localLocations[def.key].file ? " quick-icon-active" : ""}`}
                            aria-label={`Paste or set default file location for ${def.label}`}
                            title={
                              localLocations[def.key].file
                                ? `Default file: ${localLocations[def.key].file!.path}`
                                : `Paste default file location for ${def.label}`
                            }
                            disabled={rowBusy || Boolean(scanningRow)}
                            onClick={() => openLocalLocationEditor(def.key, "file")}
                          >
                            <ClipboardPaste size={14} aria-hidden="true" />
                          </button>
                        </span>
                      </div>
                      {savedUrl && row.items.length === 0 && (
                        <label className="quick-autoscan-toggle">
                          <input
                            type="checkbox"
                            checked={isAutoScanEnabled(def.key)}
                            disabled={rowBusy}
                            onChange={(event) => toggleAutoScan(def.key, event.currentTarget.checked)}
                          />
                          <span>Use saved Google Drive link on Start</span>
                        </label>
                      )}
                      {(localLocations[def.key].folder || localLocations[def.key].file) && (
                        <div className="saved-local-defaults">
                          {def.supportsFolders && localLocations[def.key].folder && (
                            <div className="saved-local-line">
                              <span>Default folder:</span>
                              <span
                                className="saved-local-path"
                                title={localLocations[def.key].folder!.path}
                              >
                                {localLocations[def.key].folder!.path}
                              </span>
                              {localLocations[def.key].folder!.handleName && (
                                <button
                                  type="button"
                                  className="quick-text-action quick-text-action-accent"
                                  disabled={rowBusy}
                                  onClick={() => void openSavedFolderHandle(def.key as ImportKind)}
                                >
                                  Open saved
                                </button>
                              )}
                              <button
                                type="button"
                                className="quick-text-action"
                                disabled={rowBusy}
                                onClick={() => {
                                  const copied = copyPathToClipboardSync(localLocations[def.key].folder!.path);
                                  setGlobalNotice(
                                    copied
                                      ? `Folder path copied (${localLocations[def.key].folder!.path}).`
                                      : "Could not copy automatically — select the path in Edit.",
                                  );
                                }}
                              >
                                Copy
                              </button>
                              <button
                                type="button"
                                className="quick-text-action"
                                disabled={rowBusy}
                                onClick={() => openLocalLocationEditor(def.key, "folder")}
                              >
                                Edit
                              </button>
                            </div>
                          )}
                          {localLocations[def.key].file && (
                            <div className="saved-local-line">
                              <span>Default file:</span>
                              <span
                                className="saved-local-path"
                                title={localLocations[def.key].file!.path}
                              >
                                {localLocations[def.key].file!.path}
                              </span>
                              {localLocations[def.key].file!.handleName && (
                                <button
                                  type="button"
                                  className="quick-text-action quick-text-action-accent"
                                  disabled={rowBusy}
                                  onClick={() => void openSavedFileHandle(def.key)}
                                >
                                  Open saved
                                </button>
                              )}
                              <button
                                type="button"
                                className="quick-text-action"
                                disabled={rowBusy}
                                onClick={() => {
                                  const copied = copyPathToClipboardSync(localLocations[def.key].file!.path);
                                  setGlobalNotice(
                                    copied
                                      ? `File path copied (${localLocations[def.key].file!.path}).`
                                      : "Could not copy automatically — select the path in Edit.",
                                  );
                                }}
                              >
                                Copy
                              </button>
                              <button
                                type="button"
                                className="quick-text-action"
                                disabled={rowBusy}
                                onClick={() => openLocalLocationEditor(def.key, "file")}
                              >
                                Edit
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td>{renderQueuedSummary(def.key)}</td>
                    <td className="quick-status-cell">
                      {row.status === "idle" && !row.error && <span className="muted">{row.message || "Ready"}</span>}
                      {row.status === "scanning" && <span className="quick-status-active">{row.message}</span>}
                      {(row.status === "running" || row.status === "paused") && (
                        <div className="quick-progress-stack">
                          <span className={row.status === "paused" ? "quick-status-paused" : "quick-status-active"}>
                            {row.status === "paused" ? `Paused · ${row.message}` : row.message}
                          </span>
                          <progress
                            aria-label={`${def.label} progress`}
                            max={Math.max(1, row.progressTotal)}
                            value={row.progressDone}
                          />
                        </div>
                      )}
                      {row.status === "done" && (
                        <span className="quick-status-done">
                          <CheckCircle2 size={15} aria-hidden="true" /> {row.message}
                        </span>
                      )}
                      {row.status === "stopped" && (
                        <span className="quick-status-paused">{row.message || "Stopped"}</span>
                      )}
                      {row.status === "error" && row.message && (
                        <span className="quick-error-summary">{row.message}</span>
                      )}
                      {row.error && (
                        <span className="error-text quick-error-detail" role="alert">
                          {row.error}
                        </span>
                      )}
                      {canRetryThisRow && (
                        <div className="quick-row-retry">
                          <button
                            type="button"
                            className="button secondary compact"
                            onClick={() => void retrySingleRow(def.key)}
                          >
                            <RotateCcw size={13} aria-hidden="true" />{" "}
                            {row.status === "error" ? "Retry row" : "Run row"}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="quick-footer-bar">
          <div className="quick-footer-status">
            {globalError ? (
              <p className="error-text" role="alert">
                {globalError}
              </p>
            ) : globalNotice ? (
              <p className={paused ? "quick-status-paused" : "quick-status-done"} role="status">
                {globalNotice}
              </p>
            ) : running ? (
              <p className="muted">
                Loading sources one by one… You can Pause, Stop, or fix and retry any errored row right away.
              </p>
            ) : activeRowKeys.length > 0 ? (
              <p className="muted">
                Ready to load {formatNumber.format(activeRowKeys.length)}{" "}
                {activeRowKeys.length === 1 ? "source" : "sources"} in sequence, then run all 4 report preparation steps.
              </p>
            ) : (
              <p className="muted">Select at least one Google Drive or local source to start.</p>
            )}
          </div>
          <div className="quick-footer-actions">
            {running ? (
              <>
                {paused ? (
                  <button type="button" className="button primary" disabled={stopping} onClick={resumeQuickLoad}>
                    <Play size={16} aria-hidden="true" /> Resume
                  </button>
                ) : (
                  <button type="button" className="button secondary" disabled={stopping} onClick={pauseQuickLoad}>
                    <Pause size={16} aria-hidden="true" /> Pause
                  </button>
                )}
                <button
                  type="button"
                  className="button secondary quick-stop-button"
                  disabled={stopping}
                  onClick={stopQuickLoad}
                >
                  <Square size={14} aria-hidden="true" /> {stopping ? "Stopping…" : "Stop"}
                </button>
              </>
            ) : anyRowBusy || Boolean(scanningRow) ? (
              <button
                type="button"
                className="button secondary quick-stop-button"
                disabled={stopping}
                onClick={stopQuickLoad}
              >
                <Square size={14} aria-hidden="true" /> {stopping ? "Stopping…" : "Stop all"}
              </button>
            ) : (
              <>
                {failedRowKeys.length > 0 && (
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => void executeQuickLoad(failedRowKeys)}
                  >
                    <RotateCcw size={16} aria-hidden="true" /> Retry failed
                  </button>
                )}
                {runComplete && (
                  <a className="button secondary" href="#reports">
                    Open Reports <ArrowRight size={16} aria-hidden="true" />
                  </a>
                )}
                <button
                  type="button"
                  className="button primary quick-start-button"
                  disabled={Boolean(scanningRow) || activeRowKeys.length === 0}
                  onClick={() => void executeQuickLoad(activeRowKeys)}
                >
                  <Play size={16} aria-hidden="true" /> Start Quick Load
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      <section className="panel quick-pipeline-panel" aria-labelledby="quick-pipeline-heading">
        <div className="quick-pipeline-header">
          <h2 id="quick-pipeline-heading">Automatic Report Pipeline</h2>
          <span className="quick-meta-inline">
            {pipelineStarted
              ? running
                ? "Running automatically after file load"
                : "Pipeline run finished"
              : "Runs automatically in sequence after all selected sources finish loading"}
          </span>
        </div>
        <ol className="quick-pipeline-grid">
          {pipelineDefinitions.map((item) => {
            const stepState = pipeline[item.key];
            return (
              <li key={item.key} className={`quick-pipeline-step status-${stepState.status}`}>
                <div className="quick-pipeline-step-top">
                  <span className="quick-step-index">{item.step}.</span>
                  <strong>{item.label}</strong>
                </div>
                <span className="quick-pipeline-state-label">
                  {stepState.status === "pending"
                    ? "Pending"
                    : stepState.status === "running"
                      ? "Running…"
                      : stepState.status === "done"
                        ? "Done"
                        : stepState.status === "skipped"
                          ? "Skipped"
                          : "Error"}
                </span>
                <p className="quick-pipeline-detail">{stepState.detail}</p>
              </li>
            );
          })}
        </ol>
      </section>

      {/* Hidden Local Pickers */}
      <input
        ref={localFolderInput}
        type="file"
        aria-label="Choose local folders"
        hidden
        {...{ webkitdirectory: "" }}
        onChange={(event) => {
          handleLocalFolderPicked(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <input
        ref={localFileInput}
        type="file"
        aria-label="Choose local workbook file"
        accept=".xlsx,.xlsm,.xlsb,.xls"
        hidden
        onChange={(event) => {
          handleLocalFilePicked(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />

      {/* Folder Selection Dialog (Drive or Local) */}
      <dialog
        ref={folderDialog}
        onClose={() => {
          setFolderOptions([]);
          setCheckedFolders(new Set());
        }}
        aria-labelledby="quick-folder-dialog-title"
      >
        <form onSubmit={confirmCheckedFolders}>
          <header className="detail-header">
            <h2 id="quick-folder-dialog-title">
              {folderDialogSource === "drive"
                ? `Choose ${folderDialogKind} folders from Google Drive`
                : `Choose local ${folderDialogKind} folders`}
            </h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close folder selection"
              onClick={() => folderDialog.current?.close()}
            >
              <X size={21} />
            </button>
          </header>
          <div className="folder-options">
            {folderDialogSource === "drive" && (
              <div className="folder-source-bar">
                <span>
                  Folder: <strong>{folderDialogRootName || "Google Drive"}</strong>
                </span>
                <button
                  type="button"
                  className="button secondary compact"
                  onClick={() => {
                    folderDialog.current?.close();
                    openLinkEditor(folderDialogKind, true);
                  }}
                >
                  Change link
                </button>
              </div>
            )}
            <p>Check the folders you want to include in Quick Loading.</p>
            <ul className="folder-list">
              {folderOptions.map((folder) => (
                <li key={folder.path}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checkedFolders.has(folder.path)}
                      onChange={() =>
                        setCheckedFolders((prev) => {
                          const next = new Set(prev);
                          if (next.has(folder.path)) next.delete(folder.path);
                          else next.add(folder.path);
                          return next;
                        })
                      }
                    />
                    <span className="folder-path">{folder.path}</span>
                    <span className="muted">
                      {formatNumber.format(folder.files.length)}{" "}
                      {folder.files.length === 1 ? "file" : "files"}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
          <div className="folder-actions">
            <span>{checkedFolders.size} selected</span>
            <button className="button primary" disabled={!checkedFolders.size} type="submit">
              Queue selected folders
            </button>
          </div>
        </form>
      </dialog>

      {/* Release Dates Drive File Picker Dialog */}
      <dialog
        ref={releaseFileDialog}
        onClose={() => setReleaseDriveFiles([])}
        aria-labelledby="quick-release-file-dialog-title"
      >
        <header className="detail-header">
          <h2 id="quick-release-file-dialog-title">Choose Release Dates File from Google Drive</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close file picker"
            onClick={() => releaseFileDialog.current?.close()}
          >
            <X size={21} />
          </button>
        </header>
        <div className="folder-options">
          <div className="folder-source-bar">
            <span>
              Folder: <strong>{releaseDriveRootName || "Google Drive"}</strong>
            </span>
            <button
              type="button"
              className="button secondary compact"
              onClick={() => {
                releaseFileDialog.current?.close();
                openLinkEditor("releaseDates", true);
              }}
            >
              Change link
            </button>
          </div>
          <ul className="folder-list snapshot-file-list">
            {releaseDriveFiles.map((entry) => (
              <li key={entry.driveFile.id}>
                <div className="snapshot-file-row">
                  <span className="release-drive-file-label">
                    <FileSpreadsheet size={17} className="file-icon" aria-hidden="true" />
                    <span className="folder-path">{entry.path}</span>
                  </span>
                  <button
                    type="button"
                    className="button primary compact"
                    onClick={() => {
                      const queued = buildQueuedItems([
                        { path: entry.path, folder: "", driveFile: entry.driveFile },
                      ]);
                      updateRow("releaseDates", (prev) => ({
                        ...prev,
                        sourceKind: "drive-picked",
                        items: queued,
                        status: "idle",
                        message: "",
                        error: "",
                      }));
                      releaseFileDialog.current?.close();
                    }}
                  >
                    Select file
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
              onClick={() => releaseFileDialog.current?.close()}
            >
              Cancel
            </button>
          </div>
        </div>
      </dialog>

      {/* Google Drive Link Editor Dialog */}
      <dialog
        ref={linkDialog}
        onClose={() => {
          setLinkError("");
          setReopenPickerAfterSave(false);
        }}
        aria-labelledby="quick-drive-link-dialog-title"
      >
        <form onSubmit={handleSaveLink}>
          <header className="detail-header">
            <h2 id="quick-drive-link-dialog-title">Google Drive Link — {linkDialogMeta.label}</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close Google Drive link settings"
              onClick={() => linkDialog.current?.close()}
            >
              <X size={21} />
            </button>
          </header>
          <div className="folder-options">
            <p>
              {linkDialogKind === "releaseDates"
                ? "Paste a Google Drive Excel file URL, Google Sheet URL, or folder URL for Model Release Dates."
                : `Paste the Google Drive folder URL that contains your ${linkDialogMeta.label.toLowerCase()} workbooks or subfolders.`}
            </p>
            <label className="drive-link-field">
              <span>Google Drive URL</span>
              <div className="input-with-paste">
                <input
                  type="url"
                  required
                  maxLength={2000}
                  value={linkDraft}
                  placeholder={
                    defaultLinkForDialog ??
                    (linkDialogKind === "releaseDates"
                      ? "https://drive.google.com/file/d/... or https://docs.google.com/spreadsheets/d/..."
                      : "https://drive.google.com/drive/folders/...")
                  }
                  onChange={(event) => {
                    setLinkDraft(event.target.value);
                    if (linkError) setLinkError("");
                  }}
                />
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={savingLink}
                  onClick={() => {
                    void readClipboardText()
                      .then((text) => {
                        const cleaned = normalizeLocalPathInput(text);
                        if (!cleaned) {
                          setLinkError("Clipboard is empty.");
                          return;
                        }
                        setLinkDraft(cleaned);
                        setLinkError("");
                      })
                      .catch((err) => {
                        setLinkError(err instanceof Error ? err.message : "Could not read clipboard.");
                      });
                  }}
                >
                  <ClipboardPaste size={15} aria-hidden="true" /> Paste
                </button>
              </div>
            </label>
            {linkError && (
              <p className="notice" role="alert">
                {linkError}
              </p>
            )}
          </div>
          <div className="drive-link-actions">
            {defaultLinkForDialog && (
              <button
                type="button"
                className="button secondary"
                disabled={savingLink || linkDraft.trim() === defaultLinkForDialog}
                onClick={() => {
                  setLinkDraft(defaultLinkForDialog);
                  setLinkError("");
                }}
              >
                Reset to default
              </button>
            )}
            <div className="drive-link-actions-end">
              <button
                type="button"
                className="button secondary"
                disabled={savingLink}
                onClick={() => linkDialog.current?.close()}
              >
                Cancel
              </button>
              <button className="button primary" type="submit" disabled={savingLink}>
                {savingLink ? "Saving…" : reopenPickerAfterSave ? "Save & pick folders" : "Save link"}
              </button>
            </div>
          </div>
        </form>
      </dialog>

      <LocalLocationDialog
        dialogRef={localLocationDialog}
        openKey={localDialogOpenKey}
        kindLabel={rowDefinitions.find((d) => d.key === localDialogKind)?.label ?? localDialogKind}
        target={localDialogTarget}
        savedLocation={localLocations[localDialogKind][localDialogTarget]}
        isReleaseDates={localDialogKind === "releaseDates"}
        onSavePath={(cleanedPath, openPickerAfter) => {
          if (!uid) return;
          if (openPickerAfter) {
            saveDefaultLocalLocationSync(uid, localDialogKind, localDialogTarget, cleanedPath);
            if (localDialogTarget === "folder" && localDialogKind !== "releaseDates") {
              void triggerLocalFolders(localDialogKind as ImportKind, cleanedPath);
            } else {
              void triggerLocalFile(localDialogKind, cleanedPath);
            }
            return;
          }
          return saveDefaultLocalLocation(uid, localDialogKind, localDialogTarget, cleanedPath).then(() => {
            setGlobalNotice(`Default ${localDialogTarget} location saved for ${rowDefinitions.find((d) => d.key === localDialogKind)?.label ?? localDialogKind}.`);
          });
        }}
        onSaveDriveUrl={async (driveUrl) => {
          if (!uid) return;
          const normalized = normalizeDriveUrl(driveUrl);
          if (!normalized) throw new Error("Enter a valid Google Drive URL.");
          const saved = await saveDriveLinkToFirestore(uid, localDialogKind, normalized);
          onDriveLinkChange(localDialogKind, saved);
          setAutoScanOverride((prev) => ({ ...prev, [localDialogKind]: Boolean(saved) }));
          setGlobalNotice(`Google Drive link saved for ${rowDefinitions.find((d) => d.key === localDialogKind)?.label ?? localDialogKind}.`);
        }}
        onPastedFiles={(files) => {
          queueLocalFiles(localDialogKind, files);
          setGlobalNotice(`Queued ${formatNumber.format(files.length)} pasted ${files.length === 1 ? "file" : "files"}.`);
        }}
        onClear={async () => {
          if (!uid) return;
          await clearDefaultLocalLocation(uid, localDialogKind, localDialogTarget);
        }}
      />
    </main>
  );
}
