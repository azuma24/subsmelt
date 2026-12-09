import type { Dirent } from "node:fs";
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../../errors.js";
import { mkdirShared } from "../../shared-files.js";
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

const ABSENT = new Set(["ENOENT", "ENOTDIR"]);
const isAbsent = (error: unknown): boolean => ABSENT.has((error as NodeJS.ErrnoException | null)?.code ?? "");

/**
 * The disk did not say what is at a path: it refused the reading, or a link stands where a folder is
 * expected. Only "no such file" means a path is free, so a move that meets this stops and proves nothing.
 */
export class DiskFault extends Error {
  constructor(
    readonly kind: "unreadable" | "link",
    readonly path: string,
    /** The operating system's own words; empty for a link. */
    readonly system = "",
  ) {
    super(kind === "link" ? `${path} is a link` : `${path} cannot be read: ${system}`);
    this.name = "DiskFault";
  }
}

const unreadable = (file: string, error: unknown) => new DiskFault("unreadable", file, errorMessage(error));

/** What is at the path, without following a link; null only when nothing is. */
export async function lstatOrAbsent(file: string): Promise<fs.BigIntStats | null> {
  try {
    return await fs.promises.lstat(file, { bigint: true });
  } catch (error) {
    if (isAbsent(error)) return null;
    throw unreadable(file, error);
  }
}

/** The names in a folder; null only when the folder is not there. */
async function namesOrAbsent(dir: string): Promise<Dirent[] | null> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isAbsent(error)) return null;
    throw unreadable(dir, error);
  }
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
      names = namesOrAbsent(dir).then((entries) => entries && new Map(entries.map((entry) => [entry.name, entry])));
      this.listings.set(dir, names);
    }
    return names;
  }

  /**
   * The folder's entries, or null when it is not on disk under exactly this path below the root. A link
   * there is a fault, whenever it turned up: what is behind it is not the move's to read or to fill.
   */
  async folder(root: string, dir: string): Promise<ReadonlyMap<string, Dirent> | null> {
    if (dir !== root) {
      if (path.dirname(dir) === dir) return null;
      const parent = await this.folder(root, path.dirname(dir));
      const entry = parent?.get(path.basename(dir));
      if (entry?.isSymbolicLink()) throw new DiskFault("link", dir);
      if (!entry?.isDirectory()) return null;
    }
    return this.names(dir);
  }

  async occupant(root: string, file: string): Promise<Occupant | null> {
    const entry = (await this.folder(root, path.dirname(file)))?.get(path.basename(file));
    if (!entry) return null;
    if (!entry.isFile()) return OBSTACLE;
    // Gone since its folder was listed.
    const stat = await lstatOrAbsent(file);
    if (!stat) return null;
    return { size: Number(stat.size), mtimeMs: Math.round(Number(stat.mtimeNs) / 1e6), id: `${stat.dev}:${stat.ino}` };
  }

  async linkOnTheWay(root: string, dir: string): Promise<string | null> {
    if (dir === root || path.dirname(dir) === dir) return null;
    const above = await this.linkOnTheWay(root, path.dirname(dir));
    if (above) return above;
    const entry = (await this.names(path.dirname(dir)))?.get(path.basename(dir));
    return entry?.isSymbolicLink() ? dir : null;
  }

  /**
   * A folder on the way that the disk holds under another spelling of the same name ("serenity" for
   * "Serenity"). On a disk that ignores case, files sent to the new spelling would land in the old one,
   * where a reading by exact names does not find them.
   */
  async spelledOtherwise(root: string, dir: string): Promise<string | null> {
    if (dir === root || path.dirname(dir) === dir) return null;
    const above = await this.spelledOtherwise(root, path.dirname(dir));
    if (above) return above;
    const names = await this.names(path.dirname(dir));
    if (!names || names.has(path.basename(dir))) return null;
    const key = folderKey(path.basename(dir));
    const other = [...names.keys()].find((name) => folderKey(name) === key);
    return other === undefined ? null : path.join(path.dirname(dir), other);
  }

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

export class NotOneFile extends Error {
  constructor() {
    super("is no longer one file under both names");
    this.name = "NotOneFile";
  }
}

// Read as whole numbers: a share may number its files past what a JavaScript number tells apart.
const sameFileTwice = async (one: string, other: string): Promise<boolean> => {
  const [a, b] = await Promise.all([
    fs.promises.lstat(one, { bigint: true }),
    fs.promises.lstat(other, { bigint: true }),
  ]);
  return a.isFile() && a.dev === b.dev && a.ino === b.ino;
};

export const within = (root: string, dir: string): boolean => {
  const rel = path.relative(root, dir);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** Fails when the folder, or one above it below the root, is a link. A folder not made yet is no link. */
export async function assertNoLink(root: string, dir: string): Promise<void> {
  if (dir === root) return;
  if (!within(root, dir)) throw new Error(`${dir} is outside ${root}`);
  let current = root;
  for (const part of path.relative(root, dir).split(path.sep)) {
    current = path.join(current, part);
    const stat = await lstatOrAbsent(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new DiskFault("link", current);
  }
}

/**
 * Makes the folder and the missing ones above it, as the rest of SubSmelt makes folders on a share. The
 * way there is read before, so nothing is made through a link, and after, so nothing is then moved
 * through one that turned up meanwhile.
 */
export async function makeFolder(root: string, dir: string): Promise<void> {
  await assertNoLink(root, dir);
  mkdirShared(dir);
  await assertNoLink(root, dir);
}

/**
 * Renames a folder only onto a free path. Node has no rename that refuses to replace, so the path is
 * read first; a folder that turned up in between is replaced only if it is empty, and a file there fails
 * the rename. A change of case alone names the same folder twice on a disk that ignores case.
 */
export async function renameFolderOntoFree(from: string, to: string): Promise<void> {
  const there = await lstatOrAbsent(to);
  if (there) {
    const here = await fs.promises.lstat(from, { bigint: true });
    const sameUnderTwoNames =
      from !== to && folderKey(from) === folderKey(to) && here.dev === there.dev && here.ino === there.ino;
    if (!sameUnderTwoNames) throw new PathTaken(to);
  }
  await fs.promises.rename(from, to);
}

const LINKS_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
const LINK_PROBE_PREFIX = ".subsmelt-link-probe-";

/**
 * Whether the disk under the folder can give a file a second name, tried with an empty file that is
 * removed again. Without that, renameOntoFree can only read the new path and then rename onto it.
 */
export async function linksSupported(dir: string): Promise<boolean> {
  const probe = path.join(dir, `${LINK_PROBE_PREFIX}${process.pid}-${Date.now()}`);
  const second = `${probe}.2`;
  try {
    // A stop in the middle of an earlier test left its two empty files; they are this test's own.
    for (const name of await fs.promises.readdir(dir))
      if (name.startsWith(LINK_PROBE_PREFIX)) await fs.promises.unlink(path.join(dir, name)).catch(() => undefined);
    await fs.promises.writeFile(probe, "", { flag: "wx" });
    await fs.promises.link(probe, second);
    return true;
  } catch (error) {
    if (LINKS_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw unreadable(dir, error);
  } finally {
    for (const file of [second, probe]) await fs.promises.unlink(file).catch(() => undefined);
  }
}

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
    if (!LINKS_UNSUPPORTED.has(code)) throw error;
    if (await lstatOrAbsent(to)) throw new PathTaken(to);
    await fs.promises.rename(from, to);
    return;
  }
  await fs.promises.unlink(from);
}

export async function dropName(drop: string, keep: string): Promise<void> {
  if (!(await sameFileTwice(drop, keep))) throw new NotOneFile();
  await fs.promises.unlink(drop);
}

/**
 * Removes the folder if it is empty, and the empty folders in it. A folder that cannot be read or removed
 * is left: rmdir takes only an empty folder, so a failure here never costs a file and is no failure of the move.
 */
export async function pruneEmpty(root: string, dir: string): Promise<void> {
  if (!within(root, dir)) return;
  const self = await fs.promises.lstat(dir).catch(() => null);
  if (!self?.isDirectory()) return;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) if (entry.isDirectory()) await pruneEmpty(root, path.join(dir, entry.name));
  await fs.promises.rmdir(dir).catch(() => undefined);
}
