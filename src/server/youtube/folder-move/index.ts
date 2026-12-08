import { retargetCorrectionFolders } from "../../corrections.js";
import { errorMessage } from "../../errors.js";
import { logger } from "../../logger.js";
import {
  followDetail,
  type BusyWork,
  type FolderMoveFailure,
  type FolderMovePlan,
  type FolderMoveRefusal,
  type FollowRef,
} from "../../../shared/youtube-folders.js";
import { FOLDER_NAME_ERRORS, findPlaylist } from "../playlists.js";
import { clearIntent, markStopped, readIntent, writeIntent } from "./intent.js";
import { buildMove, rootsOf, type FolderMoveDeps, type StoredMove } from "./plan.js";
import { rewriteRecords } from "./records.js";
import { applySteps, stepAwayFrom, undoSteps, type StepFailure } from "./steps.js";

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

const BUSY_WORDS: Record<BusyWork["kind"], string> = {
  download: "downloading",
  subtitles: "making subtitles for",
  transcription: "transcribing",
  translation: "translating",
  transcribe_queue: "waiting on the Transcribe page with",
};

function followLabel(follow: FollowRef): string {
  const detail = followDetail(follow);
  return detail ? `${follow.title} (${detail})` : follow.title;
}

const namedWork = ({ titles, count }: BusyWork) =>
  count > titles.length ? `${titles.join(", ")} and ${count - titles.length} more` : titles.join(", ");

export function refusalAnswer(refusal: FolderMoveRefusal): { status: number; error: string } {
  switch (refusal.code) {
    case "invalid_name":
      return { status: 400, error: FOLDER_NAME_ERRORS[refusal.rule] };
    case "same_folder":
      return { status: 400, error: "That is the folder the playlist already uses" };
    case "download_root":
      return { status: 400, error: "The YouTube download folder must be a folder inside the media folder" };
    case "folder_in_use":
      return { status: 409, error: `${followLabel(refusal.by)} already saves into that folder` };
    case "target_exists":
      return { status: 409, error: `${refusal.path} already exists and is not empty` };
    case "target_has_records":
      return { status: 409, error: `SubSmelt still has records of files in ${refusal.path}` };
    case "backup_in_the_way":
      return {
        status: 409,
        error: `A correction backup of an earlier folder of that name, corrections-originals/${refusal.path}, would be replaced`,
      };
    case "source_missing":
      return { status: 409, error: `${refusal.path} is not on disk; is its volume mounted?` };
    case "move_pending":
      return {
        status: 409,
        error: `A folder move of ${followLabel(refusal.playlist)} did not finish; choose Finish move on that playlist first`,
      };
    case "busy": {
      const running = refusal.work.map((work) => `${BUSY_WORDS[work.kind]} ${namedWork(work)}`).join("; ");
      return { status: 409, error: `The folder cannot move while SubSmelt is ${running}. Try again when it finishes.` };
    }
  }
}
