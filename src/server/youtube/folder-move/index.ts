import { retargetCorrectionFolders } from "../../corrections.js";
import { errorMessage } from "../../errors.js";
import {
  folderMoveRunning,
  takeFolderMoveLock,
  untilFilesSettle,
  type FolderMoveLock,
} from "../../folder-move-lock.js";
import { logger } from "../../logger.js";
import {
  folderKey,
  folderWithin,
  type FolderMoveFailure,
  type FolderMovePlan,
  type FolderMoveRefusal,
  type FolderMoveReport,
  type FollowRef,
  type StoppedFolderMove,
} from "../../../shared/youtube-folders.js";
import { findPlaylist } from "../playlists.js";
import { type ENTRY_STATES, provesBack, provesMoved, type MovedProof, type Standing } from "./classify.js";
import { provesResolved, surveyManifest, surveyRows } from "./forget.js";
import { clearIntent, markStopped, pendingMove, readIntent, writeIntent, type Intent, type Phase } from "./intent.js";
import { TREES } from "./manifest.js";
import {
  buildMove,
  busyRefusal,
  followRefOf,
  planOf,
  rootsOf,
  treeOf,
  type FolderMoveDeps,
  type StoredMove,
} from "./plan.js";
import { rewriteRecords } from "./records.js";
import { moveForward, putBack, viewOf, type Progress, type StepFailure } from "./steps.js";

export type { FolderMoveDeps } from "./plan.js";

type Finished =
  | { kind: "moved"; plan: FolderMovePlan }
  | { kind: "failed"; plan: FolderMovePlan; failure: FolderMoveFailure };
export type FolderMoveOutcome = Finished | { kind: "refused"; plan: FolderMovePlan };
export type ResumeOutcome = Finished | { kind: "unreadable"; playlistId: string; cause: string };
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

const WORDS: Record<Exclude<(typeof ENTRY_STATES)[number], "old" | "new">, string> = {
  missing: "missing from both folders",
  changed: "not the file the move listed",
  both: "in both folders",
  blocked: "kept out by another file of its name",
};

/** The first file that keeps the move from going on, and how many more are in its state. */
function unproven(move: StoredMove, standing: Standing): StepFailure {
  for (const state of ["missing", "changed", "both", "blocked"] as const) {
    const index = standing.states.indexOf(state);
    if (index < 0) continue;
    const others = standing.counts[state] - 1;
    const more = others > 0 ? ` (and ${others} more)` : "";
    return { path: move.entries[index]!.from, cause: `is ${WORDS[state]}${more}` };
  }
  return { path: move.media.from, cause: "has files that are not at their new path" };
}

function finish(move: StoredMove, proof: MovedProof): void {
  try {
    retargetCorrectionFolders(move.media.from, move.media.to, move.split.media);
  } catch (error) {
    logger.error(
      "youtube",
      `The correction scopes of ${move.media.from} were not moved to ${move.media.to}: ${errorMessage(error)}`,
    );
  }
  clearIntent(proof);
}

function stop(move: StoredMove, failure: StepFailure): Finished {
  markStopped(`${failure.path}: ${failure.cause}`);
  return { kind: "failed", plan: planOf(move), failure: { state: "pending", ...failure } };
}

/** After a rename or the records failed: every moved file goes back, and the record goes only once the disk proves it. */
async function giveUp(deps: FolderMoveDeps, move: StoredMove, failure: StepFailure): Promise<Finished> {
  const roots = rootsOf(deps.store);
  await putBack(move, await viewOf(move, roots), roots);
  const { standing } = await viewOf(move, roots);
  if (!provesBack(standing)) return stop(move, failure);
  clearIntent(standing);
  return { kind: "failed", plan: planOf(move), failure: { state: "unchanged", ...failure } };
}

/**
 * Takes a recorded move as far as the disk allows, from wherever an earlier run left it. Each file is
 * classified first; a file that is not provably at exactly one end stops the move with nothing touched.
 * The records are rewritten, and the move's record removed, only on a reading that shows every file moved.
 */
async function carry(deps: FolderMoveDeps, move: StoredMove, phase: Phase, onProgress: Progress): Promise<Finished> {
  const roots = rootsOf(deps.store);
  const before = await viewOf(move, roots);
  onProgress(before.standing.counts.new, before.standing.total);
  if (before.standing.status === "stopped") return stop(move, unproven(move, before.standing));
  const failed = await moveForward(move, before, roots, onProgress);
  // Once the records name the new folder the move can only go forward.
  if (failed) return phase === "committed" ? stop(move, failed) : giveUp(deps, move, failed);
  const after = await viewOf(move, roots);
  if (!provesMoved(after.standing)) return stop(move, unproven(move, after.standing));
  if (phase === "moving") {
    try {
      rewriteRecords(deps.store, move, roots, after.standing, after.leftAtOld, new Date().toISOString());
    } catch (error) {
      return giveUp(deps, move, { path: move.media.to, cause: errorMessage(error) });
    }
  }
  finish(move, after.standing);
  return { kind: "moved", plan: planOf(move) };
}

/** Runs the work with the lock held, and reports its progress to whoever watches the playlist. */
async function locked<T>(
  deps: FolderMoveDeps,
  playlistId: string,
  work: (lock: FolderMoveLock, onProgress: Progress) => Promise<T>,
): Promise<T | null> {
  const lock = takeFolderMoveLock(playlistId);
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
    return await work(lock, onProgress);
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
  const outcome = await locked(deps, playlistId, async (_lock, onProgress): Promise<FolderMoveOutcome> => {
    const { plan, move } = await buildMove(deps, playlist, folder, true);
    if (!move) return { kind: "refused", plan };
    writeIntent(move);
    const carried = await carry(deps, move, "moving", onProgress);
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

async function resume(deps: FolderMoveDeps, intent: Readable, onProgress: Progress): Promise<Finished> {
  const { move } = intent;
  const outcome = await carry(deps, move, intent.phase, onProgress);
  const { from, to } = move.folder;
  if (outcome.kind === "moved")
    logger.info(
      "youtube",
      `Finished moving the folder ${from} to ${to}: every one of its ${move.entries.length} files is there`,
    );
  else
    logger.error(
      "youtube",
      `Moving the folder ${from} to ${to} stopped at ${outcome.failure.path}: ${outcome.failure.cause}. ` +
        (outcome.failure.state === "unchanged" ? "Every file is back where it was." : HELD),
    );
  return outcome;
}

const HELD = "No file was changed. Its downloads wait until the move is finished from its playlist.";

/** At a start: takes the move a stopped process left as far as the disk allows. Null when none waits. */
export async function resumeFolderMove(deps: FolderMoveDeps): Promise<ResumeOutcome | null> {
  const intent = readIntent();
  if (!intent) return null;
  if (intent.kind === "unreadable") {
    markStopped(intent.error);
    const title = findPlaylist(intent.playlistId)?.title ?? intent.playlistId;
    logger.error("youtube", `A folder move of ${title} cannot finish. ${intent.error}. Its downloads stay on hold.`);
    return { kind: "unreadable", playlistId: intent.playlistId, cause: intent.error };
  }
  return locked(deps, intent.playlistId, (_lock, onProgress) => resume(deps, intent, onProgress));
}

/** The unfinished move of this playlist as its summary shows it, without reading the disk; null when none waits. */
export function stoppedMove(playlistId: string): StoppedFolderMove | null {
  const pending = pendingMove();
  if (pending?.playlistId !== playlistId) return null;
  const running = folderMoveRunning();
  return {
    from: pending.source,
    to: pending.target,
    running: running?.playlistId === playlistId ? { done: running.done, total: running.total } : null,
    error: pending.error,
  };
}

/** The follow whose unfinished move uses this folder, at either end; a new follow there would mix its files in. */
export function folderReservedBy(deps: FolderMoveDeps, folder: string): FollowRef | null {
  const pending = pendingMove();
  if (!pending) return null;
  const key = folderKey(folder.trim());
  const overlaps = [pending.source, pending.target].some(
    (held) => folderWithin(key, folderKey(held)) || folderWithin(folderKey(held), key),
  );
  return overlaps ? followRefOf(deps.store, pending.playlistId) : null;
}

function unprovenFolders(move: StoredMove, standing: Standing): FolderMoveReport["unproven"] {
  return TREES.flatMap((tree) => {
    const { folders } = treeOf(move, tree);
    const files = move.entries.filter(
      (entry, index) => entry.tree === tree && !["old", "new"].includes(standing.states[index]!),
    ).length;
    return folders && files > 0 ? [{ tree, ...folders, files }] : [];
  });
}

/** A stopped move as the disk shows it now: what Finish move would find, and what Forget this move would do. */
export async function folderMoveReport(deps: FolderMoveDeps, playlistId: string): Promise<FolderMoveReport | null> {
  const intent = readIntent();
  if (intent?.playlistId !== playlistId) return null;
  if (intent.kind === "unreadable")
    return {
      readable: false,
      files: null,
      canFinish: false,
      unproven: [],
      forget: await surveyRows(deps.store, playlistId),
      error: intent.error,
    };
  const { listing, standing } = await viewOf(intent.move, rootsOf(deps.store));
  return {
    readable: true,
    files: { total: standing.total, ...standing.counts },
    canFinish: standing.status !== "stopped",
    unproven: unprovenFolders(intent.move, standing),
    forget: surveyManifest(intent, listing),
    error: intent.error,
  };
}

export type FinishOutcome = ResumeOutcome | { kind: "refused"; refusal: FolderMoveRefusal } | { kind: "none" };

/** Runs the recovery a start would, for this playlist's stopped move, unless work on its files still runs. */
export async function finishFolderMove(deps: FolderMoveDeps, playlistId: string): Promise<FinishOutcome> {
  if (pendingMove()?.playlistId !== playlistId) return { kind: "none" };
  const outcome = await locked(deps, playlistId, async (_lock, onProgress): Promise<FinishOutcome> => {
    const intent = readIntent();
    if (intent?.playlistId !== playlistId) return { kind: "none" };
    if (intent.kind === "unreadable") return { kind: "unreadable", playlistId, cause: intent.error };
    const busy = busyRefusal(deps, intent.move, rootsOf(deps.store));
    if (busy) return { kind: "refused", refusal: busy };
    return resume(deps, intent, onProgress);
  });
  return (
    outcome ?? { kind: "refused", refusal: { code: "move_pending", playlist: followRefOf(deps.store, playlistId) } }
  );
}

export type ForgetOutcome =
  | { kind: "forgotten" }
  | { kind: "none" }
  | { kind: "finishable" }
  | { kind: "unresolved"; report: FolderMoveReport };

/**
 * Ends a move that can not be finished, moving no file and rewriting no record. It reads the disk
 * again and goes ahead only when every file the records name is where they name it.
 */
export async function forgetFolderMove(deps: FolderMoveDeps, playlistId: string): Promise<ForgetOutcome> {
  if (pendingMove()?.playlistId !== playlistId) return { kind: "none" };
  const outcome = await locked(deps, playlistId, async (): Promise<ForgetOutcome> => {
    const report = await folderMoveReport(deps, playlistId);
    const intent = readIntent();
    if (!report || intent?.playlistId !== playlistId) return { kind: "none" };
    if (report.canFinish) return { kind: "finishable" };
    if (!provesResolved(report.forget)) return { kind: "unresolved", report };
    // Records that already name the new folder keep it; the correction scopes follow them there.
    if (intent.kind === "readable" && intent.phase === "committed") {
      const { media, split } = intent.move;
      retargetCorrectionFolders(media.from, media.to, split.media);
    }
    clearIntent(report.forget);
    const title = findPlaylist(playlistId)?.title ?? playlistId;
    logger.warn(
      "youtube",
      `Forgot the unfinished folder move of ${title}: the ${report.forget.resolved} files its records name are on disk where they name them. No file was moved and no record changed.`,
    );
    return { kind: "forgotten" };
  });
  return outcome ?? { kind: "none" };
}
