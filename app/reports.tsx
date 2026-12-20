"use client";

import { type FormEvent, Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Clock,
  CloudDownload,
  CloudUpload,
  Copy,
  Download,
  FolderCog,
  FolderPlus,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import { generateNightlyAppsScript } from "../lib/apps-script-generator";
import { formatFirestoreErrorMessage } from "../lib/firestore-errors";
import {
  buildReportSnapshotFromLocalData,
  loadModelSummaryFromFirestore,
  loadReleaseDatesFromFirestore,
  loadSnapshotStateFromFirestore,
  normalizeDriveUrl,
  saveDriveLinkToFirestore,
  saveSnapshotStateToFirestore,
  type DriveLinksMap,
  type SavedSnapshotState,
} from "../lib/firestore-store";
import {
  createDriveFolder,
  downloadDriveSnapshotJson,
  DriveAuthError,
  extractDriveFolderId,
  listDriveSnapshotFiles,
  uploadDriveSnapshotJson,
  type DriveSnapshotFileMeta,
} from "../lib/google-drive";
import { defaultReleaseYears, type ModelReport } from "../lib/model-report";
import { modelQuality } from "../lib/model-quality";
import type { ReleaseDateRow } from "../lib/release-dates";
import {
  clearActiveReportSnapshot,
  DEFAULT_SNAPSHOT_FILENAME,
  DEFAULT_SNAPSHOT_FOLDER_NAME,
  getActiveReportSnapshot,
  loadCachedReportSnapshot,
  mergeBaseAndRecentSnapshots,
  parseReportSnapshot,
  persistActiveReportSnapshot,
  RECENT_SNAPSHOT_FILENAME,
  setActiveReportSnapshot,
  updateSnapshotModelsOnly,
  type ActiveDriveSnapshot,
  type ReportSnapshotV1,
} from "../lib/report-snapshot";
import { useFirebaseAuth } from "./firebase-provider";
import { HandsetAgeDetails } from "./handset-age-details";
import { ReportTables } from "./report-tables";

export type ReportSubTab = "summary" | "tables";

const numbers = new Intl.NumberFormat("en-US");
const percent = new Intl.NumberFormat("en-US", {
  style: "percent",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const timestampFormat = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
});

type ReportFetchState = {
  requestKey: string;
  report: ModelReport | null;
  error: string;
};

type PendingSavePreview = {
  folderName: string;
  fileName: string;
  existingFile: DriveSnapshotFileMeta | null;
  snapshot: ReportSnapshotV1;
};

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "Unknown time";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return timestampFormat.format(new Date(parsed));
}

export function Reports({
  active,
  activeTab,
  onTabChange,
  revision,
  slotsUpdatedAt,
  driveLinks,
  driveLinksLoaded,
  onSnapshotUrlChange,
}: {
  active: boolean;
  activeTab: ReportSubTab;
  onTabChange: (tab: ReportSubTab) => void;
  revision: number;
  slotsUpdatedAt: string | null;
  driveLinks: DriveLinksMap;
  driveLinksLoaded: boolean;
  onSnapshotUrlChange: (url: string | null) => void;
}) {
  const { uid, driveAccessToken, requestDriveAccessToken, clearDriveAccessToken } = useFirebaseAuth();
  const [selectedYears, setSelectedYears] = useState<string[]>([...defaultReleaseYears]);
  const [attempt, setAttempt] = useState(0);
  const [expandedModel, setExpandedModel] = useState<string | null>(null);
  const [snapshotRevision, setSnapshotRevision] = useState(0);
  const [snapshotNotice, setSnapshotNotice] = useState("");
  const [snapshotError, setSnapshotError] = useState("");
  const [busyAction, setBusyAction] = useState<
    "" | "save-prepare" | "save-upload" | "load-list" | "load-file" | "refresh" | "folder" | "script"
  >("");
  const [hydratedUid, setHydratedUid] = useState<string | null>(null);
  const [savedSnapshotState, setSavedSnapshotState] = useState<SavedSnapshotState | null>(null);
  const [hydratingFromDrive, setHydratingFromDrive] = useState(false);

  // Separate snapshot folder dialog state
  const folderDialog = useRef<HTMLDialogElement>(null);
  const [folderDraft, setFolderDraft] = useState(driveLinks.snapshot ?? "");
  const [folderDialogError, setFolderDialogError] = useState("");
  const [afterFolderAction, setAfterFolderAction] = useState<"" | "save" | "load" | "refresh">("");

  // Save snapshot confirmation dialog state (mandatory explicit confirmation before Drive write)
  const saveConfirmDialog = useRef<HTMLDialogElement>(null);
  const [pendingSave, setPendingSave] = useState<PendingSavePreview | null>(null);

  // Load snapshot picker dialog state
  const loadDialog = useRef<HTMLDialogElement>(null);
  const [availableSnapshots, setAvailableSnapshots] = useState<DriveSnapshotFileMeta[]>([]);
  const [loadFolderName, setLoadFolderName] = useState("");

  // Nightly Apps Script generator dialog state
  const scriptDialog = useRef<HTMLDialogElement>(null);
  const [scriptReleaseDates, setScriptReleaseDates] = useState<ReleaseDateRow[]>([]);
  const [scriptRunHour, setScriptRunHour] = useState(2);
  const [copiedScript, setCopiedScript] = useState(false);

  const yearPicker = useRef<HTMLDetailsElement>(null);
  const snapshotHydrated = Boolean(uid) && hydratedUid === uid;
  const selection = selectedYears.join(",");
  const requestKey = `${uid ?? ""}|${selection}|${revision}|${snapshotRevision}|${attempt}`;
  const [fetchState, setFetchState] = useState<ReportFetchState | null>(null);
  const activeSnapshot: ActiveDriveSnapshot | null = useMemo(() => {
    void snapshotRevision;
    return uid ? getActiveReportSnapshot(uid) : null;
  }, [uid, snapshotRevision]);

  const autoPullAttemptedRef = useRef<string | null>(null);

  // Restore last active report mode (Snapshot vs Local) & cached IndexedDB snapshot immediately on session start.
  useEffect(() => {
    if (!uid || hydratedUid === uid) return;
    let cancelled = false;

    void (async () => {
      try {
        const [state, cached] = await Promise.all([
          loadSnapshotStateFromFirestore(uid).catch(
            (): SavedSnapshotState => ({
              reportMode: "local",
              fileId: null,
              fileName: null,
              folderName: null,
              modifiedTime: null,
            }),
          ),
          loadCachedReportSnapshot(uid),
        ]);
        if (cancelled) return;
        setSavedSnapshotState(state);

        if (state.reportMode === "snapshot" && cached) {
          setActiveReportSnapshot(uid, cached);
          setSelectedYears((prev) =>
            cached.snapshot.years.length && !cached.snapshot.years.some((y) => prev.includes(y))
              ? [cached.snapshot.years[0]]
              : prev,
          );
          setSnapshotRevision((current) => current + 1);
        } else if (state.reportMode !== "snapshot") {
          clearActiveReportSnapshot(uid);
        }

        if (!cancelled) {
          setHydratedUid(uid);
        }
      } catch {
        if (!cancelled) setHydratedUid(uid);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [uid, hydratedUid]);

  // New PC / empty browser cache: if snapshot mode is saved and a fresh Drive token is already active,
  // pull the newest snapshot seamlessly once Drive links load without blocking initial Reports/Tables hydration.
  useEffect(() => {
    if (
      !uid ||
      hydratedUid !== uid ||
      !driveLinksLoaded ||
      savedSnapshotState?.reportMode !== "snapshot" ||
      !driveLinks.snapshot ||
      !driveAccessToken ||
      getActiveReportSnapshot(uid) ||
      autoPullAttemptedRef.current === uid
    ) {
      return;
    }
    autoPullAttemptedRef.current = uid;
    let cancelled = false;
    const savedFolderUrl = driveLinks.snapshot;

    void (async () => {
      setHydratingFromDrive(true);
      try {
        const listing = await listDriveSnapshotFiles(savedFolderUrl, driveAccessToken);
        const newest = listing.files[0];
        if (!cancelled && newest) {
          const rawJson = await downloadDriveSnapshotJson(newest.id, driveAccessToken);
          const parsed = parseReportSnapshot(rawJson);
          const entry: ActiveDriveSnapshot = {
            fileId: newest.id,
            fileName: newest.name,
            folderName: listing.folderName || DEFAULT_SNAPSHOT_FOLDER_NAME,
            modifiedTime: newest.modifiedTime,
            snapshot: parsed,
            source: "drive",
          };
          await persistActiveReportSnapshot(uid, entry);
          const nextState: SavedSnapshotState = {
            reportMode: "snapshot",
            fileId: newest.id,
            fileName: newest.name,
            folderName: entry.folderName,
            modifiedTime: newest.modifiedTime,
          };
          saveSnapshotStateToFirestore(uid, nextState).catch(() => {});
          if (!cancelled) {
            setSavedSnapshotState(nextState);
            setSelectedYears((prev) =>
              parsed.years.length && !parsed.years.some((y) => prev.includes(y))
                ? [parsed.years[0]]
                : prev,
            );
            setSnapshotRevision((current) => current + 1);
            setSnapshotNotice(
              `Loaded latest Google Drive snapshot "${newest.name}" (${numbers.format(parsed.models.length)} models).`,
            );
          }
        }
      } catch (error) {
        if (error instanceof DriveAuthError) {
          clearDriveAccessToken();
        }
        // Fall back cleanly to the one-click Load Latest Snapshot prompt without blocking Reports.
      } finally {
        if (!cancelled) setHydratingFromDrive(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [uid, hydratedUid, driveLinksLoaded, savedSnapshotState?.reportMode, driveLinks.snapshot, driveAccessToken, clearDriveAccessToken]);

  useEffect(() => {
    if (!active) return;
    const picker = yearPicker.current;
    if (!picker) return;
    function dismissOutside(event: PointerEvent) {
      if (picker?.open && event.target instanceof Node && !picker.contains(event.target)) picker.open = false;
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [active]);

  useEffect(() => {
    if (!active || !uid || !snapshotHydrated) return;
    let cancelled = false;
    const yearsArg = selection ? selection.split(",") : [];
    loadModelSummaryFromFirestore(uid, yearsArg)
      .then((data) => {
        if (!cancelled) setFetchState({ requestKey, report: data, error: "" });
      })
      .catch((problem) => {
        if (!cancelled) {
          setFetchState({
            requestKey,
            report: null,
            error: formatFirestoreErrorMessage(problem, "Could not load the model report."),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, uid, snapshotHydrated, selection, requestKey]);

  const sourceFolderIds = useMemo(() => {
    const entries: { label: string; id: string }[] = [];
    const repairId = extractDriveFolderId(driveLinks.repair);
    if (repairId) entries.push({ label: "Repair", id: repairId });
    const activationId = driveLinks.activation ? extractDriveFolderId(driveLinks.activation) : null;
    if (activationId) entries.push({ label: "Activation", id: activationId });
    const replacementId = driveLinks.replacement ? extractDriveFolderId(driveLinks.replacement) : null;
    if (replacementId) entries.push({ label: "Replacement", id: replacementId });
    return entries;
  }, [driveLinks.repair, driveLinks.activation, driveLinks.replacement]);

  const generatedAppsScript = useMemo(() => {
    return generateNightlyAppsScript({
      repairFolderId: extractDriveFolderId(driveLinks.repair),
      activationFolderId: driveLinks.activation ? extractDriveFolderId(driveLinks.activation) : null,
      replacementFolderId: driveLinks.replacement ? extractDriveFolderId(driveLinks.replacement) : null,
      snapshotFolderId: driveLinks.snapshot ? extractDriveFolderId(driveLinks.snapshot) : null,
      snapshotFileName: "product-database-recent-snapshot.json",
      runHour: scriptRunHour,
      releaseDates: scriptReleaseDates,
    });
  }, [driveLinks, scriptRunHour, scriptReleaseDates]);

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

  function findConflictingSourceFolder(folderId: string): string | null {
    const hit = sourceFolderIds.find((entry) => entry.id === folderId);
    return hit ? hit.label : null;
  }

  function openFolderDialog(nextAction: "" | "save" | "load" | "refresh" = "") {
    setAfterFolderAction(nextAction);
    setFolderDraft(driveLinks.snapshot ?? "");
    setFolderDialogError("");
    folderDialog.current?.showModal();
  }

  async function handleSaveFolderUrl(event: FormEvent) {
    event.preventDefault();
    if (!uid || busyAction) return;
    const rawTrimmed = folderDraft.trim();
    const candidate = /^[a-zA-Z0-9_-]{10,128}$/.test(rawTrimmed)
      ? `https://drive.google.com/drive/folders/${rawTrimmed}`
      : rawTrimmed;
    const normalized = normalizeDriveUrl(candidate);
    const folderId = normalized ? extractDriveFolderId(normalized) : null;
    if (!normalized || !folderId) {
      setFolderDialogError("Enter a valid Google Drive folder URL (https://drive.google.com/drive/folders/...).");
      return;
    }
    const conflict = findConflictingSourceFolder(folderId);
    if (conflict) {
      setFolderDialogError(
        `The snapshot folder must be separate from your ${conflict} folder. Choose or create a dedicated folder for snapshots.`,
      );
      return;
    }

    setBusyAction("folder");
    setFolderDialogError("");
    try {
      const saved = await saveDriveLinkToFirestore(uid, "snapshot", normalized);
      onSnapshotUrlChange(saved);
      setFolderDraft(saved ?? "");
      const pendingFollowUp = afterFolderAction;
      setAfterFolderAction("");
      folderDialog.current?.close();
      setSnapshotNotice("Separate Google Drive snapshot folder saved.");
      setSnapshotError("");
      if (saved && pendingFollowUp === "save") {
        setBusyAction("");
        await prepareSaveSnapshot(saved);
        return;
      }
      if (saved && pendingFollowUp === "load") {
        setBusyAction("");
        await openLoadSnapshotDialog(saved);
        return;
      }
      if (saved && pendingFollowUp === "refresh") {
        setBusyAction("");
        await refreshSnapshotFromDrive(saved);
        return;
      }
    } catch (error) {
      setFolderDialogError(formatFirestoreErrorMessage(error, "Could not save snapshot folder link."));
    } finally {
      setBusyAction("");
    }
  }

  async function handleCreateSeparateFolder() {
    if (!uid || busyAction) return;
    setBusyAction("folder");
    setFolderDialogError("");
    try {
      const created = await withDriveToken((token) =>
        createDriveFolder(DEFAULT_SNAPSHOT_FOLDER_NAME, token),
      );
      const saved = await saveDriveLinkToFirestore(uid, "snapshot", created.url);
      onSnapshotUrlChange(saved);
      setFolderDraft(saved ?? created.url);
      const pendingFollowUp = afterFolderAction;
      setAfterFolderAction("");
      folderDialog.current?.close();
      setSnapshotNotice(`Created separate Google Drive folder "${created.name}".`);
      setSnapshotError("");
      if (saved && pendingFollowUp === "save") {
        setBusyAction("");
        await prepareSaveSnapshot(saved);
        return;
      }
      if (saved && pendingFollowUp === "load") {
        setBusyAction("");
        await openLoadSnapshotDialog(saved);
        return;
      }
      if (saved && pendingFollowUp === "refresh") {
        setBusyAction("");
        await refreshSnapshotFromDrive(saved);
        return;
      }
    } catch (error) {
      setFolderDialogError(
        error instanceof Error ? error.message : "Could not create a separate snapshot folder in Google Drive.",
      );
    } finally {
      setBusyAction("");
    }
  }

  async function prepareSaveSnapshot(targetUrl = driveLinks.snapshot) {
    if (!uid || busyAction) return;
    if (!targetUrl) {
      openFolderDialog("save");
      return;
    }
    const folderId = extractDriveFolderId(targetUrl);
    if (!folderId) {
      openFolderDialog("save");
      return;
    }
    const conflict = findConflictingSourceFolder(folderId);
    if (conflict) {
      setSnapshotError(
        `Your snapshot link currently points to your ${conflict} folder. Set a separate snapshot folder first.`,
      );
      openFolderDialog("save");
      return;
    }

    setBusyAction("save-prepare");
    setSnapshotError("");
    setSnapshotNotice("");
    try {
      const [listing, snapshot] = await Promise.all([
        withDriveToken((token) => listDriveSnapshotFiles(targetUrl, token)),
        buildReportSnapshotFromLocalData(uid, slotsUpdatedAt),
      ]);
      const existingFile =
        listing.files.find(
          (file) => file.name.toLowerCase() === DEFAULT_SNAPSHOT_FILENAME.toLowerCase(),
        ) ?? null;
      setPendingSave({
        folderName: listing.folderName,
        fileName: DEFAULT_SNAPSHOT_FILENAME,
        existingFile,
        snapshot,
      });
      saveConfirmDialog.current?.showModal();
    } catch (error) {
      setSnapshotError(
        error instanceof Error ? error.message : "Could not prepare report snapshot for Google Drive.",
      );
    } finally {
      setBusyAction("");
    }
  }

  async function confirmUploadSnapshot(mode: "merge" | "overwrite" | "models-only" = "overwrite") {
    if (!uid || !pendingSave || !driveLinks.snapshot || busyAction) return;
    const isEmpty =
      pendingSave.snapshot.sourceCounts.repairs === 0 &&
      pendingSave.snapshot.sourceCounts.activations === 0 &&
      pendingSave.snapshot.sourceCounts.replacements === 0;
    if (isEmpty && pendingSave.existingFile && mode !== "models-only") {
      setSnapshotError(
        "Blocked empty overwrite: load repair, activation, or replacement data on the Data Loading tab first, or use Update models only.",
      );
      return;
    }
    setBusyAction("save-upload");
    setSnapshotError("");
    try {
      let snapshotToUpload = pendingSave.snapshot;
      let mergedReplaced = 0;
      let modelsUpdated = 0;
      let modelsAdded = 0;
      if (mode === "models-only" && pendingSave.existingFile) {
        const existingRaw = await withDriveToken((token) =>
          downloadDriveSnapshotJson(pendingSave.existingFile!.id, token),
        );
        const existingParsed = parseReportSnapshot(existingRaw);
        const res = updateSnapshotModelsOnly(existingParsed, pendingSave.snapshot.models);
        snapshotToUpload = res.snapshot;
        modelsUpdated = res.updatedCount;
        modelsAdded = res.addedCount;
      } else if (mode === "merge" && pendingSave.existingFile) {
        const existingRaw = await withDriveToken((token) =>
          downloadDriveSnapshotJson(pendingSave.existingFile!.id, token),
        );
        const existingParsed = parseReportSnapshot(existingRaw);
        const mergedResult = mergeBaseAndRecentSnapshots(existingParsed, pendingSave.snapshot);
        snapshotToUpload = mergedResult.snapshot;
        mergedReplaced = mergedResult.overlapReplacedCount;
      }

      const uploaded = await withDriveToken((token) =>
        uploadDriveSnapshotJson(
          driveLinks.snapshot!,
          pendingSave.fileName,
          snapshotToUpload,
          token,
          pendingSave.existingFile?.id,
        ),
      );
      if (activeSnapshot) {
        const refreshedEntry: ActiveDriveSnapshot = {
          fileId: uploaded.id,
          fileName: uploaded.name,
          folderName: pendingSave.folderName,
          modifiedTime: uploaded.modifiedTime,
          snapshot: snapshotToUpload,
          source: "drive",
          overlapReplacedCount: mode === "merge" ? mergedReplaced : null,
        };
        await persistActiveReportSnapshot(uid, refreshedEntry);
        const nextState: SavedSnapshotState = {
          reportMode: "snapshot",
          fileId: uploaded.id,
          fileName: uploaded.name,
          folderName: pendingSave.folderName,
          modifiedTime: uploaded.modifiedTime,
        };
        saveSnapshotStateToFirestore(uid, nextState).catch(() => {});
        setSavedSnapshotState(nextState);
        setSnapshotRevision((current) => current + 1);
      }
      saveConfirmDialog.current?.close();
      setPendingSave(null);
      setSnapshotNotice(
        mode === "models-only" && pendingSave.existingFile
          ? `Updated models only in ${uploaded.name} (${formatFileSize(uploaded.size)}) · ${numbers.format(modelsUpdated)} updated, ${numbers.format(modelsAdded)} added · all existing records kept intact.`
          : mode === "merge" && pendingSave.existingFile
            ? `Merged & saved ${uploaded.name} (${formatFileSize(uploaded.size)}) · ${mergedReplaced > 0 ? `replaced ${numbers.format(mergedReplaced)} overlapping rows` : "0 overlapping rows"}.`
            : `Saved ${uploaded.name} (${formatFileSize(uploaded.size)}) to separate folder "${pendingSave.folderName}".`,
      );
    } catch (error) {
      setSnapshotError(
        error instanceof Error ? error.message : "Could not upload report snapshot to Google Drive.",
      );
      saveConfirmDialog.current?.close();
    } finally {
      setBusyAction("");
    }
  }

  async function openLoadSnapshotDialog(targetUrl = driveLinks.snapshot) {
    if (!uid || busyAction) return;
    if (!targetUrl) {
      openFolderDialog("load");
      return;
    }
    setBusyAction("load-list");
    setSnapshotError("");
    setSnapshotNotice("");
    try {
      const listing = await withDriveToken((token) => listDriveSnapshotFiles(targetUrl, token));
      setLoadFolderName(listing.folderName);
      setAvailableSnapshots(listing.files);
      loadDialog.current?.showModal();
    } catch (error) {
      setSnapshotError(
        error instanceof Error ? error.message : "Could not read your Google Drive snapshot folder.",
      );
    } finally {
      setBusyAction("");
    }
  }

  async function loadSelectedSnapshot(file: DriveSnapshotFileMeta) {
    if (!uid || busyAction) return;
    setBusyAction("load-file");
    setSnapshotError("");
    try {
      const rawJson = await withDriveToken((token) => downloadDriveSnapshotJson(file.id, token));
      const parsed = parseReportSnapshot(rawJson);
      const folderName = loadFolderName || DEFAULT_SNAPSHOT_FOLDER_NAME;
      const entry: ActiveDriveSnapshot = {
        fileId: file.id,
        fileName: file.name,
        folderName,
        modifiedTime: file.modifiedTime,
        snapshot: parsed,
        source: "drive",
      };
      await persistActiveReportSnapshot(uid, entry);
      const nextState: SavedSnapshotState = {
        reportMode: "snapshot",
        fileId: file.id,
        fileName: file.name,
        folderName,
        modifiedTime: file.modifiedTime,
      };
      saveSnapshotStateToFirestore(uid, nextState).catch(() => {});
      setSavedSnapshotState(nextState);
      if (parsed.years.length && !parsed.years.some((y) => selectedYears.includes(y))) {
        setSelectedYears([parsed.years[0]]);
      }
      setSnapshotRevision((current) => current + 1);
      loadDialog.current?.close();
      setSnapshotNotice(
        `Loaded snapshot "${file.name}" (${numbers.format(parsed.models.length)} models). Saved for future sessions.`,
      );
    } catch (error) {
      setSnapshotError(
        error instanceof Error ? error.message : "Could not load the selected snapshot JSON.",
      );
      loadDialog.current?.close();
    } finally {
      setBusyAction("");
    }
  }

  async function refreshSnapshotFromDrive(targetUrl = driveLinks.snapshot) {
    if (!uid || busyAction) return;
    if (!targetUrl) {
      openFolderDialog("refresh");
      return;
    }
    setBusyAction("refresh");
    setSnapshotError("");
    setSnapshotNotice("");
    try {
      const listing = await withDriveToken((token) => listDriveSnapshotFiles(targetUrl, token));
      const baseFile =
        listing.files.find(
          (file) => file.name.toLowerCase() === DEFAULT_SNAPSHOT_FILENAME.toLowerCase(),
        ) ??
        listing.files.find(
          (file) => file.name.toLowerCase() !== RECENT_SNAPSHOT_FILENAME.toLowerCase(),
        ) ??
        listing.files[0];
      const recentFile =
        listing.files.find(
          (file) => file.name.toLowerCase() === RECENT_SNAPSHOT_FILENAME.toLowerCase(),
        ) ?? null;

      if (!baseFile) {
        setSnapshotError(`No JSON snapshot files were found in "${listing.folderName}".`);
        return;
      }

      const baseUnchanged =
        Boolean(activeSnapshot) &&
        baseFile.id === activeSnapshot?.fileId &&
        Boolean(baseFile.modifiedTime) &&
        baseFile.modifiedTime === activeSnapshot?.modifiedTime &&
        activeSnapshot?.mergeVersion === 2;
      const recentUnchanged =
        (recentFile?.id ?? null) === (activeSnapshot?.recentFileId ?? null) &&
        (recentFile?.modifiedTime ?? null) === (activeSnapshot?.recentModifiedTime ?? null);

      if (baseUnchanged && recentUnchanged && activeSnapshot) {
        const confirmedEntry: ActiveDriveSnapshot = {
          ...activeSnapshot,
          folderName: listing.folderName || activeSnapshot.folderName,
          source: "drive",
        };
        setActiveReportSnapshot(uid, confirmedEntry);
        setSnapshotRevision((current) => current + 1);
        setSnapshotNotice(
          recentFile
            ? `Already up to date · "${baseFile.name}" + nightly "${recentFile.name}" (${formatDateTime(recentFile.modifiedTime)}).`
            : `Already up to date · "${baseFile.name}" (modified ${formatDateTime(baseFile.modifiedTime)}).`,
        );
        return;
      }

      const [baseRawJson, recentRawJson] = await withDriveToken((token) =>
        Promise.all([
          downloadDriveSnapshotJson(baseFile.id, token),
          recentFile && recentFile.id !== baseFile.id
            ? downloadDriveSnapshotJson(recentFile.id, token)
            : Promise.resolve(null),
        ]),
      );

      const baseParsed = parseReportSnapshot(baseRawJson);
      const recentParsed = recentRawJson ? parseReportSnapshot(recentRawJson) : null;
      const mergedResult = recentParsed
        ? mergeBaseAndRecentSnapshots(baseParsed, recentParsed)
        : null;
      const finalSnapshot = mergedResult ? mergedResult.snapshot : baseParsed;
      const folderName = listing.folderName || DEFAULT_SNAPSHOT_FOLDER_NAME;

      const entry: ActiveDriveSnapshot = {
        fileId: baseFile.id,
        fileName: baseFile.name,
        folderName,
        modifiedTime: baseFile.modifiedTime,
        snapshot: finalSnapshot,
        source: "drive",
        recentFileId: recentParsed && recentFile ? recentFile.id : null,
        recentFileName: recentParsed && recentFile ? recentFile.name : null,
        recentModifiedTime: recentParsed && recentFile ? recentFile.modifiedTime : null,
        recentGeneratedAt: recentParsed ? recentParsed.generatedAt : null,
        recentModelsCount: recentParsed ? recentParsed.models.length : null,
        overlapReplacedCount: mergedResult ? mergedResult.overlapReplacedCount : null,
        mergeVersion: 2,
      };
      await persistActiveReportSnapshot(uid, entry);
      const nextState: SavedSnapshotState = {
        reportMode: "snapshot",
        fileId: baseFile.id,
        fileName: baseFile.name,
        folderName,
        modifiedTime: baseFile.modifiedTime,
      };
      saveSnapshotStateToFirestore(uid, nextState).catch(() => {});
      setSavedSnapshotState(nextState);
      if (finalSnapshot.years.length && !finalSnapshot.years.some((y) => selectedYears.includes(y))) {
        setSelectedYears([finalSnapshot.years[0]]);
      }
      setSnapshotRevision((current) => current + 1);
      setSnapshotNotice(
        recentParsed && recentFile
          ? `Merged "${baseFile.name}" + nightly "${recentFile.name}" (built ${formatDateTime(recentParsed.generatedAt)}) · ${numbers.format(finalSnapshot.models.length)} models${mergedResult && mergedResult.overlapReplacedCount > 0 ? ` · replaced ${numbers.format(mergedResult.overlapReplacedCount)} overlapping rows` : ""}.`
          : `Updated from Google Drive · "${baseFile.name}" (${numbers.format(finalSnapshot.models.length)} models).`,
      );
    } catch (error) {
      setSnapshotError(
        error instanceof Error ? error.message : "Could not check Google Drive for the latest snapshot.",
      );
    } finally {
      setBusyAction("");
    }
  }

  function returnToLiveData() {
    if (!uid) return;
    clearActiveReportSnapshot(uid);
    const nextState: SavedSnapshotState = {
      reportMode: "local",
      fileId: savedSnapshotState?.fileId ?? null,
      fileName: savedSnapshotState?.fileName ?? null,
      folderName: savedSnapshotState?.folderName ?? null,
      modifiedTime: savedSnapshotState?.modifiedTime ?? null,
    };
    saveSnapshotStateToFirestore(uid, nextState).catch(() => {});
    setSavedSnapshotState(nextState);
    setSnapshotRevision((current) => current + 1);
    setSnapshotNotice("Switched back to live loaded workspace data. Future sessions will open in local mode.");
    setSnapshotError("");
  }

  async function openAppsScriptDialog() {
    if (!uid || busyAction) return;
    setBusyAction("script");
    setSnapshotError("");
    try {
      const dates = await loadReleaseDatesFromFirestore(uid);
      setScriptReleaseDates(dates);
      setCopiedScript(false);
      scriptDialog.current?.showModal();
    } catch (error) {
      setSnapshotError(
        formatFirestoreErrorMessage(error, "Could not load release dates for Apps Script."),
      );
    } finally {
      setBusyAction("");
    }
  }

  async function copyAppsScript() {
    try {
      await navigator.clipboard.writeText(generatedAppsScript);
      setCopiedScript(true);
      setTimeout(() => setCopiedScript(false), 2500);
    } catch {
      setSnapshotError("Could not copy automatically. Use Download Code.gs instead.");
    }
  }

  function downloadAppsScriptFile() {
    const blob = new Blob([generatedAppsScript], { type: "text/javascript;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "Code.gs";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  const loading = active && (!snapshotHydrated || hydratingFromDrive || fetchState?.requestKey !== requestKey);
  const awaitingSnapshotReconnect =
    snapshotHydrated &&
    !hydratingFromDrive &&
    !activeSnapshot &&
    savedSnapshotState?.reportMode === "snapshot";
  const report = fetchState?.report ?? null;
  const error = fetchState?.requestKey === requestKey ? fetchState.error : "";
  const years = [...new Set([...defaultReleaseYears, ...(report?.years ?? [])])].sort().reverse();
  const selectionLabel =
    selectedYears.length > 2
      ? `${selectedYears.length} years selected`
      : [...selectedYears].sort().join(", ") || "Select years";
  const effectiveSlotsUpdatedAt = activeSnapshot
    ? activeSnapshot.snapshot.slotsUpdatedAt
    : slotsUpdatedAt;

  const missingScriptItems: string[] = [];
  if (!extractDriveFolderId(driveLinks.repair)) missingScriptItems.push("Repair folder");
  if (!driveLinks.activation || !extractDriveFolderId(driveLinks.activation))
    missingScriptItems.push("Activation folder");
  if (!driveLinks.snapshot || !extractDriveFolderId(driveLinks.snapshot))
    missingScriptItems.push("Separate Snapshot folder");
  if (!scriptReleaseDates.some((r) => r.releaseDate !== null))
    missingScriptItems.push("Model Release Dates");

  return (
    <main className="workspace reports-workspace" id="reports" hidden={!active} aria-labelledby="reports-heading">
      <div className="reports-header-row">
        <h1 id="reports-heading">Reports</h1>
        <div className="reports-segmented" role="tablist" aria-label="Report views">
          <button
            type="button"
            role="tab"
            className={`reports-segment-btn${activeTab === "summary" ? " is-active" : ""}`}
            aria-selected={activeTab === "summary"}
            onClick={() => onTabChange("summary")}
          >
            Model Summary
          </button>
          <button
            type="button"
            role="tab"
            className={`reports-segment-btn${activeTab === "tables" ? " is-active" : ""}`}
            aria-selected={activeTab === "tables"}
            onClick={() => onTabChange("tables")}
          >
            Tables
          </button>
        </div>
      </div>

      <section className="panel snapshot-panel" aria-labelledby="snapshot-panel-heading">
        <div className="snapshot-panel-top">
          <div>
            <h2 id="snapshot-panel-heading">Google Drive Report Snapshot &amp; Nightly Auto-Update</h2>
            {hydratingFromDrive ? (
              <p className="snapshot-active-banner" role="status">
                Restoring latest Google Drive snapshot…
              </p>
            ) : activeSnapshot ? (
              <p className="snapshot-active-banner" role="status">
                Viewing Drive snapshot <strong>{activeSnapshot.fileName}</strong> from folder{" "}
                <strong>{activeSnapshot.folderName}</strong> ·{" "}
                {activeSnapshot.recentGeneratedAt ? (
                  <>
                    merged with nightly <strong>{activeSnapshot.recentFileName ?? RECENT_SNAPSHOT_FILENAME}</strong>{" "}
                    (last updated {formatDateTime(activeSnapshot.recentGeneratedAt)})
                    {typeof activeSnapshot.overlapReplacedCount === "number" && activeSnapshot.overlapReplacedCount > 0
                      ? ` · ${numbers.format(activeSnapshot.overlapReplacedCount)} overlapping rows replaced`
                      : ""}
                  </>
                ) : (
                  <>
                    built {formatDateTime(activeSnapshot.snapshot.generatedAt)} (
                    {activeSnapshot.snapshot.generatedBy === "google-apps-script"
                      ? "Nightly Apps Script"
                      : "Web App"}
                    )
                  </>
                )}{" "}
                · {numbers.format(activeSnapshot.snapshot.sourceCounts.models)} models ·{" "}
                {activeSnapshot.source === "cached" ? "Restored from local cache" : "Synced from Drive"}
              </p>
            ) : awaitingSnapshotReconnect ? (
              <div className="snapshot-reconnect-banner" role="status">
                <p>
                  Your last session used Google Drive snapshot{" "}
                  <strong>{savedSnapshotState?.fileName ?? DEFAULT_SNAPSHOT_FILENAME}</strong>
                  {savedSnapshotState?.folderName ? ` in "${savedSnapshotState.folderName}"` : ""}. Connect Google
                  Drive to load the latest version on this browser.
                </p>
                <div className="snapshot-reconnect-actions">
                  <button
                    type="button"
                    className="button primary compact"
                    disabled={Boolean(busyAction)}
                    onClick={() => void refreshSnapshotFromDrive()}
                  >
                    <RefreshCw size={15} aria-hidden="true" />{" "}
                    {busyAction === "refresh" ? "Checking Drive…" : "Load latest snapshot from Drive"}
                  </button>
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={Boolean(busyAction)}
                    onClick={returnToLiveData}
                  >
                    <RotateCcw size={15} aria-hidden="true" /> Use live local data
                  </button>
                </div>
              </div>
            ) : (
              <p>
                Save finished reports as a fast-loading JSON snapshot in a separate Google Drive folder, or
                schedule Google Apps Script to refresh the snapshot automatically every night while your PC is off.
              </p>
            )}
          </div>
          <div className="snapshot-actions">
            {activeSnapshot ? (
              <>
                <button
                  type="button"
                  className="button primary compact"
                  disabled={Boolean(busyAction)}
                  onClick={() => void refreshSnapshotFromDrive()}
                >
                  <RefreshCw size={15} aria-hidden="true" />{" "}
                  {busyAction === "refresh" ? "Refreshing from Drive…" : "Refresh from Drive"}
                </button>
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={Boolean(busyAction)}
                  onClick={() => void openLoadSnapshotDialog()}
                >
                  <CloudDownload size={16} aria-hidden="true" />{" "}
                  {busyAction === "load-list" || busyAction === "load-file"
                    ? "Loading…"
                    : "Choose snapshot"}
                </button>
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={Boolean(busyAction)}
                  onClick={() => void prepareSaveSnapshot()}
                >
                  <CloudUpload size={16} aria-hidden="true" />{" "}
                  {busyAction === "save-prepare" || busyAction === "save-upload"
                    ? "Preparing…"
                    : "Save snapshot to Drive"}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="button primary compact"
                  disabled={Boolean(busyAction)}
                  onClick={() => void prepareSaveSnapshot()}
                >
                  <CloudUpload size={16} aria-hidden="true" />{" "}
                  {busyAction === "save-prepare" || busyAction === "save-upload"
                    ? "Preparing…"
                    : "Save snapshot to Drive"}
                </button>
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={Boolean(busyAction)}
                  onClick={() => void openLoadSnapshotDialog()}
                >
                  <CloudDownload size={16} aria-hidden="true" />{" "}
                  {busyAction === "load-list" || busyAction === "load-file"
                    ? "Loading…"
                    : "Load snapshot from Drive"}
                </button>
                {driveLinks.snapshot && (
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={Boolean(busyAction)}
                    onClick={() => void refreshSnapshotFromDrive()}
                  >
                    <RefreshCw size={15} aria-hidden="true" />{" "}
                    {busyAction === "refresh" ? "Checking Drive…" : "Refresh latest snapshot"}
                  </button>
                )}
              </>
            )}
            <button
              type="button"
              className="button secondary compact"
              disabled={Boolean(busyAction)}
              onClick={() => openFolderDialog("")}
            >
              <FolderCog size={16} aria-hidden="true" />{" "}
              {driveLinks.snapshot ? "Snapshot folder" : "Set snapshot folder"}
            </button>
            <button
              type="button"
              className="button secondary compact"
              disabled={Boolean(busyAction)}
              onClick={() => void openAppsScriptDialog()}
            >
              <Clock size={16} aria-hidden="true" />{" "}
              {busyAction === "script" ? "Preparing…" : "Nightly Auto-Update (Apps Script)"}
            </button>
            {activeSnapshot && (
              <button
                type="button"
                className="button secondary compact"
                disabled={Boolean(busyAction)}
                onClick={returnToLiveData}
              >
                <RotateCcw size={15} aria-hidden="true" /> Use live local data
              </button>
            )}
          </div>
        </div>
        {snapshotNotice && (
          <p className="snapshot-notice" role="status">
            {snapshotNotice}
          </p>
        )}
        {snapshotError && (
          <p className="notice" role="alert">
            {snapshotError}
          </p>
        )}
      </section>

      {activeTab === "tables" ? (
        <ReportTables
          active={active && activeTab === "tables"}
          revision={revision}
          snapshotRevision={snapshotRevision}
          snapshotHydrated={snapshotHydrated && !hydratingFromDrive}
        />
      ) : (
        <>
      <section className="panel import-panel report-filter" aria-labelledby="report-release-years">
        <p id="report-release-years">Release years</p>
        {active && (
          <details
            className="report-year-picker"
            ref={yearPicker}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !event.currentTarget.open) return;
              event.stopPropagation();
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }}
          >
            <summary
              className="button secondary report-year-trigger"
              aria-labelledby="report-release-years report-selected-years"
            >
              <span id="report-selected-years">{selectionLabel}</span>
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            <div className="report-years" role="group" aria-labelledby="report-release-years">
              {years.map((year) => (
                <label key={year}>
                  <input
                    type="checkbox"
                    checked={selectedYears.includes(year)}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setSelectedYears((current) =>
                        checked ? [...current, year] : current.filter((value) => value !== year),
                      );
                    }}
                  />
                  {year}
                </label>
              ))}
            </div>
          </details>
        )}
      </section>

      <section className="panel model-report" aria-labelledby="model-report-heading" aria-busy={loading}>
        <div className="model-report-heading">
          <h2 id="model-report-heading">Model Summary</h2>
          <p>Return rate = (repairs + replacements) ÷ activations.</p>
        </div>
        <div className="table-scroll model-report-scroll">
          <table aria-labelledby="model-report-heading">
            <thead>
              <tr>
                <th scope="col">Model Name</th>
                <th
                  scope="col"
                  className="report-quality-cell"
                  title="Green below the Yellow cutoff. Yellow from its cutoff up to Red. Red at or above the Red cutoff."
                >
                  Quality
                </th>
                <th scope="col">Details</th>
                <th scope="col">Activated</th>
                <th scope="col">Age</th>
                <th scope="col">Return Rate</th>
              </tr>
            </thead>
            <tbody>
              {loading || error || !report?.rows.length ? (
                <tr>
                  <td colSpan={6}>
                    <div className="report-empty">
                      {loading ? (
                        <p role="status">Loading model summary…</p>
                      ) : error ? (
                        <>
                          <p role="alert">{error}</p>
                          <button
                            type="button"
                            className="button secondary compact"
                            onClick={() => setAttempt((current) => current + 1)}
                          >
                            Try again
                          </button>
                        </>
                      ) : (
                        <p role="status">
                          {selectedYears.length
                            ? "No models have release dates in the selected years."
                            : "Select a release year to see models."}
                        </p>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                report.rows.map((row) => {
                  const expanded = expandedModel === row.model;
                  const toggleLabel = expanded ? "See Less" : "See More";
                  const rateTenths = row.activated
                    ? Math.round(((row.repairs + row.replacements) * 1000) / row.activated)
                    : null;
                  const quality = modelQuality(row.phoneType, row.ageMonths, rateTenths);
                  const qualityHint = quality
                    ? `${row.phoneType} · ${quality.month}m cutoffs · Yellow ${percent.format(quality.yellow / 1000)} · Red ${percent.format(quality.red / 1000)}`
                    : rateTenths === null
                      ? "No activations"
                      : row.ageMonths === null
                        ? "Upcoming model"
                        : "Phone type unavailable";
                  return (
                    <Fragment key={row.model}>
                      <tr>
                        <th scope="row">{row.model}</th>
                        <td className="report-quality-cell">
                          {quality ? (
                            <span
                              className={`report-quality-badge quality-${quality.color.toLowerCase()}`}
                              title={qualityHint}
                            >
                              {quality.color}
                            </span>
                          ) : (
                            <span title={qualityHint}>—</span>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            className="button secondary compact report-details-toggle"
                            aria-expanded={expanded}
                            aria-controls={expanded ? "report-handset-age" : undefined}
                            aria-label={`${toggleLabel} for ${row.model}`}
                            onClick={() => setExpandedModel(expanded ? null : row.model)}
                          >
                            {toggleLabel}
                          </button>
                        </td>
                        <td>{numbers.format(row.activated)}</td>
                        <td title={`Released ${row.releaseDate}`}>
                          {row.ageMonths === null ? "Upcoming" : `${row.ageMonths}m`}
                        </td>
                        <td
                          title={
                            row.activated
                              ? `(${numbers.format(row.repairs)} repairs + ${numbers.format(row.replacements)} replacements) ÷ ${numbers.format(row.activated)} activations`
                              : "No activations"
                          }
                        >
                          {rateTenths !== null ? percent.format(rateTenths / 1000) : "—"}
                        </td>
                      </tr>
                      {active && expanded && (
                        <tr className="report-detail-row" id="report-handset-age">
                          <td colSpan={6}>
                            <HandsetAgeDetails
                              key={`${row.model}:${snapshotRevision}`}
                              model={row.model}
                              phoneType={row.phoneType}
                              slotsUpdatedAt={effectiveSlotsUpdatedAt}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
        </>
      )}

      {/* Separate Google Drive Snapshot Folder Dialog */}
      <dialog
        ref={folderDialog}
        onClose={() => {
          setFolderDialogError("");
          setAfterFolderAction("");
        }}
        aria-labelledby="snapshot-folder-dialog-title"
      >
        <form onSubmit={handleSaveFolderUrl}>
          <header className="detail-header">
            <h2 id="snapshot-folder-dialog-title">Separate Google Drive Snapshot Folder</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close snapshot folder settings"
              onClick={() => folderDialog.current?.close()}
            >
              <X size={21} />
            </button>
          </header>
          <div className="folder-options">
            <p>
              Snapshots are always stored in their own dedicated Google Drive folder, separate from your
              Repair, Activation, and Replacement Excel folders.
            </p>
            <div className="snapshot-create-box">
              <div>
                <strong>Need a new dedicated folder?</strong>
                <p className="muted">
                  Create <code>{DEFAULT_SNAPSHOT_FOLDER_NAME}</code> directly in your Google Drive.
                </p>
              </div>
              <button
                type="button"
                className="button secondary compact"
                disabled={Boolean(busyAction)}
                onClick={() => void handleCreateSeparateFolder()}
              >
                <FolderPlus size={16} aria-hidden="true" />{" "}
                {busyAction === "folder" ? "Creating…" : "Create separate folder"}
              </button>
            </div>
            <label className="drive-link-field">
              <span>Or paste an existing separate Google Drive folder URL</span>
              <input
                type="url"
                required
                maxLength={2000}
                value={folderDraft}
                placeholder="https://drive.google.com/drive/folders/..."
                onChange={(event) => {
                  setFolderDraft(event.target.value);
                  if (folderDialogError) setFolderDialogError("");
                }}
              />
            </label>
            {folderDialogError && (
              <p className="notice" role="alert">
                {folderDialogError}
              </p>
            )}
          </div>
          <div className="drive-link-actions">
            <div className="drive-link-actions-end">
              <button
                type="button"
                className="button secondary"
                disabled={Boolean(busyAction)}
                onClick={() => folderDialog.current?.close()}
              >
                Cancel
              </button>
              <button className="button primary" type="submit" disabled={Boolean(busyAction)}>
                {busyAction === "folder" ? "Saving…" : "Save separate folder"}
              </button>
            </div>
          </div>
        </form>
      </dialog>

      {/* Mandatory Confirmation Dialog Before Writing Snapshot to Google Drive */}
      <dialog
        ref={saveConfirmDialog}
        onClose={() => setPendingSave(null)}
        aria-labelledby="save-snapshot-confirm-title"
      >
        <header className="detail-header">
          <h2 id="save-snapshot-confirm-title">
            {pendingSave?.existingFile
              ? "Overwrite Report Snapshot in Google Drive?"
              : "Save Report Snapshot to Google Drive?"}
          </h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close save confirmation"
            onClick={() => saveConfirmDialog.current?.close()}
          >
            <X size={21} />
          </button>
        </header>
        {pendingSave && (
          <>
            <div className="folder-options">
              <p>
                {pendingSave.existingFile
                  ? `This will overwrite "${pendingSave.fileName}" (last modified ${formatDateTime(pendingSave.existingFile.modifiedTime)}) inside your separate folder "${pendingSave.folderName}".`
                  : `This will create "${pendingSave.fileName}" inside your separate folder "${pendingSave.folderName}".`}
              </p>
              <div className="snapshot-summary-grid">
                <div>
                  <span className="muted">Models included</span>
                  <strong>{numbers.format(pendingSave.snapshot.sourceCounts.models)}</strong>
                </div>
                <div>
                  <span className="muted">Repairs</span>
                  <strong>{numbers.format(pendingSave.snapshot.sourceCounts.repairs)}</strong>
                </div>
                <div>
                  <span className="muted">Activations</span>
                  <strong>{numbers.format(pendingSave.snapshot.sourceCounts.activations)}</strong>
                </div>
                <div>
                  <span className="muted">Replacements</span>
                  <strong>{numbers.format(pendingSave.snapshot.sourceCounts.replacements)}</strong>
                </div>
              </div>
              {pendingSave.snapshot.sourceCounts.repairs === 0 &&
                pendingSave.snapshot.sourceCounts.activations === 0 &&
                pendingSave.snapshot.sourceCounts.replacements === 0 && (
                  <p className="notice" role="alert">
                    No live repair, activation, or replacement rows are loaded in this browser.
                    Full overwrite is blocked to protect your existing snapshot. You can still safely
                    click <strong>Update models only</strong> to update Model Release Dates and Phone
                    Types while keeping all existing records intact.
                  </p>
                )}
            </div>
            <div className="drive-link-actions">
              <div className="drive-link-actions-end">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busyAction === "save-upload"}
                  onClick={() => saveConfirmDialog.current?.close()}
                >
                  Cancel
                </button>
                {pendingSave.existingFile ? (
                  pendingSave.snapshot.sourceCounts.repairs === 0 &&
                  pendingSave.snapshot.sourceCounts.activations === 0 &&
                  pendingSave.snapshot.sourceCounts.replacements === 0 ? (
                    <>
                      <button
                        type="button"
                        className="button secondary"
                        disabled
                        title="Blocked because no repair/activation/replacement rows are loaded"
                      >
                        Overwrite completely
                      </button>
                      <button
                        type="button"
                        className="button primary"
                        disabled={
                          busyAction === "save-upload" ||
                          pendingSave.snapshot.sourceCounts.models === 0
                        }
                        onClick={() => void confirmUploadSnapshot("models-only")}
                      >
                        {busyAction === "save-upload"
                          ? "Updating models…"
                          : "Update models only (keep all data)"}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busyAction === "save-upload"}
                        onClick={() => void confirmUploadSnapshot("overwrite")}
                      >
                        Overwrite completely
                      </button>
                      <button
                        type="button"
                        className="button primary"
                        disabled={busyAction === "save-upload"}
                        onClick={() => void confirmUploadSnapshot("merge")}
                      >
                        {busyAction === "save-upload"
                          ? "Merging & saving…"
                          : "Merge & append (0 overlap)"}
                      </button>
                    </>
                  )
                ) : (
                  <button
                    type="button"
                    className="button primary"
                    disabled={busyAction === "save-upload"}
                    onClick={() => void confirmUploadSnapshot("overwrite")}
                  >
                    {busyAction === "save-upload" ? "Saving to Drive…" : "Save snapshot"}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </dialog>

      {/* Load Snapshot Picker Dialog */}
      <dialog ref={loadDialog} aria-labelledby="load-snapshot-dialog-title">
        <header className="detail-header">
          <h2 id="load-snapshot-dialog-title">Load Report Snapshot from Google Drive</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close snapshot picker"
            onClick={() => loadDialog.current?.close()}
          >
            <X size={21} />
          </button>
        </header>
        <div className="folder-options">
          <div className="folder-source-bar">
            <span>
              Separate folder: <strong>{loadFolderName || DEFAULT_SNAPSHOT_FOLDER_NAME}</strong>
            </span>
            <button
              type="button"
              className="button secondary compact"
              onClick={() => {
                loadDialog.current?.close();
                openFolderDialog("load");
              }}
            >
              Change folder
            </button>
          </div>
          {!availableSnapshots.length ? (
            <p>
              No <code>.json</code> snapshot files were found in this separate folder yet. Save a snapshot
              now or run your Nightly Apps Script first.
            </p>
          ) : (
            <ul className="folder-list snapshot-file-list">
              {availableSnapshots.map((file) => (
                <li key={file.id}>
                  <div className="snapshot-file-row">
                    <div>
                      <strong>{file.name}</strong>
                      <div className="muted">
                        Updated {formatDateTime(file.modifiedTime)} · {formatFileSize(file.size)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="button primary compact"
                      disabled={busyAction === "load-file"}
                      onClick={() => void loadSelectedSnapshot(file)}
                    >
                      {busyAction === "load-file" ? "Loading…" : "Open report"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="drive-link-actions">
          <div className="drive-link-actions-end">
            <button
              type="button"
              className="button secondary"
              disabled={busyAction === "load-file"}
              onClick={() => loadDialog.current?.close()}
            >
              Close
            </button>
          </div>
        </div>
      </dialog>

      {/* Nightly Auto-Update Google Apps Script Dialog */}
      <dialog
        ref={scriptDialog}
        className="script-dialog"
        aria-labelledby="apps-script-dialog-title"
      >
        <header className="detail-header">
          <h2 id="apps-script-dialog-title">Nightly Auto-Update via Google Apps Script</h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close Apps Script setup"
            onClick={() => scriptDialog.current?.close()}
          >
            <X size={21} />
          </button>
        </header>
        <div className="folder-options script-dialog-body">
          <p>
            Run this free script on Google&apos;s servers so your report snapshot updates automatically every
            night—even while your computer is turned off—and saves into your separate Snapshot folder.
          </p>
          {missingScriptItems.length > 0 && (
            <p className="notice" role="status">
              Not configured yet: {missingScriptItems.join(", ")}. You can set them in the app first (or
              fill their IDs inside <code>CONFIG</code> below).
            </p>
          )}
          <div className="script-controls-row">
            <label className="script-hour-field">
              <span>Nightly run hour</span>
              <select
                value={scriptRunHour}
                onChange={(event) => setScriptRunHour(Number(event.target.value))}
              >
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {String(h).padStart(2, "0")}:00
                  </option>
                ))}
              </select>
            </label>
            <div className="script-buttons">
              <button type="button" className="button secondary compact" onClick={() => void copyAppsScript()}>
                {copiedScript ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}{" "}
                {copiedScript ? "Copied!" : "Copy script"}
              </button>
              <button type="button" className="button primary compact" onClick={downloadAppsScriptFile}>
                <Download size={15} aria-hidden="true" /> Download Code.gs
              </button>
            </div>
          </div>
          <ol className="script-steps">
            <li>
              Open <strong>script.google.com</strong> and create a <strong>New project</strong>.
            </li>
            <li>
              Replace the default code with this script and save (Ctrl+S / Cmd+S).
            </li>
            <li>
              In the left sidebar, click <strong>+</strong> next to <strong>Services</strong>, select{" "}
              <strong>Drive API</strong>, and click <strong>Add</strong>.
            </li>
            <li>
              Run <code>buildAndSaveReportSnapshot</code> once to test, then run{" "}
              <code>setupNightlyTrigger</code> once to enable automatic nightly runs.
            </li>
          </ol>
          <textarea
            className="script-code-preview"
            readOnly
            aria-label="Generated Google Apps Script code"
            value={generatedAppsScript}
            rows={12}
          />
        </div>
        <div className="drive-link-actions">
          <span className="muted">
            Includes {numbers.format(scriptReleaseDates.filter((r) => r.releaseDate !== null).length)} released
            models.
          </span>
          <div className="drive-link-actions-end">
            <button
              type="button"
              className="button secondary"
              onClick={() => scriptDialog.current?.close()}
            >
              Done
            </button>
          </div>
        </div>
      </dialog>
    </main>
  );
}
