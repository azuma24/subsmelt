import fs from "node:fs";
import path from "node:path";
import db from "../../db.js";
import { correctionOriginalsRoot } from "../../corrections.js";
import { MEDIA_DIR } from "../../scanner.js";
import { inFlightTranscriptions } from "../../transcription/in-flight.js";
import {
  folderKey,
  folderWithin,
  type BusyWork,
  type FolderMovePlan,
  type FolderMoveRefusal,
  type FollowRef,
} from "../../../shared/youtube-folders.js";
import { noteFolderSegments } from "../note.js";
import { playlistFolder } from "../playlist-folder.js";
import { parseFolderName, readPlaylists, type YoutubePlaylist } from "../playlists.js";
import type { YoutubeStore } from "../store.js";
import { readIntent } from "./intent.js";
import { isEmptyDir, listed, stepPath, type MoveStep, type Roots, type Tree } from "./steps.js";

export interface FolderMoveDeps {
  store: YoutubeStore;
  worker: { activeVideos(): ReadonlySet<string> };
  transcribeInputs?: () => readonly string[];
}

export interface StoredMove {
  playlistId: string;
  mode: "whole" | "split";
  folder: { from: string; to: string };
  media: { from: string; to: string };
  notes: { from: string; to: string } | null;
  split: { media: boolean; notes: boolean };
  videoIds: string[];
  steps: MoveStep[];
}

export const rootsOf = (store: YoutubeStore): Roots => ({
  media: MEDIA_DIR,
  notes: store.notesRoot,
  originals: correctionOriginalsRoot(),
});

const isInside = (rel: string) =>
  rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

// Downloads are named "<title> [<id>].<ext>"; notes "<title> (<id>).md", or "<id>.md" alone.
const MEDIA_IDS = /\[([^[\]]+)\]\./g;
const NOTE_ID = /\(([^()]+)\)\.md$/;
const BARE_NOTE_ID = /^(.+)\.md$/;

// Read once per move: a split move matches thousands of names and rows against its video ids.
const idSets = new WeakMap<StoredMove, ReadonlySet<string>>();
function idsOf(move: StoredMove): ReadonlySet<string> {
  const known = idSets.get(move);
  if (known) return known;
  const ids = new Set(move.videoIds);
  idSets.set(move, ids);
  return ids;
}

function ownFile(tree: Tree, name: string, move: StoredMove): boolean {
  const ids = idsOf(move);
  if (tree !== "notes") return [...name.matchAll(MEDIA_IDS)].some((match) => ids.has(match[1]!));
  return [NOTE_ID.exec(name)?.[1], BARE_NOTE_ID.exec(name)?.[1]].some((id) => id !== undefined && ids.has(id));
}

export function movedPath(move: StoredMove, roots: Roots, tree: Tree, file: string): string | null {
  const folders = tree === "notes" ? move.notes : move.media;
  if (!folders) return null;
  const rel = path.relative(stepPath(roots, tree, folders.from), file);
  if (!isInside(rel)) return null;
  const split = tree === "notes" ? move.split.notes : move.split.media;
  if (split && (rel.includes(path.sep) || !ownFile(tree, rel, move))) return null;
  return path.join(stepPath(roots, tree, folders.to), rel);
}

const parentOf = (folder: string) => (path.posix.dirname(folder) === "." ? "" : path.posix.dirname(folder));
const sharing = (folder: string, others: readonly YoutubePlaylist[]) =>
  others.filter((other) => folderWithin(folderKey(other.folder), folderKey(folder)));
const notesFolderOf = (folder: string) => noteFolderSegments(folder).join("/");
const sharingNotes = (notes: string, others: readonly YoutubePlaylist[]) =>
  others.filter((other) => folderWithin(folderKey(notesFolderOf(other.folder)), folderKey(notes)));

function followRef(store: YoutubeStore, follow: YoutubePlaylist): FollowRef {
  const channel = store.db
    .prepare(
      `SELECT channel FROM youtube_videos WHERE playlist_id = ? AND channel IS NOT NULL
       GROUP BY channel ORDER BY count(*) DESC, channel LIMIT 1`,
    )
    .pluck()
    .get(follow.id) as string | undefined;
  return { id: follow.id, title: follow.title, channel: channel ?? null, folder: follow.folder };
}

const entries = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

function draftMove(
  store: YoutubeStore,
  playlist: YoutubePlaylist,
  raw: unknown,
): { move: StoredMove; plan: FolderMovePlan } {
  const name = parseFolderName(raw);
  const toFolder = name.ok ? [parentOf(playlist.folder), name.value].filter(Boolean).join("/") : playlist.folder;
  const others = readPlaylists().filter((other) => other.id !== playlist.id);
  const from = playlistFolder(playlist);
  const to = playlistFolder({ folder: toFolder });
  const notesFrom = notesFolderOf(playlist.folder);
  const notesTo = notesFolderOf(toFolder);
  const notes = notesFrom === notesTo ? null : { from: notesFrom, to: notesTo };
  const sharedWith = sharing(playlist.folder, others);
  const split = { media: sharedWith.length > 0, notes: sharingNotes(notesFrom, others).length > 0 };
  const videoIds = store.db
    .prepare("SELECT video_id FROM youtube_videos WHERE playlist_id = ?")
    .pluck()
    .all(playlist.id) as string[];
  const move: StoredMove = {
    playlistId: playlist.id,
    mode: split.media ? "split" : "whole",
    folder: { from: playlist.folder, to: toFolder },
    media: { from: from?.rel ?? "", to: to?.rel ?? "" },
    notes,
    split,
    videoIds,
    steps: [],
  };
  const plan: FolderMovePlan = {
    playlistId: playlist.id,
    mode: move.mode,
    folder: move.folder,
    media: { ...move.media, files: 0 },
    notes: notes && { ...notes, files: 0 },
    sharedWith: sharedWith.map((other) => followRef(store, other)),
    refusal: name.ok
      ? namingRefusal(store, move, others, Boolean(from && to))
      : { code: "invalid_name", rule: name.rule },
  };
  return { move, plan };
}

function namingRefusal(
  store: YoutubeStore,
  move: StoredMove,
  others: readonly YoutubePlaylist[],
  insideRoot: boolean,
): FolderMoveRefusal | null {
  const pending = readIntent();
  if (pending) {
    const held = readPlaylists().find((other) => other.id === pending.playlistId);
    const playlist = held
      ? followRef(store, held)
      : { id: pending.playlistId, title: pending.playlistId, channel: null, folder: "" };
    return { code: "move_pending", playlist };
  }
  if (!insideRoot) return { code: "download_root" };
  if (move.folder.to === move.folder.from) return { code: "same_folder" };
  if (move.split.media && folderKey(move.folder.to) === folderKey(move.folder.from)) return { code: "same_folder" };
  const user = sharing(move.folder.to, others)[0] ?? (move.notes ? sharingNotes(move.notes.to, others)[0] : undefined);
  return user ? { code: "folder_in_use", by: followRef(store, user) } : null;
}

function stepsFor(move: StoredMove, roots: Roots): MoveStep[] {
  const trees: { tree: Tree; folders: { from: string; to: string } | null; split: boolean }[] = [
    { tree: "media", folders: move.media, split: move.split.media },
    { tree: "notes", folders: move.notes, split: move.split.notes },
    { tree: "originals", folders: move.media, split: move.split.media },
  ];
  return trees.flatMap(({ tree, folders, split }): MoveStep[] => {
    if (!folders || !listed(stepPath(roots, tree, folders.from))) return [];
    // Backups an earlier folder of the new name left stay: this folder's join them one by one.
    const merge = tree === "originals" && entries(stepPath(roots, tree, folders.to)).length > 0;
    if (!split && !merge) return [{ tree, kind: "dir", ...folders }];
    return entries(stepPath(roots, tree, folders.from))
      .filter((name) => !split || ownFile(tree, name, move))
      .map((name) => ({ tree, kind: "file", from: `${folders.from}/${name}`, to: `${folders.to}/${name}` }));
  });
}

function countFiles(dir: string): number {
  try {
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
  } catch {
    return 0;
  }
}

const filesMoved = (steps: readonly MoveStep[], roots: Roots, tree: Tree) =>
  steps
    .filter((step) => step.tree === tree)
    .reduce((sum, step) => sum + (step.kind === "dir" ? countFiles(stepPath(roots, tree, step.from)) : 1), 0);

export function buildMove(
  deps: FolderMoveDeps,
  playlist: YoutubePlaylist,
  raw: unknown,
): { plan: FolderMovePlan; move: StoredMove | null } {
  const roots = rootsOf(deps.store);
  const { move, plan } = draftMove(deps.store, playlist, raw);
  if (plan.refusal) return { plan, move: null };
  move.steps = stepsFor(move, roots);
  const counted: FolderMovePlan = {
    ...plan,
    media: { ...plan.media, files: filesMoved(move.steps, roots, "media") },
    notes: plan.notes && { ...plan.notes, files: filesMoved(move.steps, roots, "notes") },
  };
  const refusal = diskRefusal(deps.store, move, roots) ?? busyRefusal(deps, move, roots);
  return { plan: { ...counted, refusal }, move: refusal ? null : move };
}

export const likePrefix = (prefix: string) => `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function recordsUnder(store: YoutubeStore, rel: string): boolean {
  const abs = path.join(MEDIA_DIR, ...rel.split("/")) + path.sep;
  const relPrefix = `${rel}/`;
  const videos = store.db
    .prepare(
      "SELECT media_path FROM youtube_videos WHERE media_path LIKE ? ESCAPE '\\' OR media_path LIKE ? ESCAPE '\\'",
    )
    .pluck()
    .all(likePrefix(relPrefix), likePrefix(abs)) as string[];
  const jobs = db
    .prepare(
      `SELECT srt_path, output_path, video_path FROM jobs
       WHERE srt_path LIKE @abs ESCAPE '\\' OR output_path LIKE @abs ESCAPE '\\' OR video_path LIKE @abs ESCAPE '\\'`,
    )
    .all({ abs: likePrefix(abs) }) as { srt_path: string; output_path: string; video_path: string | null }[];
  const settings = db
    .prepare("SELECT path FROM folder_settings WHERE path = ? OR path LIKE ? ESCAPE '\\'")
    .pluck()
    .all(rel, likePrefix(relPrefix)) as string[];
  const stored = [...videos, ...jobs.flatMap((job) => [job.srt_path, job.output_path, job.video_path ?? ""])];
  return (
    stored.some((file) => file.startsWith(relPrefix) || file.startsWith(abs)) ||
    settings.some((folder) => folder === rel || folder.startsWith(relPrefix))
  );
}

function diskRefusal(store: YoutubeStore, move: StoredMove, roots: Roots): FolderMoveRefusal | null {
  const trees = [
    { tree: "media" as const, folders: move.media },
    { tree: "notes" as const, folders: move.notes },
  ];
  for (const { tree, folders } of trees) {
    if (!folders) continue;
    const from = stepPath(roots, tree, folders.from);
    const to = stepPath(roots, tree, folders.to);
    const stored = tree === "media" ? recordsUnder(store, folders.from) : notesUnder(store, from);
    if (stored && !listed(from)) return { code: "source_missing", path: folders.from };
    if (listed(to) && !isEmptyDir(to)) return { code: "target_exists", path: folders.to };
  }
  if (recordsUnder(store, move.media.to)) return { code: "target_has_records", path: move.media.to };
  return backupRefusal(move, roots);
}

// A merge never replaces a backup: one of the same name at the new folder keeps the move from starting.
function backupRefusal(move: StoredMove, roots: Roots): FolderMoveRefusal | null {
  const backups = move.steps.filter((step) => step.tree === "originals" && step.kind === "file");
  if (backups.length === 0) return null;
  const taken = new Set(entries(stepPath(roots, "originals", move.media.to)));
  const clash = backups.find((step) => taken.has(path.posix.basename(step.to)));
  return clash ? { code: "backup_in_the_way", path: clash.to } : null;
}

function notesUnder(store: YoutubeStore, dir: string): boolean {
  const notes = store.db
    .prepare("SELECT note_path FROM youtube_videos WHERE note_path LIKE ? ESCAPE '\\'")
    .pluck()
    .all(likePrefix(dir + path.sep)) as string[];
  return notes.some((note) => note.startsWith(dir + path.sep));
}

export function busyRefusal(deps: FolderMoveDeps, move: StoredMove, roots: Roots): FolderMoveRefusal | null {
  const work = new Map<BusyWork["kind"], string[]>();
  const add = (kind: BusyWork["kind"], title: string) => work.set(kind, [...(work.get(kind) ?? []), title]);
  const media = (file: string) => movedPath(move, roots, "media", file) !== null;
  const downloading = deps.store.db
    .prepare("SELECT title FROM youtube_videos WHERE playlist_id = ? AND status = 'downloading'")
    .pluck()
    .all(move.playlistId) as string[];
  for (const title of downloading) add("download", title);
  for (const videoId of deps.worker.activeVideos()) {
    const video = deps.store.getVideo(videoId);
    if (video?.media_path && media(path.join(MEDIA_DIR, video.media_path))) add("subtitles", video.title);
  }
  for (const file of inFlightTranscriptions.keys()) if (media(file)) add("transcription", path.basename(file));
  const running = db
    .prepare("SELECT srt_path, output_path, video_path FROM jobs WHERE status = 'translating'")
    .all() as { srt_path: string; output_path: string; video_path: string | null }[];
  for (const job of running)
    if ([job.srt_path, job.output_path, job.video_path].some((file) => file && media(file)))
      add("translation", path.basename(job.srt_path));
  for (const input of deps.transcribeInputs?.() ?? []) if (media(input)) add("transcribe_queue", path.basename(input));
  if (work.size === 0) return null;
  return {
    code: "busy",
    work: [...work].map(([kind, titles]) => ({ kind, titles: titles.slice(0, 3), count: titles.length })),
  };
}
