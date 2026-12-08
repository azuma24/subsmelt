import type { FolderMoveRefusal } from "../../../shared/youtube-folders.js";
import { moveFolder, type FolderMoveOutcome } from "./index.js";
import { libraryVolumeAway, type FolderMoveDeps } from "./plan.js";

export interface ProposedMove {
  playlistId: string;
  folder: string;
}

export type BatchEntry =
  | { playlistId: string; folder: string; state: "moved" | "refused" | "failed"; outcome: FolderMoveOutcome }
  /** A playlist that is no longer followed, or whose move threw. */
  | { playlistId: string; folder: string; state: "error"; error: string }
  /** After the one that did not finish: nothing of it was read or changed. */
  | { playlistId: string; folder: string; state: "not_run" };

export interface BatchReport {
  /** Set when nothing was started: the download or notes folder looks unmounted or empty. */
  refusal: FolderMoveRefusal | null;
  /** One entry for each proposed move, in the order given. */
  moves: BatchEntry[];
  /** True when every proposed move finished. */
  finished: boolean;
}

/**
 * Runs the proposed moves one at a time, each exactly as a move asked for from its playlist, and stops
 * at the first that does not finish: the rest are left as they are. Nothing starts while the download
 * or notes folder looks unmounted.
 */
export async function moveFolders(deps: FolderMoveDeps, proposed: readonly ProposedMove[]): Promise<BatchReport> {
  const notRun = (rest: readonly ProposedMove[]): BatchEntry[] => rest.map((move) => ({ ...move, state: "not_run" }));
  const refusal = await libraryVolumeAway(deps.store);
  if (refusal) return { refusal, moves: notRun(proposed), finished: false };
  const moves: BatchEntry[] = [];
  for (const [index, { playlistId, folder }] of proposed.entries()) {
    let entry: BatchEntry;
    try {
      const outcome = await moveFolder(deps, playlistId, folder);
      entry = { playlistId, folder, state: outcome.kind, outcome };
    } catch (error) {
      entry = { playlistId, folder, state: "error", error: error instanceof Error ? error.message : String(error) };
    }
    moves.push(entry);
    if (entry.state !== "moved")
      return { refusal: null, moves: [...moves, ...notRun(proposed.slice(index + 1))], finished: false };
  }
  return { refusal: null, moves, finished: true };
}
