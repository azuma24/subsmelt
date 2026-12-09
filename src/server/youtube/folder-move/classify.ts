import { OBSTACLE, pathKey, type Found, type Listing, type ManifestEntry, type Occupant } from "./manifest.js";

export const ENTRY_STATES = [
  "old",
  "new",
  "linked",
  "changed_linked",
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
  free: { free: "missing", ours: "new", other: "changed_new" },
  ours: { free: "old", ours: "both", other: "blocked" },
  other: { free: "changed_old", ours: "shadowed", other: "conflict" },
};

export function entryState(entry: ManifestEntry, listing: Listing): EntryState {
  const atOld = listing.get(pathKey(entry.tree, entry.from));
  const atNew = listing.get(pathKey(entry.tree, entry.to));
  const state = STATES[endOf(entry, atOld)][endOf(entry, atNew)];
  const oneFile = atOld && atNew && atOld !== OBSTACLE && atNew !== OBSTACLE && atOld.id === atNew.id;
  if (!oneFile) return state;
  // One file under both names is a move cut short between the two, of the listed file or of a changed one.
  return state === "both" ? "linked" : state === "conflict" ? "changed_linked" : state;
}

const IN_PROGRESS: readonly EntryState[] = ["old", "linked"];

export const COMPETING: readonly EntryState[] = ["both", "blocked", "shadowed", "conflict"];

export interface Standing {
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

export type MovedProof = Standing & { readonly [proven]: "moved" };
export type BackProof = Standing & { readonly [proven]: "back" };
export type SettledProof = Standing & { readonly [proven]: "settled" };
export type UnmovedProof = Standing & { readonly [proven]: "unmoved" };

const only = (standing: Standing, ...states: EntryState[]) =>
  states.reduce((sum, state) => sum + standing.counts[state], 0) === standing.total;

export const provesMoved = (standing: Standing): standing is MovedProof => only(standing, "new");
export const provesBack = (standing: Standing): standing is BackProof => only(standing, "old");
export const provesSettled = (standing: Standing): standing is SettledProof =>
  only(standing, "new", "changed_new", "missing");
export const provesUnmoved = (standing: Standing): standing is UnmovedProof =>
  only(standing, "old", "changed_old", "missing");
