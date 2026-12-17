import path from "node:path";
import db from "../../db.js";
import { MEDIA_DIR } from "../../scanner.js";
import { playlistFolder } from "../playlist-folder.js";
import { findPlaylist, readPlaylists } from "../playlists.js";
import type { YoutubeStore } from "../store.js";
import { DiskReading, eachLimited, lstatOrAbsent, within } from "./disk.js";
import { foldersNamed } from "./intent.js";
import type { Roots, Tree } from "./manifest.js";
import { namesVideo, type VideoKeys } from "./move.js";
import { stemOf } from "../file-names.js";
import { notesFolderOf } from "./own-folders.js";
import { shownPath } from "./steps.js";

/** What is known of a move whose record cannot be read: the playlist's own rows, and the folders the record names. */
export interface RowSurvey {
  /** Files the rows name that are on disk. */
  resolved: number;
  /** Files the rows name that are not, as paths below the media or notes folder. */
  gone: string[];
  /** Files of the playlist in a folder the record names and the rows do not point into: a move left them there. */
  stranded: string[];
  /** False when the record names no folder that could be looked into. */
  looked: boolean;
}

declare const resolved: unique symbol;
export type ResolvedProof = RowSurvey & { readonly [resolved]: true };
export const provesResolved = (survey: RowSurvey): survey is ResolvedProof =>
  survey.looked && survey.gone.length === 0 && survey.stranded.length === 0;

interface Named {
  media: string[];
  notes: string[];
  keys: VideoKeys;
}

function filesTheRowsName(store: YoutubeStore, playlistId: string): Named {
  const rows = store.db
    .prepare("SELECT video_id, media_path, subtitle_path, note_path FROM youtube_videos WHERE playlist_id = ?")
    .all(playlistId) as {
    video_id: string;
    media_path: string | null;
    subtitle_path: string | null;
    note_path: string | null;
  }[];
  const inMedia = (stored: string) => (path.isAbsolute(stored) ? stored : path.join(MEDIA_DIR, stored));
  const subtitles = new Set(rows.flatMap((row) => (row.subtitle_path ? [inMedia(row.subtitle_path)] : [])));
  const outputs = (
    db.prepare("SELECT srt_path, output_path FROM jobs WHERE status = 'done'").all() as {
      srt_path: string;
      output_path: string;
    }[]
  ).flatMap((job) => (subtitles.has(job.srt_path) ? [job.output_path] : []));
  return {
    media: [
      ...rows.flatMap((row) =>
        [row.media_path, row.subtitle_path].flatMap((stored) => (stored ? [inMedia(stored)] : [])),
      ),
      ...outputs,
    ],
    notes: rows.flatMap((row) => (row.note_path ? [row.note_path] : [])),
    keys: {
      ids: new Set(rows.map((row) => row.video_id)),
      stems: rows.flatMap((row) => (row.media_path ? [stemOf(row.media_path)] : [])),
    },
  };
}

const holds = (dir: string, inner: string): boolean => inner === dir || within(dir, inner);

/** The playlist's files in the folder: all below it, or in a folder other follows save into, those under its video ids. */
async function ownFilesIn(
  disk: DiskReading,
  tree: Tree,
  root: string,
  dir: string,
  shared: boolean,
  keys: VideoKeys,
): Promise<string[]> {
  const names = await disk.filesBelow(root, dir, !shared);
  return names
    .filter((name) => !shared || namesVideo(tree, name, keys))
    .map((name) => path.join(dir, ...name.split("/")));
}

/**
 * Reads the disk for a move whose record cannot be read. A fault of the disk is thrown, not counted: a
 * folder that cannot be read says nothing about what is in it.
 */
export async function surveyRows(store: YoutubeStore, playlistId: string, roots: Roots): Promise<RowSurvey> {
  const named = filesTheRowsName(store, playlistId);
  const gone: string[] = [];
  await eachLimited([...named.media, ...named.notes], async (file) => {
    if (!(await lstatOrAbsent(file))) gone.push(shownPath(roots, file));
  });

  const playlist = findPlaylist(playlistId);
  const others = readPlaylists().filter((other) => other.id !== playlistId);
  const own = playlist ? playlistFolder(playlist) : null;
  const inOriginals = (dir: string) => path.join(roots.originals, path.relative(MEDIA_DIR, dir));
  const mediaHomes = [...named.media.map((file) => path.dirname(file)), ...(own ? [own.abs] : [])];
  const homes: Record<Tree, string[]> = {
    media: mediaHomes,
    originals: mediaHomes.map(inOriginals),
    notes: [
      ...named.notes.map((file) => path.dirname(file)),
      ...(playlist ? [path.join(roots.notes, ...notesFolderOf(playlist.folder).split("/"))] : []),
    ],
  };
  const othersMedia = others.flatMap((other) => playlistFolder(other)?.abs ?? []);
  const othersIn: Record<Tree, string[]> = {
    media: othersMedia,
    originals: othersMedia.map(inOriginals),
    notes: others.map((other) => path.join(roots.notes, ...notesFolderOf(other.folder).split("/"))),
  };
  const folders = foldersNamed(playlistId);
  const candidates: [Tree, string][] = [
    ...folders.media.flatMap((rel): [Tree, string][] => [
      ["media", path.join(roots.media, ...rel.split("/"))],
      ["originals", path.join(roots.originals, ...rel.split("/"))],
    ]),
    ...folders.notes.map((rel): [Tree, string] => ["notes", path.join(roots.notes, ...rel.split("/"))]),
  ];
  const disk = new DiskReading();
  const stranded: string[] = [];
  for (const [tree, dir] of candidates) {
    if (homes[tree].some((home) => holds(dir, home))) continue;
    const shared = othersIn[tree].some((other) => holds(dir, other));
    for (const file of await ownFilesIn(disk, tree, roots[tree], dir, shared, named.keys))
      stranded.push(shownPath(roots, file));
  }
  return {
    resolved: named.media.length + named.notes.length - gone.length,
    gone: gone.sort(),
    stranded: [...new Set(stranded)].sort(),
    looked: folders.media.length > 0,
  };
}
