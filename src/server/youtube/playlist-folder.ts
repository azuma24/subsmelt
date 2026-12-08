import { getSetting } from "../config.js";
import { normalizeMediaSubfolder, resolveMediaSubfolder } from "../media-paths.js";
import { MEDIA_DIR } from "../scanner.js";

export interface PlaylistFolder {
  abs: string;
  rel: string;
}

export function playlistFolder({ folder }: { folder: string }): PlaylistFolder | null {
  const base = normalizeMediaSubfolder(getSetting("youtube_download_dir"));
  const rel = base ? normalizeMediaSubfolder(`${base}/${folder}`) : null;
  const abs = rel ? resolveMediaSubfolder(rel, MEDIA_DIR) : null;
  return rel && abs ? { abs, rel } : null;
}
