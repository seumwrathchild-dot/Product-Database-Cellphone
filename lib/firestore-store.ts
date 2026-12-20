import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from "firebase/firestore";
import { db } from "./firebase";
import { handleFirestoreError, OperationType } from "./firestore-errors";
import {
  activationFields,
  fields,
  replacementFields,
  type ActivationField,
  type Field,
  type ImportKind,
  type MatchedRepair,
  type ReplacementField,
  type WorkbookRow,
} from "./fields";
import {
  emptyFilters,
  normalizeFilter,
  type MergeProgress,
  type RecordFilters,
  type SavedWorkflow,
  type WorkflowSettings,
} from "./record-filters";
import { resolveRepairCreatedDate } from "./repair-created-date";
import { calculateSlots } from "./slot-calculation";
import {
  getSeriesMapCacheKey,
  isIsoCalendarDate,
  loadSavedSeriesMap,
  normalizePhoneType,
  releaseDateImportLimit,
  releaseDateModelKey,
  releaseDateModelLimit,
  type PhoneType,
  type ReleaseDateImportRow,
  type ReleaseDateRow,
} from "./release-dates";
import { modelPhoneType } from "./released-model-phone-types";
import { completedMonths, reportDate, type ModelReport, type ModelReportRow } from "./model-report";
import {
  buildHandsetAgeReport,
  type HandsetAgeBucket,
  type HandsetAgeGrouping,
  type HandsetAgeReport,
} from "./handset-age-report";
import {
  rankingFilter,
  type RankingKind,
  type ReturnFilters,
} from "./report-return-filters";
import type { ReturnRanking, ReturnRankingsReport } from "./return-rankings";
import { returnDetailPageSize, type ReturnDetailRow, type ReturnDetailsPage } from "./return-details";
import type { DataStepUpdates } from "./data-step-updates";
import { buildMonthlyReportTables, type MonthlyReportTables } from "./monthly-report-tables";
import {
  asciiLowerTrimLocal,
  buildRowDedupSignature,
  buildSourceRowKey,
  clearLocalDataset,
  computeLocalDatasetRevisionKey,
  ensureLocalDedupIndexes,
  estimateLocalRecordBytes,
  getLocalDataset,
  getLocalDatasetMetaFast,
  loadCachedMonthlyTables,
  markTableDirty,
  mergeLocalDistinctStrings,
  persistLocalDataset,
  releaseLocalDedupIndexes,
  saveCachedMonthlyTables,
  trimBoundedLocal,
  type LocalActivationRecord,
  type LocalMatchedRepair,
  type LocalRepairRecord,
  type LocalReplacementRecord,
} from "./local-workbook-store";

import {
  getActiveReportSnapshot,
  queryHandsetAgeFromSnapshot,
  queryModelSummaryFromSnapshot,
  queryRankingChoicesFromSnapshot,
  queryReturnDetailsFromSnapshot,
  queryReturnRankingsFromSnapshot,
  type ReportSnapshotV1,
  type SnapshotMatchedActivationTuple,
  type SnapshotModelEntry,
} from "./report-snapshot";

export type StorageSummary = {
  usedBytes: number;
  repairCount: number;
  activationCount: number;
  replacementCount: number;
  totalRows: number;
};

export type DriveLinksMap = {
  repair: string;
  activation: string | null;
  replacement: string | null;
  snapshot: string | null;
  releaseDates: string | null;
};

type MergeJob = {
  after: number;
  through: number;
  repairThrough: number;
  filters: RecordFilters;
  progress: MergeProgress;
};

type SlotsJob = {
  after: number;
  through: number;
  model: string;
  order: string;
  progress: MergeProgress;
};

type WorkspaceMetaDoc = {
  ownerId: string;
  nextRepairSeqId: number;
  nextActivationSeqId: number;
  nextReplacementSeqId: number;
  estimatedBytes: number;
  repairCount: number;
  activationCount: number;
  replacementCount: number;
  releaseDateCount: number;
  repairUpdatedAt: string | null;
  activationUpdatedAt: string | null;
  replacementUpdatedAt: string | null;
  appendUpdatedAt: string | null;
  releaseDatesUpdatedAt: string | null;
  hasReleaseDates: boolean;
  models: string[];
  orders: string[];
};

type WorkflowDoc = {
  ownerId: string;
  filters: RecordFilters;
  createdDatesEnabled: boolean;
  mergeEnabled: boolean;
  filtersUpdatedAt: string | null;
  createdDatesUpdatedAt: string | null;
  mergeSavedAt: string | null;
  mergeJob: MergeJob | null;
  slotsSavedAt: string | null;
  slotsJob: SlotsJob | null;
};

type StoredReleaseDateDoc = {
  ownerId: string;
  model_key: string;
  model: string;
  releaseDate: string | null;
  phoneType: PhoneType | null;
  updated_at: string;
};

const repairKeys: readonly Field[] = fields.map(([key]) => key);
const activationKeys: readonly ActivationField[] = activationFields.map(([key]) => key);
const replacementKeys: readonly ReplacementField[] = replacementFields.map(([key]) => key);

const searchKeysByKind = {
  repair: ["sr_no", "barcode", "model"] as const,
  activation: ["barcode_1", "barcode_2", "model", "orders"] as const,
  replacement: ["sr_no", "barcode", "new_imei", "model"] as const,
};

const encoder = new TextEncoder();

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function clampNullableString(value: string | null | undefined, maxLen: number): string | null {
  if (value === null || value === undefined) return null;
  return value.length <= maxLen ? value : value.slice(0, maxLen);
}

function pickRepairFields(
  source: Record<Field, string | null>,
  maxLen = 32767,
): Record<Field, string | null> {
  const out = {} as Record<Field, string | null>;
  for (const key of repairKeys) {
    out[key] = clampNullableString(source[key], maxLen);
  }
  return out;
}

function pickReplacementFields(
  source: Partial<Record<ReplacementField, string | null>>,
): Record<ReplacementField, string | null> {
  const out = {} as Record<ReplacementField, string | null>;
  for (const key of replacementKeys) {
    out[key] = source[key] ?? null;
  }
  return out;
}

// ============================================================================
// EXACT REPAIR TOKEN PARSING (matches lib/repair-filters.ts SQLite rules)
// ============================================================================
export function extractProblemLabels(problems: string | null | undefined): string[] {
  if (!problems || !problems.trim()) return [];
  const out: string[] = [];
  for (const part of problems.split(",")) {
    const token = part.trim();
    if (!token) continue;
    const underscore = token.indexOf("_");
    const label = underscore > 0 ? token.slice(0, underscore) : token;
    if (label) out.push(label);
  }
  return out;
}

export function extractSparePartLabels(usedSpareParts: string | null | undefined): string[] {
  if (!usedSpareParts || !usedSpareParts.trim()) return [];
  const out: string[] = [];
  for (const part of usedSpareParts.split("),")) {
    const token = part.trim();
    if (!token) continue;
    const label = token.endsWith(")") ? token : `${token})`;
    if (label) out.push(label);
  }
  return out;
}

export function matchesRepairReturnFilters(
  row: { problems?: string | null; used_spare_parts?: string | null },
  filters: { problem?: string; part?: string },
): boolean {
  if (filters.problem) {
    const target = filters.problem.toLowerCase();
    const labels = extractProblemLabels(row.problems);
    if (!labels.some((label) => label.toLowerCase() === target)) return false;
  }
  if (filters.part) {
    const normalized = (filters.part.endsWith(")") ? filters.part : `${filters.part})`).toLowerCase();
    const labels = extractSparePartLabels(row.used_spare_parts);
    if (!labels.some((label) => label.toLowerCase() === normalized)) return false;
  }
  return true;
}

function compareCodePointDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function compareNoCaseAsc(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// ============================================================================
// USER PROFILE & LIGHTWEIGHT FIRESTORE SETTINGS (NO ROW DATA IN FIRESTORE)
// ============================================================================
const ensuredProfileKeys = new Set<string>();

export async function ensureUserProfile(
  uid: string,
  email: string | null,
  displayName: string | null,
): Promise<void> {
  const safeEmail = (email ?? "").slice(0, 320);
  const safeName = (displayName ?? "").slice(0, 200);
  const sessionKey = `${uid}|${safeEmail}|${safeName}`;
  if (ensuredProfileKeys.has(sessionKey)) return;

  const path = `users/${uid}`;
  const ref = doc(db, "users", uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        email: safeEmail,
        displayName: safeName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const data = snap.data();
      if (data.email !== safeEmail || data.displayName !== safeName) {
        await updateDoc(ref, {
          email: safeEmail,
          displayName: safeName,
          updatedAt: serverTimestamp(),
        });
      }
    }
    ensuredProfileKeys.add(sessionKey);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

function defaultWorkspaceMeta(uid: string): WorkspaceMetaDoc {
  return {
    ownerId: uid,
    nextRepairSeqId: 1,
    nextActivationSeqId: 1,
    nextReplacementSeqId: 1,
    estimatedBytes: 0,
    repairCount: 0,
    activationCount: 0,
    replacementCount: 0,
    releaseDateCount: 0,
    repairUpdatedAt: null,
    activationUpdatedAt: null,
    replacementUpdatedAt: null,
    appendUpdatedAt: null,
    releaseDatesUpdatedAt: null,
    hasReleaseDates: false,
    models: [],
    orders: [],
  };
}

async function readWorkspaceMeta(uid: string): Promise<{ exists: boolean; meta: WorkspaceMetaDoc }> {
  const path = `users/${uid}/meta/workspace`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "meta", "workspace"));
    if (!snap.exists()) return { exists: false, meta: defaultWorkspaceMeta(uid) };
    return { exists: true, meta: snap.data() as WorkspaceMetaDoc };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

async function writeWorkspaceMeta(
  uid: string,
  exists: boolean,
  nextMeta: WorkspaceMetaDoc,
): Promise<void> {
  const path = `users/${uid}/meta/workspace`;
  const ref = doc(db, "users", uid, "meta", "workspace");
  try {
    if (!exists) {
      await setDoc(ref, {
        ...nextMeta,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const { ownerId: _ownerId, ...mutableFields } = nextMeta;
      void _ownerId;
      await updateDoc(ref, {
        ...mutableFields,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, exists ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

// ============================================================================
// WORKSPACE EXTERNAL LINKS (GOOGLE DRIVE — REPAIR, ACTIVATION, REPLACEMENT)
// ============================================================================
export const DEFAULT_REPAIR_DRIVE_URL =
  "https://drive.google.com/drive/folders/1aYm2dnZdBLJ5P56uTXZIPx8ZTyPmvMgF?usp=drive_link";

export function normalizeDriveUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2000) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function loadDriveLinksFromFirestore(uid: string): Promise<DriveLinksMap> {
  const path = `users/${uid}/meta/links`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "meta", "links"));
    if (!snap.exists()) {
      return {
        repair: DEFAULT_REPAIR_DRIVE_URL,
        activation: null,
        replacement: null,
        snapshot: null,
        releaseDates: null,
      };
    }
    const data = snap.data();
    const repair =
      typeof data?.repairDriveUrl === "string"
        ? normalizeDriveUrl(data.repairDriveUrl) ?? DEFAULT_REPAIR_DRIVE_URL
        : DEFAULT_REPAIR_DRIVE_URL;
    const activation =
      typeof data?.activationDriveUrl === "string"
        ? normalizeDriveUrl(data.activationDriveUrl)
        : null;
    const replacement =
      typeof data?.replacementDriveUrl === "string"
        ? normalizeDriveUrl(data.replacementDriveUrl)
        : null;
    const snapshot =
      typeof data?.snapshotDriveUrl === "string"
        ? normalizeDriveUrl(data.snapshotDriveUrl)
        : null;
    const releaseDates =
      typeof data?.releaseDatesDriveUrl === "string"
        ? normalizeDriveUrl(data.releaseDatesDriveUrl)
        : null;
    return { repair, activation, replacement, snapshot, releaseDates };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveDriveLinkToFirestore(
  uid: string,
  kind: ImportKind | "snapshot" | "releaseDates",
  url: string | null,
): Promise<string | null> {
  const normalized = url === null ? null : normalizeDriveUrl(url);
  if (url !== null && !normalized) {
    throw new Error("Enter a valid http:// or https:// Google Drive link.");
  }
  const path = `users/${uid}/meta/links`;
  const ref = doc(db, "users", uid, "meta", "links");
  try {
    const snap = await getDoc(ref);
    const existing = snap.exists() ? snap.data() : null;
    const currentRepair =
      typeof existing?.repairDriveUrl === "string"
        ? normalizeDriveUrl(existing.repairDriveUrl) ?? DEFAULT_REPAIR_DRIVE_URL
        : DEFAULT_REPAIR_DRIVE_URL;
    const currentActivation =
      typeof existing?.activationDriveUrl === "string"
        ? normalizeDriveUrl(existing.activationDriveUrl)
        : null;
    const currentReplacement =
      typeof existing?.replacementDriveUrl === "string"
        ? normalizeDriveUrl(existing.replacementDriveUrl)
        : null;
    const currentSnapshot =
      typeof existing?.snapshotDriveUrl === "string"
        ? normalizeDriveUrl(existing.snapshotDriveUrl)
        : null;
    const currentReleaseDates =
      typeof existing?.releaseDatesDriveUrl === "string"
        ? normalizeDriveUrl(existing.releaseDatesDriveUrl)
        : null;

    const payload = {
      repairDriveUrl: kind === "repair" ? (normalized ?? DEFAULT_REPAIR_DRIVE_URL) : currentRepair,
      activationDriveUrl: kind === "activation" ? normalized : currentActivation,
      replacementDriveUrl: kind === "replacement" ? normalized : currentReplacement,
      snapshotDriveUrl: kind === "snapshot" ? normalized : currentSnapshot,
      releaseDatesDriveUrl: kind === "releaseDates" ? normalized : currentReleaseDates,
    };

    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        ...payload,
        updatedAt: serverTimestamp(),
      });
    }
    return kind === "repair" ? payload.repairDriveUrl : normalized;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export type SavedSnapshotState = {
  reportMode: "snapshot" | "local";
  fileId: string | null;
  fileName: string | null;
  folderName: string | null;
  modifiedTime: string | null;
};

const DEFAULT_SNAPSHOT_STATE: SavedSnapshotState = {
  reportMode: "local",
  fileId: null,
  fileName: null,
  folderName: null,
  modifiedTime: null,
};

export async function loadSnapshotStateFromFirestore(uid: string): Promise<SavedSnapshotState> {
  const path = `users/${uid}/meta/snapshotState`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "meta", "snapshotState"));
    if (!snap.exists()) return { ...DEFAULT_SNAPSHOT_STATE };
    const data = snap.data();
    return {
      reportMode: data?.reportMode === "snapshot" ? "snapshot" : "local",
      fileId: typeof data?.fileId === "string" && data.fileId.length <= 256 ? data.fileId : null,
      fileName: typeof data?.fileName === "string" && data.fileName.length <= 512 ? data.fileName : null,
      folderName: typeof data?.folderName === "string" && data.folderName.length <= 512 ? data.folderName : null,
      modifiedTime: typeof data?.modifiedTime === "string" && data.modifiedTime.length <= 40 ? data.modifiedTime : null,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveSnapshotStateToFirestore(
  uid: string,
  state: SavedSnapshotState,
): Promise<SavedSnapshotState> {
  const path = `users/${uid}/meta/snapshotState`;
  const ref = doc(db, "users", uid, "meta", "snapshotState");
  const normalized: SavedSnapshotState = {
    reportMode: state.reportMode === "snapshot" ? "snapshot" : "local",
    fileId: clampNullableString(state.fileId, 256),
    fileName: clampNullableString(state.fileName, 512),
    folderName: clampNullableString(state.folderName, 512),
    modifiedTime: clampNullableString(state.modifiedTime, 40),
  };
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...normalized,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        ...normalized,
        updatedAt: serverTimestamp(),
      });
    }
    return normalized;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

// ============================================================================
// STEP UPDATES, LOCAL DRIVE DATASET STATUS & FILTER OPTIONS
// ============================================================================
export async function loadDataStepUpdatesFromFirestore(uid: string): Promise<DataStepUpdates> {
  const [{ meta: localMeta }, { meta }] = await Promise.all([
    getLocalDatasetMetaFast(uid),
    readWorkspaceMeta(uid),
  ]);
  return {
    repair: localMeta.repairUpdatedAt,
    activation: localMeta.activationUpdatedAt,
    replacement: localMeta.replacementUpdatedAt,
    append: localMeta.appendUpdatedAt,
    releaseDates: meta.releaseDatesUpdatedAt,
    hasReleaseDates: meta.hasReleaseDates ? 1 : 0,
  };
}

export async function loadDatabaseSpaceFromFirestore(uid: string): Promise<StorageSummary> {
  const { meta, hasExactCounts } = await getLocalDatasetMetaFast(uid);
  if (hasExactCounts) {
    const repairCount = meta.repairCount ?? 0;
    const activationCount = meta.activationCount ?? 0;
    const replacementCount = meta.replacementCount ?? 0;
    return {
      usedBytes: Math.max(0, meta.estimatedBytes),
      repairCount,
      activationCount,
      replacementCount,
      totalRows: repairCount + activationCount + replacementCount,
    };
  }
  // One-time fallback for older IndexedDB caches that predate stored row counts.
  const dataset = await getLocalDataset(uid);
  const repairCount = dataset.repairs.length;
  const activationCount = dataset.activations.length;
  const replacementCount = dataset.replacements.length;
  return {
    usedBytes: Math.max(0, dataset.meta.estimatedBytes),
    repairCount,
    activationCount,
    replacementCount,
    totalRows: repairCount + activationCount + replacementCount,
  };
}

export async function loadFilterOptionsFromFirestore(
  uid: string,
): Promise<{ models: string[]; orders: string[] }> {
  const { meta } = await getLocalDatasetMetaFast(uid);
  return {
    models: meta.models ?? [],
    orders: meta.orders ?? [],
  };
}

export async function clearLoadedDriveData(uid: string, kind?: ImportKind): Promise<void> {
  await clearLocalDataset(uid, kind);
}

// ============================================================================
// WORKFLOW SETTINGS (TINY DOC IN FIRESTORE)
// ============================================================================
function decodeWorkflowDoc(data: WorkflowDoc): SavedWorkflow {
  return {
    filters: data.filters,
    createdDatesEnabled: data.createdDatesEnabled,
    mergeEnabled: data.mergeEnabled,
    mergeInProgress: data.mergeJob !== null,
    mergeProgress: data.mergeJob?.progress ?? null,
    slotsInProgress: data.slotsJob !== null,
    slotsProgress: data.slotsJob && data.slotsJob.progress.total >= 0 ? data.slotsJob.progress : null,
    updates: {
      filters: data.filtersUpdatedAt,
      createdDates: data.createdDatesUpdatedAt,
      merge: data.mergeSavedAt,
      slots: data.slotsSavedAt,
    },
  };
}

async function readWorkflowDoc(uid: string): Promise<{ exists: boolean; doc: WorkflowDoc | null }> {
  const path = `users/${uid}/meta/workflow`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "meta", "workflow"));
    if (!snap.exists()) return { exists: false, doc: null };
    return { exists: true, doc: snap.data() as WorkflowDoc };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

async function writeWorkflowDoc(
  uid: string,
  exists: boolean,
  next: WorkflowDoc,
): Promise<SavedWorkflow> {
  const path = `users/${uid}/meta/workflow`;
  const ref = doc(db, "users", uid, "meta", "workflow");
  try {
    if (!exists) {
      await setDoc(ref, {
        ...next,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const { ownerId: _ownerId, ...mutableFields } = next;
      void _ownerId;
      await updateDoc(ref, {
        ...mutableFields,
        updatedAt: serverTimestamp(),
      });
    }
    return decodeWorkflowDoc(next);
  } catch (error) {
    handleFirestoreError(error, exists ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function loadWorkflowFromFirestore(uid: string): Promise<SavedWorkflow | null> {
  const { doc: existing } = await readWorkflowDoc(uid);
  return existing ? decodeWorkflowDoc(existing) : null;
}

export async function saveWorkflowToFirestore(
  uid: string,
  workflow: WorkflowSettings,
  applyFilters: boolean,
): Promise<SavedWorkflow> {
  const normalizedFilters: RecordFilters = {
    model: normalizeFilter(workflow.filters.model),
    order: normalizeFilter(workflow.filters.order),
    problem: normalizeFilter(workflow.filters.problem),
    part: normalizeFilter(workflow.filters.part),
  };
  const now = new Date().toISOString();
  const { exists, doc: existing } = await readWorkflowDoc(uid);

  const filtersChanged =
    !existing ||
    existing.filters.model !== normalizedFilters.model ||
    existing.filters.order !== normalizedFilters.order ||
    existing.filters.problem !== normalizedFilters.problem ||
    existing.filters.part !== normalizedFilters.part;

  const nextCreatedDatesEnabled =
    (existing?.createdDatesEnabled ?? false) || workflow.createdDatesEnabled || workflow.mergeEnabled;
  const nextMergeEnabled = (existing?.mergeEnabled ?? false) || workflow.mergeEnabled;

  const next: WorkflowDoc = {
    ownerId: uid,
    filters: normalizedFilters,
    createdDatesEnabled: nextCreatedDatesEnabled,
    mergeEnabled: nextMergeEnabled,
    filtersUpdatedAt: applyFilters || filtersChanged ? now : existing?.filtersUpdatedAt ?? now,
    createdDatesUpdatedAt:
      existing && existing.createdDatesEnabled
        ? existing.createdDatesUpdatedAt
        : nextCreatedDatesEnabled
          ? now
          : null,
    mergeSavedAt: existing?.mergeSavedAt ?? null,
    mergeJob: null,
    slotsSavedAt: existing?.slotsSavedAt ?? null,
    slotsJob: null,
  };

  return writeWorkflowDoc(uid, exists, next);
}

// ============================================================================
// MODEL RELEASE DATES (TINY CATALOG IN FIRESTORE + IN-MEMORY CACHE)
// ============================================================================
const releaseDateCache = new Map<string, Map<string, StoredReleaseDateDoc>>();

async function loadReleaseDateMap(
  uid: string,
  forceRefresh = false,
): Promise<Map<string, StoredReleaseDateDoc>> {
  if (!forceRefresh) {
    const cached = releaseDateCache.get(uid);
    if (cached) return cached;
  }
  const path = `users/${uid}/releaseDates`;
  try {
    const snap = await getDocs(query(collection(db, "users", uid, "releaseDates"), limit(2500)));
    const map = new Map<string, StoredReleaseDateDoc>();
    for (const item of snap.docs) {
      const data = item.data() as StoredReleaseDateDoc;
      map.set(data.model_key, data);
    }
    releaseDateCache.set(uid, map);
    return map;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function loadReleaseDatesFromFirestore(uid: string): Promise<ReleaseDateRow[]> {
  const map = await loadReleaseDateMap(uid, true);
  return [...map.values()]
    .sort((a, b) => (a.model_key < b.model_key ? -1 : a.model_key > b.model_key ? 1 : 0))
    .map((row) => ({
      model: row.model,
      releaseDate: row.releaseDate,
      phoneType: modelPhoneType(row.model, row.phoneType),
    }));
}

export async function saveReleaseDatesToFirestore(
  uid: string,
  rows: ReleaseDateImportRow[],
  signal?: AbortSignal,
): Promise<{ models: number; changed: number }> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > releaseDateImportLimit) {
    throw new Error(`Provide between 1 and ${releaseDateImportLimit} model rows per import.`);
  }

  const models = new Map<
    string,
    { model_key: string; model: string; releaseDate: string | null; phoneType: PhoneType | null }
  >();
  for (const row of rows) {
    const model = typeof row?.model === "string" ? row.model.trim() : "";
    const date = row?.releaseDate;
    if (
      !model ||
      model.length > releaseDateModelLimit ||
      model.includes("\0") ||
      !(date === null || (typeof date === "string" && isIsoCalendarDate(date)))
    ) {
      throw new Error("Each row needs a model and a valid release date or a blank date.");
    }
    const key = releaseDateModelKey(model);
    const phoneType = normalizePhoneType(row.phoneType) ?? models.get(key)?.phoneType ?? null;
    models.set(key, { model_key: key, model, releaseDate: date, phoneType });
  }

  const existingMap = await loadReleaseDateMap(uid, true);
  const now = new Date().toISOString();
  const entries = [...models.values()];
  let changed = 0;
  let addedCount = 0;
  let addedBytes = 0;

  const colPath = `users/${uid}/releaseDates`;
  const chunkSize = 250;
  for (let i = 0; i < entries.length; i += chunkSize) {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const slice = entries.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    let opsInBatch = 0;

    for (const entry of slice) {
      const existing = existingMap.get(entry.model_key);
      const docId = `rel_${await sha256Hex(entry.model_key)}`;
      const ref = doc(db, "users", uid, "releaseDates", docId);

      if (!existing) {
        const record: StoredReleaseDateDoc = {
          ownerId: uid,
          model_key: entry.model_key,
          model: entry.model,
          releaseDate: entry.releaseDate,
          phoneType: entry.phoneType,
          updated_at: now,
        };
        batch.set(ref, {
          ...record,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        changed++;
        addedCount++;
        addedBytes += estimateLocalRecordBytes(record);
        opsInBatch++;
      } else {
        const mergedPhoneType = entry.phoneType ?? existing.phoneType;
        const didChange =
          existing.model !== entry.model ||
          existing.releaseDate !== entry.releaseDate ||
          (entry.phoneType !== null && existing.phoneType !== entry.phoneType);
        if (didChange) {
          batch.update(ref, {
            model: entry.model,
            releaseDate: entry.releaseDate,
            phoneType: mergedPhoneType,
            updated_at: now,
            updatedAt: serverTimestamp(),
          });
          changed++;
          opsInBatch++;
        }
      }
    }

    if (opsInBatch > 0) {
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, colPath);
      }
    }
  }

  releaseDateCache.delete(uid);
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const { exists, meta } = await readWorkspaceMeta(uid);
  await writeWorkspaceMeta(uid, exists, {
    ...meta,
    releaseDateCount: meta.releaseDateCount + addedCount,
    estimatedBytes: meta.estimatedBytes + addedBytes,
    releaseDatesUpdatedAt: changed > 0 ? now : meta.releaseDatesUpdatedAt,
    hasReleaseDates: true,
  });

  return { models: models.size, changed };
}

// ============================================================================
// DIRECT GOOGLE DRIVE / LOCAL WORKBOOK IMPORT (0 FIRESTORE ROW WRITES!)
// ============================================================================
export type SourceRowTuple = [number, ...(string | null)[]];

export async function saveWorkbookBatchToFirestore(
  uid: string,
  kind: ImportKind,
  payload: { hash: string; path: string; sheet?: string; rows: SourceRowTuple[] },
): Promise<{ inserted: number; skipped: number }> {
  const keys: readonly string[] =
    kind === "repair" ? repairKeys : kind === "activation" ? activationKeys : replacementKeys;
  const keepSheet = kind === "replacement";
  const { hash, path, rows, sheet } = payload;

  if (
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    typeof path !== "string" ||
    !path ||
    path.endsWith("/") ||
    path.length > 1500 ||
    !Array.isArray(rows) ||
    !rows.length ||
    (keepSheet && (typeof sheet !== "string" || !sheet || sheet.length > 128))
  ) {
    throw new Error("Invalid source file or batch size.");
  }

  for (const row of rows) {
    if (
      !Array.isArray(row) ||
      row.length !== keys.length + 1 ||
      !Number.isSafeInteger(row[0]) ||
      row[0] < 2 ||
      row[0] > 1_048_576 ||
      row.slice(1).some((v) => v !== null && (typeof v !== "string" || v.length > 32767)) ||
      !row.slice(1).some((v) => v !== null && v !== "")
    ) {
      throw new Error("Invalid import row.");
    }
  }

  const dataset = await getLocalDataset(uid);

  // Deduplicate identical cell arrays within incoming batch keeping min source_row (exact SQLite rule).
  const filenameLower = path.slice(path.lastIndexOf("/") + 1).toLowerCase().slice(0, 512);
  const uniqueByDedup = new Map<string, { sourceRow: number; cells: (string | null)[]; signature: string }>();

  for (const tuple of rows) {
    const sourceRow = tuple[0];
    const cells = tuple.slice(1) as (string | null)[];
    const signature = buildRowDedupSignature(filenameLower, cells);
    const prev = uniqueByDedup.get(signature);
    if (!prev || sourceRow < prev.sourceRow) {
      uniqueByDedup.set(signature, { sourceRow, cells, signature });
    }
  }

  const candidates = [...uniqueByDedup.values()].sort((a, b) => a.sourceRow - b.sourceRow);
  const { dedupSet, sourceRowSet } = ensureLocalDedupIndexes(dataset, kind);

  const toInsert = candidates.filter(
    (c) => !dedupSet.has(c.signature) && !sourceRowSet.has(buildSourceRowKey(hash, c.sourceRow)),
  );
  if (!toInsert.length) {
    return { inserted: 0, skipped: rows.length };
  }

  const now = new Date().toISOString();
  const newModels = new Set<string>();
  const newOrders = new Set<string>();
  let totalAddedBytes = 0;

  if (kind === "repair") {
    const startIdx = dataset.repairs.length;
    for (const item of toInsert) {
      const seqId = dataset.meta.nextRepairSeqId++;
      const cellMap = {} as Record<Field, string | null>;
      repairKeys.forEach((key, idx) => {
        cellMap[key] = item.cells[idx] ?? null;
      });
      if (cellMap.model) newModels.add(cellMap.model);
      const record: LocalRepairRecord = {
        seqId,
        source_hash: hash,
        source_path: path,
        source_row: item.sourceRow,
        filenameLower,
        imported_at: now,
        replacement_id: null,
        modelKey: asciiLowerTrimLocal(cellMap.model, 300),
        barcodeKey: asciiLowerTrimLocal(cellMap.barcode, 256),
        srNoTrimmed: trimBoundedLocal(cellMap.sr_no, 256),
        ...cellMap,
      };
      dataset.repairs.push(record);
      dedupSet.add(item.signature);
      sourceRowSet.add(buildSourceRowKey(hash, item.sourceRow));
      totalAddedBytes += estimateLocalRecordBytes(record);
    }
    dataset.meta.repairUpdatedAt = now;
    markTableDirty(dataset, "repairs", startIdx);
  } else if (kind === "activation") {
    const startIdx = dataset.activations.length;
    for (const item of toInsert) {
      const seqId = dataset.meta.nextActivationSeqId++;
      const cellMap = {} as Record<ActivationField, string | null>;
      activationKeys.forEach((key, idx) => {
        cellMap[key] = item.cells[idx] ?? null;
      });
      if (cellMap.model) newModels.add(cellMap.model);
      if (cellMap.orders) newOrders.add(cellMap.orders);
      const record: LocalActivationRecord = {
        seqId,
        source_hash: hash,
        source_path: path,
        source_row: item.sourceRow,
        filenameLower,
        imported_at: now,
        modelKey: asciiLowerTrimLocal(cellMap.model, 300),
        orderKey: asciiLowerTrimLocal(cellMap.orders, 300),
        barcodeKey: asciiLowerTrimLocal(cellMap.barcode_1, 256),
        matched_repair_id: null,
        matched_repair: null,
        activation_slot: null,
        repair_slot: null,
        age_slot: null,
        ...cellMap,
      };
      dataset.activations.push(record);
      dedupSet.add(item.signature);
      sourceRowSet.add(buildSourceRowKey(hash, item.sourceRow));
      totalAddedBytes += estimateLocalRecordBytes(record);
    }
    dataset.meta.activationUpdatedAt = now;
    markTableDirty(dataset, "activations", startIdx);
  } else {
    const startIdx = dataset.replacements.length;
    for (const item of toInsert) {
      const seqId = dataset.meta.nextReplacementSeqId++;
      const cellMap = {} as Record<ReplacementField, string | null>;
      replacementKeys.forEach((key, idx) => {
        cellMap[key] = item.cells[idx] ?? null;
      });
      const record: LocalReplacementRecord = {
        seqId,
        source_hash: hash,
        source_path: path,
        source_sheet: sheet!,
        source_row: item.sourceRow,
        filenameLower,
        imported_at: now,
        modelKey: asciiLowerTrimLocal(cellMap.model, 300),
        ...cellMap,
      };
      dataset.replacements.push(record);
      dedupSet.add(item.signature);
      sourceRowSet.add(buildSourceRowKey(hash, item.sourceRow));
      totalAddedBytes += estimateLocalRecordBytes(record);
    }
    dataset.meta.replacementUpdatedAt = now;
    markTableDirty(dataset, "replacements", startIdx);
  }

  dataset.meta.estimatedBytes += totalAddedBytes;
  if (newModels.size) {
    dataset.meta.models = mergeLocalDistinctStrings(dataset.meta.models, newModels);
  }
  if (newOrders.size) {
    dataset.meta.orders = mergeLocalDistinctStrings(dataset.meta.orders, newOrders);
  }
  dataset.dirtyParts.add("meta");

  return { inserted: toInsert.length, skipped: rows.length - toInsert.length };
}

export async function flushWorkbookImportCache(uid: string): Promise<void> {
  await persistLocalDataset(uid);
}

export function releaseWorkbookImportIndexes(uid: string, kind?: ImportKind): void {
  releaseLocalDedupIndexes(uid, kind);
}

function toWorkbookRow(
  kind: ImportKind,
  data: LocalRepairRecord | LocalActivationRecord | LocalReplacementRecord,
  releaseMap: Map<string, StoredReleaseDateDoc> | null,
  fillCreatedDate: boolean,
): WorkbookRow {
  if (kind === "activation") {
    const act = data as LocalActivationRecord;
    const base = {
      id: act.seqId,
      source_path: act.source_path,
      source_row: act.source_row,
      imported_at: act.imported_at,
      barcode_1: act.barcode_1,
      barcode_2: act.barcode_2,
      model: act.model,
      color: act.color,
      phone_number: act.phone_number,
      registration_date: act.registration_date,
      warranty_months: act.warranty_months,
      validity_date: act.validity_date,
      warranty: act.warranty,
      orders: act.orders,
      activation_slot: act.activation_slot,
      repair_slot: act.repair_slot,
      age_slot: act.age_slot,
      release_date: act.model ? releaseMap?.get(releaseDateModelKey(act.model))?.releaseDate ?? null : null,
      matched_repair: null as MatchedRepair | null,
    };
    if (act.matched_repair) {
      const repair = act.matched_repair;
      const repairRelease = repair.model
        ? releaseMap?.get(releaseDateModelKey(repair.model))?.releaseDate ?? null
        : null;
      return {
        ...base,
        activation_model: act.model,
        model: repair.model,
        release_date: repairRelease,
        matched_repair: {
          ...repair,
          release_date: repairRelease,
          created_date_resolution: resolveRepairCreatedDate(repair.created_date, repair.sr_no),
        },
      } as WorkbookRow;
    }
    return base as WorkbookRow;
  }

  if (kind === "repair") {
    const rep = data as LocalRepairRecord;
    const row = {
      id: rep.seqId,
      source_path: rep.source_path,
      source_row: rep.source_row,
      imported_at: rep.imported_at,
      replacement_id: rep.replacement_id,
      ...pickRepairFields(rep),
      release_date:
        releaseMap && rep.model ? releaseMap.get(releaseDateModelKey(rep.model))?.releaseDate ?? null : undefined,
    } as WorkbookRow;
    if (fillCreatedDate) {
      row.created_date_resolution = resolveRepairCreatedDate(rep.created_date, rep.sr_no);
    }
    return row;
  }

  const repl = data as LocalReplacementRecord;
  return {
    id: repl.seqId,
    source_path: repl.source_path,
    source_sheet: repl.source_sheet,
    source_row: repl.source_row,
    imported_at: repl.imported_at,
    ...pickReplacementFields(repl),
  } as WorkbookRow;
}

export async function readWorkbookRowsFromFirestore(
  uid: string,
  kind: ImportKind,
  options: {
    query?: string;
    filters?: RecordFilters;
    includeReleaseDate?: boolean;
    fillCreatedDate?: boolean;
    before?: number | null;
  },
): Promise<{ rows: WorkbookRow[]; next: number | null }> {
  const dataset = await getLocalDataset(uid);
  const term = (options.query ?? "").trim().slice(0, 120).toLowerCase();
  const model = kind !== "replacement" ? normalizeFilter(options.filters?.model ?? null) : "";
  const modelKeyTarget = model ? asciiLowerTrimLocal(model, 300) : "";
  const order = kind === "activation" ? normalizeFilter(options.filters?.order ?? null) : "";
  const orderKeyTarget = order ? asciiLowerTrimLocal(order, 300) : "";
  const problem = kind === "repair" ? normalizeFilter(options.filters?.problem ?? null) : "";
  const part = kind === "repair" ? normalizeFilter(options.filters?.part ?? null) : "";
  const before = options.before && Number.isSafeInteger(options.before) && options.before > 0 ? options.before : null;
  const needReleaseMap = (kind === "activation" || Boolean(options.includeReleaseDate)) && kind !== "replacement";
  const releaseMap = needReleaseMap ? await loadReleaseDateMap(uid) : null;
  const searchCols = searchKeysByKind[kind];

  const sourceList: (LocalRepairRecord | LocalActivationRecord | LocalReplacementRecord)[] =
    kind === "repair"
      ? dataset.repairs
      : kind === "activation"
        ? dataset.activations
        : dataset.replacements;

  const matched: (LocalRepairRecord | LocalActivationRecord | LocalReplacementRecord)[] = [];
  // Source arrays are appended in ascending seqId order; iterate backwards for descending seqId pagination.
  for (let i = sourceList.length - 1; i >= 0; i--) {
    const data = sourceList[i];
    if (before !== null && data.seqId >= before) continue;
    if (modelKeyTarget && data.modelKey !== modelKeyTarget) continue;
    if (orderKeyTarget && (data as LocalActivationRecord).orderKey !== orderKeyTarget) continue;
    if (kind === "repair" && (problem || part)) {
      if (!matchesRepairReturnFilters(data as LocalRepairRecord, { problem, part })) continue;
    }
    if (term) {
      const recordMap = data as unknown as Record<string, string | null | undefined>;
      const hit = searchCols.some((key) => {
        const val = recordMap[key];
        return typeof val === "string" && val.toLowerCase().includes(term);
      });
      if (!hit) continue;
    }
    matched.push(data);
    if (matched.length >= 51) break;
  }

  const pageDocs = matched.slice(0, 50);
  return {
    rows: pageDocs.map((d) => toWorkbookRow(kind, d, releaseMap, Boolean(options.fillCreatedDate))),
    next: matched.length > 50 ? pageDocs[pageDocs.length - 1]?.seqId ?? null : null,
  };
}

// ============================================================================
// APPEND REPLACEMENT INTO REPAIR (LOCAL ENGINE, 0 FIRESTORE ROW WRITES)
// ============================================================================
export async function getAppendReplacementScopeFromFirestore(
  uid: string,
): Promise<{ through: number; total: number; pending: number }> {
  const dataset = await getLocalDataset(uid);
  const copiedIds = new Set<number>();
  for (const r of dataset.repairs) {
    if (r.replacement_id !== null) copiedIds.add(r.replacement_id);
  }
  let through = 0;
  let pending = 0;
  for (const repl of dataset.replacements) {
    if (repl.seqId > through) through = repl.seqId;
    if (!copiedIds.has(repl.seqId)) pending++;
  }
  return { through, total: dataset.replacements.length, pending };
}

export async function appendReplacementsBatchInFirestore(
  uid: string,
  after: number,
  through: number,
): Promise<{ added: number; next: number | null }> {
  const dataset = await getLocalDataset(uid);
  const copiedIds = new Set<number>();
  for (const r of dataset.repairs) {
    if (r.replacement_id !== null) copiedIds.add(r.replacement_id);
  }

  const pending = dataset.replacements.filter(
    (r) => r.seqId > after && r.seqId <= through && !copiedIds.has(r.seqId),
  );
  if (!pending.length) {
    return { added: 0, next: null };
  }

  const now = new Date().toISOString();
  let addedBytes = 0;
  const newModels = new Set<string>();

  const startIdx = dataset.repairs.length;
  for (const r of pending) {
    const seqId = dataset.meta.nextRepairSeqId++;
    if (r.model) newModels.add(r.model);
    const record: LocalRepairRecord = {
      seqId,
      source_hash: `replacement:${r.seqId}`,
      source_path: r.source_path,
      source_row: r.source_row,
      filenameLower: r.filenameLower,
      imported_at: now,
      replacement_id: r.seqId,
      modelKey: asciiLowerTrimLocal(r.model, 300),
      barcodeKey: asciiLowerTrimLocal(r.barcode, 256),
      srNoTrimmed: trimBoundedLocal(r.sr_no, 256),
      ...pickRepairFields(r),
    };
    dataset.repairs.push(record);
    addedBytes += estimateLocalRecordBytes(record);
  }

  dataset.meta.estimatedBytes += addedBytes;
  dataset.meta.appendUpdatedAt = now;
  if (newModels.size) {
    dataset.meta.models = mergeLocalDistinctStrings(dataset.meta.models, newModels);
  }
  markTableDirty(dataset, "repairs", startIdx);
  dataset.dirtyParts.add("meta");
  await persistLocalDataset(uid);

  return { added: pending.length, next: null };
}

// ============================================================================
// MERGE REPAIR INTO ACTIVATION (EXACT lib/activation-merge.ts SEMANTICS, LOCAL)
// ============================================================================
function buildStoredMatchedRepair(r: LocalRepairRecord): LocalMatchedRepair {
  return {
    id: r.seqId,
    source_path: r.source_path,
    source_row: r.source_row,
    replacement_id: r.replacement_id,
    ...pickRepairFields(r, 10000),
  };
}

export async function runActivationRepairMergeInFirestore(
  uid: string,
  onProgress: (workflow: SavedWorkflow, progress: MergeProgress) => void,
  signal?: AbortSignal,
): Promise<{ blocked?: true; workflow?: SavedWorkflow; completed?: MergeProgress }> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const [{ exists, doc: existingWf }, dataset] = await Promise.all([
    readWorkflowDoc(uid),
    getLocalDataset(uid),
  ]);
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const wfFilters = existingWf?.filters ?? emptyFilters;
  const modelKey = asciiLowerTrimLocal(wfFilters.model, 300);
  const orderKey = asciiLowerTrimLocal(wfFilters.order, 300);

  // Keep FIRST repair (lowest seqId) per barcodeKey matching active repair filters.
  const firstRepairByBarcode = new Map<string, LocalMatchedRepair>();
  for (const r of dataset.repairs) {
    if (modelKey && r.modelKey !== modelKey) continue;
    if (!r.barcodeKey) continue;
    if (firstRepairByBarcode.has(r.barcodeKey)) continue;
    if (!matchesRepairReturnFilters(r, { problem: wfFilters.problem, part: wfFilters.part })) continue;
    firstRepairByBarcode.set(r.barcodeKey, buildStoredMatchedRepair(r));
  }

  let checked = 0;
  let total = 0;
  for (const act of dataset.activations) {
    if (modelKey && act.modelKey !== modelKey) continue;
    if (orderKey && act.orderKey !== orderKey) continue;
    total++;
    const nextRepair = act.barcodeKey ? firstRepairByBarcode.get(act.barcodeKey) ?? null : null;
    act.matched_repair_id = nextRepair?.id ?? null;
    act.matched_repair = nextRepair;
    checked++;
  }

  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  markTableDirty(dataset, "activations", 0);
  await persistLocalDataset(uid);
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const finishNow = new Date().toISOString();
  const wfDoc: WorkflowDoc = {
    ownerId: uid,
    filters: wfFilters,
    createdDatesEnabled: true,
    mergeEnabled: true,
    filtersUpdatedAt: existingWf?.filtersUpdatedAt ?? finishNow,
    createdDatesUpdatedAt: existingWf?.createdDatesUpdatedAt ?? finishNow,
    mergeSavedAt: finishNow,
    mergeJob: null,
    slotsSavedAt: existingWf?.slotsSavedAt ?? null,
    slotsJob: null,
  };
  const savedWorkflow = await writeWorkflowDoc(uid, exists, wfDoc);
  const completed: MergeProgress = { checked, total };
  onProgress(savedWorkflow, completed);
  return { workflow: savedWorkflow, completed };
}

// ============================================================================
// SLOTS CALCULATION (EXACT lib/slot-calculation.ts SEMANTICS, LOCAL)
// ============================================================================
export async function runActivationSlotsInFirestore(
  uid: string,
  onProgress: (workflow: SavedWorkflow, progress: MergeProgress) => void,
  signal?: AbortSignal,
): Promise<{ blocked?: true; workflow?: SavedWorkflow; completed?: MergeProgress }> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const [{ exists, doc: existingWf }, dataset, releaseMap] = await Promise.all([
    readWorkflowDoc(uid),
    getLocalDataset(uid),
    loadReleaseDateMap(uid),
  ]);
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const wfFilters = existingWf?.filters ?? emptyFilters;
  const modelKey = asciiLowerTrimLocal(wfFilters.model, 300);
  const orderKey = asciiLowerTrimLocal(wfFilters.order, 300);

  let checked = 0;
  let total = 0;
  for (const row of dataset.activations) {
    if (modelKey && row.modelKey !== modelKey) continue;
    if (orderKey && row.orderKey !== orderKey) continue;
    total++;
    const effectiveModel = row.matched_repair ? row.matched_repair.model : row.model;
    const release = effectiveModel
      ? releaseMap.get(releaseDateModelKey(effectiveModel))?.releaseDate ?? null
      : null;
    const created = row.matched_repair
      ? resolveRepairCreatedDate(row.matched_repair.created_date, row.matched_repair.sr_no).value
      : null;
    const slots = calculateSlots(release, row.registration_date, created);
    row.activation_slot = slots.activation_slot;
    row.repair_slot = slots.repair_slot;
    row.age_slot = slots.age_slot;
    checked++;
  }

  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  markTableDirty(dataset, "activations", 0);
  await persistLocalDataset(uid);
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const finishNow = new Date().toISOString();
  const wfDoc: WorkflowDoc = {
    ownerId: uid,
    filters: wfFilters,
    createdDatesEnabled: existingWf?.createdDatesEnabled ?? false,
    mergeEnabled: existingWf?.mergeEnabled ?? false,
    filtersUpdatedAt: existingWf?.filtersUpdatedAt ?? null,
    createdDatesUpdatedAt: existingWf?.createdDatesUpdatedAt ?? null,
    mergeSavedAt: existingWf?.mergeSavedAt ?? null,
    mergeJob: null,
    slotsSavedAt: finishNow,
    slotsJob: null,
  };
  const savedWorkflow = await writeWorkflowDoc(uid, exists, wfDoc);
  const completed: MergeProgress = { checked, total };
  onProgress(savedWorkflow, completed);
  return { workflow: savedWorkflow, completed };
}

// ============================================================================
// REPORTS (100% EXACT FORMULAS BUILT DIRECTLY FROM GOOGLE DRIVE DATASET)
// ============================================================================
export async function loadModelSummaryFromFirestore(
  uid: string,
  selectedYears: string[],
): Promise<ModelReport> {
  const activeSnapshot = getActiveReportSnapshot(uid);
  if (activeSnapshot) {
    return queryModelSummaryFromSnapshot(activeSnapshot.snapshot, selectedYears);
  }
  const [releaseMap, dataset] = await Promise.all([loadReleaseDateMap(uid), getLocalDataset(uid)]);
  const allDates = [...releaseMap.values()];
  const years = [...new Set(allDates.flatMap((d) => (d.releaseDate ? [d.releaseDate.slice(0, 4)] : [])))]
    .sort((a, b) => b.localeCompare(a));

  const validYears = new Set(selectedYears.filter((y) => /^\d{4}$/.test(y)));
  if (validYears.size === 0) {
    return { years, rows: [] };
  }

  const selectedModels = allDates
    .filter((d) => d.releaseDate !== null && validYears.has(d.releaseDate.slice(0, 4)))
    .sort((a, b) => {
      const cmp = compareNoCaseAsc(a.model, b.model);
      return cmp !== 0 ? cmp : a.model_key < b.model_key ? -1 : a.model_key > b.model_key ? 1 : 0;
    });

  // Single-pass count aggregation across all Drive-loaded records.
  const actCounts = new Map<string, number>();
  for (const a of dataset.activations) {
    if (a.modelKey) actCounts.set(a.modelKey, (actCounts.get(a.modelKey) ?? 0) + 1);
  }
  const repairCounts = new Map<string, number>();
  for (const r of dataset.repairs) {
    // Replacement records appended into Repair Table retain their replacement_id and are excluded here.
    if (r.replacement_id === null && r.modelKey) {
      repairCounts.set(r.modelKey, (repairCounts.get(r.modelKey) ?? 0) + 1);
    }
  }
  const replCounts = new Map<string, number>();
  for (const r of dataset.replacements) {
    if (r.modelKey) replCounts.set(r.modelKey, (replCounts.get(r.modelKey) ?? 0) + 1);
  }

  const today = reportDate();
  const rows: ModelReportRow[] = selectedModels.map((entry) => ({
    model: entry.model,
    releaseDate: entry.releaseDate!,
    phoneType: modelPhoneType(entry.model, entry.phoneType),
    activated: actCounts.get(entry.model_key) ?? 0,
    repairs: repairCounts.get(entry.model_key) ?? 0,
    replacements: replCounts.get(entry.model_key) ?? 0,
    ageMonths: completedMonths(entry.releaseDate!, today),
  }));

  return { years, rows };
}

export async function loadHandsetAgeFromFirestore(
  uid: string,
  model: string,
  filters: ReturnFilters,
  grouping: HandsetAgeGrouping,
): Promise<HandsetAgeReport> {
  const activeSnapshot = getActiveReportSnapshot(uid);
  if (activeSnapshot) {
    return queryHandsetAgeFromSnapshot(activeSnapshot.snapshot, model, filters, grouping);
  }
  const modelKey = asciiLowerTrimLocal(model, releaseDateModelLimit);
  if (!modelKey) throw new Error("Choose a model to view handset age.");

  const byOrder = grouping === "order";
  const filterActive = Boolean(filters.problem || filters.part);
  const dataset = await getLocalDataset(uid);

  const bucketMap = new Map<
    string,
    { groupKey: string | null; ageSlot: string | null; quantity: number; maxAgeMonth: number | null; minId: number }
  >();

  for (const row of dataset.activations) {
    if (row.modelKey !== modelKey) continue;
    if (!byOrder && row.activation_slot === null) continue;
    const groupKey = byOrder ? (row.orders ?? "").trim() : row.activation_slot;
    let effectiveAgeSlot: string | null = null;
    if (row.matched_repair_id !== null && row.matched_repair !== null) {
      if (!filterActive) {
        effectiveAgeSlot = row.age_slot;
      } else {
        const repairModelMatches =
          asciiLowerTrimLocal(row.matched_repair.model, releaseDateModelLimit) === row.modelKey;
        const hasSr = Boolean(row.matched_repair.sr_no && row.matched_repair.sr_no.trim() !== "");
        if (repairModelMatches && hasSr && matchesRepairReturnFilters(row.matched_repair, filters)) {
          effectiveAgeSlot = row.age_slot;
        }
      }
    }

    const rawAgeInt =
      filterActive && row.matched_repair_id !== null && row.age_slot
        ? parseInt(row.age_slot, 10)
        : NaN;
    const rowMaxAge = Number.isFinite(rawAgeInt) ? rawAgeInt : null;

    const mapKey = `${groupKey ?? "\0"}::${effectiveAgeSlot ?? "\0"}`;
    const existing = bucketMap.get(mapKey);
    if (existing) {
      existing.quantity++;
      if (rowMaxAge !== null) {
        existing.maxAgeMonth = existing.maxAgeMonth === null ? rowMaxAge : Math.max(existing.maxAgeMonth, rowMaxAge);
      }
    } else {
      bucketMap.set(mapKey, {
        groupKey,
        ageSlot: effectiveAgeSlot,
        quantity: 1,
        maxAgeMonth: rowMaxAge,
        minId: row.seqId,
      });
    }
  }

  const buckets: HandsetAgeBucket[] = [...bucketMap.values()]
    .sort((a, b) => (byOrder ? a.minId - b.minId : 0))
    .map(({ groupKey, ageSlot, quantity, maxAgeMonth }) => ({
      groupKey,
      ageSlot,
      quantity,
      maxAgeMonth: filterActive ? maxAgeMonth : undefined,
    }));

  return buildHandsetAgeReport(buckets, grouping);
}

function computeRankingsFromRepairs(
  repairs: LocalRepairRecord[],
  kind: RankingKind,
  search: string | null,
): ReturnRanking[] {
  const groups = new Map<string, { label: string; srs: Set<string> }>();
  const needle = search !== null ? search.toLowerCase() : null;

  for (const row of repairs) {
    const srKey = row.srNoTrimmed.toLowerCase();
    if (!srKey) continue;
    const labels =
      kind === "problems"
        ? extractProblemLabels(row.problems)
        : extractSparePartLabels(row.used_spare_parts);
    for (const label of labels) {
      if (!label) continue;
      if (needle !== null && !label.toLowerCase().includes(needle)) continue;
      const key = label.toLowerCase();
      const entry = groups.get(key);
      if (entry) {
        if (label < entry.label) entry.label = label;
        entry.srs.add(srKey);
      } else {
        groups.set(key, { label, srs: new Set([srKey]) });
      }
    }
  }

  return [...groups.values()]
    .map(({ label, srs }) => ({ label, count: srs.size }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return compareNoCaseAsc(a.label, b.label);
    })
    .slice(0, search !== null ? 60 : 10);
}

export async function loadReturnRankingsFromFirestore(
  uid: string,
  model: string,
  filters: ReturnFilters,
): Promise<ReturnRankingsReport> {
  const activeSnapshot = getActiveReportSnapshot(uid);
  if (activeSnapshot) {
    return queryReturnRankingsFromSnapshot(activeSnapshot.snapshot, model, filters);
  }
  const modelKey = asciiLowerTrimLocal(model, releaseDateModelLimit);
  if (!modelKey) throw new Error("Choose a model to view return rankings.");

  const dataset = await getLocalDataset(uid);
  const matchingRepairs = dataset.repairs.filter(
    (r) => r.modelKey === modelKey && r.srNoTrimmed !== "" && matchesRepairReturnFilters(r, filters),
  );

  const distinctBarcodes = new Set<string>();
  for (const item of dataset.activations) {
    if (item.modelKey === modelKey && item.barcodeKey) {
      distinctBarcodes.add(item.barcodeKey);
    }
  }

  return {
    activationTotal: distinctBarcodes.size,
    srTotal: matchingRepairs.length,
    problems: computeRankingsFromRepairs(matchingRepairs, "problems", null),
    parts: computeRankingsFromRepairs(matchingRepairs, "parts", null),
  };
}

export async function loadRankingChoicesFromFirestore(
  uid: string,
  model: string,
  filters: ReturnFilters,
  kind: RankingKind,
  search: string,
): Promise<{ choices: ReturnRanking[] }> {
  const activeSnapshot = getActiveReportSnapshot(uid);
  if (activeSnapshot) {
    return queryRankingChoicesFromSnapshot(activeSnapshot.snapshot, model, filters, kind, search);
  }
  const modelKey = asciiLowerTrimLocal(model, releaseDateModelLimit);
  if (!modelKey) throw new Error("Choose a model to view return rankings.");

  const scope: ReturnFilters = { ...filters, [rankingFilter[kind]]: "" };
  const dataset = await getLocalDataset(uid);
  const matchingRepairs = dataset.repairs.filter(
    (r) => r.modelKey === modelKey && r.srNoTrimmed !== "" && matchesRepairReturnFilters(r, scope),
  );
  return { choices: computeRankingsFromRepairs(matchingRepairs, kind, search) };
}

type ReturnDetailCursor = [date: string, kind: 0 | 1, id: number];

function parseReturnDetailCursor(value: string): ReturnDetailCursor | null {
  if (value.length > 1000) return null;
  try {
    const tuple: unknown = JSON.parse(value);
    if (!Array.isArray(tuple) || tuple.length !== 3) return null;
    const [date, kind, id] = tuple;
    if (typeof date !== "string" || (kind !== 0 && kind !== 1) || !Number.isSafeInteger(id) || id < 1) return null;
    return [date, kind, id];
  } catch {
    return null;
  }
}

function isTupleBefore(a: ReturnDetailCursor, b: ReturnDetailCursor): boolean {
  if (a[0] !== b[0]) return a[0] < b[0];
  if (a[1] !== b[1]) return a[1] < b[1];
  return a[2] < b[2];
}

export async function loadReturnDetailsFromFirestore(
  uid: string,
  model: string,
  filters: ReturnFilters,
  before: string | null,
  exportBatch = false,
): Promise<ReturnDetailsPage> {
  const activeSnapshot = getActiveReportSnapshot(uid);
  if (activeSnapshot) {
    return queryReturnDetailsFromSnapshot(activeSnapshot.snapshot, model, filters, before, exportBatch);
  }
  const modelKey = asciiLowerTrimLocal(model, releaseDateModelLimit);
  if (!modelKey) throw new Error("Choose a model to view full details.");
  const cursor = before === null ? null : parseReturnDetailCursor(before);
  if (before !== null && !cursor) throw new Error("Invalid return details page.");

  const pageSize = exportBatch ? 500 : returnDetailPageSize;
  const dataset = await getLocalDataset(uid);

  type CombinedEntry = { sortDate: string; kind: 0 | 1; id: number; row: ReturnDetailRow };
  const combined: CombinedEntry[] = [];

  for (const r of dataset.repairs) {
    if (r.modelKey !== modelKey) continue;
    // Appended replacements already have a full source row in the Replacement Table.
    if (r.replacement_id !== null) continue;
    if (!matchesRepairReturnFilters(r, filters)) continue;
    const sortDate = (r.created_date?.trim() || r.qc_end_date?.trim() || "").slice(0, 40);
    const tuple: ReturnDetailCursor = [sortDate, 0, r.seqId];
    if (cursor && !isTupleBefore(tuple, cursor)) continue;
    combined.push({
      sortDate,
      kind: 0,
      id: r.seqId,
      row: {
        ...pickReplacementFields(r),
        id: r.seqId,
        record_type: "Repair",
        source_path: r.source_path,
        source_sheet: null,
        source_row: r.source_row,
        imported_at: r.imported_at,
      },
    });
  }

  for (const r of dataset.replacements) {
    if (r.modelKey !== modelKey) continue;
    if (!matchesRepairReturnFilters(r, filters)) continue;
    const sortDate = (
      r.created_date?.trim() ||
      r.action_date?.trim() ||
      r.product_receive_date?.trim() ||
      ""
    ).slice(0, 40);
    const tuple: ReturnDetailCursor = [sortDate, 1, r.seqId];
    if (cursor && !isTupleBefore(tuple, cursor)) continue;
    combined.push({
      sortDate,
      kind: 1,
      id: r.seqId,
      row: {
        ...pickReplacementFields(r),
        id: r.seqId,
        record_type: "Replacement",
        source_path: r.source_path,
        source_sheet: r.source_sheet,
        source_row: r.source_row,
        imported_at: r.imported_at,
      },
    });
  }

  combined.sort((a, b) => {
    const dateCmp = compareCodePointDesc(a.sortDate, b.sortDate);
    if (dateCmp !== 0) return dateCmp;
    if (b.kind !== a.kind) return b.kind - a.kind;
    return b.id - a.id;
  });

  const page = combined.slice(0, pageSize);
  const last = page[page.length - 1];
  const next =
    combined.length > pageSize && last
      ? JSON.stringify([last.sortDate, last.kind, last.id] satisfies ReturnDetailCursor)
      : null;

  return { rows: page.map((item) => item.row), next };
}

// ============================================================================
// BUILD REVIEWABLE JSON REPORT SNAPSHOT FOR SEPARATE GOOGLE DRIVE FOLDER
// ============================================================================
function buildHandsetAgeForModelRows(
  activations: LocalActivationRecord[],
  grouping: HandsetAgeGrouping,
): {
  report: HandsetAgeReport;
  groupTotals: [groupKey: string, count: number][];
} {
  const byOrder = grouping === "order";
  const bucketMap = new Map<
    string,
    { groupKey: string | null; ageSlot: string | null; quantity: number; minId: number }
  >();
  const totalsMap = new Map<string, number>();

  for (const row of activations) {
    if (!byOrder && row.activation_slot === null) continue;
    const groupKey = byOrder ? (row.orders ?? "").trim() : row.activation_slot!;
    totalsMap.set(groupKey, (totalsMap.get(groupKey) ?? 0) + 1);

    const effectiveAgeSlot =
      row.matched_repair_id !== null && row.matched_repair !== null ? row.age_slot : null;
    const mapKey = `${groupKey}::${effectiveAgeSlot ?? "\0"}`;
    const existing = bucketMap.get(mapKey);
    if (existing) {
      existing.quantity++;
    } else {
      bucketMap.set(mapKey, {
        groupKey,
        ageSlot: effectiveAgeSlot,
        quantity: 1,
        minId: row.seqId,
      });
    }
  }

  const buckets: HandsetAgeBucket[] = [...bucketMap.values()]
    .sort((a, b) => (byOrder ? a.minId - b.minId : 0))
    .map(({ groupKey, ageSlot, quantity }) => ({ groupKey, ageSlot, quantity }));

  return {
    report: buildHandsetAgeReport(buckets, grouping),
    groupTotals: [...totalsMap.entries()],
  };
}

export async function buildReportSnapshotFromLocalData(
  uid: string,
  slotsUpdatedAt: string | null,
): Promise<ReportSnapshotV1> {
  const [releaseMap, dataset] = await Promise.all([loadReleaseDateMap(uid, true), getLocalDataset(uid)]);
  const allDates = [...releaseMap.values()];
  const releasedModels = allDates
    .filter((entry): entry is StoredReleaseDateDoc & { releaseDate: string } => entry.releaseDate !== null)
    .sort((a, b) => {
      const cmp = compareNoCaseAsc(a.model, b.model);
      return cmp !== 0 ? cmp : a.model_key < b.model_key ? -1 : a.model_key > b.model_key ? 1 : 0;
    });

  const years = [...new Set(releasedModels.map((entry) => entry.releaseDate.slice(0, 4)))].sort((a, b) =>
    b.localeCompare(a),
  );

  // Group records by modelKey in a single O(N) pass.
  const activationsByModel = new Map<string, LocalActivationRecord[]>();
  for (const act of dataset.activations) {
    if (!act.modelKey) continue;
    let list = activationsByModel.get(act.modelKey);
    if (!list) {
      list = [];
      activationsByModel.set(act.modelKey, list);
    }
    list.push(act);
  }

  const repairsByModel = new Map<string, LocalRepairRecord[]>();
  for (const rep of dataset.repairs) {
    if (!rep.modelKey) continue;
    let list = repairsByModel.get(rep.modelKey);
    if (!list) {
      list = [];
      repairsByModel.set(rep.modelKey, list);
    }
    list.push(rep);
  }

  const replacementsByModel = new Map<string, LocalReplacementRecord[]>();
  for (const repl of dataset.replacements) {
    if (!repl.modelKey) continue;
    let list = replacementsByModel.get(repl.modelKey);
    if (!list) {
      list = [];
      replacementsByModel.set(repl.modelKey, list);
    }
    list.push(repl);
  }

  const models: SnapshotModelEntry[] = releasedModels.map((entry) => {
    const modelKey = entry.model_key;
    const modelActivations = activationsByModel.get(modelKey) ?? [];
    const modelRepairs = repairsByModel.get(modelKey) ?? [];
    const modelReplacements = replacementsByModel.get(modelKey) ?? [];

    const nonReplacementRepairs = modelRepairs.filter((r) => r.replacement_id === null);
    const srRepairs = modelRepairs.filter((r) => r.srNoTrimmed !== "");

    const distinctBarcodes = new Set<string>();
    const matchedRepairActivations: SnapshotMatchedActivationTuple[] = [];
    for (const act of modelActivations) {
      if (act.barcodeKey) distinctBarcodes.add(act.barcodeKey);
      if (act.matched_repair_id !== null && act.matched_repair !== null) {
        const repairModelMatches: 0 | 1 =
          asciiLowerTrimLocal(act.matched_repair.model, releaseDateModelLimit) === act.modelKey ? 1 : 0;
        const hasSr: 0 | 1 = act.matched_repair.sr_no && act.matched_repair.sr_no.trim() !== "" ? 1 : 0;
        matchedRepairActivations.push([
          act.activation_slot,
          (act.orders ?? "").trim(),
          act.age_slot,
          repairModelMatches,
          hasSr,
          act.matched_repair.problems,
          act.matched_repair.used_spare_parts,
        ]);
      }
    }

    const byMonth = buildHandsetAgeForModelRows(modelActivations, "month");
    const byOrder = buildHandsetAgeForModelRows(modelActivations, "order");

    const combinedDetails: { sortDate: string; kind: 0 | 1; id: number; row: ReturnDetailRow }[] = [];
    for (const r of nonReplacementRepairs) {
      const sortDate = (r.created_date?.trim() || r.qc_end_date?.trim() || "").slice(0, 40);
      combinedDetails.push({
        sortDate,
        kind: 0,
        id: r.seqId,
        row: {
          ...pickReplacementFields(r),
          id: r.seqId,
          record_type: "Repair",
          source_path: r.source_path,
          source_sheet: null,
          source_row: r.source_row,
          imported_at: r.imported_at,
        },
      });
    }
    for (const r of modelReplacements) {
      const sortDate = (
        r.created_date?.trim() ||
        r.action_date?.trim() ||
        r.product_receive_date?.trim() ||
        ""
      ).slice(0, 40);
      combinedDetails.push({
        sortDate,
        kind: 1,
        id: r.seqId,
        row: {
          ...pickReplacementFields(r),
          id: r.seqId,
          record_type: "Replacement",
          source_path: r.source_path,
          source_sheet: r.source_sheet,
          source_row: r.source_row,
          imported_at: r.imported_at,
        },
      });
    }
    combinedDetails.sort((a, b) => {
      const dateCmp = compareCodePointDesc(a.sortDate, b.sortDate);
      if (dateCmp !== 0) return dateCmp;
      if (b.kind !== a.kind) return b.kind - a.kind;
      return b.id - a.id;
    });

    return {
      model: entry.model,
      modelKey,
      releaseDate: entry.releaseDate,
      phoneType: modelPhoneType(entry.model, entry.phoneType),
      activated: modelActivations.length,
      repairs: nonReplacementRepairs.length,
      replacements: modelReplacements.length,
      handsetAgeByMonth: byMonth.report,
      handsetAgeByOrder: byOrder.report,
      activationBarcodeTotal: distinctBarcodes.size,
      srTotal: srRepairs.length,
      problems: computeRankingsFromRepairs(srRepairs, "problems", null),
      parts: computeRankingsFromRepairs(srRepairs, "parts", null),
      activationGroupTotalsByMonth: byMonth.groupTotals,
      activationGroupTotalsByOrder: byOrder.groupTotals,
      matchedRepairActivations,
      returnRows: combinedDetails.map((item) => item.row),
    };
  });

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: "web-app",
    slotsUpdatedAt,
    sourceCounts: {
      repairs: dataset.repairs.length,
      activations: dataset.activations.length,
      replacements: dataset.replacements.length,
      models: models.length,
    },
    years,
    models,
    monthlyTables: buildMonthlyReportTables(dataset, loadSavedSeriesMap(uid)),
  };
}

function emptyMonthlyReportTables(): MonthlyReportTables {
  return {
    repair: { rows: [], totals: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], grandTotal: 0, undatedCount: 0 },
    replacement: { rows: [], totals: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], grandTotal: 0, undatedCount: 0 },
    activation: { rows: [], totals: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], grandTotal: 0, undatedCount: 0 },
    seriesList: [],
    allYears: [],
  };
}

export async function loadMonthlyReportTablesFromFirestore(uid: string): Promise<{
  tables: MonthlyReportTables | null;
  source: "snapshot" | "local" | "snapshot-missing";
}> {
  const activeSnapshot = getActiveReportSnapshot(uid);
  if (activeSnapshot) {
    if (activeSnapshot.snapshot.monthlyTables) {
      return { tables: activeSnapshot.snapshot.monthlyTables, source: "snapshot" };
    }
    const { meta, hasExactCounts } = await getLocalDatasetMetaFast(uid);
    if (hasExactCounts) {
      const totalRows = (meta.repairCount ?? 0) + (meta.replacementCount ?? 0) + (meta.activationCount ?? 0);
      if (totalRows === 0) {
        return { tables: null, source: "snapshot-missing" };
      }
      const revisionKey = `${computeLocalDatasetRevisionKey(meta)}:${getSeriesMapCacheKey(uid)}`;
      const cached = await loadCachedMonthlyTables<MonthlyReportTables>(uid, revisionKey);
      if (cached) {
        return { tables: cached, source: "local" };
      }
    }
    const dataset = await getLocalDataset(uid);
    if (dataset.repairs.length || dataset.replacements.length || dataset.activations.length) {
      const tables = buildMonthlyReportTables(dataset, loadSavedSeriesMap(uid));
      const revisionKey = `${computeLocalDatasetRevisionKey(dataset.meta)}:${getSeriesMapCacheKey(uid)}`;
      await saveCachedMonthlyTables(uid, revisionKey, tables);
      return { tables, source: "local" };
    }
    return { tables: null, source: "snapshot-missing" };
  }

  const { meta, hasExactCounts } = await getLocalDatasetMetaFast(uid);
  if (hasExactCounts) {
    const totalRows = (meta.repairCount ?? 0) + (meta.replacementCount ?? 0) + (meta.activationCount ?? 0);
    if (totalRows === 0) {
      return { tables: emptyMonthlyReportTables(), source: "local" };
    }
    const revisionKey = `${computeLocalDatasetRevisionKey(meta)}:${getSeriesMapCacheKey(uid)}`;
    const cached = await loadCachedMonthlyTables<MonthlyReportTables>(uid, revisionKey);
    if (cached) {
      return { tables: cached, source: "local" };
    }
  }

  const dataset = await getLocalDataset(uid);
  const tables = buildMonthlyReportTables(dataset, loadSavedSeriesMap(uid));
  const revisionKey = `${computeLocalDatasetRevisionKey(dataset.meta)}:${getSeriesMapCacheKey(uid)}`;
  await saveCachedMonthlyTables(uid, revisionKey, tables);
  return { tables, source: "local" };
}


