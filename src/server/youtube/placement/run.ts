import fs from "node:fs";
import { errorMessage } from "../../errors.js";
import { holdQueuedMoves, releaseQueuedMove } from "../../folder-move-lock.js";
import { logger } from "../../logger.js";
import type { FolderMoveRefusal } from "../../../shared/youtube-folders.js";
import type {
  PlacementEntry,
  PlacementReport,
  PlacementTree,
  PlacementWait,
} from "../../../shared/youtube-channels.js";
import { channelOf, learnChannel, markPlaced, uploadsChannelId, waitingPlaylists } from "../channels.js";
import { failureAnswer, refusalAnswer } from "../folder-move/answers.js";
import { moveFolders, type BatchEntry, type ProposedMove } from "../folder-move/batch.js";
import { DiskFault, linksSupported } from "../folder-move/disk.js";
import { planFolderMove, type FolderMoveDeps } from "../folder-move/index.js";
import { holdOf, pendingMove } from "../folder-move/intent.js";
import { downloadRoot, faultRefusal, libraryVolumeAway, moveShape, rootsOf } from "../folder-move/plan.js";
import { readPlaylists, type YoutubePlaylist } from "../playlists.js";
import type { YoutubeStore } from "../store.js";
import { planTargets, type PlacementTarget } from "./targets.js";

export interface PlacementOptions {
  /** The playlists to move; every followed playlist still outside a channel folder when left out. */
  playlistIds?: readonly string[];
  /** Move on a disk without hard links too, where a file is renamed after its new path was read as free. */
  withoutLinks?: boolean;
  /** Called when the run ends, so work that waited on the moved folders goes on. */
  afterRun?: () => void;
}

let running = false;
let refusal: FolderMoveRefusal | null = null;
let entries: PlacementEntry[] = [];
const moved: string[] = [];

export const placementRunning = (): boolean => running;

/** For tests: forgets what earlier runs in this process reported. */
export function resetPlacementReport(): void {
  refusal = null;
  entries = [];
  moved.length = 0;
}

/** A followed channel's id is in its uploads playlist's id, and its name is on its videos: no listing is needed. */
function learnUploadsChannels(store: YoutubeStore, waiting: readonly YoutubePlaylist[]): void {
  const nameOf = store.db
    .prepare(
      `SELECT channel FROM youtube_videos WHERE playlist_id = ? AND channel IS NOT NULL
       GROUP BY channel ORDER BY count(*) DESC, channel LIMIT 1`,
    )
    .pluck();
  for (const playlist of waiting) {
    const channelId = uploadsChannelId(playlist.id);
    if (!channelId || channelOf(playlist.id)) continue;
    const channel = nameOf.get(playlist.id) as string | undefined;
    if (channel) learnChannel(playlist.id, { channelId, channel });
  }
}

/**
 * Where every playlist followed before channel folders would go, by the database alone. One already
 * under its channel's folder is marked placed here, so a move a crash cut off after its records were
 * rewritten is not offered again.
 */
export function placementTargets(store: YoutubeStore): PlacementTarget[] {
  const follows = readPlaylists();
  learnUploadsChannels(store, waitingPlaylists(follows));
  const targets = planTargets(waitingPlaylists(follows), follows, channelOf);
  const now = new Date().toISOString();
  for (const target of targets) if (target.inPlace) markPlaced(target.playlist.id, now);
  return targets.filter((target) => !target.inPlace);
}

const folderOf = (target: PlacementTarget): string | null => target.to && `${target.to.channel}/${target.to.name}`;

/**
 * The playlists still outside a channel folder, and what the last run in this process did. With no
 * playlist pending, as on a new installation or once every playlist has moved, it says nothing else.
 */
export function placementReport(store: YoutubeStore): PlacementReport {
  const pending = placementTargets(store).map((target) => ({ playlistId: target.playlist.id, to: folderOf(target) }));
  const ids = new Set(pending.map((each) => each.playlistId));
  return {
    running,
    refusal: pending.length > 0 ? refusal : null,
    moved: [...moved],
    entries: entries.filter((entry) => ids.has(entry.playlistId)),
    pending,
  };
}

const entryOf = (target: PlacementTarget): PlacementEntry => ({
  playlistId: target.playlist.id,
  title: target.playlist.title,
  channel: target.channel?.name ?? null,
  from: target.playlist.folder,
  to: folderOf(target),
  state: target.to ? "queued" : "waiting",
  wait: target.to ? null : { code: "channel_unknown" },
  files: null,
});

function update(deps: FolderMoveDeps, playlistId: string, change: Partial<PlacementEntry>): void {
  entries = entries.map((entry) => (entry.playlistId === playlistId ? { ...entry, ...change } : entry));
  deps.announce?.("youtube:placement", { playlistId });
}

function wait(deps: FolderMoveDeps, playlistId: string, reason: PlacementWait): void {
  releaseQueuedMove(playlistId);
  update(deps, playlistId, { state: "waiting", wait: reason });
}

const unsettledIds = (): string[] =>
  entries.filter((entry) => entry.state !== "waiting").map((entry) => entry.playlistId);

type NoLinks = Extract<PlacementWait, { code: "no_hard_links" }>;

/** The first root whose disk cannot give a file a second name. A root that is not there has nothing to move. */
async function rootWithoutLinks(store: YoutubeStore): Promise<NoLinks | null> {
  const roots: [PlacementTree, string][] = [
    ["media", downloadRoot()],
    ["notes", store.notesRoot],
  ];
  for (const [tree, dir] of roots)
    if (fs.existsSync(dir) && !(await linksSupported(dir))) return { code: "no_hard_links", tree, path: dir };
  return null;
}

/** Why no move of this run may start; null when the roots are there and can do what a move needs. */
async function runRefusal(
  deps: FolderMoveDeps,
  options: PlacementOptions,
): Promise<FolderMoveRefusal | NoLinks | null> {
  const away = await libraryVolumeAway(deps.store);
  if (away || options.withoutLinks) return away;
  try {
    return await rootWithoutLinks(deps.store);
  } catch (error) {
    if (!(error instanceof DiskFault)) throw error;
    return faultRefusal(rootsOf(deps.store), error);
  }
}

/** The dry run of every queued move. A playlist whose dry run is not clean waits, and the others go on. */
async function dryRun(deps: FolderMoveDeps, targets: readonly PlacementTarget[]): Promise<ProposedMove[]> {
  const clean: ProposedMove[] = [];
  for (const { playlist, to } of targets) {
    if (!to) continue;
    const plan = await planFolderMove(deps, playlist.id, to);
    const files = plan.media.files + (plan.notes?.files ?? 0) + plan.backups;
    update(deps, playlist.id, { files });
    if (plan.refusals.length === 0) clean.push({ playlistId: playlist.id, folder: to });
    else if (pendingMove(playlist.id)) wait(deps, playlist.id, { code: "stopped", failure: null, error: null });
    else wait(deps, playlist.id, { code: "refused", refusals: plan.refusals });
  }
  return clean;
}

/** Why a move of the list that did not finish leaves its playlist waiting. */
function waitOf(entry: Exclude<BatchEntry, { state: "moved" }>): PlacementWait {
  if (entry.state === "not_run") return { code: "not_run" };
  if (entry.state === "error") return { code: "stopped", failure: null, error: entry.error };
  if (entry.outcome.kind === "failed") return { code: "stopped", failure: entry.outcome.failure, error: null };
  return { code: "refused", refusals: entry.outcome.plan.refusals };
}

function settle(deps: FolderMoveDeps, entry: BatchEntry): void {
  if (entry.state !== "moved") {
    wait(deps, entry.playlistId, waitOf(entry));
    return;
  }
  const shown = entries.find((listed) => listed.playlistId === entry.playlistId);
  markPlaced(entry.playlistId, new Date().toISOString());
  releaseQueuedMove(entry.playlistId);
  moved.push(shown?.title ?? entry.playlistId);
  entries = entries.filter((listed) => listed.playlistId !== entry.playlistId);
  deps.announce?.("youtube:placement", { playlistId: entry.playlistId });
}

function whyWaiting(reason: PlacementWait): string {
  switch (reason.code) {
    case "channel_unknown":
      return "YouTube has not named its channel yet";
    case "no_hard_links":
      return `the disk at ${reason.path} cannot hard-link`;
    case "refused":
      return reason.refusals.map((each) => refusalAnswer(each).error).join("; ");
    case "stopped":
      return reason.error ?? (reason.failure ? failureAnswer(reason.failure) : "its earlier move did not finish");
    case "not_run":
      return "the run stopped before its turn";
  }
}

async function carryOut(
  deps: FolderMoveDeps,
  targets: readonly PlacementTarget[],
  options: PlacementOptions,
): Promise<void> {
  const stop = await runRefusal(deps, options);
  if (stop) {
    if (stop.code === "no_hard_links") for (const id of unsettledIds()) wait(deps, id, stop);
    else {
      refusal = stop;
      for (const id of unsettledIds()) wait(deps, id, { code: "not_run" });
      logger.warn("youtube", `No playlist was moved into its channel's folder: ${refusalAnswer(stop).error}`);
    }
    return;
  }
  const clean = await dryRun(deps, targets);
  const report = await moveFolders(deps, clean, {
    onStart: (move) => update(deps, move.playlistId, { state: "moving" }),
    onEntry: (entry) => settle(deps, entry),
  });
  refusal = report.refusal;
}

/**
 * Moves the playlists a person asked for into their Channel/Playlist folders, one at a time, and stops
 * at the first move that does not finish. Nothing calls this on its own. From this call until each
 * playlist's turn, its folder is held, so nothing writes into a folder that is about to move. Returns
 * null when a run is already going, else a promise that settles when this one ends; the run never rejects.
 */
export function startPlacement(deps: FolderMoveDeps, options: PlacementOptions = {}): Promise<void> | null {
  if (running) return null;
  const asked = options.playlistIds;
  const targets = placementTargets(deps.store).filter((target) => !asked || asked.includes(target.playlist.id));
  refusal = null;
  entries = targets.map(entryOf);
  const queued = targets.filter((target) => target.to);
  if (queued.length === 0) {
    deps.announce?.("youtube:placement", {});
    return Promise.resolve();
  }
  holdQueuedMoves(queued.map(({ playlist, to }) => holdOf(moveShape(deps.store, playlist, to))));
  running = true;
  const movedBefore = moved.length;
  return carryOut(deps, queued, options)
    .catch((error: unknown) => {
      logger.error("youtube", `Moving playlists into their channels' folders stopped: ${errorMessage(error)}`);
      for (const id of unsettledIds()) wait(deps, id, { code: "stopped", failure: null, error: errorMessage(error) });
    })
    .finally(() => {
      holdQueuedMoves([]);
      running = false;
      for (const entry of entries)
        if (entry.wait)
          logger.warn("youtube", `${entry.title} stays in the folder ${entry.from}: ${whyWaiting(entry.wait)}`);
      const count = moved.length - movedBefore;
      if (count > 0) logger.info("youtube", `Moved ${count} playlists into their channels' folders`);
      deps.announce?.("youtube:placement", {});
      options.afterRun?.();
    });
}
