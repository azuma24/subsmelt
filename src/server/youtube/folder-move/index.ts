import { retargetCorrectionFolders } from "../../corrections.js";
import { errorMessage } from "../../errors.js";
import { logger } from "../../logger.js";
import type {
  FolderMoveFailure,
  FolderMovePlan,
  FolderMoveRefusal,
  StoppedFolderMove,
} from "../../../shared/youtube-folders.js";
import { findPlaylist } from "../playlists.js";
import { clearIntent, markStopped, readIntent, writeIntent } from "./intent.js";
import { buildMove, busyRefusal, rootsOf, type FolderMoveDeps, type StoredMove } from "./plan.js";
import { rewriteRecords } from "./records.js";
import { applySteps, stepAwayFrom, undoSteps, whereFiles, type StepFailure } from "./steps.js";

export type { FolderMoveDeps } from "./plan.js";

type Finished =
  | { kind: "moved"; plan: FolderMovePlan }
  | { kind: "failed"; plan: FolderMovePlan; failure: FolderMoveFailure };
export type FolderMoveOutcome = Finished | { kind: "refused"; plan: FolderMovePlan };
export type ResumeOutcome = Finished | { kind: "unreadable"; playlistId: string; cause: string };

export function planFolderMove(deps: FolderMoveDeps, playlistId: string, folder: unknown): FolderMovePlan {
  const playlist = findPlaylist(playlistId);
  if (!playlist) throw new Error(`Playlist ${playlistId} is not followed`);
  return buildMove(deps, playlist, folder).plan;
}

const planOf = (move: StoredMove): FolderMovePlan => ({
  playlistId: move.playlistId,
  mode: move.mode,
  folder: move.folder,
  media: { ...move.media, files: move.steps.filter((step) => step.tree === "media").length },
  notes: move.notes && { ...move.notes, files: move.steps.filter((step) => step.tree === "notes").length },
  sharedWith: [],
  refusal: null,
});

function finish(move: StoredMove): void {
  try {
    retargetCorrectionFolders(move.media.from, move.media.to, move.split.media);
  } catch (error) {
    logger.error(
      "youtube",
      `The correction scopes of ${move.media.from} were not moved to ${move.media.to}: ${errorMessage(error)}`,
    );
  }
  clearIntent();
}

// The record goes only once the disk shows every file back where the records say; else the move stays stopped.
function giveUp(deps: FolderMoveDeps, move: StoredMove, plan: FolderMovePlan, failure: StepFailure): Finished {
  const roots = rootsOf(deps.store);
  undoSteps(move.steps, roots);
  const undone = stepAwayFrom(move.steps, roots, "from") === null;
  if (undone) clearIntent();
  else markStopped(`${failure.path}: ${failure.cause}`);
  return { kind: "failed", plan, failure: { state: undone ? "unchanged" : "pending", ...failure } };
}

function carryOut(deps: FolderMoveDeps, move: StoredMove, plan: FolderMovePlan): Finished {
  const roots = rootsOf(deps.store);
  const failed = applySteps(move.steps, roots);
  if (failed) return giveUp(deps, move, plan, failed);
  try {
    rewriteRecords(deps.store, move, roots, new Date().toISOString());
  } catch (error) {
    return giveUp(deps, move, plan, { path: move.media.to, cause: errorMessage(error) });
  }
  finish(move);
  return { kind: "moved", plan };
}

// The records already name the new folder, so the move can only go forward: each rename still to do is done,
// and the record stays while any file is not where the records say.
function finishCommitted(deps: FolderMoveDeps, move: StoredMove, plan: FolderMovePlan): Finished {
  const failed = applySteps(move.steps, rootsOf(deps.store));
  if (!failed) {
    finish(move);
    return { kind: "moved", plan };
  }
  markStopped(`${failed.path}: ${failed.cause}`);
  return { kind: "failed", plan, failure: { state: "pending", ...failed } };
}

export function moveFolder(deps: FolderMoveDeps, playlistId: string, folder: unknown): FolderMoveOutcome {
  const playlist = findPlaylist(playlistId);
  if (!playlist) throw new Error(`Playlist ${playlistId} is not followed`);
  const { plan, move } = buildMove(deps, playlist, folder);
  if (!move) return { kind: "refused", plan };
  writeIntent(move);
  const outcome = carryOut(deps, move, plan);
  const { from, to } = move.folder;
  if (outcome.kind === "moved")
    logger.info("youtube", `Moved the folder of ${playlist.title} from ${from} to ${to}: ${plan.media.files} files`);
  return outcome;
}

export function resumeFolderMove(deps: FolderMoveDeps): ResumeOutcome | null {
  const intent = readIntent();
  if (!intent) return null;
  if (intent.kind === "unreadable") {
    markStopped(intent.error);
    const title = findPlaylist(intent.playlistId)?.title ?? intent.playlistId;
    logger.error("youtube", `A folder move of ${title} cannot finish. ${intent.error}. Its downloads stay on hold.`);
    return { kind: "unreadable", playlistId: intent.playlistId, cause: intent.error };
  }
  const { move } = intent;
  const plan = planOf(move);
  const outcome = intent.phase === "committed" ? finishCommitted(deps, move, plan) : carryOut(deps, move, plan);
  const { from, to } = move.folder;
  if (outcome.kind === "moved") logger.info("youtube", `Finished moving the folder ${from} to ${to}`);
  else if (outcome.kind === "failed")
    logger.error(
      "youtube",
      `Moving the folder ${from} to ${to} stopped at ${outcome.failure.path}: ${outcome.failure.cause}. ` +
        (outcome.failure.state === "unchanged" ? "Its files are back in place." : HELD),
    );
  return outcome;
}

const HELD = "Its downloads wait until Finish move on the playlist, or the next start, completes it.";

export function playlistWithPendingMove(): string | null {
  return readIntent()?.playlistId ?? null;
}

/** The stopped move of this playlist, with where its files are on disk now; null when none waits. */
export function stoppedMove(deps: FolderMoveDeps, playlistId: string): StoppedFolderMove | null {
  const intent = readIntent();
  if (intent?.playlistId !== playlistId) return null;
  if (intent.kind === "unreadable") return { readable: false, media: null, notes: null, error: intent.error };
  const { move } = intent;
  const roots = rootsOf(deps.store);
  const media = whereFiles(move.steps, roots, "media");
  const notes = move.notes && whereFiles(move.steps, roots, "notes");
  return {
    readable: true,
    media: media && { ...move.folder, files: media },
    notes: notes && move.notes && { ...move.notes, files: notes },
    error: intent.error,
  };
}

export type FinishOutcome = ResumeOutcome | { kind: "refused"; refusal: FolderMoveRefusal } | { kind: "none" };

/** Runs the recovery a start would, for this playlist's stopped move, unless work on its files still runs. */
export function finishFolderMove(deps: FolderMoveDeps, playlistId: string): FinishOutcome {
  const intent = readIntent();
  if (intent?.playlistId !== playlistId) return { kind: "none" };
  const busy = intent.kind === "readable" && busyRefusal(deps, intent.move, rootsOf(deps.store));
  if (busy) return { kind: "refused", refusal: busy };
  return resumeFolderMove(deps) ?? { kind: "none" };
}
