import fs from "node:fs";
import type { FolderMoveRefusal } from "../../../shared/youtube-folders.js";
import { refusalAnswer } from "../folder-move/answers.js";
import { DiskFault, linksSupported } from "../folder-move/disk.js";
import { planFolderMove, type FolderMoveDeps } from "../folder-move/index.js";
import { pendingMove } from "../folder-move/intent.js";
import { downloadRoot, libraryVolumeAway } from "../folder-move/plan.js";
import { placementTargets } from "./run.js";

export interface DryRunRow {
  playlistId: string;
  title: string;
  channel: string | null;
  from: string;
  to: string | null;
  mode: "whole" | "split" | null;
  files: { media: number; notes: number; backups: number };
  bytes: number;
  /** Every reason the move would not run now; empty when it would. */
  blocks: string[];
}

export interface DryRun {
  /** Why no move at all would start; null when the download and notes folders are there. */
  refusal: string | null;
  /** Per root, whether its disk can hard-link; null when not asked, since asking writes an empty file. */
  links: { path: string; supported: boolean | null; error: string | null }[];
  rows: DryRunRow[];
}

const CHANNEL_UNKNOWN = "YouTube has not named the playlist's channel yet; its next check asks";
const MOVE_PENDING = "An earlier folder move of this playlist did not finish; finish it on the playlist first";
const NO_LINKS = "This disk cannot hard-link, so the unattended run does not move the playlist";

async function probe(dir: string): Promise<DryRun["links"][number]> {
  try {
    return { path: dir, supported: await linksSupported(dir), error: null };
  } catch (error) {
    if (!(error instanceof DiskFault)) throw error;
    return { path: dir, supported: null, error: error.system };
  }
}

const answer = (refusal: FolderMoveRefusal): string => refusalAnswer(refusal).error;

/**
 * What a start of SubSmelt would move into Channel/Playlist folders, with nothing moved. The library is
 * only read, unless `probeLinks` is set, which writes one empty file into each root and removes it. The
 * database is written inside a transaction that is rolled back.
 */
export async function placementDryRun(deps: FolderMoveDeps, options: { probeLinks?: boolean } = {}): Promise<DryRun> {
  const { db } = deps.store;
  db.exec("BEGIN");
  try {
    const targets = placementTargets(deps.store, new Date().toISOString());
    const away = await libraryVolumeAway(deps.store);
    const roots = [downloadRoot(), deps.store.notesRoot].filter((dir) => fs.existsSync(dir));
    const links: DryRun["links"] = [];
    for (const dir of roots)
      links.push(options.probeLinks ? await probe(dir) : { path: dir, supported: null, error: null });
    const noLinks = links.some((root) => root.supported === false);
    const rows: DryRunRow[] = [];
    for (const { playlist, channel, to } of targets) {
      const row: DryRunRow = {
        playlistId: playlist.id,
        title: playlist.title,
        channel: channel?.name ?? null,
        from: playlist.folder,
        to: to && `${to.channel}/${to.name}`,
        mode: null,
        files: { media: 0, notes: 0, backups: 0 },
        bytes: 0,
        blocks: to ? [] : [CHANNEL_UNKNOWN],
      };
      if (to) {
        const plan = await planFolderMove(deps, playlist.id, to);
        row.mode = plan.mode;
        row.files = { media: plan.media.files, notes: plan.notes?.files ?? 0, backups: plan.backups };
        row.bytes = plan.bytes;
        row.blocks = pendingMove(playlist.id) ? [MOVE_PENDING] : plan.refusals.map(answer);
        if (noLinks) row.blocks.push(NO_LINKS);
      }
      rows.push(row);
    }
    return { refusal: away && answer(away), links, rows };
  } finally {
    db.exec("ROLLBACK");
  }
}
