import { isRepairWorkbook } from "./repair-folders";

export type LocalLocationKind = "repair" | "activation" | "replacement" | "releaseDates";
export type LocalLocationTarget = "folder" | "file";

export type SavedLocalLocation = {
  path: string;
  updatedAt: string;
  handleName?: string;
};

export type SavedLocalLocationMap = Record<
  LocalLocationKind,
  {
    folder: SavedLocalLocation | null;
    file: SavedLocalLocation | null;
  }
>;

export type StoredLocalLocationEntry = SavedLocalLocation & {
  handle?: FileSystemHandle | null;
};

const IDB_NAME = "product-database-drive-v1";
const IDB_STORE = "datasets";
const IDB_VERSION = 1;
const LS_PREFIX = "pd:local-location:v1";

type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: "read" | "readwrite";
    startIn?: FileSystemHandle | string;
  }) => Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker?: (options?: {
    id?: string;
    multiple?: boolean;
    startIn?: FileSystemHandle | string;
    types?: { description?: string; accept: Record<string, string[]> }[];
  }) => Promise<FileSystemFileHandle[]>;
};

type PermissionCapableHandle = FileSystemHandle & {
  queryPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: { mode?: "read" | "readwrite" }) => Promise<PermissionState>;
};

export function emptyLocalLocationMap(): SavedLocalLocationMap {
  return {
    repair: { folder: null, file: null },
    activation: { folder: null, file: null },
    replacement: { folder: null, file: null },
    releaseDates: { folder: null, file: null },
  };
}

export function normalizeLocalPathInput(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return "";
  // Strip wrapping quotes added by Windows Explorer "Copy as path" or macOS terminals.
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\//i, "");
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep original if malformed percent encoding.
    }
    if (/^\/[a-zA-Z]:\//.test(cleaned)) {
      cleaned = cleaned.slice(1).replace(/\//g, "\\");
    }
  }
  return cleaned.slice(0, 1500);
}

export function extractParentDirectoryPath(filePath: string): string {
  const normalized = normalizeLocalPathInput(filePath);
  if (!normalized) return "";
  const lastSlash = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  if (lastSlash <= 0) return normalized;
  return normalized.slice(0, lastSlash);
}

type WellKnownDirectory = "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos";

export function extractPathBasename(rawPath: string): string {
  const normalized = normalizeLocalPathInput(rawPath).replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const lastSlash = Math.max(normalized.lastIndexOf("\\"), normalized.lastIndexOf("/"));
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

export function inferWellKnownStartIn(rawPath?: string | null): WellKnownDirectory | undefined {
  const normalized = normalizeLocalPathInput(rawPath ?? "").toLowerCase();
  if (!normalized) return undefined;
  const segments = normalized.split(/[\\/]+/).filter(Boolean);
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg === "downloads" || seg === "download") return "downloads";
    if (seg === "documents" || seg === "my documents") return "documents";
    if (seg === "desktop") return "desktop";
    if (seg === "pictures" || seg === "my pictures") return "pictures";
    if (seg === "videos" || seg === "my videos" || seg === "movies") return "videos";
    if (seg === "music" || seg === "my music") return "music";
  }
  return undefined;
}

function lsKey(uid: string, kind: LocalLocationKind, target: LocalLocationTarget): string {
  return `${LS_PREFIX}:${uid}:${kind}:${target}`;
}

function idbKey(uid: string, kind: LocalLocationKind, target: LocalLocationTarget): string {
  return `${uid}:localLocation:${kind}:${target}`;
}

function openLocationDb(): Promise<IDBDatabase | null> {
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

function idbPut(db: IDBDatabase, key: string, value: unknown): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function idbDelete(db: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

const allKinds: readonly LocalLocationKind[] = ["repair", "activation", "replacement", "releaseDates"];
const allTargets: readonly LocalLocationTarget[] = ["folder", "file"];
const EMPTY_LOCAL_LOCATION_MAP: SavedLocalLocationMap = emptyLocalLocationMap();
const snapshotCache = new Map<string, SavedLocalLocationMap>();
const handleCache = new Map<string, FileSystemHandle | null>();
const locationListeners = new Set<() => void>();

function notifyLocalLocationsChanged(uid: string): void {
  snapshotCache.delete(uid);
  for (const listener of locationListeners) {
    listener();
  }
}

export function subscribeLocalLocations(listener: () => void): () => void {
  locationListeners.add(listener);
  return () => {
    locationListeners.delete(listener);
  };
}

export function getSavedLocalLocationsSnapshot(uid: string | null | undefined): SavedLocalLocationMap {
  if (!uid || typeof window === "undefined") return EMPTY_LOCAL_LOCATION_MAP;
  const cached = snapshotCache.get(uid);
  if (cached) return cached;
  const loaded = loadSavedLocalLocationsSync(uid);
  snapshotCache.set(uid, loaded);
  return loaded;
}

export function getServerLocalLocationsSnapshot(): SavedLocalLocationMap {
  return EMPTY_LOCAL_LOCATION_MAP;
}

export function loadSavedLocalLocationsSync(uid: string): SavedLocalLocationMap {
  const map = emptyLocalLocationMap();
  if (typeof window === "undefined" || !uid) return map;
  for (const kind of allKinds) {
    for (const target of allTargets) {
      try {
        const raw = window.localStorage.getItem(lsKey(uid, kind, target));
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Partial<SavedLocalLocation>;
        if (typeof parsed.path === "string" && parsed.path.trim()) {
          map[kind][target] = {
            path: parsed.path,
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
            handleName: typeof parsed.handleName === "string" ? parsed.handleName : undefined,
          };
        }
      } catch {
        // Ignore corrupt localStorage entry.
      }
    }
  }
  return map;
}

export async function preloadLocalLocationHandles(uid: string): Promise<void> {
  if (!uid) return;
  const db = await openLocationDb();
  if (!db) return;
  try {
    for (const kind of allKinds) {
      for (const target of allTargets) {
        const key = idbKey(uid, kind, target);
        const entry = await idbGet<StoredLocalLocationEntry>(db, key);
        handleCache.set(key, entry?.handle ?? null);
      }
    }
  } finally {
    db.close();
  }
}

export async function loadSavedLocalLocationEntry(
  uid: string,
  kind: LocalLocationKind,
  target: LocalLocationTarget,
): Promise<StoredLocalLocationEntry | null> {
  if (!uid) return null;
  const key = idbKey(uid, kind, target);
  const db = await openLocationDb();
  if (db) {
    const entry = await idbGet<StoredLocalLocationEntry>(db, key);
    db.close();
    if (entry && typeof entry.path === "string") {
      handleCache.set(key, entry.handle ?? null);
      return entry;
    }
  }
  const syncMap = loadSavedLocalLocationsSync(uid);
  const fallback = syncMap[kind][target];
  return fallback ? { ...fallback, handle: handleCache.get(key) ?? null } : null;
}

function handleMatchesPath(handleName: string | undefined, path: string): boolean {
  if (!handleName) return false;
  const base = extractPathBasename(path);
  return Boolean(base) && base.toLowerCase() === handleName.toLowerCase();
}

export function saveDefaultLocalLocationSync(
  uid: string,
  kind: LocalLocationKind,
  target: LocalLocationTarget,
  path: string,
  handle?: FileSystemHandle | null,
): SavedLocalLocation | null {
  if (!uid) return null;
  const cleaned = normalizeLocalPathInput(path);
  const key = idbKey(uid, kind, target);

  if (!cleaned && !handle) {
    handleCache.set(key, null);
    try {
      window.localStorage.removeItem(lsKey(uid, kind, target));
    } catch {
      // Ignore.
    }
    notifyLocalLocationsChanged(uid);
    void (async () => {
      const db = await openLocationDb();
      if (db) {
        await idbDelete(db, key);
        db.close();
      }
    })();
    return null;
  }

  const resolvedPath = cleaned || handle?.name || "";
  const existingCachedHandle = handleCache.get(key) ?? null;
  let nextHandle: FileSystemHandle | null;
  if (handle !== undefined) {
    nextHandle = handle;
  } else if (existingCachedHandle && handleMatchesPath(existingCachedHandle.name, resolvedPath)) {
    nextHandle = existingCachedHandle;
  } else {
    // Path changed to a different folder/file: drop stale handle so pickers don't jump to the old location.
    nextHandle = null;
  }

  handleCache.set(key, nextHandle);
  const entry: SavedLocalLocation = {
    path: resolvedPath,
    updatedAt: new Date().toISOString(),
    handleName: nextHandle?.name,
  };

  try {
    window.localStorage.setItem(lsKey(uid, kind, target), JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors.
  }
  notifyLocalLocationsChanged(uid);

  void (async () => {
    const db = await openLocationDb();
    if (!db) return;
    try {
      let persistedHandle = nextHandle;
      if (handle === undefined && !persistedHandle) {
        const existing = await idbGet<StoredLocalLocationEntry>(db, key);
        if (existing?.handle && handleMatchesPath(existing.handle.name, resolvedPath)) {
          persistedHandle = existing.handle;
          handleCache.set(key, persistedHandle);
          const updated: SavedLocalLocation = { ...entry, handleName: persistedHandle.name };
          try {
            window.localStorage.setItem(lsKey(uid, kind, target), JSON.stringify(updated));
          } catch {
            // Ignore.
          }
          notifyLocalLocationsChanged(uid);
        }
      }
      await idbPut(db, key, { ...entry, handleName: persistedHandle?.name, handle: persistedHandle });
    } finally {
      db.close();
    }
  })();

  return entry;
}

export async function saveDefaultLocalLocation(
  uid: string,
  kind: LocalLocationKind,
  target: LocalLocationTarget,
  path: string,
  handle?: FileSystemHandle | null,
): Promise<SavedLocalLocation | null> {
  if (!uid) return null;
  const cleaned = normalizeLocalPathInput(path);
  const key = idbKey(uid, kind, target);
  if (!cleaned && !handle) {
    await clearDefaultLocalLocation(uid, kind, target);
    return null;
  }

  const resolvedPath = cleaned || handle?.name || "";
  const db = await openLocationDb();
  let resolvedHandle: FileSystemHandle | null = null;
  if (handle !== undefined) {
    resolvedHandle = handle;
  } else {
    const cached = handleCache.get(key) ?? null;
    if (cached && handleMatchesPath(cached.name, resolvedPath)) {
      resolvedHandle = cached;
    } else if (db) {
      const existing = await idbGet<StoredLocalLocationEntry>(db, key);
      if (existing?.handle && handleMatchesPath(existing.handle.name, resolvedPath)) {
        resolvedHandle = existing.handle;
      }
    }
  }

  handleCache.set(key, resolvedHandle);
  const entry: SavedLocalLocation = {
    path: resolvedPath,
    updatedAt: new Date().toISOString(),
    handleName: resolvedHandle?.name,
  };

  try {
    window.localStorage.setItem(lsKey(uid, kind, target), JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors.
  }

  if (db) {
    await idbPut(db, key, { ...entry, handle: resolvedHandle });
    db.close();
  }

  notifyLocalLocationsChanged(uid);
  return entry;
}

export async function clearDefaultLocalLocation(
  uid: string,
  kind: LocalLocationKind,
  target: LocalLocationTarget,
): Promise<void> {
  if (!uid) return;
  const key = idbKey(uid, kind, target);
  handleCache.set(key, null);
  try {
    window.localStorage.removeItem(lsKey(uid, kind, target));
  } catch {
    // Ignore.
  }
  const db = await openLocationDb();
  if (db) {
    await idbDelete(db, key);
    db.close();
  }
  notifyLocalLocationsChanged(uid);
}

export function canUseNativeFileSystemPicker(): boolean {
  if (typeof window === "undefined") return false;
  try {
    if (window.self !== window.top) return false;
  } catch {
    return false;
  }
  const win = window as DirectoryPickerWindow;
  return typeof win.showDirectoryPicker === "function" && typeof win.showOpenFilePicker === "function";
}

function copyViaExecCommand(text: string): boolean {
  if (typeof document === "undefined" || !text) return false;
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const container = activeElement?.closest("dialog[open]") ?? document.body;
  if (!container) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  container.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    container.removeChild(textarea);
    activeElement?.focus?.({ preventScroll: true });
  }
}

export function copyPathToClipboardSync(text: string): boolean {
  if (!text) return false;
  const copied = copyViaExecCommand(text);
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {
      // execCommand fallback already attempted.
    });
  }
  return copied;
}

export async function copyPathToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand copy fallback (works inside cross-origin iframes).
    }
  }
  return copyViaExecCommand(text);
}

export async function readClipboardText(): Promise<string> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
    throw new Error("Browser clipboard read is blocked here. Click inside the box and press Ctrl+V (or Cmd+V).");
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    throw new Error("Clipboard permission was denied. Click inside the box and press Ctrl+V (or Cmd+V).");
  }
}

async function ensureHandleReadPermission(handle: FileSystemHandle): Promise<boolean> {
  const permHandle = handle as PermissionCapableHandle;
  if (typeof permHandle.queryPermission === "function") {
    const status = await permHandle.queryPermission({ mode: "read" });
    if (status === "granted") return true;
  }
  if (typeof permHandle.requestPermission === "function") {
    const status = await permHandle.requestPermission({ mode: "read" });
    return status === "granted";
  }
  return true;
}

type DirectoryWithValues = FileSystemDirectoryHandle & {
  values: () => AsyncIterable<FileSystemHandle>;
};

export async function readDirectoryHandleWorkbooks(
  dirHandle: FileSystemDirectoryHandle,
): Promise<{ path: string; files: { path: string; file: File }[] }[]> {
  const granted = await ensureHandleReadPermission(dirHandle);
  if (!granted) {
    throw new Error("Permission to read the remembered local folder was not granted.");
  }

  const rootName = dirHandle.name || "Selected folder";
  const folders: { path: string; files: { path: string; file: File }[] }[] = [];
  const rootFiles: { path: string; file: File }[] = [];

  for await (const entry of (dirHandle as DirectoryWithValues).values()) {
    if (entry.kind === "file") {
      const file = await (entry as FileSystemFileHandle).getFile();
      if (isRepairWorkbook(file)) {
        rootFiles.push({ path: `${rootName}/${file.name}`, file });
      }
    } else if (entry.kind === "directory") {
      const subFiles: { path: string; file: File }[] = [];
      const subPath = `${rootName}/${entry.name}`;
      for await (const child of (entry as DirectoryWithValues).values()) {
        if (child.kind !== "file") continue;
        const file = await (child as FileSystemFileHandle).getFile();
        if (isRepairWorkbook(file)) {
          subFiles.push({ path: `${subPath}/${file.name}`, file });
        }
      }
      if (subFiles.length) {
        subFiles.sort((a, b) => a.path.localeCompare(b.path));
        folders.push({ path: subPath, files: subFiles });
      }
    }
  }

  if (rootFiles.length) {
    rootFiles.sort((a, b) => a.path.localeCompare(b.path));
    folders.unshift({ path: rootName, files: rootFiles });
  }
  folders.sort((a, b) => a.path.localeCompare(b.path));
  return folders;
}

export async function pickNativeFolderWithMemory(
  uid: string,
  kind: LocalLocationKind,
  explicitPath?: string,
): Promise<{
  folders: { path: string; files: { path: string; file: File }[] }[];
  saved: SavedLocalLocation | null;
} | null> {
  if (!canUseNativeFileSystemPicker()) return null;
  const win = window as DirectoryPickerWindow;
  const key = idbKey(uid, kind, "folder");
  const syncPath = explicitPath ?? getSavedLocalLocationsSnapshot(uid)[kind].folder?.path ?? "";
  let cachedHandle = handleCache.has(key) ? (handleCache.get(key) ?? null) : undefined;
  if (cachedHandle === undefined && !explicitPath) {
    const loaded = await loadSavedLocalLocationEntry(uid, kind, "folder");
    cachedHandle = loaded?.handle ?? null;
  }

  const usableHandle =
    cachedHandle && (!explicitPath || handleMatchesPath(cachedHandle.name, explicitPath))
      ? cachedHandle
      : null;
  const startIn: FileSystemHandle | WellKnownDirectory | undefined =
    usableHandle ?? inferWellKnownStartIn(syncPath);

  try {
    const dirHandle = await win.showDirectoryPicker!({
      id: `pd-${kind}-folder`,
      mode: "read",
      ...(startIn ? { startIn } : {}),
    });
    const folders = await readDirectoryHandleWorkbooks(dirHandle);
    const keepFullPath = syncPath && handleMatchesPath(dirHandle.name, syncPath);
    const saved = await saveDefaultLocalLocation(
      uid,
      kind,
      "folder",
      keepFullPath ? syncPath : dirHandle.name,
      dirHandle,
    );
    return { folders, saved };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return { folders: [], saved: null };
    }
    return null;
  }
}

export async function pickNativeFileWithMemory(
  uid: string,
  kind: LocalLocationKind,
  explicitPath?: string,
): Promise<{ file: File | null; saved: SavedLocalLocation | null } | null> {
  if (!canUseNativeFileSystemPicker()) return null;
  const win = window as DirectoryPickerWindow;
  const key = idbKey(uid, kind, "file");
  const syncPath = explicitPath ?? getSavedLocalLocationsSnapshot(uid)[kind].file?.path ?? "";
  let cachedHandle = handleCache.has(key) ? (handleCache.get(key) ?? null) : undefined;
  if (cachedHandle === undefined && !explicitPath) {
    const loaded = await loadSavedLocalLocationEntry(uid, kind, "file");
    cachedHandle = loaded?.handle ?? null;
  }

  const usableHandle =
    cachedHandle && (!explicitPath || handleMatchesPath(cachedHandle.name, explicitPath))
      ? cachedHandle
      : null;
  const startIn: FileSystemHandle | WellKnownDirectory | undefined =
    usableHandle ?? inferWellKnownStartIn(syncPath);

  try {
    const handles = await win.showOpenFilePicker!({
      id: `pd-${kind}-file`,
      multiple: false,
      ...(startIn ? { startIn } : {}),
      types: [
        {
          description: "Excel workbooks",
          accept: {
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx", ".xlsm", ".xlsb", ".xls"],
          },
        },
      ],
    });
    const handle = handles[0];
    if (!handle) return { file: null, saved: null };
    const file = await handle.getFile();
    const keepFullPath = syncPath && handleMatchesPath(file.name, syncPath);
    const saved = await saveDefaultLocalLocation(
      uid,
      kind,
      "file",
      keepFullPath ? syncPath : file.name,
      handle,
    );
    return { file, saved };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return { file: null, saved: null };
    }
    return null;
  }
}

export async function reopenSavedHandleForFolder(
  uid: string,
  kind: LocalLocationKind,
): Promise<{ path: string; files: { path: string; file: File }[] }[] | null> {
  const existing = await loadSavedLocalLocationEntry(uid, kind, "folder");
  if (!existing?.handle || existing.handle.kind !== "directory") return null;
  return readDirectoryHandleWorkbooks(existing.handle as FileSystemDirectoryHandle);
}

export async function reopenSavedHandleForFile(
  uid: string,
  kind: LocalLocationKind,
): Promise<File | null> {
  const existing = await loadSavedLocalLocationEntry(uid, kind, "file");
  if (!existing?.handle || existing.handle.kind !== "file") return null;
  const fileHandle = existing.handle as FileSystemFileHandle;
  const granted = await ensureHandleReadPermission(fileHandle);
  if (!granted) {
    throw new Error("Permission to read the remembered local file was not granted.");
  }
  return fileHandle.getFile();
}
