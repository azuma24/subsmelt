import { moveCleanupRecords } from "../../cleanup-records.js";
import { retargetCorrectionFolders } from "../../corrections.js";
import { errorMessage } from "../../errors.js";
import {
  folderMoveRunning,
  takeFolderMoveLock,
  untilFilesSettle,
  type FolderMoveHold,
} from "../../folder-move-lock.js";
import { logger } from "../../logger.js";
import { transcriptionHistory, videoMarkLists } from "../../transcription-history.js";
import type {
  FolderMoveCause,
  FolderMoveFailure,
  FolderMovePlan,
  FolderMoveRecordFault,
  FolderMoveRefusal,
  FolderMoveReport,
  FollowRef,
  StoppedFolderMove,
} from "../../../shared/youtube-folders.js";
import { findPlaylist } from "../playlists.js";
import { causeAnswer } from "./answers.js";
import {
  COMPETING,
  provesBack,
  provesMoved,
  provesSettled,
  provesUnmoved,
  type EntryState,
  type MovedProof,
  type SettledProof,
  type Standing,
} from "./classify.js";
import { DiskFault } from "./disk.js";
import { provesResolved, surveyRows } from "./forget.js";
import {
  clearIntent,
  holdOf,
  markStopped,
  pendingMove,
  pendingMoves,
  readIntent,
  writeIntent,
  type Intent,
  type Phase,
} from "./intent.js";
import { movedPath, type StoredMove } from "./move.js";
import {
  buildMove,
  busyRefusal,
  followRefOf,
  moveShape,
  planOf,
  reservedBy,
  rootsOf,
  volumeAway,
  type FolderMoveDeps,
} from "./plan.js";
import { rewriteRecords } from "./records.js";
import { folderMoveReport, tokenOf } from "./report.js";
import {
  faultStep,
  moveForward,
  putBack,
  viewOf,
  type Movable,
  type Progress,
  type StepFailure,
  type View,
} from "./steps.js";

export type { FolderMoveDeps } from "./plan.js";
export { folderMoveReport } from "./report.js";

type Finished =
  | { kind: "moved"; plan: FolderMovePlan }
  | { kind: "failed"; plan: FolderMovePlan; failure: FolderMoveFailure };
export type FolderMoveOutcome = Finished | { kind: "refused"; plan: FolderMovePlan };
export type ResumeOutcome =
  | Finished
  | { kind: "unreadable"; playlistId: string; fault: FolderMoveRecordFault; cause: string };
type Failed = Extract<Finished, { kind: "failed" }>;
type Readable = Extract<Intent, { kind: "readable" }>;

/** The dry run of a move: its manifest's counts and every refusal, with nothing on disk or in the database changed. */
export async function planFolderMove(
  deps: FolderMoveDeps,
  playlistId: string,
  folder: unknown,
): Promise<FolderMovePlan> {
  const playlist = findPlaylist(playlistId);
  if (!playlist) throw new Error(`Playlist ${playlistId} is not followed`);
  return (await buildMove(deps, playlist, folder)).plan;
}

type StoppingCause = Extract<FolderMoveCause, { more: number }>["code"];
const STOPPING: Record<Exclude<EntryState, "old" | "new" | "linked">, StoppingCause> = {
  missing: "missing",
  changed_old: "changed",
  changed_new: "changed",
  changed_linked: "changed",
  both: "both",
  blocked: "blocked",
  shadowed: "shadowed",
  conflict: "conflict",
};

/** The first file that keeps the move from going on, and how many more are in its state. */
function unproven(move: StoredMove, standing: Standing): StepFailure {
  for (const state of Object.keys(STOPPING) as (keyof typeof STOPPING)[]) {
    const index = standing.states.indexOf(state);
    if (index < 0) continue;
    return { path: move.entries[index]!.from, cause: { code: STOPPING[state], more: standing.counts[state] - 1 } };
  }
  return { path: move.media.from, cause: { code: "not_at_new" } };
}

/**
 * What follows the folders outside the database: the folders the correction rules name, the transcription
 * history, the lists of videos scans skip and the records of what the transcript cleanup changed. Each can be
 * saved again to the same end, so a move that cannot save one keeps its record, with its stored paths
 * already rewritten, and Finish move repeats them all.
 */
async function finish(
  deps: FolderMoveDeps,
  move: StoredMove,
  leftAtOld: ReadonlySet<string>,
  proof: MovedProof | SettledProof,
): Promise<StepFailure | null> {
  const roots = rootsOf(deps.store);
  const moved = (file: string) => (leftAtOld.has(file) ? null : movedPath(move, roots, "media", file));
  try {
    retargetCorrectionFolders(move.media.from, move.media.to, move.split.media);
    await transcriptionHistory.movePaths(moved);
    for (const marks of videoMarkLists) marks.movePaths(moved);
    moveCleanupRecords(moved);
  } catch (error) {
    return { path: move.media.to, cause: { code: "unsaved", system: errorMessage(error) } };
  }
  clearIntent(move.playlistId, proof);
  return null;
}

function stop(move: StoredMove, failure: StepFailure): Failed {
  markStopped(move.playlistId, `${failure.path}: ${causeAnswer(failure.cause)}`);
  return { kind: "failed", plan: planOf(move), failure: { state: "pending", ...failure } };
}

/** Runs work that reads the disk; a reading the disk refused stops the move where it is, with its record kept. */
async function stoppedByFault<T>(deps: FolderMoveDeps, move: StoredMove, work: () => Promise<T>): Promise<T | Failed> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof DiskFault)) throw error;
    return stop(move, faultStep(rootsOf(deps.store), error));
  }
}

const unchanged = (move: StoredMove, failure: StepFailure): Finished => ({
  kind: "failed",
  plan: planOf(move),
  failure: { state: "unchanged", ...failure },
});

/** After a rename or the records failed: every moved file goes back, and the record goes only once the disk proves it. */
async function giveUp(deps: FolderMoveDeps, move: StoredMove, failure: StepFailure): Promise<Finished> {
  const roots = rootsOf(deps.store);
  try {
    await putBack(move, await viewOf(move, roots), roots);
    const { standing } = await viewOf(move, roots);
    if (provesBack(standing)) {
      clearIntent(move.playlistId, standing);
      return unchanged(move, failure);
    }
  } catch (error) {
    // Nothing proves the files back while the disk cannot be read.
    if (!(error instanceof DiskFault)) throw error;
  }
  return stop(move, failure);
}

async function commit(
  deps: FolderMoveDeps,
  move: StoredMove,
  phase: Phase,
  after: View,
  proof: MovedProof | SettledProof,
): Promise<Finished> {
  if (phase === "moving") {
    try {
      rewriteRecords(deps.store, move, rootsOf(deps.store), proof, after.leftAtOld, new Date().toISOString());
    } catch (error) {
      const failure: StepFailure = { path: move.media.to, cause: { code: "records", system: errorMessage(error) } };
      return provesMoved(proof) ? giveUp(deps, move, failure) : stop(move, failure);
    }
  }
  const unsaved = await finish(deps, move, after.leftAtOld, proof);
  return unsaved ? stop(move, unsaved) : { kind: "moved", plan: planOf(move) };
}

const carry = (
  deps: FolderMoveDeps,
  move: StoredMove,
  phase: Phase,
  onProgress: Progress,
  justRecorded = false,
): Promise<Finished> => stoppedByFault(deps, move, () => carryRead(deps, move, phase, onProgress, justRecorded));

async function carryRead(
  deps: FolderMoveDeps,
  move: StoredMove,
  phase: Phase,
  onProgress: Progress,
  justRecorded: boolean,
): Promise<Finished> {
  const roots = rootsOf(deps.store);
  const before = await viewOf(move, roots);
  onProgress(before.standing.counts.new, before.standing.total);
  if (before.standing.status === "stopped") {
    const failure = unproven(move, before.standing);
    if (!justRecorded || !provesUnmoved(before.standing)) return stop(move, failure);
    clearIntent(move.playlistId, before.standing);
    return unchanged(move, failure);
  }
  const failed = await moveForward(move, before, roots, onProgress);
  // Once the records name the new folder the move can only go forward.
  if (failed) return phase === "committed" ? stop(move, failed) : giveUp(deps, move, failed);
  const after = await viewOf(move, roots);
  if (!provesMoved(after.standing)) return stop(move, unproven(move, after.standing));
  return commit(deps, move, phase, after, after.standing);
}

const MOVABLE_AS_FOUND: Movable = ["old", "linked", "changed_old", "changed_linked"];

async function carryAsFound(
  deps: FolderMoveDeps,
  intent: Readable,
  before: View,
  onProgress: Progress,
): Promise<Finished> {
  const { move, phase } = intent;
  const roots = rootsOf(deps.store);
  const failed = await moveForward(move, before, roots, onProgress, MOVABLE_AS_FOUND);
  if (failed) return stop(move, failed);
  const after = await viewOf(move, roots);
  if (!provesSettled(after.standing)) return stop(move, unproven(move, after.standing));
  return commit(deps, move, phase, after, after.standing);
}

/** Runs the work with the lock held, and reports its progress to whoever watches the playlist. */
async function locked<T>(
  deps: FolderMoveDeps,
  playlistId: string,
  hold: FolderMoveHold | null,
  work: (onProgress: Progress) => Promise<T>,
): Promise<T | null> {
  const lock = takeFolderMoveLock(playlistId, hold);
  if (!lock) return null;
  let told = 0;
  const onProgress: Progress = (done, total) => {
    lock.progress(done, total);
    const now = Date.now();
    if (done < total && now - told < PROGRESS_EVERY_MS) return;
    told = now;
    deps.announce?.("youtube:folder-move", { playlistId, done, total });
  };
  try {
    await untilFilesSettle();
    return await work(onProgress);
  } finally {
    lock.release();
  }
}

const PROGRESS_EVERY_MS = 200;

const pendingRefusal = (deps: FolderMoveDeps, plan: FolderMovePlan, playlistId: string): FolderMovePlan => {
  const refusal: FolderMoveRefusal = { code: "move_pending", playlist: followRefOf(deps.store, playlistId) };
  return { ...plan, refusal, refusals: [refusal] };
};

export async function moveFolder(
  deps: FolderMoveDeps,
  playlistId: string,
  folder: unknown,
): Promise<FolderMoveOutcome> {
  const playlist = findPlaylist(playlistId);
  if (!playlist) throw new Error(`Playlist ${playlistId} is not followed`);
  const holder = folderMoveRunning();
  if (holder) {
    const plan = await planFolderMove(deps, playlistId, folder);
    return { kind: "refused", plan: plan.refusal ? plan : pendingRefusal(deps, plan, holder.playlistId) };
  }
  const hold = holdOf(moveShape(deps.store, playlist, folder));
  const outcome = await locked(deps, playlistId, hold, async (onProgress): Promise<FolderMoveOutcome> => {
    const { plan, move } = await buildMove(deps, playlist, folder, true);
    if (!move) return { kind: "refused", plan };
    writeIntent(move);
    const carried = await carry(deps, move, "moving", onProgress, true);
    return carried.kind === "moved" ? { kind: "moved", plan } : { ...carried, plan };
  });
  if (!outcome) throw new Error("Another folder move took the lock");
  if (outcome.kind === "moved") {
    const { from, to } = outcome.plan.folder;
    const files = outcome.plan.media.files + (outcome.plan.notes?.files ?? 0) + outcome.plan.backups;
    logger.info("youtube", `Moved the folder of ${playlist.title} from ${from} to ${to}: ${files} files`);
  }
  return outcome;
}

const HELD = "The move is not finished. Work on its files waits until it is finished from its playlist.";

function logResumed(move: StoredMove, outcome: Finished): Finished {
  const { from, to } = move.folder;
  if (outcome.kind === "moved")
    logger.info("youtube", `Finished moving the folder ${from} to ${to}: no file of it is left at its old path`);
  else
    logger.error(
      "youtube",
      `Moving the folder ${from} to ${to} stopped at ${outcome.failure.path}: ${causeAnswer(outcome.failure.cause)}. ` +
        (outcome.failure.state === "unchanged" ? "Every file is back where it was." : HELD),
    );
  return outcome;
}

async function resume(deps: FolderMoveDeps, intent: Readable, onProgress: Progress): Promise<Finished> {
  return logResumed(intent.move, await carry(deps, intent.move, intent.phase, onProgress));
}

export async function resumeFolderMoves(deps: FolderMoveDeps): Promise<ResumeOutcome[]> {
  const outcomes: ResumeOutcome[] = [];
  for (const { playlistId } of pendingMoves()) {
    const intent = readIntent(playlistId);
    if (!intent) continue;
    if (intent.kind === "unreadable") {
      markStopped(playlistId, intent.error);
      const title = findPlaylist(playlistId)?.title ?? playlistId;
      logger.error(
        "youtube",
        `A folder move of ${title} cannot finish. ${intent.error}. Work on its files stays on hold.`,
      );
      outcomes.push({ kind: "unreadable", playlistId, fault: intent.fault, cause: intent.error });
      continue;
    }
    const outcome = await locked(deps, playlistId, null, (onProgress) => resume(deps, intent, onProgress));
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}

/** The unfinished move of this playlist as its summary shows it, without reading the disk; null when none waits. */
export function stoppedMove(playlistId: string): StoppedFolderMove | null {
  const pending = pendingMove(playlistId);
  if (!pending) return null;
  const running = folderMoveRunning();
  return {
    from: pending.source,
    to: pending.target,
    running: running?.playlistId === playlistId ? { done: running.done, total: running.total } : null,
  };
}

/** The follow whose unfinished move uses this folder, at either end; a new follow there would mix its files in. */
export function folderReservedBy(deps: FolderMoveDeps, folder: string): FollowRef | null {
  const holder = reservedBy(null, [folder]);
  return holder ? followRefOf(deps.store, holder) : null;
}

type Refused = { kind: "refused"; refusal: FolderMoveRefusal };
export type FinishOutcome = ResumeOutcome | Refused | { kind: "none" };

function ready(deps: FolderMoveDeps, playlistId: string): Readable | Exclude<FinishOutcome, Finished> {
  const intent = readIntent(playlistId);
  if (!intent) return { kind: "none" };
  if (intent.kind === "unreadable") return { kind: "unreadable", playlistId, fault: intent.fault, cause: intent.error };
  const busy = busyRefusal(deps, intent.move, rootsOf(deps.store));
  return busy ? { kind: "refused", refusal: busy } : intent;
}

const lockTaken = (deps: FolderMoveDeps, playlistId: string): Refused => ({
  kind: "refused",
  refusal: { code: "move_pending", playlist: followRefOf(deps.store, folderMoveRunning()?.playlistId ?? playlistId) },
});

/** Runs the recovery a start would, for this playlist's stopped move, unless work on its files still runs. */
export async function finishFolderMove(deps: FolderMoveDeps, playlistId: string): Promise<FinishOutcome> {
  if (!pendingMove(playlistId)) return { kind: "none" };
  const outcome = await locked(deps, playlistId, null, async (onProgress): Promise<FinishOutcome> => {
    const intent = ready(deps, playlistId);
    return intent.kind === "readable" ? resume(deps, intent, onProgress) : intent;
  });
  return outcome ?? lockTaken(deps, playlistId);
}

export type FinishAsFoundOutcome =
  | FinishOutcome
  /** The disk is not as the confirmed plan showed it, or two files compete for a name: nothing was done. */
  | { kind: "changed" | "competing"; report: FolderMoveReport };

export async function finishFolderMoveAsFound(
  deps: FolderMoveDeps,
  playlistId: string,
  token: unknown,
): Promise<FinishAsFoundOutcome> {
  if (!pendingMove(playlistId)) return { kind: "none" };
  const outcome = await locked(deps, playlistId, null, async (onProgress): Promise<FinishAsFoundOutcome> => {
    const intent = ready(deps, playlistId);
    if (intent.kind !== "readable") return intent;
    const roots = rootsOf(deps.store);
    return stoppedByFault(deps, intent.move, async (): Promise<FinishAsFoundOutcome> => {
      const away = await volumeAway(intent.move, roots);
      if (away) return { kind: "refused", refusal: away };
      const before = await viewOf(intent.move, roots);
      const report = async () => (await folderMoveReport(deps, playlistId))!;
      if (token !== tokenOf(intent.phase, before.standing)) return { kind: "changed", report: await report() };
      if (COMPETING.some((state) => before.standing.counts[state] > 0))
        return { kind: "competing", report: await report() };
      return logResumed(intent.move, await carryAsFound(deps, intent, before, onProgress));
    });
  });
  return outcome ?? lockTaken(deps, playlistId);
}

export type ForgetOutcome =
  | { kind: "forgotten" }
  | { kind: "none" }
  | { kind: "unresolved"; report: FolderMoveReport }
  /** Every file is where the stored paths say, but what follows them outside the database was not saved. */
  | { kind: "failed"; failure: FolderMoveFailure };

async function forget(deps: FolderMoveDeps, intent: Intent): Promise<"forgotten" | "unresolved" | Failed> {
  const { playlistId } = intent;
  const roots = rootsOf(deps.store);
  const title = findPlaylist(playlistId)?.title ?? playlistId;
  if (intent.kind === "unreadable") {
    const survey = await surveyRows(deps.store, playlistId, roots);
    if (!provesResolved(survey)) return "unresolved";
    clearIntent(playlistId, survey);
    logger.warn(
      "youtube",
      `Forgot the unfinished folder move of ${title}, whose record could not be read: the ${survey.resolved} files its rows name are on disk where they name them, and no file of the playlist is in another folder the record names. No file was moved and no stored path changed.`,
    );
    return "forgotten";
  }
  if (await volumeAway(intent.move, roots)) return "unresolved";
  const { standing, leftAtOld } = await viewOf(intent.move, roots);
  if (intent.phase === "committed") {
    if (!provesSettled(standing)) return "unresolved";
    const unsaved = await finish(deps, intent.move, leftAtOld, standing);
    if (unsaved) return stop(intent.move, unsaved);
  } else {
    if (!provesUnmoved(standing)) return "unresolved";
    clearIntent(playlistId, standing);
  }
  logger.warn(
    "youtube",
    `Forgot the unfinished folder move of ${title}: none of its ${standing.total} files is in the folder its records do not name. No file was moved and no stored path changed.`,
  );
  return "forgotten";
}

export async function forgetFolderMove(deps: FolderMoveDeps, playlistId: string): Promise<ForgetOutcome> {
  if (!pendingMove(playlistId)) return { kind: "none" };
  const outcome = await locked(deps, playlistId, null, async (): Promise<ForgetOutcome> => {
    const intent = readIntent(playlistId);
    if (!intent) return { kind: "none" };
    // A folder the disk would not read proves nothing: the report then says which one.
    const ended = await forget(deps, intent).catch((error: unknown) => {
      if (!(error instanceof DiskFault)) throw error;
      return "unresolved" as const;
    });
    if (ended === "forgotten") return { kind: "forgotten" };
    if (ended === "unresolved") return { kind: "unresolved", report: (await folderMoveReport(deps, playlistId))! };
    return { kind: "failed", failure: ended.failure };
  });
  return outcome ?? { kind: "none" };
}
