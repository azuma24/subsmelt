import fs from "node:fs";
import path from "node:path";
import { MEDIA_DIR } from "./scanner.js";
import type { FolderScope } from "../shared/translation-batches.js";

/** The names of the files in a folder, or in it and every folder below, by folder. */
export async function walkFolders(
  dir: string,
  scope: FolderScope,
  signal?: AbortSignal,
): Promise<Map<string, string[]>> {
  const folders = new Map<string, string[]>();
  const pending = [dir];
  while (pending.length > 0) {
    signal?.throwIfAborted();
    const current = pending.shift()!;
    const entries = await fs.promises.readdir(current, { withFileTypes: true }).catch(() => []);
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (entry.isFile()) files.push(entry.name);
      else if (entry.isDirectory() && scope === "subfolders") pending.push(path.join(current, entry.name));
    }
    folders.set(current, files);
  }
  return folders;
}

/** Whether SubSmelt may add a file to a folder. */
export function writable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** A folder's path below the media folder; "" for the media folder itself. */
export function relativeFolder(dir: string): string {
  const relative = path.relative(path.resolve(MEDIA_DIR), path.resolve(dir)).split(path.sep).join("/");
  return relative === "." ? "" : relative;
}
