export type RepairFolder = {
  path: string;
  files: { file: File; path: string }[];
};

export function isRepairWorkbook(file: File) {
  return /\.(xlsx|xlsm|xlsb|xls)$/i.test(file.name) && !file.name.startsWith("~$");
}

export function groupRepairFolders(files: Iterable<File>): RepairFolder[] {
  const folders = new Map<string, RepairFolder>();
  for (const file of files) {
    if (!isRepairWorkbook(file)) continue;
    const path = file.webkitRelativePath;
    const parts = path.split("/");
    // Accept the selected folder itself and its immediate children.
    if (parts.length < 2 || parts.length > 3) continue;
    const folderPath = parts.slice(0, -1).join("/");
    let folder = folders.get(folderPath);
    if (!folder) {
      folder = { path: folderPath, files: [] };
      folders.set(folderPath, folder);
    }
    folder.files.push({ file, path });
  }
  return [...folders.values()].sort((a, b) => a.path.localeCompare(b.path));
}
