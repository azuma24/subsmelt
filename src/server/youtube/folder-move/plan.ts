import path from "node:path";
import db from "../../db.js";
import { correctionOriginalsRoot } from "../../corrections.js";
import { folderMoveRunning } from "../../folder-move-lock.js";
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
import { standingOf } from "./classify.js";
import { DiskReading, diskPath, eachLimited, readListing } from "./disk.js";
import { playlistWithPendingMove } from "./intent.js";
import { TREES, type ManifestEntry, type Roots, type Tree } from "./manifest.js";

export interface FolderMoveDeps {
  store: YoutubeStore;
  worker: { activeVideos(): ReadonlySet<string> };
  transcribeInputs?: () => readonly string[];
  /** Tells the open pages how far a running move is. */
  announce?: (event: string, data: object) => void;
}

interface FolderPair {
  from: string;
  to: string;
}

export interface StoredMove {
  playlistId: string;
  mode: "whole" | "split";
  folder: FolderPair;
  media: FolderPair;
  notes: FolderPair | null;
  split: { media: boolean; notes: boolean };
  videoIds: string[];
  /** Every file the move relocates, written before the first one moves. */
  entries: ManifestEntry[];
}

export const rootsOf = (store: YoutubeStore): Roots => ({
  media: MEDIA_DIR,
  notes: store.notesRoot,
  originals: correctionOriginalsRoot(),
});

/** The folders a tree's files move between, and whether only this follow's files in them move. */
export function treeOf(move: StoredMove, tree: Tree): { folders: FolderPair | null; split: boolean } {
  return tree === "notes"
    ? { folders: move.notes, split: move.split.notes }
    : { folders: move.media, split: move.split.media };
}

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

/** Where a stored path under the old folder belongs after the move; null when the move does not own it. */
export function movedPath(move: StoredMove, roots: Roots, tree: Tree, file: string): string | null {
  const { folders, split } = treeOf(move, tree);
  if (!folders) return null;
  const rel = path.relative(diskPath(roots, tree, folders.from), file);
  if (!isInside(rel)) return null;
  if (split && (rel.includes(path.sep) || !ownFile(tree, rel, move))) return null;
  return path.join(diskPath(roots, tree, folders.to), rel);
}

const parentOf = (folder: string) => (path.posix.dirname(folder) === "." ? "" : path.posix.dirname(folder));
const sharing = (folder: string, others: readonly YoutubePlaylist[]) =>
  others.filter((other) => folderWithin(folderKey(other.folder), folderKey(folder)));
const notesFolderOf = (folder: string) => noteFolderSegments(folder).join("/");
const sharingNotes = (notes: string, others: readonly YoutubePlaylist[]) =>
  others.filter((other) => folderWithin(folderKey(notesFolderOf(other.folder)), folderKey(notes)));

export function followRef(store: YoutubeStore, follow: YoutubePlaylist): FollowRef {
  const channel = store.db
    .prepare(
      `SELECT channel FROM youtube_videos WHERE playlist_id = ? AND channel IS NOT NULL
       GROUP BY channel ORDER BY count(*) DESC, channel LIMIT 1`,
    )
    .pluck()
    .get(follow.id) as string | undefined;
  return { id: follow.id, title: follow.title, channel: channel ?? null, folder: follow.folder };
}

/** The follow a message names for a playlist id, even when it is no longer followed. */
export function followRefOf(store: YoutubeStore, playlistId: string): FollowRef {
  const held = readPlaylists().find((other) => other.id === playlistId);
  return held ? followRef(store, held) : { id: playlistId, title: playlistId, channel: null, folder: "" };
}

interface Draft {
  move: StoredMove;
  plan: FolderMovePlan;
  others: YoutubePlaylist[];
  insideRoot: boolean;
}

function draftMove(store: YoutubeStore, playlist: YoutubePlaylist, raw: unknown): Draft {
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
    entries: [],
  };
  const plan: FolderMovePlan = {
    playlistId: playlist.id,
    mode: move.mode,
    folder: move.folder,
    media: { ...move.media, files: 0 },
    notes: notes && { ...notes, files: 0 },
    backups: 0,
    bytes: 0,
    sharedWith: sharedWith.map((other) => followRef(store, other)),
    refusal: name.ok ? null : { code: "invalid_name", rule: name.rule },
    refusals: name.ok ? [] : [{ code: "invalid_name", rule: name.rule }],
  };
  return { move, plan, others, insideRoot: Boolean(from && to) };
}

/** Why the name alone rules the move out, before the disk is read. */
function namingRefusals(store: YoutubeStore, draft: Draft, holdsLock: boolean): FolderMoveRefusal[] {
  const { move, others, insideRoot } = draft;
  const refusals: FolderMoveRefusal[] = [];
  const pending = playlistWithPendingMove() ?? (holdsLock ? null : folderMoveRunning()?.playlistId);
  if (pending) refusals.push({ code: "move_pending", playlist: followRefOf(store, pending) });
  if (!insideRoot) return [...refusals, { code: "download_root" }];
  const sameFolder =
    move.folder.to === move.folder.from ||
    (move.split.media && folderKey(move.folder.to) === folderKey(move.folder.from));
  if (sameFolder) return [...refusals, { code: "same_folder" }];
  const user = sharing(move.folder.to, others)[0] ?? (move.notes ? sharingNotes(move.notes.to, others)[0] : undefined);
  if (user) refusals.push({ code: "folder_in_use", by: followRef(store, user) });
  return refusals;
}

async function manifestOf(move: StoredMove, roots: Roots, disk: DiskReading): Promise<ManifestEntry[]> {
  const entries: ManifestEntry[] = [];
  for (const tree of TREES) {
    const { folders, split } = treeOf(move, tree);
    if (!folders) continue;
    const dir = diskPath(roots, tree, folders.from);
    const names = (await disk.filesBelow(roots[tree], dir, !split)).filter(
      (name) => !split || ownFile(tree, name, move),
    );
    await eachLimited(names, async (name) => {
      const found = await disk.file(roots[tree], path.join(dir, ...name.split("/")));
      if (found) entries.push({ tree, from: `${folders.from}/${name}`, to: `${folders.to}/${name}`, ...found });
    });
  }
  return entries.sort((a, b) => TREES.indexOf(a.tree) - TREES.indexOf(b.tree) || (a.from < b.from ? -1 : 1));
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

function notesUnder(store: YoutubeStore, dir: string): boolean {
  const notes = store.db
    .prepare("SELECT note_path FROM youtube_videos WHERE note_path LIKE ? ESCAPE '\\'")
    .pluck()
    .all(likePrefix(dir + path.sep)) as string[];
  return notes.some((note) => note.startsWith(dir + path.sep));
}

/** Every reason the disk gives against the move: nothing of it may be where a file would go. */
async function diskRefusals(
  store: YoutubeStore,
  move: StoredMove,
  roots: Roots,
  disk: DiskReading,
): Promise<FolderMoveRefusal[]> {
  const refusals: FolderMoveRefusal[] = [];
  for (const tree of ["media", "notes"] as const) {
    const { folders } = treeOf(move, tree);
    if (!folders) continue;
    const from = diskPath(roots, tree, folders.from);
    const to = diskPath(roots, tree, folders.to);
    const stored = tree === "media" ? recordsUnder(store, folders.from) : notesUnder(store, from);
    if (stored && !(await disk.folder(roots[tree], from)))
      refusals.push({ code: "source_missing", path: folders.from });
    const taken = (await disk.isFile(roots[tree], to)) || (await disk.folder(roots[tree], to))?.size;
    if (taken) refusals.push({ code: "target_exists", path: folders.to });
  }
  if (recordsUnder(store, move.media.to)) refusals.push({ code: "target_has_records", path: move.media.to });
  const standing = standingOf(move.entries, await readListing(move.entries, roots));
  const stateOf = (index: number) => standing.states[index]!;
  const inTheWay = move.entries.filter((_, index) => stateOf(index) === "blocked" || stateOf(index) === "both");
  // A merge never replaces a backup: one of the same name at the new folder keeps the move from starting.
  const backup = inTheWay.find((entry) => entry.tree === "originals");
  if (backup) refusals.push({ code: "backup_in_the_way", path: backup.to });
  const other = inTheWay.find((entry) => entry.tree !== "originals");
  if (other && !refusals.some((refusal) => refusal.code === "target_exists"))
    refusals.push({ code: "target_exists", path: other.to });
  // A file that left or changed between the two readings is one something else is working on.
  const unsettled = move.entries.find((_, index) => stateOf(index) === "missing" || stateOf(index) === "changed");
  if (unsettled) refusals.push({ code: "source_missing", path: unsettled.from });
  return refusals;
}

const filesOf = (move: StoredMove, tree: Tree) => move.entries.filter((entry) => entry.tree === tree).length;

/** The plan as the manifest counts it. */
export function planOf(move: StoredMove, sharedWith: FollowRef[] = []): FolderMovePlan {
  return {
    playlistId: move.playlistId,
    mode: move.mode,
    folder: move.folder,
    media: { ...move.media, files: filesOf(move, "media") },
    notes: move.notes && { ...move.notes, files: filesOf(move, "notes") },
    backups: filesOf(move, "originals"),
    bytes: move.entries.reduce((sum, entry) => sum + entry.size, 0),
    sharedWith,
    refusal: null,
    refusals: [],
  };
}

/**
 * What a move to this name would relocate and every reason it would be refused. It reads the disk and
 * the database and changes neither, so it is also the dry run of a move nobody has asked for yet.
 */
export async function buildMove(
  deps: FolderMoveDeps,
  playlist: YoutubePlaylist,
  raw: unknown,
  holdsLock = false,
): Promise<{ plan: FolderMovePlan; move: StoredMove | null }> {
  const roots = rootsOf(deps.store);
  const draft = draftMove(deps.store, playlist, raw);
  const { move } = draft;
  if (draft.plan.refusal) return { plan: draft.plan, move: null };
  const naming = namingRefusals(deps.store, draft, holdsLock);
  const unplaceable = naming.some((refusal) => refusal.code === "download_root" || refusal.code === "same_folder");
  if (unplaceable) return { plan: { ...draft.plan, refusal: naming[0]!, refusals: naming }, move: null };
  const disk = new DiskReading();
  move.entries = await manifestOf(move, roots, disk);
  const onDisk = await diskRefusals(deps.store, move, roots, disk);
  // Read last and without a wait after it, so no work on these files can start between this and the record.
  const busy = busyRefusal(deps, move, roots);
  const refusals = [...naming, ...onDisk, ...(busy ? [busy] : [])];
  const plan = { ...planOf(move, draft.plan.sharedWith), refusal: refusals[0] ?? null, refusals };
  return { plan, move: refusals.length > 0 ? null : move };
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
