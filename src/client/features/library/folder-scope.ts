import type { FolderNode } from "../../../shared/scan";
import type { FileRow } from "./file-rows";
/**
 * Whether a file's folder ("AnKor/Tutorials", "" for the media root) is in the
 * selected folder ("" for the whole library). A folder takes its subfolders
 * with it, so picking "AnKor" in the sidebar shows AnKor/Tutorials too.
 */
export function folderInScope(folder: string, selected: string): boolean {
  return selected === "" || folder === selected || folder.startsWith(`${selected}/`);
}

/** "AnKor/Tutorials/2024" → ["AnKor", "AnKor/Tutorials", "AnKor/Tutorials/2024"], for a breadcrumb. */
export function folderTrail(folder: string): string[] {
  const parts = folder.split("/").filter(Boolean);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

export interface FolderStats {
  /** Library rows, subfolders included: one per video, or per subtitle with no video. */
  files: number;
  /** The videos among them, the count Transcribe shows for the folder. */
  videos: number;
  /** Files with a failed translation. */
  errors: number;
}

const emptyStats = (): FolderStats => ({ files: 0, videos: 0, errors: 0 });

/**
 * Per-folder totals, each folder counting its subfolders, keyed by
 * media-relative path ("" is the whole library). Built from the rows the list
 * shows, so the sidebar, the header and the status chips always agree. A file
 * outside the media folder (a Convert upload) counts in the whole library only.
 */
export function folderStats(rows: readonly FileRow[]): Map<string, FolderStats> {
  const stats = new Map<string, FolderStats>();
  for (const { item, state } of rows) {
    const inMedia = !item.folder.startsWith("/");
    for (const path of ["", ...(inMedia ? folderTrail(item.folder) : [])]) {
      const entry = stats.get(path) ?? emptyStats();
      entry.files++;
      if (item.kind === "video") entry.videos++;
      if (state === "error") entry.errors++;
      stats.set(path, entry);
    }
  }
  return stats;
}

export function statsFor(stats: ReadonlyMap<string, FolderStats>, folder: string): FolderStats {
  return stats.get(folder) ?? emptyStats();
}

export function findFolderNode(root: FolderNode | undefined, folder: string): FolderNode | undefined {
  if (!root || folder === "") return root;
  let node: FolderNode | undefined = root;
  for (let depth = 1; node && depth <= folder.split("/").length; depth++) {
    const path = folder.split("/").slice(0, depth).join("/");
    node = node.children.find((child: FolderNode) => child.path === path);
  }
  return node;
}
