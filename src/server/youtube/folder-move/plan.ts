import fs from "node:fs";
import path from "node:path";
import db from "../../db.js";
import { getSetting } from "../../config.js";
import { correctionOriginalsRoot } from "../../corrections.js";
import { normalizeMediaSubfolder } from "../../media-paths.js";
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
import { COMPETING } from "./classify.js";
import { pendingMove, pendingMoves } from "./intent.js";
import { OBSTACLE, TREES, type ManifestEntry, type Roots, type Tree } from "./manifest.js";
import { movedPath, ownFile, treeOf, type StoredMove } from "./move.js";

export { movedPath, treeOf, type StoredMove } from "./move.js";

export interface FolderMoveDeps {
  store: YoutubeStore;
  worker: { activeVideos(): ReadonlySet<string> };
  transcribeInputs?: () => readonly string[];
  /** Tells the open pages how far a running move is. */
  announce?: (event: string, data: object) => void;
}

export const rootsOf = (store: YoutubeStore): Roots => ({
  media: MEDIA_DIR,
  notes: store.notesRoot,
  originals: correctionOriginalsRoot(),
});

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

/**
 * The playlist whose unfinished move uses one of these folders, at either end. Its move may still rename
 * files there, so no other move and no new follow may use them until it is finished.
 */
export function reservedBy(exceptId: string | null, folders: readonly string[]): string | null {
  const keys = folders.map((folder) => folderKey(folder.trim()));
  const overlaps = (held: string) =>
    keys.some((key) => folderWithin(key, folderKey(held)) || folderWithin(folderKey(held), key));
  const holder = pendingMoves().find(
    (pending) => pending.playlistId !== exceptId && [pending.source, pending.target].some(overlaps),
  );
  return holder?.playlistId ?? null;
}

/** The folders and video ids a move to this name would have, before the disk is read: enough to hold its files. */
export const moveShape = (store: YoutubeStore, playlist: YoutubePlaylist, raw: unknown): StoredMove =>
  draftMove(store, playlist, raw).move;

/** Why the name alone rules the move out, before the disk is read. */
function namingRefusals(store: YoutubeStore, draft: Draft, holdsLock: boolean): FolderMoveRefusal[] {
  const { move, others, insideRoot } = draft;
  const refusals: FolderMoveRefusal[] = [];
  const running = holdsLock ? null : folderMoveRunning()?.playlistId;
  const pending = pendingMove(move.playlistId)?.playlistId ?? running;
  if (pending) refusals.push({ code: "move_pending", playlist: followRefOf(store, pending) });
  if (!insideRoot) return [...refusals, { code: "download_root" }];
  const sameFolder =
    move.folder.to === move.folder.from ||
    (move.split.media && folderKey(move.folder.to) === folderKey(move.folder.from));
  if (sameFolder) return [...refusals, { code: "same_folder" }];
  const user = sharing(move.folder.to, others)[0] ?? (move.notes ? sharingNotes(move.notes.to, others)[0] : undefined);
  if (user) refusals.push({ code: "folder_in_use", by: followRef(store, user) });
  const reserved = reservedBy(move.playlistId, [move.folder.from, move.folder.to]);
  if (reserved) refusals.push({ code: "folder_reserved", playlist: followRefOf(store, reserved) });
  return refusals;
}

interface Manifest {
  entries: ManifestEntry[];
  /** Links found where the move's files and folders are: a move never follows one, so it does not start. */
  links: string[];
}

async function manifestOf(move: StoredMove, roots: Roots, disk: DiskReading): Promise<Manifest> {
  const entries: ManifestEntry[] = [];
  const links: string[] = [];
  for (const tree of TREES) {
    const { folders, split } = treeOf(move, tree);
    if (!folders) continue;
    for (const folder of [folders.from, folders.to]) {
      const link = await disk.linkOnTheWay(roots[tree], diskPath(roots, tree, folder));
      if (link) links.push(path.relative(roots[tree], link).split(path.sep).join("/"));
    }
    const dir = diskPath(roots, tree, folders.from);
    const names = (await disk.filesBelow(roots[tree], dir, !split)).filter(
      (name) => !split || ownFile(tree, name, move),
    );
    await eachLimited(names, async (name) => {
      const found = await disk.occupant(roots[tree], path.join(dir, ...name.split("/")));
      if (found === OBSTACLE) links.push(`${folders.from}/${name}`);
      else if (found) {
        const { size, mtimeMs } = found;
        entries.push({ tree, from: `${folders.from}/${name}`, to: `${folders.to}/${name}`, size, mtimeMs });
      }
    });
  }
  entries.sort((a, b) => TREES.indexOf(a.tree) - TREES.indexOf(b.tree) || (a.from < b.from ? -1 : 1));
  return { entries, links: links.sort() };
}

const downloadRoot = (): string =>
  path.join(MEDIA_DIR, ...(normalizeMediaSubfolder(getSetting("youtube_download_dir")) ?? "").split("/"));

async function emptyOrGone(dir: string): Promise<boolean> {
  const names = await fs.promises.readdir(dir).catch(() => null);
  return !names || names.length === 0;
}

/** The first link on the way from the media folder to a playlist's folder, as a path below the media folder. */
async function linkTo(disk: DiskReading, folder: string): Promise<string | null> {
  const dir = path.join(downloadRoot(), ...folder.split("/"));
  const link = await disk.linkOnTheWay(MEDIA_DIR, dir);
  return link && path.relative(MEDIA_DIR, link).split(path.sep).join("/");
}

/**
 * The root that looks unmounted while the move lists files below it: it is not a folder, or holds
 * nothing. An unmounted share is an empty folder, and a reading of one takes every file for deleted.
 */
export async function volumeAway(move: StoredMove, roots: Roots): Promise<FolderMoveRefusal | null> {
  const lists = (tree: Tree) => move.entries.some((entry) => entry.tree === tree);
  if (lists("media") && (await emptyOrGone(downloadRoot())))
    return { code: "volume_away", tree: "media", path: downloadRoot() };
  if (lists("notes") && (await emptyOrGone(roots.notes)))
    return { code: "volume_away", tree: "notes", path: roots.notes };
  return null;
}

/** The same for the whole library: a root that holds nothing while the records name files below it. */
export async function libraryVolumeAway(store: YoutubeStore): Promise<FolderMoveRefusal | null> {
  const names = (column: "media_path" | "note_path") =>
    store.db.prepare(`SELECT 1 FROM youtube_videos WHERE ${column} IS NOT NULL LIMIT 1`).get() !== undefined;
  if (names("media_path") && (await emptyOrGone(downloadRoot())))
    return { code: "volume_away", tree: "media", path: downloadRoot() };
  if (names("note_path") && (await emptyOrGone(store.notesRoot)))
    return { code: "volume_away", tree: "notes", path: store.notesRoot };
  return null;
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
    const taken = (await disk.folder(roots[tree], to))?.size ?? (await disk.occupant(roots[tree], to));
    if (taken) refusals.push({ code: "target_exists", path: folders.to });
  }
  if (recordsUnder(store, move.media.to)) refusals.push({ code: "target_has_records", path: move.media.to });
  const standing = standingOf(move.entries, await readListing(move.entries, roots));
  const stateOf = (index: number) => standing.states[index]!;
  const inTheWay = move.entries.filter((_, index) => COMPETING.includes(stateOf(index)));
  // A merge never replaces a backup: one of the same name at the new folder keeps the move from starting.
  const backup = inTheWay.find((entry) => entry.tree === "originals");
  if (backup) refusals.push({ code: "backup_in_the_way", path: backup.to });
  const other = inTheWay.find((entry) => entry.tree !== "originals");
  if (other && !refusals.some((refusal) => refusal.code === "target_exists"))
    refusals.push({ code: "target_exists", path: other.to });
  // A file that left or changed between the two readings is one something else is working on.
  const unsettled = move.entries.find((_, index) => stateOf(index) !== "old" && !COMPETING.includes(stateOf(index)));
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
  const disk = new DiskReading();
  const unplaceable = naming.some((refusal) => refusal.code === "download_root" || refusal.code === "same_folder");
  if (unplaceable) {
    // A folder that is a link out of the media folder is not inside it: the link is the thing to name.
    const link = (await linkTo(disk, move.folder.from)) ?? (await linkTo(disk, move.folder.to));
    const refusals: FolderMoveRefusal[] = link ? [{ code: "symlink", path: link }] : naming;
    return { plan: { ...draft.plan, refusal: refusals[0]!, refusals }, move: null };
  }
  const { entries, links } = await manifestOf(move, roots, disk);
  move.entries = entries;
  const linked: FolderMoveRefusal[] = links.slice(0, 1).map((link) => ({ code: "symlink", path: link }));
  const onDisk = [...linked, ...(await diskRefusals(deps.store, move, roots, disk))];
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
