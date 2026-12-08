import { OBSTACLE, pathKey, type Found, type Listing, type ManifestEntry, type Occupant } from "./manifest.js";

/**
 * Where one file of a move is, by what holds its old path and its new one:
 * - old: the file is where it was, and its new path is free.
 * - new: the file is where it goes, and its old path is free.
 * - linked: one file under both names. The move gives a file its new name before it takes the old one
 *   away, so this is a rename cut short between the two, and taking either name away finishes or undoes it.
 * - both: the file is at both ends as two files, so one is a copy the move did not make.
 * - blocked: the file is where it was, and something else has its new path.
 * - shadowed: the file is where it goes, and something else has taken its old path.
 * - changed_old: its old path holds something that is not the file the move listed; its new path is free.
 * - changed_new: its new path holds something that is not the file the move listed; its old path is free.
 * - conflict: both paths are held, and neither by the file the move listed.
 * - missing: both paths are free.
 */
export const ENTRY_STATES = [
  "old",
  "new",
  "linked",
  "both",
  "blocked",
  "shadowed",
  "changed_old",
  "changed_new",
  "conflict",
  "missing",
] as const;
export type EntryState = (typeof ENTRY_STATES)[number];

type End = "free" | "ours" | "other";

// Some disks keep a time to two seconds only, and give the finer one back until they are mounted again.
const MTIME_TOLERANCE_MS = 2000;

export const sameFile = (recorded: Found, found: Found): boolean =>
  recorded.size === found.size && Math.abs(recorded.mtimeMs - found.mtimeMs) <= MTIME_TOLERANCE_MS;

function endOf(entry: ManifestEntry, found: Occupant | undefined): End {
  if (!found) return "free";
  return found !== OBSTACLE && sameFile(entry, found) ? "ours" : "other";
}

const STATES: Record<End, Record<End, EntryState>> = {
  // [at the old path][at the new path]
  free: { free: "missing", ours: "new", other: "changed_new" },
  ours: { free: "old", ours: "both", other: "blocked" },
  other: { free: "changed_old", ours: "shadowed", other: "conflict" },
};

export function entryState(entry: ManifestEntry, listing: Listing): EntryState {
  const atOld = listing.get(pathKey(entry.tree, entry.from));
  const atNew = listing.get(pathKey(entry.tree, entry.to));
  const state = STATES[endOf(entry, atOld)][endOf(entry, atNew)];
  const oneFile = atOld && atNew && atOld !== OBSTACLE && atNew !== OBSTACLE && atOld.id === atNew.id;
  return state === "both" && oneFile ? "linked" : state;
}

/** Still to move, with nothing in the way: a rename takes it forward, and one the other way takes it back. */
const IN_PROGRESS: readonly EntryState[] = ["old", "linked"];

/** Both of the file's paths are held: a rename either way would replace something. */
export const COMPETING: readonly EntryState[] = ["both", "blocked", "shadowed", "conflict"];

export interface Standing {
  /** stopped: at least one file is not provably the move's own with nothing else at its other path, so nothing may be moved or recorded. */
  status: "not_started" | "partial" | "done" | "stopped";
  total: number;
  counts: Record<EntryState, number>;
  states: readonly EntryState[];
}

export function standingOf(entries: readonly ManifestEntry[], listing: Listing): Standing {
  const states = entries.map((entry) => entryState(entry, listing));
  const counts = Object.fromEntries(ENTRY_STATES.map((state) => [state, 0])) as Record<EntryState, number>;
  for (const state of states) counts[state]++;
  const total = entries.length;
  const waiting = IN_PROGRESS.reduce((sum, state) => sum + counts[state], 0);
  const status =
    waiting + counts.new < total
      ? "stopped"
      : counts.new === total
        ? "done"
        : counts.old === total
          ? "not_started"
          : "partial";
  return { status, total, counts, states };
}

declare const proven: unique symbol;

/** Every file is at its new path and its old path is free: what the records need before they name the new folder. */
export type MovedProof = Standing & { readonly [proven]: "moved" };
/** Every file is at its old path and its new path is free: the move left nothing behind. */
export type BackProof = Standing & { readonly [proven]: "back" };
/**
 * Nothing the move listed holds an old path: each file is where it goes, was changed there, or is gone
 * from both ends. What the records need when a person finishes a move with what is there.
 */
export type SettledProof = Standing & { readonly [proven]: "settled" };
/** Nothing the move listed holds a new path, so records that name the old folder name every file that is left. */
export type UnmovedProof = Standing & { readonly [proven]: "unmoved" };

const only = (standing: Standing, ...states: EntryState[]) =>
  states.reduce((sum, state) => sum + standing.counts[state], 0) === standing.total;

export const provesMoved = (standing: Standing): standing is MovedProof => only(standing, "new");
export const provesBack = (standing: Standing): standing is BackProof => only(standing, "old");
export const provesSettled = (standing: Standing): standing is SettledProof =>
  only(standing, "new", "changed_new", "missing");
export const provesUnmoved = (standing: Standing): standing is UnmovedProof =>
  only(standing, "old", "changed_old", "missing");
