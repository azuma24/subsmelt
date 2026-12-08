import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../../errors.js";
import { folderKey } from "../../../shared/youtube-folders.js";
import { standingOf, type EntryState, type Standing } from "./classify.js";
import { DiskReading, diskPath, eachLimited, readListing } from "./disk.js";
import { TREES, type Listing, type ManifestEntry, type Roots, type Tree } from "./manifest.js";
import { treeOf, type StoredMove } from "./plan.js";

/** Few enough that a slow disk is not flooded, and the event loop turns after every one. */
const RENAMES_AT_ONCE = 8;

export interface StepFailure {
  path: string;
  cause: string;
}

/** One reading of the disk for a move: where each of its files is, and what else sits in the old folders. */
export interface View {
  listing: Listing;
  standing: Standing;
  /** Files in the old folders that the move does not list: a stray file, a download that arrived since. */
  leftAtOld: ReadonlySet<string>;
}

export type Progress = (done: number, total: number) => void;

export async function viewOf(move: StoredMove, roots: Roots): Promise<View> {
  const disk = new DiskReading();
  const listing = await readListing(move.entries, roots, disk);
  const listed = new Set(move.entries.map((entry) => diskPath(roots, entry.tree, entry.from)));
  const leftAtOld = new Set<string>();
  for (const tree of ["media", "notes"] as const) {
    const { folders, split } = treeOf(move, tree);
    if (!folders) continue;
    const dir = diskPath(roots, tree, folders.from);
    for (const name of await disk.filesBelow(roots[tree], dir, !split)) {
      const file = path.join(dir, ...name.split("/"));
      if (!listed.has(file)) leftAtOld.add(file);
    }
  }
  return { listing, standing: standingOf(move.entries, listing), leftAtOld };
}

const inState = (move: StoredMove, standing: Standing, tree: Tree, state: EntryState): ManifestEntry[] =>
  move.entries.filter((entry, index) => entry.tree === tree && standing.states[index] === state);

/** Removes the folder and the folders in it where they hold nothing. It never removes a file. */
async function pruneEmpty(dir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) if (entry.isDirectory()) await pruneEmpty(path.join(dir, entry.name));
  await fs.promises.rmdir(dir).catch(() => undefined);
}

/**
 * True when the folder can move in one rename: nothing is where it goes, and it holds the move's files
 * only. A change of case alone is one folder under two names, so whatever is in it stays in it.
 */
async function folderMovesWhole(tree: Tree, from: string, to: string, files: number, roots: Roots): Promise<boolean> {
  const disk = new DiskReading();
  if (await disk.folder(roots[tree], to)) return false;
  if (folderKey(from) === folderKey(to)) return true;
  return (await disk.filesBelow(roots[tree], from, true)).length === files;
}

async function renameEach(
  files: readonly { from: string; to: string; shown: string }[],
  moved: () => void,
): Promise<StepFailure | null> {
  const made = new Set<string>();
  let failure: StepFailure | null = null;
  await eachLimited(
    files,
    async ({ from, to, shown }) => {
      if (failure) return;
      try {
        const dir = path.dirname(to);
        if (!made.has(dir)) await fs.promises.mkdir(dir, { recursive: true });
        made.add(dir);
        await fs.promises.rename(from, to);
        moved();
      } catch (error) {
        failure ??= { path: shown, cause: errorMessage(error) };
      }
    },
    RENAMES_AT_ONCE,
  );
  return failure;
}

/** Moves one tree's files that are at their old path only: the folder in one rename when it can, else file by file. */
async function moveTree(
  move: StoredMove,
  view: View,
  roots: Roots,
  tree: Tree,
  moved: (files: number) => void,
): Promise<StepFailure | null> {
  const { folders, split } = treeOf(move, tree);
  if (!folders) return null;
  const from = diskPath(roots, tree, folders.from);
  const to = diskPath(roots, tree, folders.to);
  const todo = inState(move, view.standing, tree, "old");
  const all = move.entries.filter((entry) => entry.tree === tree).length;
  if (todo.length > 0 && todo.length === all && !split && (await folderMovesWhole(tree, from, to, all, roots))) {
    try {
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.rename(from, to);
      moved(all);
      return null;
    } catch (error) {
      return { path: folders.from, cause: errorMessage(error) };
    }
  }
  const files = todo.map((entry) => ({
    from: diskPath(roots, tree, entry.from),
    to: diskPath(roots, tree, entry.to),
    shown: entry.from,
  }));
  const failure = await renameEach(files, () => moved(1));
  if (!failure && !split) await pruneEmpty(from);
  return failure;
}

/** Moves every file the view shows at its old path only. Files at their new path already are left alone. */
export async function moveForward(
  move: StoredMove,
  view: View,
  roots: Roots,
  onProgress: Progress,
): Promise<StepFailure | null> {
  let done = view.standing.counts.new;
  const moved = (files: number) => {
    done += files;
    onProgress(done, move.entries.length);
  };
  for (const tree of TREES) {
    const failure = await moveTree(move, view, roots, tree, moved);
    if (failure) return failure;
  }
  return null;
}

/** Puts every file the view shows at its new path only back where it was, and removes the folders that leaves empty. */
export async function putBack(move: StoredMove, view: View, roots: Roots): Promise<void> {
  for (const tree of TREES) {
    const { folders } = treeOf(move, tree);
    if (!folders) continue;
    const files = inState(move, view.standing, tree, "new").map((entry) => ({
      from: diskPath(roots, tree, entry.to),
      to: diskPath(roots, tree, entry.from),
      shown: entry.to,
    }));
    // The reading that follows finds any file still at its new path.
    await renameEach(files, () => undefined);
    await pruneEmpty(diskPath(roots, tree, folders.to));
  }
}
