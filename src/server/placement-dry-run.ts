// Prints what a start of SubSmelt would move into Channel/Playlist folders, and moves nothing.
//
// Run it against COPIES: point CONFIG_DIR and DATA_DIR at a copy of the config and data folders (opening
// the database upgrades that copy as a start would), and MEDIA_DIR and NOTES_DIR at the library or a copy
// of it. The library is only read. --probe-links also tests whether each root can hard-link, which writes
// one empty file there and removes it. --json prints the result as JSON.
//
//   CONFIG_DIR=… DATA_DIR=… MEDIA_DIR=… NOTES_DIR=… npm run placement:dry-run -- [--probe-links] [--json]
//   CONFIG_DIR=… DATA_DIR=… MEDIA_DIR=… NOTES_DIR=… node dist/server/placement-dry-run.js [--probe-links] [--json]
import db from "./db.js";
import { placementDryRun, type DryRun } from "./youtube/placement/dry-run.js";
import { NOTES_ROOT, YoutubeStore } from "./youtube/store.js";

const BYTES_PER_MB = 1024 * 1024;

function lines({ refusal, links, rows }: DryRun): string[] {
  const out: string[] = [];
  if (refusal) out.push(`NO MOVE WOULD START: ${refusal}`, "");
  for (const root of links) {
    const state =
      root.error !== null
        ? `could not be tested (${root.error})`
        : root.supported === null
          ? "not tested (pass --probe-links)"
          : root.supported
            ? "supported"
            : "NOT supported";
    out.push(`Hard links in ${root.path}: ${state}`);
  }
  out.push("");
  for (const row of rows) {
    const { media, notes, backups } = row.files;
    out.push(
      `${row.title} (${row.playlistId})`,
      `  channel: ${row.channel ?? "not known"}`,
      `  from:    ${row.from}`,
      `  to:      ${row.to ?? "-"}${row.mode === "split" ? "  (file by file: the folder is shared or moves into itself)" : ""}`,
      `  files:   ${media} media and subtitles, ${notes} notes, ${backups} correction backups, ${(row.bytes / BYTES_PER_MB).toFixed(1)} MB`,
      ...(row.blocks.length > 0 ? row.blocks.map((block) => `  BLOCKED: ${block}`) : ["  would move"]),
      "",
    );
  }
  const ready = rows.filter((row) => row.blocks.length === 0).length;
  out.push(
    `${rows.length} playlists wait for a channel folder: ${ready} would move, ${rows.length - ready} would wait.`,
  );
  return out;
}

const flags = new Set(process.argv.slice(2));
const store = new YoutubeStore(db, { notesRoot: NOTES_ROOT });
const result = await placementDryRun(
  { store, worker: { activeVideos: () => new Set<string>() } },
  { probeLinks: flags.has("--probe-links") },
);
process.stdout.write(`${flags.has("--json") ? JSON.stringify(result, null, 2) : lines(result).join("\n")}\n`);
