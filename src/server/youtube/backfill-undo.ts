import type { Backfill, BackfillUndo, BackfillUndoRecord, FilterPlace, UndoEntry } from "../../shared/youtube.js";
import type { VideoRow, YoutubeStore } from "./store.js";

/** The record 1.0.0 saved: the videos the change released, and the ones it left waiting that were before the start. */
interface SavedBy100 {
  from: Backfill;
  at: string;
  videoIds: string[];
  dateUnknownIds: string[];
  beforeStartIds: string[];
}

/** How long after a filter change its Undo is offered, so a late date retry cannot bring back one the user stopped seeing. */
export const UNDO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const expired = (record: BackfillUndoRecord, now: string) => Date.parse(now) - Date.parse(record.at) > UNDO_WINDOW_MS;

export const DATE_UNKNOWN: FilterPlace = { status: "skipped", skipKind: "date_unknown" };
export const BEFORE_START: FilterPlace = { status: "skipped", skipKind: "before_start" };
export const isWaiting = (place: FilterPlace) => place.status !== "skipped";

/** New and queued are one place: the playlist's mode, not the filter, picks between them. */
export function samePlace(a: FilterPlace, b: FilterPlace): boolean {
  if (a.status !== "skipped" || b.status !== "skipped") return isWaiting(a) && isWaiting(b);
  return a.skipKind === b.skipKind;
}

/** Where a video waiting to download or skipped by a filter is. */
export function placeOf(video: VideoRow): FilterPlace {
  return video.status === "skipped"
    ? ({ status: "skipped", skipKind: video.skip_kind } as FilterPlace)
    : ({ status: video.status } as FilterPlace);
}

/** Moves a video from where it was read to `place`. */
export function putAt(store: YoutubeStore, video: VideoRow, place: FilterPlace, now: string): void {
  if (place.status !== "skipped") store.setStatus(video.video_id, place.status, { now });
  else if (video.status === "skipped") store.setSkipKind(video.video_id, place.skipKind, now);
  else store.setStatus(video.video_id, "skipped", { skipKind: place.skipKind, now });
}

/** An entry worth keeping: the video moved, or it waits for its date, which a retry may still find. */
export const worthKeeping = ({ before, after }: UndoEntry) =>
  !samePlace(before, after) || samePlace(after, DATE_UNKNOWN);

/** Reads a saved record, turning one saved by 1.0.0 into the entries that undo it as 1.0.0 did. */
export function undoRecordFromSaved(
  saved: BackfillUndoRecord | SavedBy100 | null | undefined,
): BackfillUndoRecord | null {
  if (!saved || "videos" in saved) return saved ?? null;
  const dateUnknown = new Set(saved.dateUnknownIds);
  const videos: Record<string, UndoEntry> = {};
  for (const id of saved.beforeStartIds) videos[id] = { before: BEFORE_START, after: DATE_UNKNOWN };
  for (const id of saved.videoIds)
    videos[id] = { before: dateUnknown.has(id) ? DATE_UNKNOWN : BEFORE_START, after: { status: "queued" } };
  return { from: saved.from, at: saved.at, videos };
}

/** The videos of a record that moved and are still where the filter put them, untouched by the user since. */
function standing(store: YoutubeStore, playlistId: string, record: BackfillUndoRecord): [VideoRow, UndoEntry][] {
  return store.playlistVideos(playlistId).flatMap((video): [VideoRow, UndoEntry][] => {
    const entry = record.videos[video.video_id];
    const moved = entry && !samePlace(entry.before, entry.after);
    const filters = video.playlist_id === playlistId && !video.removed_at && !video.user_queued_at;
    const there = filters && (video.status === "skipped" || video.status === "new" || video.status === "queued");
    return moved && there && samePlace(placeOf(video), entry.after) ? [[video, entry]] : [];
  });
}

const released = ({ before, after }: UndoEntry) => !isWaiting(before) && isWaiting(after);

/** The last filter change, within 7 days of it, while some of the videos it released still wait to download, or null. */
export function pendingUndo(store: YoutubeStore, playlistId: string, now: string): BackfillUndo | null {
  const record = store.getSyncState(playlistId).undoBackfill;
  if (!record || expired(record, now)) return null;
  const queued = standing(store, playlistId, record).filter(([, entry]) => released(entry)).length;
  if (queued === 0) return null;
  return { from: record.from, at: record.at, released: Object.values(record.videos).filter(released).length, queued };
}

/**
 * Carries the moves a date retry or the Shorts and live switch made while the
 * last filter change's Undo stands into its record. A video the record has
 * keeps where it was before the change; one it lacks joins with `before`,
 * where the replaced filter would have it, if given. A record past its 7 days,
 * or none of whose videos is still where the change put it, can no longer be
 * undone, so it goes rather than come back with these.
 */
export function followInUndo(
  store: YoutubeStore,
  playlistId: string,
  moves: { videoId: string; after: FilterPlace; before?: FilterPlace }[],
  now: string,
): void {
  const record = store.getSyncState(playlistId).undoBackfill;
  if (!record || moves.length === 0) return;
  if (expired(record, now) || standing(store, playlistId, record).length === 0) {
    store.updateSyncState(playlistId, { undoBackfill: null });
    return;
  }
  const videos = { ...record.videos };
  for (const { videoId, after, before } of moves) {
    const from = videos[videoId]?.before ?? before;
    if (!from) continue;
    if (worthKeeping({ before: from, after })) videos[videoId] = { before: from, after };
    else delete videos[videoId];
  }
  store.updateSyncState(playlistId, { undoBackfill: { ...record, videos } });
}

/**
 * Undoes the last filter change while it is still offered: every video it,
 * the retries or the switch moved that is still where they put it goes back
 * to where it was. Needs no YouTube lookup, so an undo works while YouTube
 * pushes back. Returns the filter to save again, or null when there is no
 * change to undo. A record past its 7 days goes.
 */
export function undoBackfillChange(
  store: YoutubeStore,
  playlistId: string,
  now: string,
): { from: Backfill; skipped: number } | null {
  const record = store.getSyncState(playlistId).undoBackfill;
  if (!record) return null;
  if (expired(record, now)) store.updateSyncState(playlistId, { undoBackfill: null });
  if (!pendingUndo(store, playlistId, now)) return null;
  const videos = standing(store, playlistId, record);
  for (const [video, entry] of videos) putAt(store, video, entry.before, now);
  store.updateSyncState(playlistId, { undoBackfill: null });
  return { from: record.from, skipped: videos.filter(([, entry]) => released(entry)).length };
}
