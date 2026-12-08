import type { Dirent } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { pathKey, type Found, type Listing, type ManifestEntry, type Roots, type Tree } from "./manifest.js";

/** How many files are read at once: enough to keep a network disk busy without queueing thousands of calls. */
const READS_AT_ONCE = 32;

export const diskPath = (roots: Roots, tree: Tree, rel: string): string => path.join(roots[tree], ...rel.split("/"));

/** Runs the work a few items at a time, so the event loop turns between them; the first failure ends it. */
export async function eachLimited<T>(
  items: readonly T[],
  work: (item: T) => Promise<void>,
  atOnce = READS_AT_ONCE,
): Promise<void> {
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (next < items.length && !failed) {
      try {
        await work(items[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, lane));
}

/**
 * One reading of the disk. Each folder is listed once, and a folder counts only under the exact name its
 * parent lists: on a disk that ignores case "Latest" opens as "latest" too, which would hide a change of case.
 */
export class DiskReading {
  private readonly listings = new Map<string, Promise<ReadonlyMap<string, Dirent> | null>>();

  private names(dir: string): Promise<ReadonlyMap<string, Dirent> | null> {
    let names = this.listings.get(dir);
    if (!names) {
      names = fs.promises.readdir(dir, { withFileTypes: true }).then(
        (entries) => new Map(entries.map((entry) => [entry.name, entry])),
        () => null,
      );
      this.listings.set(dir, names);
    }
    return names;
  }

  /** The folder's entries, or null when it is not on disk under exactly this path below the root. */
  async folder(root: string, dir: string): Promise<ReadonlyMap<string, Dirent> | null> {
    if (dir !== root) {
      if (path.dirname(dir) === dir) return null;
      const parent = await this.folder(root, path.dirname(dir));
      if (!parent?.get(path.basename(dir))?.isDirectory()) return null;
    }
    return this.names(dir);
  }

  /** True when the path is taken by something that is not a folder. */
  async isFile(root: string, file: string): Promise<boolean> {
    const entry = (await this.folder(root, path.dirname(file)))?.get(path.basename(file));
    return entry !== undefined && !entry.isDirectory();
  }

  async file(root: string, file: string): Promise<Found | null> {
    if (!(await this.isFile(root, file))) return null;
    try {
      const { size, mtimeMs } = await fs.promises.lstat(file);
      return { size, mtimeMs: Math.round(mtimeMs) };
    } catch {
      return null;
    }
  }

  /** Every file below the folder, as paths relative to it; none when the folder is not on disk. */
  async filesBelow(root: string, dir: string, nested: boolean): Promise<string[]> {
    const entries = await this.folder(root, dir);
    if (!entries) return [];
    const files: string[] = [];
    for (const entry of entries.values()) {
      if (!entry.isDirectory()) files.push(entry.name);
      else if (nested)
        for (const below of await this.filesBelow(root, path.join(dir, entry.name), true))
          files.push(`${entry.name}/${below}`);
    }
    return files;
  }
}

/** What is on disk at both ends of every entry. */
export async function readListing(
  entries: readonly ManifestEntry[],
  roots: Roots,
  disk = new DiskReading(),
): Promise<Listing> {
  const listing = new Map<string, Found>();
  const paths = entries.flatMap((entry) => [
    { tree: entry.tree, rel: entry.from },
    { tree: entry.tree, rel: entry.to },
  ]);
  await eachLimited(paths, async ({ tree, rel }) => {
    const found = await disk.file(roots[tree], diskPath(roots, tree, rel));
    if (found) listing.set(pathKey(tree, rel), found);
  });
  return listing;
}
