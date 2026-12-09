import path from "node:path";
import { errorMessage } from "../../errors.js";
import { folderKey, type FolderMoveCause } from "../../../shared/youtube-folders.js";
import { standingOf, type EntryState, type Standing } from "./classify.js";
import {
  assertNoLink,
  DiskFault,
  DiskReading,
  diskPath,
  dropName,
  eachLimited,
  makeFolder,
  NotOneFile,
  PathTaken,
  pruneEmpty,
  readListing,
  renameFolderOntoFree,
  renameOntoFree,
  within,
} from "./disk.js";
import { TREES, type Listing, type ManifestEntry, type Roots, type Tree } from "./manifest.js";
import { treeOf, type StoredMove } from "./move.js";

/** Few enough that a slow disk is not flooded, and the event loop turns after every one. */
const RENAMES_AT_ONCE = 8;

export interface StepFailure {
  path: string;
  cause: FolderMoveCause;
}

export function causeOf(error: unknown): FolderMoveCause {
  if (error instanceof DiskFault)
    return error.kind === "link" ? { code: "link" } : { code: "unreadable", system: error.system };
  if (error instanceof PathTaken) return { code: "path_taken" };
  if (error instanceof NotOneFile) return { code: "not_one_file" };
  return { code: "system", system: errorMessage(error) };
}

/** The path as a message shows it: below the media, notes or backups folder it is in. */
export function shownPath(roots: Roots, file: string): string {
  const root = TREES.map((tree) => roots[tree]).find((dir) => file === dir || within(dir, file));
  return root === undefined ? file : path.relative(root, file).split(path.sep).join("/") || ".";
}

/** A reading or a step the disk refused, as the failure of the path it refused at. */
export const faultStep = (roots: Roots, fault: DiskFault): StepFailure => ({
  path: shownPath(roots, fault.path),
  cause: causeOf(fault),
});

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
  root: string;
  from: string;
  to: string;
  shown: string;
  linked: boolean;
}

async function renameEach(roots: Roots, files: readonly FileStep[], moved: () => void): Promise<StepFailure | null> {
  // Each folder is vetted once per pass: the one a file leaves for links, the one it enters made and vetted.
  const left = new Map<string, Promise<void>>();
  const entered = new Map<string, Promise<void>>();
  const once = (seen: Map<string, Promise<void>>, dir: string, work: () => Promise<void>) => {
    const known = seen.get(dir) ?? work();
    seen.set(dir, known);
    return known;
  };
  let failure: StepFailure | null = null;
  await eachLimited(
    files,
    async ({ root, from, to, shown, linked }) => {
      if (failure) return;
      try {
        await once(left, path.dirname(from), () => assertNoLink(root, path.dirname(from)));
        await once(entered, path.dirname(to), () => makeFolder(root, path.dirname(to)));
        await (linked ? dropName(from, to) : renameOntoFree(from, to));
        moved();
      } catch (error) {
        failure ??= error instanceof DiskFault ? faultStep(roots, error) : { path: shown, cause: causeOf(error) };
      }
    },
    RENAMES_AT_ONCE,
  );
  return failure;
}

export type Movable = readonly ("old" | "linked" | "changed_old" | "changed_linked")[];
const UNDER_BOTH_NAMES: readonly EntryState[] = ["linked", "changed_linked"];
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
      {
        root: roots[tree],
        from: diskPath(roots, tree, from),
        to: diskPath(roots, tree, to),
        shown: from,
        linked: UNDER_BOTH_NAMES.includes(state),
      },
    ];
  });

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
      await assertNoLink(roots[tree], from);
      await makeFolder(roots[tree], path.dirname(to));
      await renameFolderOntoFree(from, to);
      moved(all);
      return null;
    } catch (error) {
      return error instanceof DiskFault ? faultStep(roots, error) : { path: folders.from, cause: causeOf(error) };
    }
  }
  const failure = await renameEach(roots, stepsOf(move, view, roots, tree, movable, "forward"), () => moved(1));
  if (!failure && !split) await pruneEmpty(roots[tree], from);
  return failure;
}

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
  try {
    for (const tree of TREES) {
      const failure = await moveTree(move, view, roots, tree, movable, moved);
      if (failure) return failure;
    }
  } catch (error) {
    if (!(error instanceof DiskFault)) throw error;
    return faultStep(roots, error);
  }
  return null;
}

export async function putBack(move: StoredMove, view: View, roots: Roots): Promise<void> {
  for (const tree of TREES) {
    const { folders } = treeOf(move, tree);
    if (!folders) continue;
    // The reading that follows finds any file still at its new path.
    await renameEach(roots, stepsOf(move, view, roots, tree, ["new", "linked"], "back"), () => undefined);
    await pruneEmpty(roots[tree], diskPath(roots, tree, folders.to));
  }
}
