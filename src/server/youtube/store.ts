import type Database from "better-sqlite3";
import { hasForeignKey, rebuildTable, transactionCheckingForeignKeys } from "../table-rebuild.js";
import { undoRecordFromSaved } from "./backfill-undo.js";
import { PLAYLISTS_TABLE_SQL } from "./playlists-table.js";
import { blockedNoteReason, NoteJournal, relativeNotePath } from "./note-journal.js";
import { isChannelUploads } from "./urls.js";
import { isSoftRateLimit } from "./ytdlp.js";
import { NO_SPEECH_SUMMARY } from "../transcription-history.js";
import { canTransition, USER_ACTIONS, type SkipKind, type UserAction, type VideoStatus } from "./video-status.js";
import type {
  ContentKind,
  Cooldown,
  CooldownCause,
  FailureCause,
  PlaylistCounts,
  PlaylistSyncState,
  RetryAllResult,
  SubtitlePlan,
} from "../../shared/youtube.js";

/** The videos table as this version creates it. A video keeps its playlist's row, followed or not. */
function videosTableSql(name: string): string {
  return `
  CREATE TABLE IF NOT EXISTS ${name} (
    video_id      TEXT PRIMARY KEY,
    playlist_id   TEXT NOT NULL REFERENCES youtube_playlists (id),
    title         TEXT NOT NULL,
    channel       TEXT,
    duration_s    INTEGER,
    published_at  TEXT,
    added_at      TEXT,
    status        TEXT NOT NULL,
    skip_kind     TEXT,
    reason        TEXT,
    attempts      INTEGER NOT NULL DEFAULT 0,
    retry_after   TEXT,
    media_path    TEXT,
    subtitle_path TEXT,
    note_path     TEXT,
    user_queued_at TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    subtitle_plan TEXT,
    transcript_source TEXT,
    content_kind  TEXT,
    failure_cause TEXT
  )`;
}

const SCHEMA = `
  ${PLAYLISTS_TABLE_SQL};
  ${videosTableSql("youtube_videos")};
  CREATE INDEX IF NOT EXISTS idx_youtube_videos_playlist ON youtube_videos (playlist_id, status);
  -- The note reconciliation walks saved notes in id order, a batch at a time.
  CREATE INDEX IF NOT EXISTS idx_youtube_videos_saved_notes ON youtube_videos (video_id) WHERE note_path IS NOT NULL;
  CREATE TABLE IF NOT EXISTS youtube_playlist_items (
    playlist_id   TEXT NOT NULL,
    video_id      TEXT NOT NULL REFERENCES youtube_videos(video_id),
    position      INTEGER,
    first_seen_at TEXT NOT NULL,
    removed_at    TEXT,
    PRIMARY KEY (playlist_id, video_id)
  );
  -- Exact upload dates a backfill looked up, kept so a sync cut short by YouTube resumes where it stopped.
  CREATE TABLE IF NOT EXISTS youtube_exact_dates (
    video_id    TEXT PRIMARY KEY,
    upload_date TEXT NOT NULL
  );
  -- Upload-date lookups that found nothing for a video waiting on its date, so the next retry waits longer.
  CREATE TABLE IF NOT EXISTS youtube_date_lookups (
    video_id  TEXT PRIMARY KEY,
    misses    INTEGER NOT NULL,
    tried_at  TEXT NOT NULL,
    retry_at  TEXT NOT NULL
  );
  -- The modification time a downloaded file got from its upload time, so a later start need not read its info JSON.
  CREATE TABLE IF NOT EXISTS youtube_media_dates (
    video_id  TEXT PRIMARY KEY,
    mtime_ms  INTEGER NOT NULL
  );
  -- Downloaded files the startup pass could not date (missing, no known upload time, or the change failed): tried again from retry_at.
  CREATE TABLE IF NOT EXISTS youtube_media_date_waits (
    video_id  TEXT PRIMARY KEY,
    retry_at  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS youtube_sync_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

/** One entry of a flat playlist listing. Missing fields stay null. */
export type { ContentKind, Cooldown, CooldownCause, PlaylistCounts, PlaylistSyncState, SubtitlePlan };

export interface ListingEntry {
  videoId: string;
  contentKind?: ContentKind | null;
  title: string | null;
  channel: string | null;
  durationS: number | null;
  /** YYYY-MM-DD. Approximate from a flat listing, exact once looked up. */
  publishedAt: string | null;
  position: number;
}

export interface InitialState {
  status: VideoStatus;
  skipKind?: SkipKind | null;
  reason?: string | null;
}

/** A listing entry plus what a first sighting of it should store. */
export interface ListedVideo extends ListingEntry {
  initial: InitialState;
}

export interface VideoRow {
  video_id: string;
  playlist_id: string;
  title: string;
  channel: string | null;
  duration_s: number | null;
  published_at: string | null;
  added_at: string | null;
  status: VideoStatus;
  skip_kind: SkipKind | null;
  reason: string | null;
  attempts: number;
  retry_after: string | null;
  media_path: string | null;
  subtitle_path: string | null;
  note_path: string | null;
  /** Set when the user asked for this video: it goes first and a filter change leaves it alone. */
  user_queued_at: string | null;
  /** Where the transcript came from: "youtube_captions" or "whisper:<model>". */
  transcript_source: string | null;
  /** JSON SubtitlePlan: the spoken language and the route each picked language took. */
  subtitle_plan: string | null;
  content_kind: ContentKind | null;
  /** Why the video failed, a FailureCause; set by the step that failed, null for rows that failed before it was kept. */
  failure_cause: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlaylistVideoRow extends VideoRow {
  position: number | null;
  first_seen_at: string;
  removed_at: string | null;
}

export interface ApplyListingResult {
  added: number;
  removed: number;
  restored: number;
}

const COOLDOWN_BASE_MS = 60 * 60_000;
const COOLDOWN_MAX_MS = 24 * 60 * 60_000;
const COOLDOWN_KEY = "cooldown";
// A video whose upload date a lookup did not find is asked again an hour later, then twice as long each time, up to a week.
const DATE_RETRY_FIRST_MS = 60 * 60_000;
const DATE_RETRY_MAX_MS = 7 * 24 * 60 * 60_000;

/** Columns a status move may also set. Unset reason and retryAfter clear; the rest keep their value. */
export interface StatusFields {
  now: string;
  skipKind?: SkipKind | null;
  reason?: string | null;
  retryAfter?: string | null;
  attempts?: number;
  mediaPath?: string | null;
  /** The transcript in the spoken language, relative to MEDIA_DIR. */
  subtitlePath?: string | null;
  transcriptSource?: string | null;
  subtitlePlan?: SubtitlePlan | null;
  userQueuedAt?: string | null;
  /** Why the step failed, with `reason`. Unset clears, as reason does. */
  failure?: FailureCause | null;
}

export interface VideoMetadata {
  title?: string | null;
  channel?: string | null;
  durationS?: number | null;
  publishedAt?: string | null;
}

export class IllegalTransitionError extends Error {
  constructor(videoId: string, from: VideoStatus, to: VideoStatus) {
    super(`Video ${videoId} cannot move from ${from} to ${to}`);
    this.name = "IllegalTransitionError";
  }
}

const EMPTY_SYNC_STATE: PlaylistSyncState = {
  lastCheckedAt: null,
  lastError: null,
  count: null,
  availability: null,
  firstSyncAt: null,
  undoBackfill: null,
};

const syncKey = (playlistId: string) => `playlist:${playlistId}`;

interface ExistingVideo {
  playlist_id: string;
  status: VideoStatus;
  skip_kind: SkipKind | null;
  reason: string | null;
  user_queued_at: string | null;
  note_path: string | null;
}

/** The notes folder inside the container; the Docker volume decides where it is on the host. */
export const NOTES_ROOT = process.env.NOTES_DIR || "/notes";

export interface StoreOptions {
  /**
   * The notes folder, NOTES_ROOT unless a test passes its own. Given, notes
   * written before the change journal existed get their first journal event
   * at construction; left out, nothing is seeded.
   */
  notesRoot?: string;
}

interface ListedState {
  playlistId: string;
  status: VideoStatus;
  skipKind: SkipKind | null;
}

/**
 * An unavailable video worth another look once it lists as a real video: a
 * private placeholder (no reason, the listing set it), or one YouTube's soft
 * session limit wrongly marked. A download that found the video gone keeps it.
 */
function isRecoverable(existing: ExistingVideo): boolean {
  return existing.status === "unavailable" && (existing.reason === null || isSoftRateLimit(existing.reason));
}

// Skips a filter made rather than the user or YouTube; a listing may still move these videos.
const FILTER_SKIPS: ReadonlySet<SkipKind> = new Set(["before_start", "date_unknown", "content"]);

// How far a listing's selection goes, from left out by a filter to downloading on its own.
const SELECTION_RANK: Partial<Record<VideoStatus, number>> = { skipped: 0, new: 1, queued: 2 };

/**
 * Where a listing leaves a video already on record. Only a video no one has
 * acted on can move: waiting (new, queued) or left out by a filter. The
 * owning playlist re-applies its selection on a first sync after a
 * re-follow. Another playlist takes the video over with a more eager
 * selection, or always when the owner is no longer followed, and its folder
 * and profile then apply. An unavailable video that lists as a real video
 * again moves too when `isRecoverable` says the mark was not final.
 */
function listedState(
  existing: ExistingVideo,
  playlistId: string,
  initial: InitialState,
  { resetUntouched, ownerFollowed }: { resetUntouched: boolean; ownerFollowed: boolean },
): ListedState {
  const orphaned = !ownerFollowed && existing.playlist_id !== playlistId;
  const keep = {
    playlistId: orphaned ? playlistId : existing.playlist_id,
    status: existing.status,
    skipKind: existing.skip_kind,
  };
  const untouched =
    existing.user_queued_at === null &&
    (existing.status === "new" ||
      existing.status === "queued" ||
      (existing.status === "skipped" && existing.skip_kind !== null && FILTER_SKIPS.has(existing.skip_kind)));
  const listed = { playlistId, status: initial.status, skipKind: initial.skipKind ?? null };
  if (isRecoverable(existing) && initial.status !== "unavailable" && (orphaned || existing.playlist_id === playlistId))
    return listed;
  if (!untouched) return keep;
  if (orphaned) return listed;
  if (existing.playlist_id === playlistId) return resetUntouched ? listed : keep;
  const rank = SELECTION_RANK[initial.status];
  return rank !== undefined && rank > SELECTION_RANK[existing.status]! ? listed : keep;
}

/** A queued video (`v`) the download lane takes: still in its playlist (`i`), unless the user asked for it. */
const QUEUED_FOR_DOWNLOAD =
  "v.status = 'queued' AND i.video_id IS NOT NULL AND (i.removed_at IS NULL OR v.user_queued_at IS NOT NULL)";

export class YoutubeStore {
  /** The append-only journal of note changes behind GET /api/youtube/notes/changes. */
  readonly journal: NoteJournal;
  /** Where notes are written and read. */
  readonly notesRoot: string;

  constructor(
    readonly db: Database.Database,
    options: StoreOptions = {},
  ) {
    this.notesRoot = options.notesRoot ?? NOTES_ROOT;
    db.exec(SCHEMA);
    const columns = db.prepare("PRAGMA table_info(youtube_videos)").all() as { name: string }[];
    if (!columns.some((c) => c.name === "user_queued_at"))
      db.exec("ALTER TABLE youtube_videos ADD COLUMN user_queued_at TEXT");
    for (const column of ["subtitle_plan", "transcript_source", "content_kind", "failure_cause"]) {
      if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE youtube_videos ADD COLUMN ${column} TEXT`);
    }
    if (!hasForeignKey(db, "youtube_videos", "playlist_id", "youtube_playlists")) {
      transactionCheckingForeignKeys(db, ["youtube_videos", "youtube_playlist_items"], () => {
        db.exec(
          "INSERT OR IGNORE INTO youtube_playlists (id, title, position) SELECT DISTINCT playlist_id, playlist_id, 0 FROM youtube_videos",
        );
        rebuildTable(db, "youtube_videos", videosTableSql);
      });
    }
    // A video with no speech used to fail; it is skipped for that reason now.
    db.prepare(
      "UPDATE youtube_videos SET status = 'skipped', skip_kind = 'no_speech', attempts = 0 WHERE status = 'failed' AND reason = ?",
    ).run(NO_SPEECH_SUMMARY);
    this.journal = new NoteJournal(db);
    if (options.notesRoot) this.journal.seed(options.notesRoot, new Date().toISOString());
  }

  /**
   * Upserts every listed video and its membership in one transaction. A first
   * sighting stores `initial`; a known video refreshes metadata and moves only
   * as `listedState` allows, so a skipped tombstone stays skipped. Missing
   * members are marked removed only when `complete` says the listing covers
   * the whole playlist.
   */
  applyListing(
    playlistId: string,
    videos: ListedVideo[],
    opts: { complete: boolean; now: string; resetUntouched?: boolean; isFollowed?: (playlistId: string) => boolean },
  ): ApplyListingResult {
    const isFollowed = opts.isFollowed ?? (() => true);
    const existingVideo = this.db.prepare(
      "SELECT playlist_id, status, skip_kind, reason, user_queued_at, note_path FROM youtube_videos WHERE video_id = ?",
    );
    // The videos' playlist gets a row if it has none: one only previewed, or from a test of its own.
    const knowPlaylist = this.db.prepare(
      "INSERT OR IGNORE INTO youtube_playlists (id, title, position) VALUES (?, ?, 0)",
    );
    const insertVideo = this.db.prepare(`
      INSERT INTO youtube_videos (video_id, playlist_id, title, channel, duration_s, published_at, status, skip_kind, reason, content_kind, created_at, updated_at)
      VALUES (@videoId, @playlistId, @title, @channel, @durationS, @publishedAt, @status, @skipKind, @reason, @contentKind, @now, @now)
      ON CONFLICT(video_id) DO UPDATE SET
        content_kind = COALESCE(excluded.content_kind, youtube_videos.content_kind),
        playlist_id = excluded.playlist_id,
        title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE youtube_videos.title END,
        channel = COALESCE(excluded.channel, youtube_videos.channel),
        duration_s = COALESCE(excluded.duration_s, youtube_videos.duration_s),
        published_at = COALESCE(youtube_videos.published_at, excluded.published_at),
        attempts = CASE WHEN excluded.status <> youtube_videos.status OR (excluded.playlist_id <> youtube_videos.playlist_id AND excluded.status IN ('new', 'queued')) THEN 0 ELSE youtube_videos.attempts END,
        retry_after = CASE WHEN excluded.status <> youtube_videos.status OR (excluded.playlist_id <> youtube_videos.playlist_id AND excluded.status IN ('new', 'queued')) THEN NULL ELSE youtube_videos.retry_after END,
        reason = CASE WHEN excluded.status <> youtube_videos.status OR (excluded.playlist_id <> youtube_videos.playlist_id AND excluded.status IN ('new', 'queued')) THEN excluded.reason ELSE youtube_videos.reason END,
        status = excluded.status,
        skip_kind = excluded.skip_kind,
        updated_at = @now
    `);
    const existingItem = this.db.prepare(
      "SELECT removed_at FROM youtube_playlist_items WHERE playlist_id = ? AND video_id = ?",
    );
    const upsertItem = this.db.prepare(`
      INSERT INTO youtube_playlist_items (playlist_id, video_id, position, first_seen_at, removed_at)
      VALUES (@playlistId, @videoId, @position, @now, NULL)
      ON CONFLICT(playlist_id, video_id) DO UPDATE SET position = excluded.position, removed_at = NULL
    `);
    const markRemoved = this.db.prepare(`
      UPDATE youtube_playlist_items SET removed_at = @now
      WHERE playlist_id = @playlistId AND removed_at IS NULL
        AND video_id NOT IN (SELECT value FROM json_each(@listed))
    `);

    return this.db.transaction((): ApplyListingResult => {
      let added = 0;
      let restored = 0;
      knowPlaylist.run(playlistId, playlistId);
      for (const video of videos) {
        const item = existingItem.get(playlistId, video.videoId) as { removed_at: string | null } | undefined;
        if (!item) added += 1;
        else if (item.removed_at) restored += 1;
        const existing = existingVideo.get(video.videoId) as ExistingVideo | undefined;
        const state = existing
          ? listedState(existing, playlistId, video.initial, {
              resetUntouched: opts.resetUntouched ?? false,
              ownerFollowed: isFollowed(existing.playlist_id),
            })
          : { playlistId, status: video.initial.status, skipKind: video.initial.skipKind ?? null };
        insertVideo.run({
          videoId: video.videoId,
          playlistId: state.playlistId,
          status: state.status,
          skipKind: state.skipKind,
          title: video.title ?? "",
          channel: video.channel,
          durationS: video.durationS,
          publishedAt: video.publishedAt,
          reason: video.initial.reason ?? null,
          contentKind: video.contentKind ?? null,
          now: opts.now,
        });
        upsertItem.run({ playlistId, videoId: video.videoId, position: video.position, now: opts.now });
        // A note's owner decides whether a mirror may copy it, so a takeover is a note change.
        if (existing?.note_path && state.playlistId !== existing.playlist_id)
          this.journal.ownerChanged(video.videoId, state.playlistId, opts.now);
      }
      const removed = opts.complete
        ? markRemoved.run({ playlistId, now: opts.now, listed: JSON.stringify(videos.map((v) => v.videoId)) }).changes
        : 0;
      return { added, removed, restored };
    })();
  }

  /**
   * Every video with a downloaded media file, by its path under the media
   * folder, with the time it was dated to: files never dated first, newest
   * download first, and none that waits to be tried again after `now`.
   */
  downloadedMedia(now: string): { videoId: string; mediaPath: string; datedMtimeMs: number | null }[] {
    return this.db
      .prepare(`
        SELECT v.video_id AS videoId, v.media_path AS mediaPath, d.mtime_ms AS datedMtimeMs
        FROM youtube_videos v
        LEFT JOIN youtube_media_dates d ON d.video_id = v.video_id
        LEFT JOIN youtube_media_date_waits w ON w.video_id = v.video_id
        WHERE v.media_path IS NOT NULL AND (w.retry_at IS NULL OR w.retry_at <= ?)
        ORDER BY d.mtime_ms IS NOT NULL, v.updated_at DESC, v.rowid DESC
      `)
      .all(now) as { videoId: string; mediaPath: string; datedMtimeMs: number | null }[];
  }

  /** Records the modification time a downloaded file was dated to. */
  mediaDated(videoId: string, mtimeMs: number): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO youtube_media_dates (video_id, mtime_ms) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET mtime_ms = excluded.mtime_ms",
        )
        .run(videoId, mtimeMs);
      this.db.prepare("DELETE FROM youtube_media_date_waits WHERE video_id = ?").run(videoId);
    })();
  }

  /** A downloaded file the startup pass could not date waits until `retryAt` before the pass looks at it again. */
  mediaDatingWaits(videoId: string, retryAt: string): void {
    this.db
      .prepare(
        "INSERT INTO youtube_media_date_waits (video_id, retry_at) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET retry_at = excluded.retry_at",
      )
      .run(videoId, retryAt);
  }

  /** A lookup found no upload date for the video: its next retry waits twice as long as the last, up to a week. */
  dateLookupMissed(videoId: string, now: Date): void {
    const row = this.db.prepare("SELECT misses FROM youtube_date_lookups WHERE video_id = ?").get(videoId) as
      | { misses: number }
      | undefined;
    const misses = (row?.misses ?? 0) + 1;
    const waitMs = Math.min(DATE_RETRY_MAX_MS, DATE_RETRY_FIRST_MS * 2 ** (misses - 1));
    this.db
      .prepare(`
        INSERT INTO youtube_date_lookups (video_id, misses, tried_at, retry_at) VALUES (@videoId, @misses, @now, @retryAt)
        ON CONFLICT(video_id) DO UPDATE SET misses = excluded.misses, tried_at = excluded.tried_at, retry_at = excluded.retry_at
      `)
      .run({
        videoId,
        misses,
        now: now.toISOString(),
        retryAt: new Date(now.getTime() + waitMs).toISOString(),
      });
  }

  /** Whether a video's next upload-date lookup is due at `now`: never missed, or its wait is over. */
  dateLookupDue(videoId: string, now: string): boolean {
    const row = this.db.prepare("SELECT retry_at FROM youtube_date_lookups WHERE video_id = ?").get(videoId) as
      | { retry_at: string }
      | undefined;
    return !row || row.retry_at <= now;
  }

  /** An exact upload date (YYYY-MM-DD) looked up before, if any. */
  exactDate(videoId: string): string | undefined {
    const row = this.db.prepare("SELECT upload_date FROM youtube_exact_dates WHERE video_id = ?").get(videoId) as
      | { upload_date: string }
      | undefined;
    return row?.upload_date;
  }

  saveExactDate(videoId: string, date: string): void {
    this.db
      .prepare(
        "INSERT INTO youtube_exact_dates (video_id, upload_date) VALUES (?, ?) ON CONFLICT(video_id) DO UPDATE SET upload_date = excluded.upload_date",
      )
      .run(videoId, date);
  }

  getVideo(videoId: string): VideoRow | undefined {
    return this.db.prepare("SELECT * FROM youtube_videos WHERE video_id = ?").get(videoId) as VideoRow | undefined;
  }

  /** Only possible note exports, scoped to current owning playlists (not filesystem discovery). */
  noteCandidates(playlistIds: string[]): VideoRow[] {
    if (playlistIds.length === 0) return [];
    return this.db
      .prepare(`
      SELECT * FROM youtube_videos
      WHERE playlist_id IN (SELECT value FROM json_each(?))
        AND (note_path IS NOT NULL OR (status = 'translating' AND reason IS NOT NULL))
      ORDER BY published_at DESC, video_id
    `)
      .all(JSON.stringify(playlistIds)) as VideoRow[];
  }

  /** Changes why a skipped video is skipped; it stays skipped. */
  setSkipKind(videoId: string, skipKind: SkipKind, now: string): void {
    this.db
      .prepare("UPDATE youtube_videos SET skip_kind = ?, updated_at = ? WHERE video_id = ? AND status = 'skipped'")
      .run(skipKind, now, videoId);
  }

  /** Moves a video to `to`, refusing any move the status table does not allow. */
  setStatus(videoId: string, to: VideoStatus, fields: StatusFields): VideoRow {
    const current = this.getVideo(videoId);
    if (!current) throw new Error(`Unknown video ${videoId}`);
    if (!canTransition(current.status, to)) throw new IllegalTransitionError(videoId, current.status, to);
    this.db
      .prepare(`
        UPDATE youtube_videos SET status = @to, skip_kind = @skipKind, reason = @reason, failure_cause = @failure, retry_after = @retryAfter,
          attempts = @attempts, media_path = @mediaPath, subtitle_path = @subtitlePath, transcript_source = @transcriptSource, subtitle_plan = @subtitlePlan, user_queued_at = @userQueuedAt, updated_at = @now
        WHERE video_id = @videoId
      `)
      .run({
        videoId,
        to,
        skipKind: to === "skipped" ? (fields.skipKind ?? "user") : null,
        reason: fields.reason ?? null,
        failure: fields.failure ?? null,
        retryAfter: fields.retryAfter ?? null,
        attempts: fields.attempts ?? current.attempts,
        mediaPath: fields.mediaPath === undefined ? current.media_path : fields.mediaPath,
        subtitlePath: fields.subtitlePath === undefined ? current.subtitle_path : fields.subtitlePath,
        transcriptSource: fields.transcriptSource === undefined ? current.transcript_source : fields.transcriptSource,
        subtitlePlan:
          fields.subtitlePlan === undefined
            ? current.subtitle_plan
            : fields.subtitlePlan && JSON.stringify(fields.subtitlePlan),
        userQueuedAt: fields.userQueuedAt === undefined ? current.user_queued_at : fields.userQueuedAt,
        now: fields.now,
      });
    return this.getVideo(videoId)!;
  }

  /** A row action from the user. Every action but Skip puts the video at the front of the lane with fresh attempts. */
  applyUserAction(videoId: string, action: UserAction, now: string): VideoRow {
    const current = this.getVideo(videoId);
    if (!current) throw new Error(`Unknown video ${videoId}`);
    const { from, to } = USER_ACTIONS[action];
    if (!from.includes(current.status)) throw new IllegalTransitionError(videoId, current.status, to);
    if (to === "skipped") return this.setStatus(videoId, "skipped", { skipKind: "user", now });
    if (current.status === "queued") {
      this.db
        .prepare(
          "UPDATE youtube_videos SET user_queued_at = ?, retry_after = NULL, attempts = 0, updated_at = ? WHERE video_id = ?",
        )
        .run(now, now, videoId);
      return this.getVideo(videoId)!;
    }
    return this.setStatus(videoId, "queued", { attempts: 0, userQueuedAt: now, now });
  }

  /**
   * Retry all: every failed video the playlist owns and still lists goes to
   * the front of the lane as Retry sends it, in one transaction. A failed
   * video the playlist no longer lists, or that another playlist downloads,
   * stays failed and is counted.
   */
  retryFailed(playlistId: string, now: string): RetryAllResult {
    return this.db.transaction((): RetryAllResult => {
      const result = { queued: 0, removed: 0, otherPlaylist: 0 };
      for (const video of this.playlistVideos(playlistId)) {
        if (video.status !== "failed") continue;
        if (video.removed_at) result.removed += 1;
        else if (video.playlist_id !== playlistId) result.otherPlaylist += 1;
        else {
          this.applyUserAction(video.video_id, "retry", now);
          result.queued += 1;
        }
      }
      return result;
    })();
  }

  /** Refreshes what the downloaded info JSON knows better than the flat listing. */
  updateMetadata(videoId: string, meta: VideoMetadata, now: string): void {
    this.db
      .prepare(`
        UPDATE youtube_videos SET
          title = COALESCE(NULLIF(@title, ''), title), channel = COALESCE(@channel, channel),
          duration_s = COALESCE(@durationS, duration_s), published_at = COALESCE(@publishedAt, published_at), updated_at = @now
        WHERE video_id = @videoId
      `)
      .run({
        videoId,
        title: meta.title ?? null,
        channel: meta.channel ?? null,
        durationS: meta.durationS ?? null,
        publishedAt: meta.publishedAt ?? null,
        now,
      });
  }

  /**
   * Records where the note was written and journals the change in the same
   * transaction, so a mirror never learns of a note the row does not have. A
   * file outside the notes folder cannot be served and journals as unavailable.
   */
  setNotePath(videoId: string, file: string, now: string, notesRoot: string): void {
    this.db.transaction(() => {
      const current = this.getVideo(videoId);
      if (!current) throw new Error(`Unknown video ${videoId}`);
      this.db
        .prepare("UPDATE youtube_videos SET note_path = ?, updated_at = ? WHERE video_id = ?")
        .run(file, now, videoId);
      const notePath = relativeNotePath(notesRoot, file);
      const previous = current.note_path ? relativeNotePath(notesRoot, current.note_path) : null;
      const event = { videoId, playlistId: current.playlist_id, title: current.title, now };
      if (notePath) {
        this.journal.noteWritten({ ...event, notePath, previousNotePath: previous !== notePath ? previous : null });
      } else {
        this.journal.noteUnavailable({ ...event, notePath: null, reason: "note_unreadable" });
      }
    })();
  }

  /** The export failed; the video stays translating with `reason`. A notes-folder block is journaled once. */
  noteExportFailed(videoId: string, reason: string, now: string): void {
    this.db.transaction(() => {
      this.setReason(videoId, reason, now);
      const video = this.getVideo(videoId);
      const blocked = video && blockedNoteReason(video.status, reason);
      if (!video || !blocked) return;
      this.journal.noteUnavailable({
        videoId,
        playlistId: video.playlist_id,
        title: video.title,
        notePath: this.journal.latest(videoId)?.note_path ?? null,
        reason: blocked,
        now,
      });
    })();
  }

  /** Videos with a saved note, in id order, from after `afterVideoId`; the reconciliation walks them a batch at a time. */
  savedNotes(afterVideoId: string | null, limit: number): VideoRow[] {
    return this.db
      .prepare("SELECT * FROM youtube_videos WHERE note_path IS NOT NULL AND video_id > ? ORDER BY video_id LIMIT ?")
      .all(afterVideoId ?? "", limit) as VideoRow[];
  }

  /**
   * Videos that may still need Whisper, counted by status and playlist.
   * Caption downloads in backoff do not need the GPU. Keep Whisper's own retries in its batch.
   */
  whisperTotals(now: string): { status: VideoStatus; playlist_id: string; n: number }[] {
    return this.db
      .prepare(
        `SELECT v.status, v.playlist_id, COUNT(*) AS n FROM youtube_videos v
         LEFT JOIN youtube_playlist_items i ON i.playlist_id = v.playlist_id AND i.video_id = v.video_id
         WHERE (${QUEUED_FOR_DOWNLOAD})
            OR v.status = 'downloading'
            OR (v.status = 'transcribing' AND (
              v.retry_after IS NULL OR v.retry_after <= ? OR COALESCE(v.failure_cause, '') NOT GLOB 'download_*'
            ))
         GROUP BY v.status, v.playlist_id`,
      )
      .all(now) as { status: VideoStatus; playlist_id: string; n: number }[];
  }

  /** Says why a video waits without moving it, as when its note cannot be written yet. */
  setReason(videoId: string, reason: string | null, now: string): void {
    this.db
      .prepare("UPDATE youtube_videos SET reason = ?, updated_at = ? WHERE video_id = ?")
      .run(reason, now, videoId);
  }

  videosInStatus(status: VideoStatus): VideoRow[] {
    return this.db.prepare("SELECT * FROM youtube_videos WHERE status = ? ORDER BY video_id").all(status) as VideoRow[];
  }

  /**
   * The next video the download lane should take from the given playlists.
   * The user's picks go first, then videos found by later checks (newest
   * check first), then the rest in playlist order. Videos removed from the
   * playlist wait unless the user asked for them.
   */
  nextQueued(playlistIds: string[], now: string): VideoRow | undefined {
    return this.db
      .prepare(`
        SELECT v.* FROM youtube_videos v
        JOIN youtube_playlist_items i ON i.playlist_id = v.playlist_id AND i.video_id = v.video_id
        WHERE ${QUEUED_FOR_DOWNLOAD}
          AND v.playlist_id IN (SELECT value FROM json_each(@playlistIds))
          AND (v.retry_after IS NULL OR v.retry_after <= @now)
        ORDER BY v.user_queued_at IS NULL, v.user_queued_at, i.first_seen_at DESC, i.position
        LIMIT 1
      `)
      .get({ playlistIds: JSON.stringify(playlistIds), now }) as VideoRow | undefined;
  }

  /**
   * Makes transcribing videos set aside with one of `reasons` due now. A
   * video whose retry time is the end of the cooldown `cooldownUntil` keeps it.
   */
  releaseRetries(reasons: string[], now: string, cooldownUntil: string | null): void {
    this.db
      .prepare(`
        UPDATE youtube_videos SET retry_after = NULL
        WHERE status = 'transcribing' AND reason IN (SELECT value FROM json_each(@reasons))
          AND retry_after > @now AND retry_after IS NOT @cooldownUntil
      `)
      .run({ reasons: JSON.stringify(reasons), now, cooldownUntil });
  }

  /** Waiting videos whose retry time has come. */
  dueWaiting(now: string): VideoRow[] {
    return this.db
      .prepare(
        "SELECT * FROM youtube_videos WHERE status = 'waiting' AND (retry_after IS NULL OR retry_after <= ?) ORDER BY video_id",
      )
      .all(now) as VideoRow[];
  }

  getCooldown(): Cooldown | null {
    const row = this.db.prepare("SELECT value FROM youtube_sync_state WHERE key = ?").get(COOLDOWN_KEY) as
      | { value: string }
      | undefined;
    return row ? (JSON.parse(row.value) as Cooldown) : null;
  }

  /** The cooldown still in force at `now`, if any. */
  activeCooldown(now: Date): Cooldown | null {
    const cooldown = this.getCooldown();
    return cooldown && Date.parse(cooldown.until) > now.getTime() ? cooldown : null;
  }

  /** Pauses the lane for an hour, doubling with each strike since the last success, up to a day. */
  startCooldown(cause: CooldownCause, now: Date): Cooldown {
    const strikes = (this.getCooldown()?.strikes ?? 0) + 1;
    const ms = Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** (strikes - 1));
    const cooldown: Cooldown = { until: new Date(now.getTime() + ms).toISOString(), cause, strikes };
    this.db
      .prepare(
        "INSERT INTO youtube_sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(COOLDOWN_KEY, JSON.stringify(cooldown));
    return cooldown;
  }

  /**
   * A successful download ends the strike count, but only of the cooldown
   * that was on record when it started (`seen`): one another lane started
   * meanwhile is newer news than the download's success and stays.
   */
  clearCooldown(seen: Cooldown | null): void {
    const current = this.getCooldown();
    if (current && JSON.stringify(current) !== JSON.stringify(seen)) return;
    this.db.prepare("DELETE FROM youtube_sync_state WHERE key = ?").run(COOLDOWN_KEY);
  }

  /** Videos in playlist order, removed members included. */
  playlistVideos(playlistId: string): PlaylistVideoRow[] {
    return this.db
      .prepare(`
        SELECT v.*, i.position, i.first_seen_at, i.removed_at
        FROM youtube_playlist_items i JOIN youtube_videos v ON v.video_id = i.video_id
        WHERE i.playlist_id = ?
        ORDER BY i.removed_at IS NOT NULL, i.position, v.created_at
      `)
      .all(playlistId) as PlaylistVideoRow[];
  }

  /**
   * The playlist's listed videos waiting for an upload date whose next lookup
   * is due at `now`: those never retried first, then the longest untried.
   */
  awaitingDate(playlistId: string, limit: number, now: string): PlaylistVideoRow[] {
    return this.db
      .prepare(`
        SELECT v.*, i.position, i.first_seen_at, i.removed_at
        FROM youtube_playlist_items i JOIN youtube_videos v ON v.video_id = i.video_id
        LEFT JOIN youtube_date_lookups d ON d.video_id = v.video_id
        WHERE i.playlist_id = @playlistId AND v.playlist_id = @playlistId AND i.removed_at IS NULL
          AND v.status = 'skipped' AND v.skip_kind = 'date_unknown'
          AND (d.retry_at IS NULL OR d.retry_at <= @now)
        ORDER BY d.tried_at IS NOT NULL, d.tried_at, i.position
        LIMIT @limit
      `)
      .all({ playlistId, limit, now }) as PlaylistVideoRow[];
  }

  /** How many of the playlist's listed videos wait for an upload date. */
  unconfirmedDates(playlistId: string): number {
    const row = this.db
      .prepare(`
        SELECT COUNT(*) AS n
        FROM youtube_playlist_items i JOIN youtube_videos v ON v.video_id = i.video_id
        WHERE i.playlist_id = ? AND v.playlist_id = i.playlist_id AND i.removed_at IS NULL
          AND v.status = 'skipped' AND v.skip_kind = 'date_unknown'
      `)
      .get(playlistId) as { n: number };
    return row.n;
  }

  counts(playlistId: string): PlaylistCounts {
    const rows = this.db
      .prepare(`
        SELECT v.status AS status, i.removed_at IS NOT NULL AS removed, COUNT(*) AS n
        FROM youtube_playlist_items i JOIN youtube_videos v ON v.video_id = i.video_id
        WHERE i.playlist_id = ?
        GROUP BY v.status, removed
      `)
      .all(playlistId) as { status: VideoStatus; removed: number; n: number }[];
    const kinds = !isChannelUploads(playlistId)
      ? []
      : (this.db
          .prepare(`
        SELECT v.content_kind AS kind, COUNT(*) AS n
        FROM youtube_playlist_items i JOIN youtube_videos v ON v.video_id = i.video_id
        WHERE i.playlist_id = ? AND i.removed_at IS NULL AND v.content_kind IS NOT NULL
        GROUP BY v.content_kind
      `)
          .all(playlistId) as { kind: ContentKind; n: number }[]);
    const result: PlaylistCounts = {
      total: 0,
      removed: 0,
      byStatus: {},
      byKind: Object.fromEntries(kinds.map((k) => [k.kind, k.n])),
    };
    for (const row of rows) {
      if (row.removed) result.removed += row.n;
      else result.total += row.n;
      result.byStatus[row.status] = (result.byStatus[row.status] ?? 0) + row.n;
    }
    return result;
  }

  getSyncState(playlistId: string): PlaylistSyncState {
    const row = this.db.prepare("SELECT value FROM youtube_sync_state WHERE key = ?").get(syncKey(playlistId)) as
      | { value: string }
      | undefined;
    if (!row) return { ...EMPTY_SYNC_STATE };
    const saved = JSON.parse(row.value) as Partial<PlaylistSyncState>;
    return { ...EMPTY_SYNC_STATE, ...saved, undoBackfill: undoRecordFromSaved(saved.undoBackfill) };
  }

  updateSyncState(playlistId: string, patch: Partial<PlaylistSyncState>): PlaylistSyncState {
    const next = { ...this.getSyncState(playlistId), ...patch };
    this.db
      .prepare(
        "INSERT INTO youtube_sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(syncKey(playlistId), JSON.stringify(next));
    return next;
  }

  /** Forgets the playlist's sync state and the date-lookup backoff of the videos it owns. */
  deleteSyncState(playlistId: string): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM youtube_sync_state WHERE key = ?").run(syncKey(playlistId));
      this.db
        .prepare(
          "DELETE FROM youtube_date_lookups WHERE video_id IN (SELECT video_id FROM youtube_videos WHERE playlist_id = ?)",
        )
        .run(playlistId);
    })();
  }
}
