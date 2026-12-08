import fs from "node:fs";
import path from "node:path";
import db from "../../db.js";
import { MEDIA_DIR } from "../../scanner.js";
import type { YoutubeStore } from "../store.js";
import { eachLimited } from "./disk.js";

/** The files a playlist's rows name, checked on disk by name: all a move leaves to go by when its record cannot be read. */
export interface RowSurvey {
  resolved: number;
  /** Full paths of the files the rows name that are not on disk. */
  gone: string[];
}

declare const resolved: unique symbol;
/** Every file the rows name is on disk where they name it, so an unreadable record may go with nothing rewritten. */
export type ResolvedProof = RowSurvey & { readonly [resolved]: true };
export const provesResolved = (survey: RowSurvey): survey is ResolvedProof => survey.gone.length === 0;

export async function surveyRows(store: YoutubeStore, playlistId: string): Promise<RowSurvey> {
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
  const all = [...files, ...outputs];
  const gone: string[] = [];
  await eachLimited(all, async (file) => {
    const found = await fs.promises.lstat(file).then(
      () => true,
      () => false,
    );
    if (!found) gone.push(file);
  });
  return { resolved: all.length - gone.length, gone: gone.sort() };
}
