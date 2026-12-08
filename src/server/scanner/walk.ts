import fs from "node:fs";
import path from "node:path";
import { getSetting } from "../config.js";
import { errorMessage } from "../errors.js";
import { normalizeMediaSubfolder } from "../media-paths.js";

export interface WalkedFiles {
  files: string[];
  directories: Set<string>;
  errors: { path: string; message: string }[];
  /** The excluded folders and the YouTube folder, relative to the media folder. */
  skippedFolders: string[];
}

interface Walk extends WalkedFiles {
  mediaRoot: string;
  signal?: AbortSignal;
}

/** A path relative to the media folder, with forward slashes. */
export function mediaRelativePath(mediaRoot: string, file: string): string {
  return path.relative(mediaRoot, path.resolve(file)).split(path.sep).join("/");
}

/** The top-level media folder a file is in, or null for a file at the root. */
export function topFolderOf(mediaRoot: string, file: string): string | null {
  const parts = path.relative(mediaRoot, file).split(path.sep);
  return parts.length > 1 ? parts[0] : null;
}

export function pathIsInScope(relativePath: string, folders: string[]): boolean {
  return folders.some((folder) => relativePath === folder || relativePath.startsWith(`${folder}/`));
}

/** Folder list setting: a JSON array, so names may contain commas, or the legacy comma-separated list. */
export function parseFolderSetting(raw: string): string[] {
  let folders: unknown[] = raw.split(",");
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) folders = parsed;
  } catch {
    // Not JSON: keep the legacy comma split.
  }
  return Array.from(
    new Set(
      folders
        .filter((f): f is string => typeof f === "string")
        .map((f) => normalizeMediaSubfolder(f))
        .filter((f): f is string => Boolean(f)),
    ),
  );
}

/**
 * The YouTube download folder, relative to MEDIA_DIR. Its playlists create
 * exactly the jobs they ask for, so a library scan leaves it alone.
 */
function youtubeFolder(): string | null {
  return normalizeMediaSubfolder(getSetting("youtube_download_dir"));
}

/**
 * Every file under `dir`, in directory order. Asynchronous and sequential:
 * one readdir at a time keeps the walk off the event loop (a large NAS used
 * to freeze every request and SSE heartbeat for the whole scan) while keeping
 * the order a synchronous walk produced, which the scan's tie-breaks rely on.
 */
async function walkDir(walk: Walk, dir: string): Promise<void> {
  walk.signal?.throwIfAborted();
  if (pathIsInScope(mediaRelativePath(walk.mediaRoot, dir), walk.skippedFolders)) return;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    walk.errors.push({ path: dir, message: errorMessage(error) });
    return;
  }
  walk.signal?.throwIfAborted();
  walk.directories.add(dir);
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isSymbolicLink()) continue; // skip symlinks to avoid cycles
    const fullPath = path.join(dir, entry.name);
    if (!entry.isDirectory()) walk.files.push(fullPath);
    else await walkDir(walk, fullPath);
  }
}

/** Every file under the media folder except those in excluded folders and the YouTube folder. */
export async function walkMedia(mediaDir: string, signal?: AbortSignal): Promise<WalkedFiles> {
  if (!fs.existsSync(mediaDir)) {
    throw new Error(`Media directory does not exist: ${mediaDir}. Check your Docker volume mounts.`);
  }
  const excludedFolders = parseFolderSetting(getSetting("scan_exclude_folders") || "");
  const skippedFolders = [...excludedFolders, youtubeFolder()].filter((folder): folder is string => Boolean(folder));
  const walk: Walk = {
    mediaRoot: path.resolve(mediaDir),
    signal,
    files: [],
    directories: new Set(),
    errors: [],
    skippedFolders,
  };
  await walkDir(walk, mediaDir);
  signal?.throwIfAborted();
  const files = Array.from(new Set(walk.files)).filter(
    (file) => !pathIsInScope(mediaRelativePath(walk.mediaRoot, file), skippedFolders),
  );
  return { files, directories: walk.directories, errors: walk.errors, skippedFolders };
}

/** What one stat says of a file: its modification time, that it is not there, or nothing at all. */
export type FileSighting = number | "absent" | "unknown";

/**
 * One stat per file, a few in flight. Only "no such file" says a file is
 * absent: any other failure (a disk that answers with an I/O error, a folder
 * that may not be read) says nothing about it.
 */
export async function sightFiles(files: string[], signal?: AbortSignal): Promise<Map<string, FileSighting>> {
  const sightings = new Map<string, FileSighting>();
  const concurrency = 16;
  for (let i = 0; i < files.length; i += concurrency) {
    signal?.throwIfAborted();
    const batch = files.slice(i, i + concurrency);
    const stats = await Promise.all(
      batch.map((file) =>
        fs.promises.stat(file).then(
          (s): FileSighting => s.mtimeMs,
          (error: NodeJS.ErrnoException): FileSighting => (error?.code === "ENOENT" ? "absent" : "unknown"),
        ),
      ),
    );
    batch.forEach((file, j) => {
      sightings.set(file, stats[j]);
    });
  }
  return sightings;
}

/** Modification times for many files at once; a file that is absent or unreadable maps to null. */
export async function statMtimes(files: string[], signal?: AbortSignal): Promise<Map<string, number | null>> {
  const sightings = await sightFiles(files, signal);
  return new Map([...sightings].map(([file, seen]) => [file, typeof seen === "number" ? seen : null]));
}
