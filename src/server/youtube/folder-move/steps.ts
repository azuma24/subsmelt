import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../../errors.js";
import type { StoppedMoveTree } from "../../../shared/youtube-folders.js";

export type Tree = "media" | "notes" | "originals";
export type Roots = Record<Tree, string>;

export interface MoveStep {
  tree: Tree;
  kind: "dir" | "file";
  from: string;
  to: string;
}

export interface StepFailure {
  path: string;
  cause: string;
}

export const stepPath = (roots: Roots, tree: Tree, rel: string): string => path.join(roots[tree], ...rel.split("/"));

// By exact name in the parent's listing: on a case-insensitive disk "Latest" exists as "latest" too,
// so a plain existence check could not tell a case-only rename done from one still to do.
export function listed(file: string): boolean {
  try {
    return fs.readdirSync(path.dirname(file)).includes(path.basename(file));
  } catch {
    return false;
  }
}

export function isEmptyDir(file: string): boolean {
  try {
    return fs.readdirSync(file).length === 0;
  } catch {
    return false;
  }
}

type StepState = "todo" | "done" | "lost" | "in_the_way";

const isWithin = (file: string, folder: string) => file === folder || file.startsWith(folder + path.sep);

/**
 * The disk as one pass over a move's steps sees it. Each folder is listed once, and the renames the pass
 * makes keep those listings true, so a move of thousands of files out of one folder reads it once,
 * not twice for every file.
 */
class Pass {
  private readonly listings = new Map<string, Set<string> | null>();

  private names(dir: string): Set<string> | null {
    let names = this.listings.get(dir);
    if (names === undefined) {
      try {
        names = new Set(fs.readdirSync(dir));
      } catch {
        names = null;
      }
      this.listings.set(dir, names);
    }
    return names;
  }

  private forget(folder: string): void {
    for (const dir of this.listings.keys()) if (isWithin(dir, folder)) this.listings.delete(dir);
  }

  has(file: string): boolean {
    return this.names(path.dirname(file))?.has(path.basename(file)) ?? false;
  }

  isEmptyDir(dir: string): boolean {
    return this.names(dir)?.size === 0;
  }

  rename(from: string, to: string): void {
    const made = fs.mkdirSync(path.dirname(to), { recursive: true });
    if (made) this.forget(path.dirname(made));
    fs.renameSync(from, to);
    this.forget(from);
    this.forget(to);
    this.names(path.dirname(from))?.delete(path.basename(from));
    this.names(path.dirname(to))?.add(path.basename(to));
  }

  stateOf(step: MoveStep, from: string, to: string): StepState {
    const source = this.has(from);
    const target = this.has(to);
    if (source && !target) return "todo";
    if (!source && target) return "done";
    if (!source) return "lost";
    if (step.kind === "dir") {
      // An empty folder holds nothing of the move: Docker or a sync tool may make the old one again
      // after the rename, so the end that holds the files says where the move stands.
      if (this.isEmptyDir(to)) return "todo";
      if (this.isEmptyDir(from)) return "done";
    }
    return "in_the_way";
  }

  // A file gone from both places was deleted, which a move leaves as it is; with neither folder
  // on disk the volume may be away, and nothing can be said about the file.
  deletedFile(step: MoveStep, from: string, to: string): boolean {
    return step.kind === "file" && (this.has(path.dirname(from)) || this.has(path.dirname(to)));
  }
}

// Both ends hold files: which are the moved ones is for a person to say, so the move stops here.
const inTheWay = (step: MoveStep): StepFailure =>
  step.kind === "dir"
    ? { path: step.from, cause: `holds files, and so does ${step.to}` }
    : { path: step.to, cause: "already exists" };

export function applySteps(steps: readonly MoveStep[], roots: Roots): StepFailure | null {
  const disk = new Pass();
  for (const step of steps) {
    const from = stepPath(roots, step.tree, step.from);
    const to = stepPath(roots, step.tree, step.to);
    const state = disk.stateOf(step, from, to);
    if (state === "done" || (state === "lost" && disk.deletedFile(step, from, to))) continue;
    if (state === "lost") return { path: step.from, cause: "is missing" };
    if (state === "in_the_way") return inTheWay(step);
    try {
      disk.rename(from, to);
    } catch (error) {
      return { path: step.from, cause: errorMessage(error) };
    }
  }
  return null;
}

export function undoSteps(steps: readonly MoveStep[], roots: Roots): void {
  const disk = new Pass();
  const madeFolders = new Set<string>();
  for (const step of [...steps].reverse()) {
    const from = stepPath(roots, step.tree, step.from);
    const to = stepPath(roots, step.tree, step.to);
    if (step.kind === "file") madeFolders.add(path.dirname(to));
    if (disk.stateOf(step, from, to) !== "done") continue;
    try {
      disk.rename(to, from);
    } catch {
      // The check that follows finds the step still moved.
    }
  }
  for (const folder of madeFolders) if (disk.isEmptyDir(folder)) fs.rmSync(folder, { recursive: true, force: true });
}

/** The first step whose files are not at the given end of the move, read from the disk; null when every one is. */
export function stepAwayFrom(steps: readonly MoveStep[], roots: Roots, end: "from" | "to"): StepFailure | null {
  const disk = new Pass();
  for (const step of steps) {
    const from = stepPath(roots, step.tree, step.from);
    const to = stepPath(roots, step.tree, step.to);
    const state = disk.stateOf(step, from, to);
    if (state === (end === "from" ? "todo" : "done")) continue;
    if (state === "lost" && disk.deletedFile(step, from, to)) continue;
    if (state === "in_the_way") return inTheWay(step);
    return { path: end === "from" ? step.to : step.from, cause: STATE_CAUSES[state] };
  }
  return null;
}

const STATE_CAUSES: Record<Exclude<StepState, "in_the_way">, string> = {
  todo: "has not moved",
  done: "could not be moved back",
  lost: "is missing",
};

/** Where a tree's files are: before the move, after it, in both places, or away; null when the move has none. */
export function whereFiles(steps: readonly MoveStep[], roots: Roots, tree: Tree): StoppedMoveTree["files"] | null {
  const disk = new Pass();
  const states = steps
    .filter((step) => step.tree === tree)
    .flatMap((step) => {
      const from = stepPath(roots, tree, step.from);
      const to = stepPath(roots, tree, step.to);
      const state = disk.stateOf(step, from, to);
      return state === "lost" && disk.deletedFile(step, from, to) ? [] : [state];
    });
  if (states.length === 0) return null;
  if (states.includes("lost")) return "away";
  if (states.every((state) => state === "todo")) return "from";
  if (states.every((state) => state === "done")) return "to";
  return "both";
}
