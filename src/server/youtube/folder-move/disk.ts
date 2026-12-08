import type { Dirent } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { folderKey } from "../../../shared/youtube-folders.js";
import {
  OBSTACLE,
  pathKey,
  type Listing,
  type ManifestEntry,
  type Occupant,
  type Roots,
  type Tree,
} from "./manifest.js";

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

  /** What holds the path: the file's size and time, an obstacle when it is not a plain file, null when it is free. */
  async occupant(root: string, file: string): Promise<Occupant | null> {
    const entry = (await this.folder(root, path.dirname(file)))?.get(path.basename(file));
    if (!entry) return null;
    if (!entry.isFile()) return OBSTACLE;
    try {
      const { size, mtimeMs, dev, ino } = await fs.promises.lstat(file);
      return { size, mtimeMs: Math.round(mtimeMs), id: `${dev}:${ino}` };
    } catch {
      return null;
    }
  }

  /** The first link on the way from the root down to the folder, or null: a link is never followed. */
  async linkOnTheWay(root: string, dir: string): Promise<string | null> {
    if (dir === root || path.dirname(dir) === dir) return null;
    const above = await this.linkOnTheWay(root, path.dirname(dir));
    if (above) return above;
    const entry = (await this.names(path.dirname(dir)))?.get(path.basename(dir));
    return entry?.isSymbolicLink() ? dir : null;
  }

  /** Everything below the folder that is not a folder, as paths relative to it; none when the folder is not on disk. */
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
  const listing = new Map<string, Occupant>();
  const paths = entries.flatMap((entry) => [
    { tree: entry.tree, rel: entry.from },
    { tree: entry.tree, rel: entry.to },
  ]);
  await eachLimited(paths, async ({ tree, rel }) => {
    const found = await disk.occupant(roots[tree], diskPath(roots, tree, rel));
    if (found) listing.set(pathKey(tree, rel), found);
  });
  return listing;
}

export class PathTaken extends Error {
  constructor(readonly taken: string) {
    super("something is already at the path it would move to");
    this.name = "PathTaken";
  }
}

const sameFileTwice = async (one: string, other: string): Promise<boolean> => {
  const [a, b] = await Promise.all([fs.promises.lstat(one), fs.promises.lstat(other)]);
  return a.isFile() && a.dev === b.dev && a.ino === b.ino;
};

/**
 * Renames a folder only onto a free path. Node has no rename that refuses to replace, so the path is
 * read first; a folder that turned up in between is replaced only if it is empty, and a file there fails
 * the rename. A change of case alone names the same folder twice on a disk that ignores case.
 */
export async function renameFolderOntoFree(from: string, to: string): Promise<void> {
  const there = await fs.promises.lstat(to).catch(() => null);
  if (there) {
    const here = await fs.promises.lstat(from);
    const sameUnderTwoNames = from !== to && folderKey(from) === folderKey(to) && here.ino === there.ino;
    if (!sameUnderTwoNames) throw new PathTaken(to);
  }
  await fs.promises.rename(from, to);
}

// What link() answers on a disk that has no second names for a file.
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EACCES"]);

/**
 * Moves a file only onto a free path, whoever else writes there: the file gets its new name first,
 * which fails if anything holds that name, and only then loses its old one. A stop between the two
 * leaves one file under both names, which dropName finishes either way. On a disk without links the
 * new path is read first and the file renamed, which leaves another program a moment to get in between.
 */
export async function renameOntoFree(from: string, to: string): Promise<void> {
  try {
    await fs.promises.link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") throw new PathTaken(to);
    if (!NO_LINKS.has(code)) throw error;
    if (await fs.promises.lstat(to).catch(() => null)) throw new PathTaken(to);
    await fs.promises.rename(from, to);
    return;
  }
  await fs.promises.unlink(from);
}

/** Takes one name away from a file that has both, and nothing else: read again first, it must still be one file under the two. */
export async function dropName(drop: string, keep: string): Promise<void> {
  if (!(await sameFileTwice(drop, keep))) throw new Error("is no longer one file under both names");
  await fs.promises.unlink(drop);
}

const within = (root: string, dir: string): boolean => {
  const rel = path.relative(root, dir);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/**
 * Removes the folder and the folders in it where they hold nothing. It never removes a file, never
 * follows a link, and never touches the root or anything outside it.
 */
export async function pruneEmpty(root: string, dir: string): Promise<void> {
  if (!within(root, dir)) return;
  const self = await fs.promises.lstat(dir).catch(() => null);
  if (!self?.isDirectory()) return;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory()) await pruneEmpty(root, path.join(dir, entry.name));
  await fs.promises.rmdir(dir).catch(() => undefined);
}
