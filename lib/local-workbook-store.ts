import {
  activationFields,
  fields,
  replacementFields,
  type ActivationField,
  type Field,
  type ImportKind,
  type MatchedRepair,
  type ReplacementField,
} from "./fields";
import { filterInputLimit } from "./record-filters";
import { releaseDateModelKey } from "./release-dates";

export type LocalMatchedRepair = Omit<MatchedRepair, "created_date_resolution" | "release_date">;

export type LocalRepairRecord = Record<Field, string | null> & {
  seqId: number;
  source_hash: string;
  source_path: string;
  source_row: number;
  filenameLower: string;
  imported_at: string;
  replacement_id: number | null;
  modelKey: string;
  barcodeKey: string;
  srNoTrimmed: string;
};

export type LocalActivationRecord = Record<ActivationField, string | null> & {
  seqId: number;
  source_hash: string;
  source_path: string;
  source_row: number;
  filenameLower: string;
  imported_at: string;
  modelKey: string;
  orderKey: string;
  barcodeKey: string;
  matched_repair_id: number | null;
  matched_repair: LocalMatchedRepair | null;
  activation_slot: string | null;
  repair_slot: string | null;
  age_slot: string | null;
};

export type LocalReplacementRecord = Record<ReplacementField, string | null> & {
  seqId: number;
  source_hash: string;
  source_path: string;
  source_sheet: string;
  source_row: number;
  filenameLower: string;
  imported_at: string;
  modelKey: string;
};

export type LocalDatasetMeta = {
  storageVersion?: number;
  repairChunks?: number;
  activationChunks?: number;
  replacementChunks?: number;
  repairCount?: number;
  activationCount?: number;
  replacementCount?: number;
  nextRepairSeqId: number;
  nextActivationSeqId: number;
  nextReplacementSeqId: number;
  estimatedBytes: number;
  repairUpdatedAt: string | null;
  activationUpdatedAt: string | null;
  replacementUpdatedAt: string | null;
  appendUpdatedAt: string | null;
  models: string[];
  orders: string[];
};

export type LocalTablePart = "repairs" | "activations" | "replacements";

export type LocalUserDataset = {
  repairs: LocalRepairRecord[];
  activations: LocalActivationRecord[];
  replacements: LocalReplacementRecord[];
  meta: LocalDatasetMeta;
  // Lazily-built O(1) deduplication indexes (never serialized to IndexedDB; freed after import).
  repairDedupKeys: Set<string> | null;
  repairSourceRowKeys: Set<string> | null;
  activationDedupKeys: Set<string> | null;
  activationSourceRowKeys: Set<string> | null;
  replacementDedupKeys: Set<string> | null;
  replacementSourceRowKeys: Set<string> | null;
  // Minimum modified array index per table so incremental saves only serialize newly added chunks.
  dirtyFrom: Record<LocalTablePart, number | null>;
  dirtyParts: Set<LocalTablePart | "meta">;
};

export const localRepairKeys: readonly Field[] = fields.map(([key]) => key);
export const localActivationKeys: readonly ActivationField[] = activationFields.map(([key]) => key);
export const localReplacementKeys: readonly ReplacementField[] = replacementFields.map(([key]) => key);

const IDB_NAME = "product-database-drive-v1";
const IDB_STORE = "datasets";
const IDB_VERSION = 1;
const IDB_CHUNK_SIZE = 10_000;
const IDB_CHUNKS_PER_TX = 2;

type CachedMonthlyTablesEntry = {
  revisionKey: string;
  tables: unknown;
};

const memoryDatasets = new Map<string, LocalUserDataset>();
const memoryMetaCache = new Map<string, LocalDatasetMeta>();
const memoryMonthlyTablesCache = new Map<string, CachedMonthlyTablesEntry>();
const loadingPromises = new Map<string, Promise<LocalUserDataset>>();
const metaLoadingPromises = new Map<string, Promise<LocalDatasetMeta>>();
const persistQueues = new Map<string, Promise<void>>();

export function computeLocalDatasetRevisionKey(meta: LocalDatasetMeta): string {
  return [
    meta.repairCount ?? -1,
    meta.activationCount ?? -1,
    meta.replacementCount ?? -1,
    meta.repairUpdatedAt ?? "",
    meta.activationUpdatedAt ?? "",
    meta.replacementUpdatedAt ?? "",
    meta.appendUpdatedAt ?? "",
  ].join("|");
}

export function asciiLowerTrimLocal(value: string | null | undefined, maxLen: number): string {
  if (!value) return "";
  return releaseDateModelKey(value).slice(0, maxLen);
}

export function trimBoundedLocal(value: string | null | undefined, maxLen: number): string {
  if (!value) return "";
  return value.trim().slice(0, maxLen);
}

// Compact 96-bit deterministic hash so deduplication Sets use ~20x less RAM than full JSON row strings.
export function buildRowDedupSignature(filenameLower: string, cells: readonly (string | null)[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;

  const mix = (code: number) => {
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + 0x9e3779b9), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (code + 0xc2b2ae35), 0x27d4eb2f);
  };

  for (let i = 0; i < filenameLower.length; i++) {
    mix(filenameLower.charCodeAt(i));
  }
  mix(0x1f);

  for (let c = 0; c < cells.length; c++) {
    const val = cells[c];
    if (val === null) {
      mix(0x00);
    } else {
      mix(0x01);
      for (let i = 0; i < val.length; i++) {
        mix(val.charCodeAt(i));
      }
    }
    mix(0x1e);
  }

  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${(h3 >>> 0).toString(36)}`;
}

// Zero-allocation variant for hashing an existing stored record directly during lazy index rebuilds.
function buildRecordDedupSignature<K extends string>(
  filenameLower: string,
  record: Record<K, string | null>,
  keys: readonly K[],
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;

  const mix = (code: number) => {
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + 0x9e3779b9), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (code + 0xc2b2ae35), 0x27d4eb2f);
  };

  for (let i = 0; i < filenameLower.length; i++) {
    mix(filenameLower.charCodeAt(i));
  }
  mix(0x1f);

  for (let c = 0; c < keys.length; c++) {
    const val = record[keys[c]] ?? null;
    if (val === null) {
      mix(0x00);
    } else {
      mix(0x01);
      for (let i = 0; i < val.length; i++) {
        mix(val.charCodeAt(i));
      }
    }
    mix(0x1e);
  }

  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${(h3 >>> 0).toString(36)}`;
}

export function buildSourceRowKey(hash: string, sourceRow: number): string {
  return `${hash.slice(0, 16)}:${sourceRow}`;
}

export function markTableDirty(dataset: LocalUserDataset, part: LocalTablePart, fromIndex = 0): void {
  dataset.dirtyParts.add(part);
  const current = dataset.dirtyFrom[part];
  if (current === null || fromIndex < current) {
    dataset.dirtyFrom[part] = Math.max(0, fromIndex);
  }
}

export function ensureLocalDedupIndexes(
  dataset: LocalUserDataset,
  kind: ImportKind,
): { dedupSet: Set<string>; sourceRowSet: Set<string> } {
  if (kind === "repair") {
    if (!dataset.repairDedupKeys || !dataset.repairSourceRowKeys) {
      const dedupSet = new Set<string>();
      const sourceRowSet = new Set<string>();
      for (const r of dataset.repairs) {
        if (r.replacement_id === null) {
          dedupSet.add(buildRecordDedupSignature(r.filenameLower, r, localRepairKeys));
          sourceRowSet.add(buildSourceRowKey(r.source_hash, r.source_row));
        }
      }
      dataset.repairDedupKeys = dedupSet;
      dataset.repairSourceRowKeys = sourceRowSet;
    }
    return { dedupSet: dataset.repairDedupKeys, sourceRowSet: dataset.repairSourceRowKeys };
  }

  if (kind === "activation") {
    if (!dataset.activationDedupKeys || !dataset.activationSourceRowKeys) {
      const dedupSet = new Set<string>();
      const sourceRowSet = new Set<string>();
      for (const a of dataset.activations) {
        dedupSet.add(buildRecordDedupSignature(a.filenameLower, a, localActivationKeys));
        sourceRowSet.add(buildSourceRowKey(a.source_hash, a.source_row));
      }
      dataset.activationDedupKeys = dedupSet;
      dataset.activationSourceRowKeys = sourceRowSet;
    }
    return { dedupSet: dataset.activationDedupKeys, sourceRowSet: dataset.activationSourceRowKeys };
  }

  if (!dataset.replacementDedupKeys || !dataset.replacementSourceRowKeys) {
    const dedupSet = new Set<string>();
    const sourceRowSet = new Set<string>();
    for (const r of dataset.replacements) {
      dedupSet.add(buildRecordDedupSignature(r.filenameLower, r, localReplacementKeys));
      sourceRowSet.add(buildSourceRowKey(r.source_hash, r.source_row));
    }
    dataset.replacementDedupKeys = dedupSet;
    dataset.replacementSourceRowKeys = sourceRowSet;
  }
  return { dedupSet: dataset.replacementDedupKeys, sourceRowSet: dataset.replacementSourceRowKeys };
}

export function releaseLocalDedupIndexes(uid: string, kind?: ImportKind): void {
  const dataset = memoryDatasets.get(uid);
  if (!dataset) return;
  if (!kind || kind === "repair") {
    dataset.repairDedupKeys?.clear();
    dataset.repairSourceRowKeys?.clear();
    dataset.repairDedupKeys = null;
    dataset.repairSourceRowKeys = null;
  }
  if (!kind || kind === "activation") {
    dataset.activationDedupKeys?.clear();
    dataset.activationSourceRowKeys?.clear();
    dataset.activationDedupKeys = null;
    dataset.activationSourceRowKeys = null;
  }
  if (!kind || kind === "replacement") {
    dataset.replacementDedupKeys?.clear();
    dataset.replacementSourceRowKeys?.clear();
    dataset.replacementDedupKeys = null;
    dataset.replacementSourceRowKeys = null;
  }
}

export function estimateLocalRecordBytes(record: Record<string, unknown>): number {
  let bytes = 64;
  for (const [key, value] of Object.entries(record)) {
    bytes += key.length + 4;
    if (typeof value === "string") bytes += value.length;
    else if (typeof value === "number") bytes += 8;
    else if (value && typeof value === "object") {
      bytes += estimateLocalRecordBytes(value as Record<string, unknown>);
    }
  }
  return bytes;
}

export function mergeLocalDistinctStrings(
  existing: string[],
  additions: Iterable<string>,
  maxItems = 5000,
): string[] {
  const byLower = new Map<string, string>();
  for (const item of existing) {
    if (item && item.length <= filterInputLimit) byLower.set(item.toLowerCase(), item);
  }
  for (const item of additions) {
    const trimmed = item.trim();
    if (trimmed && trimmed.length <= filterInputLimit && !byLower.has(trimmed.toLowerCase())) {
      if (byLower.size < maxItems) byLower.set(trimmed.toLowerCase(), trimmed);
    }
  }
  return [...byLower.values()].sort((a, b) => a.localeCompare(b)).slice(0, maxItems);
}

function defaultLocalMeta(): LocalDatasetMeta {
  return {
    storageVersion: 2,
    repairChunks: 0,
    activationChunks: 0,
    replacementChunks: 0,
    repairCount: 0,
    activationCount: 0,
    replacementCount: 0,
    nextRepairSeqId: 1,
    nextActivationSeqId: 1,
    nextReplacementSeqId: 1,
    estimatedBytes: 0,
    repairUpdatedAt: null,
    activationUpdatedAt: null,
    replacementUpdatedAt: null,
    appendUpdatedAt: null,
    models: [],
    orders: [],
  };
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof window === "undefined" || typeof window.indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const request = window.indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function idbPutMany(db: IDBDatabase, entries: [string, unknown][]): Promise<void> {
  if (!entries.length) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      for (const [key, value] of entries) {
        store.put(value, key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function idbDeleteMany(db: IDBDatabase, keys: string[]): Promise<void> {
  if (!keys.length) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      for (const key of keys) {
        store.delete(key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function chunkKey(uid: string, part: LocalTablePart, index: number): string {
  return `${uid}:${part}:chunk:${index}`;
}

function createStringInterner(): (value: string) => string {
  const pool = new Map<string, string>();
  return (value: string) => {
    if (!value) return value;
    const existing = pool.get(value);
    if (existing !== undefined) return existing;
    if (pool.size < 25_000) pool.set(value, value);
    return value;
  };
}

function internRepairRecord(record: LocalRepairRecord, intern: (s: string) => string): void {
  record.source_hash = intern(record.source_hash);
  record.source_path = intern(record.source_path);
  record.filenameLower = intern(record.filenameLower);
  record.imported_at = intern(record.imported_at);
  record.modelKey = intern(record.modelKey);
  if (record.model) record.model = intern(record.model);
}

function internActivationRecord(record: LocalActivationRecord, intern: (s: string) => string): void {
  record.source_hash = intern(record.source_hash);
  record.source_path = intern(record.source_path);
  record.filenameLower = intern(record.filenameLower);
  record.imported_at = intern(record.imported_at);
  record.modelKey = intern(record.modelKey);
  record.orderKey = intern(record.orderKey);
  if (record.model) record.model = intern(record.model);
  if (record.orders) record.orders = intern(record.orders);
  if (record.activation_slot) record.activation_slot = intern(record.activation_slot);
  if (record.repair_slot) record.repair_slot = intern(record.repair_slot);
  if (record.age_slot) record.age_slot = intern(record.age_slot);
}

function internReplacementRecord(record: LocalReplacementRecord, intern: (s: string) => string): void {
  record.source_hash = intern(record.source_hash);
  record.source_path = intern(record.source_path);
  record.source_sheet = intern(record.source_sheet);
  record.filenameLower = intern(record.filenameLower);
  record.imported_at = intern(record.imported_at);
  record.modelKey = intern(record.modelKey);
  if (record.model) record.model = intern(record.model);
}

async function loadTableFromIdb<T>(
  db: IDBDatabase,
  uid: string,
  part: LocalTablePart,
  chunkCount: number | undefined,
  isChunked: boolean,
  onRecord: (record: T) => void,
): Promise<T[]> {
  const result: T[] = [];
  if (isChunked) {
    const count = Math.max(0, chunkCount ?? 0);
    for (let i = 0; i < count; i++) {
      const chunk = await idbGet<T[]>(db, chunkKey(uid, part, i));
      if (Array.isArray(chunk)) {
        for (let j = 0; j < chunk.length; j++) {
          const item = chunk[j];
          onRecord(item);
          result.push(item);
        }
      }
      if ((i + 1) % 4 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return result;
  }

  // Legacy v1 single-key fallback (read sequentially, never in parallel across all tables).
  const legacy = await idbGet<T[]>(db, `${uid}:${part}`);
  if (Array.isArray(legacy)) {
    for (let j = 0; j < legacy.length; j++) {
      onRecord(legacy[j]);
      result.push(legacy[j]);
    }
  }
  return result;
}

export async function getLocalDatasetMetaFast(uid: string): Promise<{
  meta: LocalDatasetMeta;
  hasExactCounts: boolean;
}> {
  const loaded = memoryDatasets.get(uid);
  if (loaded) {
    loaded.meta.repairCount = loaded.repairs.length;
    loaded.meta.activationCount = loaded.activations.length;
    loaded.meta.replacementCount = loaded.replacements.length;
    memoryMetaCache.set(uid, loaded.meta);
    return { meta: loaded.meta, hasExactCounts: true };
  }

  const cachedMeta = memoryMetaCache.get(uid);
  if (cachedMeta) {
    const hasExactCounts =
      typeof cachedMeta.repairCount === "number" &&
      typeof cachedMeta.activationCount === "number" &&
      typeof cachedMeta.replacementCount === "number";
    return { meta: cachedMeta, hasExactCounts };
  }

  let inflight = metaLoadingPromises.get(uid);
  if (!inflight) {
    inflight = (async () => {
      const db = await openCacheDb();
      let meta = defaultLocalMeta();
      if (db) {
        const savedMeta = await idbGet<LocalDatasetMeta>(db, `${uid}:meta`);
        db.close();
        if (savedMeta && typeof savedMeta === "object") {
          const hasStoredCounts =
            typeof savedMeta.repairCount === "number" &&
            typeof savedMeta.activationCount === "number" &&
            typeof savedMeta.replacementCount === "number";
          const isEmptyV2 =
            savedMeta.storageVersion === 2 &&
            (savedMeta.repairChunks ?? 0) === 0 &&
            (savedMeta.activationChunks ?? 0) === 0 &&
            (savedMeta.replacementChunks ?? 0) === 0;
          meta = {
            ...defaultLocalMeta(),
            ...savedMeta,
            repairCount: hasStoredCounts ? savedMeta.repairCount : isEmptyV2 ? 0 : undefined,
            activationCount: hasStoredCounts ? savedMeta.activationCount : isEmptyV2 ? 0 : undefined,
            replacementCount: hasStoredCounts ? savedMeta.replacementCount : isEmptyV2 ? 0 : undefined,
          };
        }
      }
      memoryMetaCache.set(uid, meta);
      metaLoadingPromises.delete(uid);
      return meta;
    })();
    metaLoadingPromises.set(uid, inflight);
  }

  const meta = await inflight;
  const hasExactCounts =
    typeof meta.repairCount === "number" &&
    typeof meta.activationCount === "number" &&
    typeof meta.replacementCount === "number";
  return { meta, hasExactCounts };
}

export async function getLocalDataset(uid: string): Promise<LocalUserDataset> {
  const cached = memoryDatasets.get(uid);
  if (cached) return cached;

  const inflight = loadingPromises.get(uid);
  if (inflight) return inflight;

  const loadPromise = (async () => {
    const db = await openCacheDb();
    let repairs: LocalRepairRecord[] = [];
    let activations: LocalActivationRecord[] = [];
    let replacements: LocalReplacementRecord[] = [];
    let meta: LocalDatasetMeta = defaultLocalMeta();

    if (db) {
      const savedMeta = await idbGet<LocalDatasetMeta>(db, `${uid}:meta`);
      const isChunked = savedMeta?.storageVersion === 2;
      if (savedMeta && typeof savedMeta === "object") {
        meta = { ...defaultLocalMeta(), ...savedMeta };
      }

      const intern = createStringInterner();
      // Read tables sequentially to avoid simultaneous deserialization memory spikes.
      repairs = await loadTableFromIdb<LocalRepairRecord>(
        db,
        uid,
        "repairs",
        savedMeta?.repairChunks,
        isChunked,
        (r) => internRepairRecord(r, intern),
      );
      activations = await loadTableFromIdb<LocalActivationRecord>(
        db,
        uid,
        "activations",
        savedMeta?.activationChunks,
        isChunked,
        (a) => internActivationRecord(a, intern),
      );
      replacements = await loadTableFromIdb<LocalReplacementRecord>(
        db,
        uid,
        "replacements",
        savedMeta?.replacementChunks,
        isChunked,
        (r) => internReplacementRecord(r, intern),
      );

      const missingCounts =
        !savedMeta ||
        savedMeta.repairCount !== repairs.length ||
        savedMeta.activationCount !== activations.length ||
        savedMeta.replacementCount !== replacements.length;
      meta.repairCount = repairs.length;
      meta.activationCount = activations.length;
      meta.replacementCount = replacements.length;
      if (savedMeta && missingCounts) {
        // Backfill row counts into the tiny meta key so future startups never load chunks.
        await idbPutMany(db, [[`${uid}:meta`, meta]]);
      }

      db.close();
    }

    const dataset: LocalUserDataset = {
      repairs,
      activations,
      replacements,
      meta,
      repairDedupKeys: null,
      repairSourceRowKeys: null,
      activationDedupKeys: null,
      activationSourceRowKeys: null,
      replacementDedupKeys: null,
      replacementSourceRowKeys: null,
      dirtyFrom: { repairs: null, activations: null, replacements: null },
      dirtyParts: new Set(),
    };
    memoryDatasets.set(uid, dataset);
    memoryMetaCache.set(uid, meta);
    loadingPromises.delete(uid);
    return dataset;
  })();

  loadingPromises.set(uid, loadPromise);
  return loadPromise;
}

async function persistTableChunks<T>(
  db: IDBDatabase,
  uid: string,
  part: LocalTablePart,
  rows: T[],
  fromIndex: number,
  previousChunkCount: number,
): Promise<number> {
  const newChunkCount = Math.ceil(rows.length / IDB_CHUNK_SIZE);
  const startChunk = Math.max(0, Math.floor(fromIndex / IDB_CHUNK_SIZE));

  for (let c = startChunk; c < newChunkCount; c += IDB_CHUNKS_PER_TX) {
    const batch: [string, unknown][] = [];
    const end = Math.min(newChunkCount, c + IDB_CHUNKS_PER_TX);
    for (let idx = c; idx < end; idx++) {
      const slice = rows.slice(idx * IDB_CHUNK_SIZE, (idx + 1) * IDB_CHUNK_SIZE);
      batch.push([chunkKey(uid, part, idx), slice]);
    }
    await idbPutMany(db, batch);
    if (end < newChunkCount) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  // Delete obsolete tail chunks if the table shrunk (or was cleared).
  if (previousChunkCount > newChunkCount) {
    const obsoleteKeys: string[] = [];
    for (let idx = newChunkCount; idx < previousChunkCount; idx++) {
      obsoleteKeys.push(chunkKey(uid, part, idx));
    }
    await idbDeleteMany(db, obsoleteKeys);
  }

  return newChunkCount;
}

export function persistLocalDataset(uid: string): Promise<void> {
  const prev = persistQueues.get(uid) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const dataset = memoryDatasets.get(uid);
      if (!dataset || !dataset.dirtyParts.size) return;

      const dirtyParts = new Set(dataset.dirtyParts);
      const dirtyFrom = { ...dataset.dirtyFrom };
      dataset.dirtyParts.clear();
      dataset.dirtyFrom.repairs = null;
      dataset.dirtyFrom.activations = null;
      dataset.dirtyFrom.replacements = null;

      const db = await openCacheDb();
      if (!db) return;

      try {
        const wasLegacy = dataset.meta.storageVersion !== 2;

        if (dirtyParts.has("repairs") || (wasLegacy && dataset.repairs.length > 0)) {
          const from = wasLegacy ? 0 : (dirtyFrom.repairs ?? 0);
          dataset.meta.repairChunks = await persistTableChunks(
            db,
            uid,
            "repairs",
            dataset.repairs,
            from,
            dataset.meta.repairChunks ?? 0,
          );
        }

        if (dirtyParts.has("activations") || (wasLegacy && dataset.activations.length > 0)) {
          const from = wasLegacy ? 0 : (dirtyFrom.activations ?? 0);
          dataset.meta.activationChunks = await persistTableChunks(
            db,
            uid,
            "activations",
            dataset.activations,
            from,
            dataset.meta.activationChunks ?? 0,
          );
        }

        if (dirtyParts.has("replacements") || (wasLegacy && dataset.replacements.length > 0)) {
          const from = wasLegacy ? 0 : (dirtyFrom.replacements ?? 0);
          dataset.meta.replacementChunks = await persistTableChunks(
            db,
            uid,
            "replacements",
            dataset.replacements,
            from,
            dataset.meta.replacementChunks ?? 0,
          );
        }

        dataset.meta.storageVersion = 2;
        dataset.meta.repairCount = dataset.repairs.length;
        dataset.meta.activationCount = dataset.activations.length;
        dataset.meta.replacementCount = dataset.replacements.length;
        memoryMetaCache.set(uid, dataset.meta);
        await idbPutMany(db, [[`${uid}:meta`, dataset.meta]]);

        const tableChanged =
          dirtyParts.has("repairs") || dirtyParts.has("activations") || dirtyParts.has("replacements");
        if (tableChanged) {
          memoryMonthlyTablesCache.delete(uid);
          await idbDeleteMany(db, [`${uid}:monthlyTables`]);
        }

        if (wasLegacy) {
          await idbDeleteMany(db, [`${uid}:repairs`, `${uid}:activations`, `${uid}:replacements`]);
        }
      } finally {
        db.close();
      }
    });
  persistQueues.set(uid, next);
  return next;
}

export async function clearLocalDataset(uid: string, kind?: ImportKind): Promise<void> {
  const dataset = await getLocalDataset(uid);
  if (!kind || kind === "repair") {
    dataset.repairs = [];
    dataset.repairDedupKeys?.clear();
    dataset.repairSourceRowKeys?.clear();
    dataset.repairDedupKeys = null;
    dataset.repairSourceRowKeys = null;
    dataset.meta.nextRepairSeqId = 1;
    dataset.meta.repairUpdatedAt = null;
    dataset.meta.appendUpdatedAt = null;
    markTableDirty(dataset, "repairs", 0);
  }
  if (!kind || kind === "activation") {
    dataset.activations = [];
    dataset.activationDedupKeys?.clear();
    dataset.activationSourceRowKeys?.clear();
    dataset.activationDedupKeys = null;
    dataset.activationSourceRowKeys = null;
    dataset.meta.nextActivationSeqId = 1;
    dataset.meta.activationUpdatedAt = null;
    markTableDirty(dataset, "activations", 0);
  }
  if (!kind || kind === "replacement") {
    dataset.replacements = [];
    dataset.replacementDedupKeys?.clear();
    dataset.replacementSourceRowKeys?.clear();
    dataset.replacementDedupKeys = null;
    dataset.replacementSourceRowKeys = null;
    dataset.meta.nextReplacementSeqId = 1;
    dataset.meta.replacementUpdatedAt = null;
    markTableDirty(dataset, "replacements", 0);
  }

  // Recompute distinct models, orders, and byte size from remaining loaded rows.
  const models = new Set<string>();
  const orders = new Set<string>();
  let bytes = 0;
  for (const r of dataset.repairs) {
    if (r.model) models.add(r.model);
    bytes += estimateLocalRecordBytes(r);
  }
  for (const a of dataset.activations) {
    if (a.model) models.add(a.model);
    if (a.orders) orders.add(a.orders);
    bytes += estimateLocalRecordBytes(a);
  }
  for (const r of dataset.replacements) {
    bytes += estimateLocalRecordBytes(r);
  }
  dataset.meta.models = mergeLocalDistinctStrings([], models);
  dataset.meta.orders = mergeLocalDistinctStrings([], orders);
  dataset.meta.estimatedBytes = bytes;
  dataset.dirtyParts.add("meta");

  await persistLocalDataset(uid);
}

export async function loadCachedSnapshotFromIdb<T>(uid: string): Promise<T | null> {
  const db = await openCacheDb();
  if (!db) return null;
  const result = await idbGet<T>(db, `${uid}:snapshot`);
  db.close();
  return result ?? null;
}

export async function saveCachedSnapshotToIdb<T>(uid: string, entry: T): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await idbPutMany(db, [[`${uid}:snapshot`, entry]]);
  db.close();
}

export async function clearCachedSnapshotFromIdb(uid: string): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(`${uid}:snapshot`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  db.close();
}

export async function loadCachedMonthlyTables<T>(
  uid: string,
  expectedRevisionKey: string,
): Promise<T | null> {
  const mem = memoryMonthlyTablesCache.get(uid);
  if (mem && mem.revisionKey === expectedRevisionKey) {
    return mem.tables as T;
  }
  const db = await openCacheDb();
  if (!db) return null;
  const stored = await idbGet<CachedMonthlyTablesEntry>(db, `${uid}:monthlyTables`);
  db.close();
  if (stored && stored.revisionKey === expectedRevisionKey && stored.tables) {
    memoryMonthlyTablesCache.set(uid, stored);
    return stored.tables as T;
  }
  return null;
}

export async function saveCachedMonthlyTables<T>(
  uid: string,
  revisionKey: string,
  tables: T,
): Promise<void> {
  const entry: CachedMonthlyTablesEntry = { revisionKey, tables };
  memoryMonthlyTablesCache.set(uid, entry);
  const db = await openCacheDb();
  if (!db) return;
  await idbPutMany(db, [[`${uid}:monthlyTables`, entry]]);
  db.close();
}

export function clearMemoryMonthlyTablesCache(uid: string): void {
  memoryMonthlyTablesCache.delete(uid);
}
