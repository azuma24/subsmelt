import fs from "node:fs";
import path from "node:path";

/**
 * The scan_exclude_folders value that leaves only `folders` (and what is in
 * them) in a scan of `mediaRoot`: every other folder beside them is excluded.
 * Tests share one media folder, so each scans just its own fixtures this way.
 */
export function excludeAllBut(mediaRoot: string, folders: string[], dir = ""): string[] {
  return fs
    .readdirSync(path.join(mediaRoot, dir), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const relative = dir ? `${dir}/${entry.name}` : entry.name;
      if (folders.some((folder) => relative === folder || relative.startsWith(`${folder}/`))) return [];
      if (folders.some((folder) => folder.startsWith(`${relative}/`)))
        return excludeAllBut(mediaRoot, folders, relative);
      return [relative];
    });
}
