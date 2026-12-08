import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../../errors.js";
import { folderKey } from "../../../shared/youtube-folders.js";
import { standingOf, type EntryState, type Standing } from "./classify.js";
import {
  DiskReading,
  diskPath,
  dropName,
  eachLimited,
  pruneEmpty,
  readListing,
  renameFolderOntoFree,
  renameOntoFree,
} from "./disk.js";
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

const inStates = (move: StoredMove, standing: Standing, tree: Tree, states: readonly EntryState[]): ManifestEntry[] =>
  move.entries.filter((entry, index) => entry.tree === tree && states.includes(standing.states[index]!));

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

interface FileStep {
  from: string;
  to: string;
  shown: string;
  /** The file already has both names: only the one at `from` is taken away. */
  linked: boolean;
}

async function renameEach(files: readonly FileStep[], moved: () => void): Promise<StepFailure | null> {
  const made = new Set<string>();
  let failure: StepFailure | null = null;
  await eachLimited(
    files,
    async ({ from, to, shown, linked }) => {
      if (failure) return;
      try {
        const dir = path.dirname(to);
        if (!made.has(dir)) await fs.promises.mkdir(dir, { recursive: true });
        made.add(dir);
        await (linked ? dropName(from, to) : renameOntoFree(from, to));
        moved();
      } catch (error) {
        failure ??= { path: shown, cause: errorMessage(error) };
      }
    },
    RENAMES_AT_ONCE,
  );
  return failure;
}

/** The files a move takes forward: at their old path with the new one free, changed there or not, or half renamed. */
export type Movable = readonly ("old" | "linked" | "changed_old")[];
const AS_LISTED: Movable = ["old", "linked"];

const stepsOf = (
  move: StoredMove,
  view: View,
  roots: Roots,
  tree: Tree,
  states: readonly EntryState[],
  direction: "forward" | "back",
): FileStep[] =>
  move.entries.flatMap((entry, index) => {
    const state = view.standing.states[index]!;
    if (entry.tree !== tree || !states.includes(state)) return [];
    const [from, to] = direction === "forward" ? [entry.from, entry.to] : [entry.to, entry.from];
    return [
      { from: diskPath(roots, tree, from), to: diskPath(roots, tree, to), shown: from, linked: state === "linked" },
    ];
  });

/** Moves one tree's movable files: the folder in one rename when every file is as listed and it can, else file by file. */
async function moveTree(
  move: StoredMove,
  view: View,
  roots: Roots,
  tree: Tree,
  movable: Movable,
  moved: (files: number) => void,
): Promise<StepFailure | null> {
  const { folders, split } = treeOf(move, tree);
  if (!folders) return null;
  const from = diskPath(roots, tree, folders.from);
  const to = diskPath(roots, tree, folders.to);
  const all = move.entries.filter((entry) => entry.tree === tree).length;
  const asListed = inStates(move, view.standing, tree, ["old"]).length === all;
  if (all > 0 && asListed && !split && (await folderMovesWhole(tree, from, to, all, roots))) {
    try {
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await renameFolderOntoFree(from, to);
      moved(all);
      return null;
    } catch (error) {
      return { path: folders.from, cause: errorMessage(error) };
    }
  }
  const failure = await renameEach(stepsOf(move, view, roots, tree, movable, "forward"), () => moved(1));
  if (!failure && !split) await pruneEmpty(roots[tree], from);
  return failure;
}

/** Moves every movable file the view shows. A file whose new path is held, or that is already there, is left alone. */
export async function moveForward(
  move: StoredMove,
  view: View,
  roots: Roots,
  onProgress: Progress,
  movable: Movable = AS_LISTED,
): Promise<StepFailure | null> {
  let done = view.standing.counts.new + view.standing.counts.changed_new;
  const moved = (files: number) => {
    done += files;
    onProgress(done, move.entries.length);
  };
  for (const tree of TREES) {
    const failure = await moveTree(move, view, roots, tree, movable, moved);
    if (failure) return failure;
  }
  return null;
}

/**
 * Puts back every file the view shows at its new path with its old path free, or half renamed, and
 * removes the folders that leaves empty. A file whose old path something else has taken stays where it is.
 */
export async function putBack(move: StoredMove, view: View, roots: Roots): Promise<void> {
  for (const tree of TREES) {
    const { folders } = treeOf(move, tree);
    if (!folders) continue;
    // The reading that follows finds any file still at its new path.
    await renameEach(stepsOf(move, view, roots, tree, ["new", "linked"], "back"), () => undefined);
    await pruneEmpty(roots[tree], diskPath(roots, tree, folders.to));
  }
}
