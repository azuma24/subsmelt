import { FILE_SORTS, type FileSort } from "./dashboard-params";

const STORAGE_KEY = "subsmelt.library.folders.sort";

/** How many folders keep a sort; past this the one picked longest ago is forgotten, so renamed and removed folders age out. */
export const FOLDER_SORT_LIMIT = 200;

/** The sort picked in each folder, oldest pick first. The whole library is the folder "". */
export type FolderSorts = readonly (readonly [folder: string, sort: FileSort])[];

/** What was stored, without anything this version cannot use: a sort it does not offer leaves its folder on the default. */
export function parseFolderSorts(raw: string | null): FolderSorts {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry: unknown): FolderSorts => {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") return [];
    const sort = FILE_SORTS.find((candidate) => candidate === entry[1]);
    return sort ? [[entry[0], sort]] : [];
  });
}

export function folderSort(sorts: FolderSorts, folder: string): FileSort | null {
  return sorts.find(([path]) => path === folder)?.[1] ?? null;
}

export function withFolderSort(sorts: FolderSorts, folder: string, sort: FileSort): FolderSorts {
  return [...sorts.filter(([path]) => path !== folder), [folder, sort] as const].slice(-FOLDER_SORT_LIMIT);
}

function readStored(): FolderSorts {
  try {
    return parseFolderSorts(localStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}

/** The sort last picked in this folder on this device, or null when none was. */
export function rememberedFolderSort(folder: string): FileSort | null {
  return folderSort(readStored(), folder);
}

export function rememberFolderSort(folder: string, sort: FileSort): void {
  try {
    // Read again at each pick, so a pick made in another tab since is kept.
    localStorage.setItem(STORAGE_KEY, JSON.stringify(withFolderSort(readStored(), folder, sort)));
  } catch {
    // Private mode, storage off or full: the pick lasts while its link does.
  }
}
