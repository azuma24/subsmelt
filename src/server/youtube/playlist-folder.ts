import path from "node:path";
import { getSetting } from "../config.js";
import { normalizeMediaSubfolder, resolveMediaSubfolder } from "../media-paths.js";
import { MEDIA_DIR } from "../scanner.js";

export interface PlaylistFolder {
  abs: string;
  rel: string;
}

/** The folder below the media folder that a playlist folder of this name is, by the settings alone: the disk is not read. */
export function downloadRel(folder: string): string | null {
  const base = normalizeMediaSubfolder(getSetting("youtube_download_dir"));
  return base ? normalizeMediaSubfolder(`${base}/${folder}`) : null;
}

/** The playlist folder name behind a folder below the media folder, as downloadRel joined it; null outside the download folder. */
export function playlistFolderAt(rel: string): string | null {
  const base = normalizeMediaSubfolder(getSetting("youtube_download_dir"));
  const folder = base ? path.posix.relative(base, rel) : "";
  return folder === "" || folder === ".." || folder.startsWith("../") ? null : folder;
}

export function playlistFolder({ folder }: { folder: string }): PlaylistFolder | null {
  const rel = downloadRel(folder);
  const abs = rel ? resolveMediaSubfolder(rel, MEDIA_DIR) : null;
  return rel && abs ? { abs, rel } : null;
}
