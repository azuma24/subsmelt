import fs from "node:fs";
import path from "node:path";
import db from "../../db.js";
import { MEDIA_DIR } from "../../scanner.js";
import type { ForgetSurvey } from "../../../shared/youtube-folders.js";
import type { YoutubeStore } from "../store.js";
import { eachLimited } from "./disk.js";
import type { Intent } from "./intent.js";
import { pathKey, type Listing, type Tree } from "./manifest.js";

declare const resolved: unique symbol;
/** Every file the records name is on disk where they name it, so the move's record may go with nothing rewritten. */
export type ResolvedProof = ForgetSurvey & { readonly [resolved]: true };
export const provesResolved = (survey: ForgetSurvey): survey is ResolvedProof => survey.unresolved.length === 0;

interface Expected {
  tree: Tree | null;
  folder: string;
  found: boolean;
}

function surveyOf(expected: readonly Expected[]): ForgetSurvey {
  const missing = new Map<string, ForgetSurvey["unresolved"][number]>();
  for (const { tree, folder, found } of expected) {
    if (found) continue;
    const key = `${tree}\n${folder}`;
    const group = missing.get(key) ?? { tree, folder, files: 0 };
    missing.set(key, { ...group, files: group.files + 1 });
  }
  const unresolved = [...missing.values()];
  return { resolved: expected.length - unresolved.reduce((sum, group) => sum + group.files, 0), unresolved };
}

/**
 * Where the records of a readable move say its files are, checked by name: before the records were
 * rewritten they name the old paths, after it the new ones. A file is not asked to be the one the move
 * listed, only to be there, because forgetting moves nothing and leaves every record as it is.
 */
export function surveyManifest(intent: Extract<Intent, { kind: "readable" }>, listing: Listing): ForgetSurvey {
  const end = intent.phase === "committed" ? "to" : "from";
  return surveyOf(
    intent.move.entries.map((entry) => ({
      tree: entry.tree,
      folder: path.posix.dirname(entry[end]),
      found: listing.has(pathKey(entry.tree, entry[end])),
    })),
  );
}

/** For a move whose record cannot be read: the files the playlist's own rows name, and whether each is on disk. */
export async function surveyRows(store: YoutubeStore, playlistId: string): Promise<ForgetSurvey> {
  const rows = store.db
    .prepare("SELECT media_path, subtitle_path, note_path FROM youtube_videos WHERE playlist_id = ?")
    .all(playlistId) as { media_path: string | null; subtitle_path: string | null; note_path: string | null }[];
  const inMedia = (stored: string) => (path.isAbsolute(stored) ? stored : path.join(MEDIA_DIR, stored));
  const files = rows.flatMap((row) => [
    ...[row.media_path, row.subtitle_path].flatMap((stored) => (stored ? [inMedia(stored)] : [])),
    ...(row.note_path ? [row.note_path] : []),
  ]);
  const subtitles = new Set(rows.flatMap((row) => (row.subtitle_path ? [inMedia(row.subtitle_path)] : [])));
  const outputs = (
    db.prepare("SELECT srt_path, output_path FROM jobs WHERE status = 'done'").all() as {
      srt_path: string;
      output_path: string;
    }[]
  ).flatMap((job) => (subtitles.has(job.srt_path) ? [job.output_path] : []));
  const expected: Expected[] = [];
  await eachLimited([...files, ...outputs], async (file) => {
    const found = await fs.promises.lstat(file).then(
      () => true,
      () => false,
    );
    expected.push({ tree: null, folder: path.dirname(file), found });
  });
  return surveyOf(expected);
}
