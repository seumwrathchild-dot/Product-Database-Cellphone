const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
const GOOGLE_SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export class DriveAuthError extends Error {
  constructor(message = "Google Drive permission expired or is required. Connect Google Drive and try again.") {
    super(message);
    this.name = "DriveAuthError";
  }
}

export type DriveWorkbookFile = {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime: number;
  exportAsXlsx: boolean;
};

export type DriveFolderEntry = {
  path: string;
  files: { driveFile: DriveWorkbookFile; path: string }[];
};

type RawDriveFile = {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  shortcutDetails?: {
    targetId?: string;
    targetMimeType?: string;
  };
};

export function isSupportedDriveWorkbook(file: Pick<RawDriveFile, "name" | "mimeType">): boolean {
  if (file.mimeType === GOOGLE_SHEET_MIME) return !file.name.startsWith("~$");
  return /\.(xlsx|xlsm|xlsb|xls)$/i.test(file.name) && !file.name.startsWith("~$");
}

export function extractDriveFolderId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z0-9_-]{10,128}$/.test(trimmed)) return trimmed;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "drive.google.com" && host !== "docs.google.com") return null;

    const folderMatch = parsed.pathname.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    if (folderMatch?.[1]) return folderMatch[1];

    const idParam = parsed.searchParams.get("id");
    if (idParam && /^[a-zA-Z0-9_-]{10,128}$/.test(idParam)) return idParam;
    return null;
  } catch {
    return null;
  }
}

export function extractDriveFileOrFolderId(input: string): string | null {
  const folderId = extractDriveFolderId(input);
  if (folderId) return folderId;

  const trimmed = input.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "drive.google.com" && host !== "docs.google.com") return null;

    const fileMatch = parsed.pathname.match(/\/(?:file|spreadsheets)\/d\/([a-zA-Z0-9_-]+)/);
    if (fileMatch?.[1]) return fileMatch[1];

    const genericD = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (genericD?.[1]) return genericD[1];

    return null;
  } catch {
    return null;
  }
}

async function driveJson<T>(url: string, accessToken: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (response.status === 401) {
    throw new DriveAuthError();
  }
  if (!response.ok) {
    let reason = "";
    try {
      const body = (await response.json()) as { error?: { message?: string; errors?: { reason?: string }[] } };
      reason = body.error?.message ?? "";
      const errorReason = body.error?.errors?.[0]?.reason ?? "";
      if (response.status === 403 && (errorReason === "insufficientPermissions" || errorReason === "authError")) {
        throw new DriveAuthError("Google Drive read permission was not granted. Please reconnect Google Drive.");
      }
    } catch (inner) {
      if (inner instanceof DriveAuthError) throw inner;
    }
    if (response.status === 404) {
      throw new Error("That Google Drive folder could not be found, or your Google account does not have access to it.");
    }
    if (response.status === 403) {
      throw new Error(reason || "Your Google account does not have permission to read that Google Drive folder.");
    }
    throw new Error(reason || `Google Drive request failed (${response.status}).`);
  }
  return (await response.json()) as T;
}

async function listDirectChildren(folderId: string, accessToken: string, signal?: AbortSignal): Promise<RawDriveFile[]> {
  const escapedId = folderId.replace(/'/g, "\\'");
  const results: RawDriveFile[] = [];
  let pageToken: string | undefined;

  do {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const params = new URLSearchParams({
      q: `'${escapedId}' in parents and trashed = false`,
      fields: "nextPageToken, files(id, name, mimeType, size, modifiedTime, shortcutDetails(targetId, targetMimeType))",
      pageSize: "1000",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
      orderBy: "name_natural",
    });
    if (pageToken) params.set("pageToken", pageToken);

    const data = await driveJson<{ files?: RawDriveFile[]; nextPageToken?: string }>(
      `${DRIVE_API_BASE}?${params.toString()}`,
      accessToken,
      signal,
    );
    if (data.files?.length) results.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken);

  return results;
}

function resolveTarget(item: RawDriveFile): { id: string; mimeType: string; name: string } {
  if (item.mimeType === SHORTCUT_MIME && item.shortcutDetails?.targetId && item.shortcutDetails?.targetMimeType) {
    return {
      id: item.shortcutDetails.targetId,
      mimeType: item.shortcutDetails.targetMimeType,
      name: item.name,
    };
  }
  return { id: item.id, mimeType: item.mimeType, name: item.name };
}

function toDriveWorkbook(item: RawDriveFile): DriveWorkbookFile | null {
  const resolved = resolveTarget(item);
  if (!isSupportedDriveWorkbook({ name: resolved.name, mimeType: resolved.mimeType })) return null;
  const exportAsXlsx = resolved.mimeType === GOOGLE_SHEET_MIME;
  const displayName = exportAsXlsx && !/\.xlsx$/i.test(resolved.name) ? `${resolved.name}.xlsx` : resolved.name;
  const parsedSize = Number(item.size ?? 0);
  const parsedTime = item.modifiedTime ? Date.parse(item.modifiedTime) : 0;
  return {
    id: resolved.id,
    name: displayName,
    mimeType: exportAsXlsx ? XLSX_MIME : resolved.mimeType,
    size: Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0,
    modifiedTime: Number.isFinite(parsedTime) ? parsedTime : 0,
    exportAsXlsx,
  };
}

export async function listDriveRepairFolders(
  folderUrlOrId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<{ rootName: string; folders: DriveFolderEntry[] }> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const rawFolderId = extractDriveFolderId(folderUrlOrId);
  if (!rawFolderId) {
    throw new Error("Enter a valid Google Drive folder link (for example https://drive.google.com/drive/folders/...).");
  }

  const rootMetaParams = new URLSearchParams({
    fields: "id, name, mimeType, shortcutDetails(targetId, targetMimeType)",
    supportsAllDrives: "true",
  });
  const rootMeta = await driveJson<RawDriveFile>(
    `${DRIVE_API_BASE}/${encodeURIComponent(rawFolderId)}?${rootMetaParams.toString()}`,
    accessToken,
    signal,
  );
  const resolvedRoot = resolveTarget(rootMeta);
  if (resolvedRoot.mimeType !== FOLDER_MIME) {
    throw new Error("The selected Google Drive link points to a file instead of a folder.");
  }

  const rootName = resolvedRoot.name.trim() || "Google Drive";
  const topChildren = await listDirectChildren(resolvedRoot.id, accessToken, signal);

  const folders: DriveFolderEntry[] = [];
  const rootWorkbooks: { driveFile: DriveWorkbookFile; path: string }[] = [];
  const subFolders: { id: string; name: string }[] = [];

  for (const child of topChildren) {
    const resolved = resolveTarget(child);
    if (resolved.mimeType === FOLDER_MIME) {
      subFolders.push({ id: resolved.id, name: resolved.name });
      continue;
    }
    const workbook = toDriveWorkbook(child);
    if (workbook) {
      rootWorkbooks.push({ driveFile: workbook, path: `${rootName}/${workbook.name}` });
    }
  }

  if (rootWorkbooks.length) {
    folders.push({
      path: rootName,
      files: rootWorkbooks.sort((a, b) => a.path.localeCompare(b.path)),
    });
  }

  // Fetch immediate child subfolders in parallel batches (matching Add Folders' 2-level rule).
  const concurrency = 6;
  for (let i = 0; i < subFolders.length; i += concurrency) {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const slice = subFolders.slice(i, i + concurrency);
    const results = await Promise.all(
      slice.map(async (sub) => {
        const children = await listDirectChildren(sub.id, accessToken, signal);
        const folderPath = `${rootName}/${sub.name}`;
        const files: { driveFile: DriveWorkbookFile; path: string }[] = [];
        for (const child of children) {
          const workbook = toDriveWorkbook(child);
          if (workbook) {
            files.push({ driveFile: workbook, path: `${folderPath}/${workbook.name}` });
          }
        }
        return files.length
          ? { path: folderPath, files: files.sort((a, b) => a.path.localeCompare(b.path)) }
          : null;
      }),
    );
    for (const entry of results) {
      if (entry) folders.push(entry);
    }
  }

  folders.sort((a, b) => a.path.localeCompare(b.path));
  return { rootName, folders };
}

export async function downloadDriveWorkbook(
  driveFile: DriveWorkbookFile,
  accessToken: string,
  signal?: AbortSignal,
): Promise<File> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const url = driveFile.exportAsXlsx
    ? `${DRIVE_API_BASE}/${encodeURIComponent(driveFile.id)}/export?mimeType=${encodeURIComponent(XLSX_MIME)}`
    : `${DRIVE_API_BASE}/${encodeURIComponent(driveFile.id)}?alt=media&supportsAllDrives=true`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  });
  if (response.status === 401) {
    throw new DriveAuthError();
  }
  if (!response.ok) {
    throw new Error(`Could not download ${driveFile.name} from Google Drive (${response.status}).`);
  }
  const buffer = await response.arrayBuffer();
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  return new File([buffer], driveFile.name, {
    type: driveFile.mimeType || XLSX_MIME,
    lastModified: driveFile.modifiedTime || Date.now(),
  });
}

export type DriveWorkbookSource =
  | { kind: "file"; file: DriveWorkbookFile }
  | { kind: "folder"; rootName: string; files: { driveFile: DriveWorkbookFile; path: string }[] };

export async function resolveDriveWorkbookSource(
  urlOrId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<DriveWorkbookSource> {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const rawId = extractDriveFileOrFolderId(urlOrId);
  if (!rawId) {
    throw new Error(
      "Enter a valid Google Drive file, Google Sheet, or folder link.",
    );
  }

  const metaParams = new URLSearchParams({
    fields: "id, name, mimeType, size, modifiedTime, shortcutDetails(targetId, targetMimeType)",
    supportsAllDrives: "true",
  });
  const meta = await driveJson<RawDriveFile>(
    `${DRIVE_API_BASE}/${encodeURIComponent(rawId)}?${metaParams.toString()}`,
    accessToken,
    signal,
  );
  const resolved = resolveTarget(meta);

  if (resolved.mimeType === FOLDER_MIME) {
    const listing = await listDriveRepairFolders(resolved.id, accessToken, signal);
    const files = listing.folders
      .flatMap((folder) => folder.files)
      .sort((a, b) => a.path.localeCompare(b.path));
    return { kind: "folder", rootName: listing.rootName, files };
  }

  const workbook = toDriveWorkbook(meta);
  if (!workbook) {
    throw new Error(
      "The selected Google Drive link is not an Excel workbook (.xlsx, .xlsm, .xlsb, .xls) or Google Sheet.",
    );
  }
  return { kind: "file", file: workbook };
}

export type DriveSnapshotFileMeta = {
  id: string;
  name: string;
  size: number;
  modifiedTime: string | null;
};

export async function createDriveFolder(
  name: string,
  accessToken: string,
): Promise<{ id: string; name: string; url: string }> {
  const response = await fetch(`${DRIVE_API_BASE}?fields=id,name&supportsAllDrives=true`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: name.trim() || "Product Database Snapshots",
      mimeType: FOLDER_MIME,
    }),
  });
  if (response.status === 401) throw new DriveAuthError();
  if (response.status === 403) {
    throw new DriveAuthError("Google Drive write permission is required to create the snapshot folder. Please reconnect Google Drive.");
  }
  if (!response.ok) {
    throw new Error(`Could not create Google Drive snapshot folder (${response.status}).`);
  }
  const created = (await response.json()) as { id: string; name: string };
  return {
    id: created.id,
    name: created.name,
    url: `https://drive.google.com/drive/folders/${created.id}`,
  };
}

export async function listDriveSnapshotFiles(
  folderUrlOrId: string,
  accessToken: string,
): Promise<{ folderId: string; folderName: string; files: DriveSnapshotFileMeta[] }> {
  const rawFolderId = extractDriveFolderId(folderUrlOrId);
  if (!rawFolderId) {
    throw new Error("Enter a valid Google Drive snapshot folder link.");
  }

  const rootMetaParams = new URLSearchParams({
    fields: "id, name, mimeType, shortcutDetails(targetId, targetMimeType)",
    supportsAllDrives: "true",
  });
  const rootMeta = await driveJson<RawDriveFile>(
    `${DRIVE_API_BASE}/${encodeURIComponent(rawFolderId)}?${rootMetaParams.toString()}`,
    accessToken,
  );
  const resolvedRoot = resolveTarget(rootMeta);
  if (resolvedRoot.mimeType !== FOLDER_MIME) {
    throw new Error("The snapshot link points to a file instead of a folder.");
  }

  const escapedId = resolvedRoot.id.replace(/'/g, "\\'");
  const params = new URLSearchParams({
    q: `'${escapedId}' in parents and trashed = false and mimeType != '${FOLDER_MIME}'`,
    fields: "files(id, name, mimeType, size, modifiedTime)",
    pageSize: "100",
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
    orderBy: "modifiedTime desc",
  });

  const data = await driveJson<{ files?: RawDriveFile[] }>(
    `${DRIVE_API_BASE}?${params.toString()}`,
    accessToken,
  );
  const files: DriveSnapshotFileMeta[] = (data.files ?? [])
    .filter((file) => /\.json$/i.test(file.name))
    .map((file) => ({
      id: file.id,
      name: file.name,
      size: Number(file.size ?? 0) || 0,
      modifiedTime: file.modifiedTime ?? null,
    }));

  return {
    folderId: resolvedRoot.id,
    folderName: resolvedRoot.name.trim() || "Snapshots",
    files,
  };
}

export async function downloadDriveSnapshotJson(
  fileId: string,
  accessToken: string,
): Promise<unknown> {
  const response = await fetch(
    `${DRIVE_API_BASE}/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  if (response.status === 401) throw new DriveAuthError();
  if (!response.ok) {
    throw new Error(`Could not download snapshot from Google Drive (${response.status}).`);
  }
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("The selected Google Drive file does not contain valid JSON.");
  }
}

export async function uploadDriveSnapshotJson(
  folderUrlOrId: string,
  fileName: string,
  payload: unknown,
  accessToken: string,
  existingFileId?: string,
): Promise<DriveSnapshotFileMeta> {
  const folderId = extractDriveFolderId(folderUrlOrId);
  if (!folderId) {
    throw new Error("Configure a valid separate Google Drive snapshot folder link first.");
  }

  const metadata = existingFileId
    ? { name: fileName, mimeType: "application/json" }
    : { name: fileName, mimeType: "application/json", parents: [folderId] };
  const jsonBody = JSON.stringify(payload);
  const boundary = `pd_snapshot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const multipartBody = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    jsonBody,
    `--${boundary}--`,
    "",
  ].join("\r\n");

  const uploadUrl = existingFileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,name,size,modifiedTime&supportsAllDrives=true`
    : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,modifiedTime&supportsAllDrives=true";

  const response = await fetch(uploadUrl, {
    method: existingFileId ? "PATCH" : "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
  });

  if (response.status === 401) throw new DriveAuthError();
  if (response.status === 403) {
    throw new DriveAuthError(
      "Google Drive write permission is required to save snapshots. Reconnect Google Drive and allow file access.",
    );
  }
  if (!response.ok) {
    let message = "";
    try {
      const errBody = (await response.json()) as { error?: { message?: string } };
      message = errBody.error?.message ?? "";
    } catch {
      // Ignore parse failure.
    }
    throw new Error(message || `Could not save snapshot to Google Drive (${response.status}).`);
  }

  const saved = (await response.json()) as {
    id: string;
    name: string;
    size?: string;
    modifiedTime?: string;
  };
  return {
    id: saved.id,
    name: saved.name,
    size: Number(saved.size ?? jsonBody.length) || jsonBody.length,
    modifiedTime: saved.modifiedTime ?? new Date().toISOString(),
  };
}
