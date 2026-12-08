import { pathKey, type Found, type Listing, type ManifestEntry } from "./manifest.js";

/**
 * Where one file of a move is:
 * - old: only where it was. new: only where it goes.
 * - both: the same file is at both ends, so one is a copy the move did not make.
 * - blocked: it has not moved, and another file has its name where it goes.
 * - changed: a file of its name is there, but not the one the move recorded.
 * - missing: no file of its name is at either end.
 */
export type EntryState = "old" | "new" | "both" | "blocked" | "changed" | "missing";
export const ENTRY_STATES: readonly EntryState[] = ["old", "new", "both", "blocked", "changed", "missing"];

type End = "absent" | "ours" | "other";

// Some disks keep a time to two seconds only, and give the finer one back until they are mounted again.
const MTIME_TOLERANCE_MS = 2000;

export const sameFile = (recorded: Found, found: Found): boolean =>
  recorded.size === found.size && Math.abs(recorded.mtimeMs - found.mtimeMs) <= MTIME_TOLERANCE_MS;

function endOf(entry: ManifestEntry, found: Found | undefined): End {
  if (!found) return "absent";
  return sameFile(entry, found) ? "ours" : "other";
}

const STATES: Record<End, Record<End, EntryState>> = {
  // [at the old end][at the new end]
  absent: { absent: "missing", ours: "new", other: "changed" },
  ours: { absent: "old", ours: "both", other: "blocked" },
  // A file that took the old name after ours left is not the move's: ours is where it goes.
  other: { absent: "changed", ours: "new", other: "changed" },
};

export function entryState(entry: ManifestEntry, listing: Listing): EntryState {
  const old = endOf(entry, listing.get(pathKey(entry.tree, entry.from)));
  const moved = endOf(entry, listing.get(pathKey(entry.tree, entry.to)));
  return STATES[old][moved];
}

export interface Standing {
  /** stopped: at least one file is not provably at exactly one end, so nothing may be moved or recorded. */
  status: "not_started" | "partial" | "done" | "stopped";
  total: number;
  counts: Record<EntryState, number>;
  states: readonly EntryState[];
}

export function standingOf(entries: readonly ManifestEntry[], listing: Listing): Standing {
  const states = entries.map((entry) => entryState(entry, listing));
  const counts: Record<EntryState, number> = { old: 0, new: 0, both: 0, blocked: 0, changed: 0, missing: 0 };
  for (const state of states) counts[state]++;
  const total = entries.length;
  const status =
    counts.old + counts.new < total
      ? "stopped"
      : counts.new === total
        ? "done"
        : counts.old === total
          ? "not_started"
          : "partial";
  return { status, total, counts, states };
}

declare const proven: unique symbol;

/** Every file is at its new path and nowhere else: what the records need before they name the new folder. */
export type MovedProof = Standing & { readonly [proven]: "moved" };
/** Every file is at its old path and nowhere else: the move left nothing behind. */
export type BackProof = Standing & { readonly [proven]: "back" };

export const provesMoved = (standing: Standing): standing is MovedProof => standing.counts.new === standing.total;
export const provesBack = (standing: Standing): standing is BackProof => standing.counts.old === standing.total;
