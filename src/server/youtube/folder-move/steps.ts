import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../../errors.js";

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

function stateOf(step: MoveStep, from: string, to: string): StepState {
  const source = listed(from);
  const target = listed(to);
  if (source && !target) return "todo";
  if (!source && target) return "done";
  if (!source) return "lost";
  if (step.kind === "dir") {
    // An empty folder holds nothing of the move: Docker or a sync tool may make the old one again
    // after the rename, so the end that holds the files says where the move stands.
    if (isEmptyDir(to)) return "todo";
    if (isEmptyDir(from)) return "done";
  }
  return "in_the_way";
}

const folderOnDisk = (file: string) => listed(path.dirname(file));

// A file gone from both places was deleted, which a move leaves as it is; with neither folder
// on disk the volume may be away, and nothing can be said about the file.
const deletedFile = (step: MoveStep, from: string, to: string) =>
  step.kind === "file" && (folderOnDisk(from) || folderOnDisk(to));

// Both ends hold files: which are the moved ones is for a person to say, so the move stops here.
const inTheWay = (step: MoveStep): StepFailure =>
  step.kind === "dir"
    ? { path: step.from, cause: `holds files, and so does ${step.to}` }
    : { path: step.to, cause: "already exists" };

export function applySteps(steps: readonly MoveStep[], roots: Roots): StepFailure | null {
  for (const step of steps) {
    const from = stepPath(roots, step.tree, step.from);
    const to = stepPath(roots, step.tree, step.to);
    const state = stateOf(step, from, to);
    if (state === "done" || (state === "lost" && deletedFile(step, from, to))) continue;
    if (state === "lost") return { path: step.from, cause: "is missing" };
    if (state === "in_the_way") return inTheWay(step);
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    } catch (error) {
      return { path: step.from, cause: errorMessage(error) };
    }
  }
  return null;
}

export function undoSteps(steps: readonly MoveStep[], roots: Roots): void {
  const madeFolders = new Set<string>();
  for (const step of [...steps].reverse()) {
    const from = stepPath(roots, step.tree, step.from);
    const to = stepPath(roots, step.tree, step.to);
    if (step.kind === "file") madeFolders.add(path.dirname(to));
    if (stateOf(step, from, to) !== "done") continue;
    try {
      fs.renameSync(to, from);
    } catch {
      // The check that follows finds the step still moved.
    }
  }
  for (const folder of madeFolders) if (isEmptyDir(folder)) fs.rmSync(folder, { recursive: true, force: true });
}

/** The first step whose files are not at the given end of the move, read from the disk; null when every one is. */
export function stepAwayFrom(steps: readonly MoveStep[], roots: Roots, end: "from" | "to"): StepFailure | null {
  for (const step of steps) {
    const from = stepPath(roots, step.tree, step.from);
    const to = stepPath(roots, step.tree, step.to);
    const state = stateOf(step, from, to);
    if (state === (end === "from" ? "todo" : "done")) continue;
    if (state === "lost" && deletedFile(step, from, to)) continue;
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
