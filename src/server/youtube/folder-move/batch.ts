import type { FolderMoveRefusal } from "../../../shared/youtube-folders.js";
import { moveFolder, type FolderMoveOutcome } from "./index.js";
import type { PlaceTarget } from "./own-folders.js";
import { libraryVolumeAway, type FolderMoveDeps } from "./plan.js";

export interface ProposedMove {
  playlistId: string;
  /** A new last part of the folder, or a channel folder and a name below it. */
  folder: string | PlaceTarget;
}

/** Told as the list goes: before each move starts, and what each one came to. */
export interface BatchWatch {
  onStart?: (move: ProposedMove) => void;
  onEntry?: (entry: BatchEntry) => void;
}

export type BatchEntry =
  | (ProposedMove & { state: "moved" | "refused" | "failed"; outcome: FolderMoveOutcome })
  | (ProposedMove & { state: "error"; error: string })
  | (ProposedMove & { state: "not_run" });

export interface BatchReport {
  refusal: FolderMoveRefusal | null;
  moves: BatchEntry[];
  finished: boolean;
}

export async function moveFolders(
  deps: FolderMoveDeps,
  proposed: readonly ProposedMove[],
  watch: BatchWatch = {},
): Promise<BatchReport> {
  const notRun = (rest: readonly ProposedMove[]): BatchEntry[] =>
    rest.map((move): BatchEntry => {
      const entry: BatchEntry = { ...move, state: "not_run" };
      watch.onEntry?.(entry);
      return entry;
    });
  const moves: BatchEntry[] = [];
  for (const [index, { playlistId, folder }] of proposed.entries()) {
    // Before every move, not only the first: a volume that went away since would read as emptied folders.
    const refusal = await libraryVolumeAway(deps.store);
    if (refusal) return { refusal, moves: [...moves, ...notRun(proposed.slice(index))], finished: false };
    watch.onStart?.({ playlistId, folder });
    let entry: BatchEntry;
    try {
      const outcome = await moveFolder(deps, playlistId, folder);
      entry = { playlistId, folder, state: outcome.kind, outcome };
    } catch (error) {
      entry = { playlistId, folder, state: "error", error: error instanceof Error ? error.message : String(error) };
    }
    moves.push(entry);
    watch.onEntry?.(entry);
    if (entry.state !== "moved")
      return { refusal: null, moves: [...moves, ...notRun(proposed.slice(index + 1))], finished: false };
  }
  return { refusal: null, moves, finished: true };
}
