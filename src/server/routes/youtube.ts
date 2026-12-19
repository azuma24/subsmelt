import type { Express, Response } from "express";
import { resolveTask, saveTask, type ResolvedTask, type Rejected } from "../file-translation.js";
import { sanitizeLanguageName } from "../language-codes.js";
import db, { countPendingJobs } from "../db.js";
import { runQueueSafely } from "../queue.js";
import { currentTranslationGate, gpuShared, translationHoldsGpu } from "../gpu-gate.js";
import { logger } from "../logger.js";
import { broadcast } from "../sse.js";
import {
  defaultPlaylistFields,
  findPlaylist,
  folderFromTitle,
  parseBackfill,
  suggestedFollowName,
  parsePlaylistFields,
  readPlaylists,
  removePlaylist,
  savePlaylist,
  type YoutubePlaylist,
  nextCheckAt,
} from "../youtube/playlists.js";
import {
  exportNoteForVideo,
  NoteExportError,
  notesFolderStatus,
  type NoteExportFailure,
} from "../youtube/note-export.js";
import { secondBrainFolders } from "../youtube/second-brain.js";
import { getNote, listNotes, parseNotesQuery } from "../youtube/notes-read.js";
import { notesChanges, notesSyncState, parseChangesQuery } from "../youtube/notes-sync.js";
import { NoteCursorError } from "../youtube/note-journal.js";
import { cookiesStatus, parseCookies, removeCookies, saveCookies } from "../youtube/cookies.js";
import { IllegalTransitionError, type YoutubeStore } from "../youtube/store.js";
import {
  changeBackfill,
  changeChannelContent,
  isUnavailableEntry,
  listFollowedWithYtdlp,
  listingTitle,
  resolveChannelWithYtdlp,
  unconfirmedDatesNote,
} from "../youtube/sync.js";
import { pendingUndo, undoBackfillChange } from "../youtube/backfill-undo.js";
import { isChannelUploads, isPlaylistId, isVideoId, parseChannelInput, parsePlaylistInput } from "../youtube/urls.js";
import { USER_ACTIONS, type UserAction } from "../youtube/video-status.js";
import type { RetryAllResult, YoutubePipeline, YoutubePlaylistSummary, YoutubeStatus } from "../../shared/youtube.js";
import { CooldownError } from "../youtube/lanes.js";
import { missingOutputs, type YoutubeWorker } from "../youtube/worker.js";
import { videoFailure } from "../youtube/failure-cause.js";
import { folderMoveOfPlaylist, heldMessage } from "../folder-move-lock.js";
import { playlistFolder } from "../youtube/playlist-folder.js";
import {
  finishFolderMove,
  finishFolderMoveAsFound,
  folderMoveReport,
  folderReservedBy,
  forgetFolderMove,
  moveFolder,
  planFolderMove,
  stoppedMove,
  type FolderMoveDeps,
} from "../youtube/folder-move/index.js";
import {
  AS_FOUND_CHANGED,
  competingAnswer,
  failureAnswer,
  forgetAnswer,
  refusalAnswer,
  reservedAnswer,
} from "../youtube/folder-move/answers.js";
import { pendingMove } from "../youtube/folder-move/intent.js";
import { inContainerFilesystem, readMountinfo } from "../youtube/mounts.js";
import { BACKEND_MISSING_REASON, BACKEND_WAIT_REASONS, transcriptionReady } from "../youtube/whisper.js";
import { ffmpegVersion, resolveYtdlpBin, updateYtdlp, ytdlpVersion } from "../youtube/ytdlp.js";
import { errorMessage } from "../errors.js";
import { folderKey, folderTakenBy } from "../../shared/youtube-folders.js";
import {
  channelSeen,
  channelSummaries,
  forgetPlaylistChannel,
  learnChannel,
  markPlaced,
  sharedByDefault,
  uploadsChannelId,
} from "../youtube/channels.js";
import { followFolder } from "../youtube/placement/targets.js";
import { registerYoutubeChannelRoutes } from "./youtube-channels.js";

const message = (error: unknown) => (error instanceof Error ? errorMessage(error) : String(error));
// A day ahead of UTC, so a user east of Greenwich can pick the month that has already started for them.
const today = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

const NOTE_ERROR_STATUS: Record<NoteExportFailure, number> = {
  unknown_video: 404,
  no_media: 409,
  no_transcript: 409,
  notes_folder: 503,
  folder_move: 409,
};

export async function youtubeStatus(notesRoot: string, worker?: YoutubeWorker): Promise<YoutubeStatus> {
  const [ytdlp, ffmpeg] = await Promise.all([ytdlpVersion(), ffmpegVersion()]);
  const cooldown = worker?.activeCooldown() ?? null;
  return {
    ytdlp: { available: ytdlp !== null, version: ytdlp, path: resolveYtdlpBin() },
    ffmpeg: { available: ffmpeg !== null, version: ffmpeg },
    notes: notesFolderStatus(notesRoot),
    cookies: cookiesStatus(),
    cooldown: cooldown && { until: cooldown.until, cause: cooldown.cause },
    unmountedDownloadFolders: unmountedDownloadFolders(),
  };
}

function unmountedDownloadFolders(): string[] {
  const mountinfo = readMountinfo();
  const folders = readPlaylists().flatMap((playlist) => playlistFolder(playlist) ?? []);
  const unmounted = folders.filter((folder) => inContainerFilesystem(folder.abs, mountinfo));
  return [...new Set(unmounted.map((folder) => folder.rel))];
}

/** What holds the subtitle and translation steps back: the shared GPU, or a transcription backend that is not set up or away. */
export function pipelineStatus(store: YoutubeStore, worker: YoutubeWorker): YoutubePipeline {
  const gate = currentTranslationGate();
  const ready = worker.whisperReady();
  return {
    gpu: {
      shared: gpuShared(),
      held: !gate.open && countPendingJobs() > 0,
      waitingFor: gate.open ? 0 : gate.waitingFor,
      translationRunning: translationHoldsGpu(),
    },
    transcription: {
      ready,
      unreachable: !ready && transcriptionReady(),
      waiting: ready
        ? 0
        : store
            .videosInStatus("transcribing")
            .filter(
              (video) =>
                video.reason === BACKEND_MISSING_REASON ||
                (video.reason && BACKEND_WAIT_REASONS.includes(video.reason)),
            ).length,
    },
  };
}

function playlistLanguages(raw: unknown): ResolvedTask[] | Rejected {
  if (raw === undefined) return [];
  const invalid = {
    kind: "rejected",
    status: 400,
    error: "Each subtitle language needs a language name and code.",
  } as const;
  if (!Array.isArray(raw)) return invalid;
  const targets = new Map<string, ResolvedTask>();
  for (const entry of raw) {
    if (typeof entry?.targetLang !== "string" || typeof entry.langCode !== "string") return invalid;
    const targetLang = sanitizeLanguageName(entry.targetLang);
    const langCode = entry.langCode.trim();
    if (!targetLang || !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(langCode) || langCode.length > 35) return invalid;
    const result = resolveTask({ targetLang, langCode });
    if (result.kind === "rejected") return result;
    const task = result.kind === "existing" ? result.task : result.draft;
    targets.set(task.lang_code.toLowerCase(), result);
  }
  return [...targets.values()];
}

const saveWithLanguages = db.transaction((playlist: YoutubePlaylist, languages: ResolvedTask[]) => {
  const ids = new Set(playlist.subtitleTaskIds);
  for (const language of languages) ids.add(saveTask(language).id);
  return savePlaylist({ ...playlist, subtitleTaskIds: [...ids] });
});

function playlistSummary(
  store: YoutubeStore,
  worker: YoutubeWorker,
  playlist: YoutubePlaylist,
): YoutubePlaylistSummary {
  const folderMove = stoppedMove(playlist.id);
  const { firstSyncAt: _firstSyncAt, undoBackfill: _undoBackfill, ...sync } = store.getSyncState(playlist.id);
  return {
    ...playlist,
    sync: {
      ...sync,
      checking: worker.isChecking(playlist.id),
      nextCheckAt: nextCheckAt(playlist, sync.lastCheckedAt),
      datesUnconfirmed: store.unconfirmedDates(playlist.id),
    },
    counts: store.counts(playlist.id),
    undo: pendingUndo(store, playlist.id, new Date().toISOString()),
    folderMove,
  };
}

// A cooldown refusal is the server asking the client to wait, not a YouTube failure.
const laneErrorStatus = (error: unknown, fallback: number) => (error instanceof CooldownError ? 503 : fallback);

// One page of the list is 200 rows; a pick can span a few pages.
const MAX_PICKED_VIDEOS = 1000;
const FILTER_BUSY = "Another change to this playlist's filter is still being applied. Try again when it finishes.";
const MOVE_BEFORE_UNFOLLOW = "A folder move of this playlist did not finish. Finish it before unfollowing.";
const NO_MOVE = "No folder move of this playlist is waiting to finish";
const FOLDER_NOT_EDITABLE =
  "The folder changes only through PUT /api/youtube/playlists/:id/folder, which moves the files and notes with it";

function withPlaylist(res: Response, id: string): YoutubePlaylist | null {
  const playlist = isPlaylistId(id) ? findPlaylist(id) : undefined;
  if (!playlist) {
    res.status(404).json({ error: "This playlist is not followed" });
    return null;
  }
  return playlist;
}

export interface YoutubeRouteOptions {
  transcribeInputs?: () => readonly string[];
}

export function registerYoutubeRoutes(
  app: Express,
  store: YoutubeStore,
  worker: YoutubeWorker,
  options: YoutubeRouteOptions = {},
): void {
  const moveDeps: FolderMoveDeps = {
    store,
    worker,
    transcribeInputs: options.transcribeInputs,
    announce: broadcast,
  };
  const afterMove = () => {
    worker.kick();
    worker.kickSubtitles();
    if (countPendingJobs(null) > 0) runQueueSafely();
  };

  registerYoutubeChannelRoutes(app, moveDeps, afterMove);

  app.get("/api/youtube/pipeline", (_req, res) => {
    res.json(pipelineStatus(store, worker));
  });

  app.get("/api/youtube/status", async (_req, res) => {
    res.json(await youtubeStatus(store.notesRoot, worker));
  });

  app.put("/api/youtube/cookies", (req, res) => {
    const cookies = parseCookies(req.body?.content);
    if (!cookies.ok) return res.status(400).json({ error: cookies.error });
    const status = saveCookies(cookies.value);
    logger.info("youtube", "Cookies uploaded");
    res.json(status);
  });

  app.delete("/api/youtube/cookies", (_req, res) => {
    removeCookies();
    logger.info("youtube", "Cookies removed");
    res.json(cookiesStatus());
  });

  app.get("/api/youtube/notes", (req, res) => {
    const playlists = readPlaylists();
    const options = parseNotesQuery(req.query, new Set(playlists.map((p) => p.id)));
    if (typeof options === "string") return res.status(400).json({ error: options });
    res.json(listNotes(store, playlists, options));
  });

  // For a mirror: the note changes since a cursor, and the selection it applies them to.
  // Both are registered before /notes/:videoId so the detail route never captures them.
  app.get("/api/youtube/notes/changes", (req, res) => {
    const query = parseChangesQuery(req.query);
    if (typeof query === "string") return res.status(400).json({ error: query });
    try {
      res.json(notesChanges(store, query));
    } catch (error) {
      if (!(error instanceof NoteCursorError)) throw error;
      // A cursor from another generation or beyond the head is gone for good: 410, with where to start again.
      res.status(error.code === "cursor_malformed" ? 400 : 410).json({
        error: error.message,
        code: error.code,
        generation: store.journal.generation(),
        head: store.journal.headCursor(),
      });
    }
  });

  app.get("/api/youtube/notes/sync-state", (_req, res) => {
    res.json(notesSyncState(store, readPlaylists(), store.notesRoot));
  });

  app.get("/api/youtube/notes/:videoId", (req, res) => {
    const { videoId } = req.params;
    const result = isVideoId(videoId) ? getNote(store, readPlaylists(), videoId) : null;
    if (!result) return res.status(404).json({ error: "Note not found" });
    res.json(result);
  });

  app.post("/api/youtube/videos/:videoId/note", async (req, res) => {
    const { videoId } = req.params;
    if (!isVideoId(videoId) || !store.getVideo(videoId)) return res.status(404).json({ error: "Unknown video" });
    try {
      const { file: _file, ...payload } = await exportNoteForVideo({ store }, videoId);
      res.json(payload);
    } catch (error) {
      const status = error instanceof NoteExportError ? NOTE_ERROR_STATUS[error.kind] : 500;
      if (status === 500) logger.error("youtube", `Writing the note of ${videoId} failed: ${message(error)}`);
      res.status(status).json({ error: message(error) });
    }
  });

  app.post("/api/youtube/videos/:videoId/:action", (req, res) => {
    const { videoId, action } = req.params;
    if (!Object.hasOwn(USER_ACTIONS, action)) return res.status(404).json({ error: "Unknown action" });
    if (!isVideoId(videoId) || !store.getVideo(videoId)) return res.status(404).json({ error: "Unknown video" });
    try {
      const row = store.applyUserAction(videoId, action as UserAction, new Date().toISOString());
      broadcast("youtube:video", { videoId, playlistId: row.playlist_id, status: row.status });
      worker.kick();
      res.json(row);
    } catch (error) {
      if (error instanceof IllegalTransitionError) return res.status(409).json({ error: message(error) });
      throw error;
    }
  });

  app.post("/api/youtube/ytdlp/update", async (_req, res) => {
    try {
      const result = await updateYtdlp();
      logger.info("youtube", `yt-dlp updated: ${result.version ?? "unknown version"} at ${result.path}`);
      res.json(result);
    } catch (error) {
      logger.error("youtube", `yt-dlp update failed: ${message(error)}`);
      res.status(500).json({ error: message(error) });
    }
  });

  app.get("/api/youtube/playlists", (_req, res) => {
    const follows = readPlaylists();
    res.json({
      playlists: follows.map((p) => playlistSummary(store, worker, p)),
      channels: channelSummaries(follows),
    });
  });

  // For a second-brain mirror: relative note folders only, never a host path.
  app.get("/api/youtube/second-brain", (_req, res) => {
    res.json(secondBrainFolders(readPlaylists()));
  });

  // A channel is followed as its uploads playlist, so both kinds share the rest of the pipeline.
  app.post("/api/youtube/playlists/preview", async (req, res) => {
    const pasted = typeof req.body?.url === "string" ? req.body.url : "";
    const isChannel = req.body?.kind === "channel";
    const channel = isChannel ? parseChannelInput(pasted) : null;
    const playlistId = isChannel ? null : parsePlaylistInput(pasted);
    if (isChannel && !channel) return res.status(400).json({ error: "Paste a link to a YouTube channel" });
    if (!isChannel && !playlistId) return res.status(400).json({ error: "Paste a link to a YouTube playlist" });
    let id: string;
    let listing: Awaited<ReturnType<typeof listFollowedWithYtdlp>>;
    try {
      id = channel ? await worker.metadataCall(() => resolveChannelWithYtdlp(channel)) : playlistId!;
      listing = await worker.metadataCall(() => listFollowedWithYtdlp(id, { requireComplete: false }));
    } catch (error) {
      return res.status(laneErrorStatus(error, 502)).json({ error: message(error) });
    }
    const title = listingTitle(listing);
    const follows = readPlaylists();
    // A second generic list of one channel ("Latest", then "Videos") is told apart by its title.
    const name = suggestedFollowName({ title, channel: listing.channel }, (folder) =>
      follows.some((other) => [other.folder, other.title].some((used) => folderKey(used) === folderKey(folder))),
    );
    const owner = channelSeen({ channelId: listing.channelId ?? null, channel: listing.channel });
    const taken = (folder: string) => Boolean(folderTakenBy(folder, follows));
    const available = listing.entries.filter((e) => !isUnavailableEntry(e));
    res.json({
      id,
      title,
      channel: listing.channel,
      channelId: listing.channelId ?? null,
      availability: listing.availability,
      count: listing.playlistCount ?? listing.entries.length,
      unavailable: listing.entries.length - available.length,
      followed: Boolean(findPlaylist(id)),
      name,
      folder: owner
        ? followFolder({ id, youtubeTitle: listing.title }, owner.folder, taken)
        : folderFromTitle(name, id),
      shared: owner ? sharedByDefault(owner.key, follows) : false,
      entries: available.map((e) => ({
        posted: e.publishedAt,
        durationS: e.durationS,
        kind: e.contentKind ?? null,
      })),
    });
  });

  app.post("/api/youtube/playlists", (req, res) => {
    const body = req.body ?? {};
    const id = typeof body.url === "string" ? parsePlaylistInput(body.url) : null;
    if (!id) return res.status(400).json({ error: "Paste a link to a YouTube playlist" });
    if (findPlaylist(id)) return res.status(409).json({ error: "This playlist is already followed" });
    const youtubeTitle = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 200) : id;
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : null);
    const seen = { channelId: text(body.channelId) ?? uploadsChannelId(id), channel: text(body.channel) };
    const channel = channelSeen(seen);
    const follows = readPlaylists();
    const defaults = defaultPlaylistFields(
      channel
        ? followFolder({ id, youtubeTitle }, channel.folder, (folder) => Boolean(folderTakenBy(folder, follows)))
        : folderFromTitle(youtubeTitle, id),
    );
    // A new playlist of a channel whose playlists are all shared starts shared.
    const shared = channel ? sharedByDefault(channel.key, follows) : false;
    const fields = parsePlaylistFields(body, { ...defaults, secondBrainExport: shared }, today());
    if (!fields.ok) return res.status(400).json({ error: fields.error });
    const other = folderTakenBy(fields.value.folder, readPlaylists());
    if (other)
      return res.status(409).json({
        error: `${other.title} already saves into the folder ${other.folder}. Choose another folder.`,
        code: "folder_in_use",
      });
    const reserved = folderReservedBy(moveDeps, fields.value.folder);
    if (reserved)
      return res.status(409).json({ error: reservedAnswer(reserved), code: "folder_reserved", playlist: reserved });

    const languages = playlistLanguages(body.subtitleLanguages);
    if (!Array.isArray(languages)) return res.status(languages.status).json({ error: languages.error });
    const playlist = saveWithLanguages({ id, title: youtubeTitle, youtubeTitle, ...fields.value }, languages);
    store.deleteSyncState(id);
    // The owner chose this folder, so the follow is never moved on its own.
    learnChannel(id, seen);
    markPlaced(id, new Date().toISOString());
    logger.info("youtube", `Followed ${isChannelUploads(id) ? "channel" : "playlist"} ${playlist.title} (${id})`);
    worker.checkPlaylist(playlist, { asNewFollow: true }).catch(() => undefined);
    res.status(201).json(playlistSummary(store, worker, playlist));
  });

  app.put("/api/youtube/playlists/:id", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    // The backfill only changes through its own route, which re-applies it.
    const { backfill: _backfill, ...body } = req.body ?? {};
    const { id: _id, title: _title, youtubeTitle: _youtubeTitle, ...current } = playlist;
    const fields = parsePlaylistFields(body, current, today());
    if (!fields.ok) return res.status(400).json({ error: fields.error });
    if (fields.value.folder !== playlist.folder) return res.status(400).json({ error: FOLDER_NOT_EDITABLE });
    const languages = playlistLanguages(body.subtitleLanguages);
    if (!Array.isArray(languages)) return res.status(languages.status).json({ error: languages.error });
    const updated: YoutubePlaylist = { ...playlist, ...fields.value };
    const includeChanged =
      isChannelUploads(playlist.id) && JSON.stringify(updated.include) !== JSON.stringify(playlist.include);
    if (!includeChanged) {
      saveWithLanguages(updated, languages);
    } else {
      if (!worker.startFilterChange(playlist.id)) return res.status(409).json({ error: FILTER_BUSY });
      try {
        // Saved before the rows change, so a check finishing meanwhile applies the new choice;
        // rows it stored under the old one are already listed when the change skips them.
        saveWithLanguages(updated, languages);
        const change = await changeChannelContent(store, updated, updated.include, worker.syncDeps());
        logger.info(
          "youtube",
          `Changed Shorts and live of ${playlist.title}: ${change.released} released, ${change.skipped} skipped`,
        );
        worker.kick();
      } catch (error) {
        const current = findPlaylist(playlist.id);
        if (current) savePlaylist({ ...current, include: playlist.include });
        return res.status(laneErrorStatus(error, 400)).json({ error: message(error) });
      } finally {
        worker.finishFilterChange(playlist.id);
      }
    }
    broadcast("youtube:playlist", { playlistId: playlist.id });
    res.json(playlistSummary(store, worker, findPlaylist(playlist.id) ?? updated));
  });

  app.post("/api/youtube/playlists/:id/folder/preview", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (playlist) res.json(await planFolderMove(moveDeps, playlist.id, req.body?.folder));
  });

  app.put("/api/youtube/playlists/:id/folder", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const outcome = await moveFolder(moveDeps, playlist.id, req.body?.folder).finally(afterMove);
    if (outcome.kind === "refused") {
      const { status, error } = refusalAnswer(outcome.plan.refusal!);
      return res.status(status).json({ error, code: outcome.plan.refusal!.code, plan: outcome.plan });
    }
    broadcast("youtube:playlist", { playlistId: playlist.id });
    if (outcome.kind === "failed") {
      const { failure } = outcome;
      return res.status(500).json({ error: failureAnswer(failure), code: "move_failed", failure, plan: outcome.plan });
    }
    res.json({ playlist: playlistSummary(store, worker, findPlaylist(playlist.id)!), plan: outcome.plan });
  });

  app.get("/api/youtube/playlists/:id/folder/move", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const report = await folderMoveReport(moveDeps, playlist.id);
    if (!report) return res.status(404).json({ error: NO_MOVE, code: "no_move" });
    res.json(report);
  });

  app.post("/api/youtube/playlists/:id/folder/finish", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const outcome = await finishFolderMove(moveDeps, playlist.id).finally(afterMove);
    if (outcome.kind === "none") return res.status(404).json({ error: NO_MOVE, code: "no_move" });
    if (outcome.kind === "refused") {
      const { status, error } = refusalAnswer(outcome.refusal);
      return res.status(status).json({ error, code: outcome.refusal.code, refusal: outcome.refusal });
    }
    broadcast("youtube:playlist", { playlistId: playlist.id });
    if (outcome.kind === "unreadable")
      return res
        .status(409)
        .json({ error: `This move cannot finish. ${outcome.cause}`, code: "move_unreadable", fault: outcome.fault });
    if (outcome.kind === "failed")
      return res
        .status(409)
        .json({ error: failureAnswer(outcome.failure), code: "move_failed", failure: outcome.failure });
    res.json({ playlist: playlistSummary(store, worker, findPlaylist(playlist.id)!) });
  });

  app.post("/api/youtube/playlists/:id/folder/finish-as-found", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const outcome = await finishFolderMoveAsFound(moveDeps, playlist.id, req.body?.token).finally(afterMove);
    if (outcome.kind === "none") return res.status(404).json({ error: NO_MOVE, code: "no_move" });
    if (outcome.kind === "refused") {
      const { status, error } = refusalAnswer(outcome.refusal);
      return res.status(status).json({ error, code: outcome.refusal.code, refusal: outcome.refusal });
    }
    if (outcome.kind === "changed")
      return res.status(409).json({ error: AS_FOUND_CHANGED, code: "move_changed", report: outcome.report });
    if (outcome.kind === "competing")
      return res
        .status(409)
        .json({ error: competingAnswer(outcome.report), code: "move_competing", report: outcome.report });
    broadcast("youtube:playlist", { playlistId: playlist.id });
    if (outcome.kind === "unreadable")
      return res
        .status(409)
        .json({ error: `This move cannot finish. ${outcome.cause}`, code: "move_unreadable", fault: outcome.fault });
    if (outcome.kind === "failed")
      return res
        .status(409)
        .json({ error: failureAnswer(outcome.failure), code: "move_failed", failure: outcome.failure });
    res.json({ playlist: playlistSummary(store, worker, findPlaylist(playlist.id)!) });
  });

  app.delete("/api/youtube/playlists/:id/folder/move", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const outcome = await forgetFolderMove(moveDeps, playlist.id).finally(afterMove);
    if (outcome.kind === "none") return res.status(404).json({ error: NO_MOVE, code: "no_move" });
    if (outcome.kind === "unresolved")
      return res
        .status(409)
        .json({ error: forgetAnswer(outcome.report), code: "move_unresolved", report: outcome.report });
    if (outcome.kind === "failed")
      return res
        .status(409)
        .json({ error: failureAnswer(outcome.failure), code: "move_failed", failure: outcome.failure });
    broadcast("youtube:playlist", { playlistId: playlist.id });
    res.json({ playlist: playlistSummary(store, worker, findPlaylist(playlist.id)!) });
  });

  app.delete("/api/youtube/playlists/:id", (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    if (pendingMove(playlist.id)) return res.status(409).json({ error: MOVE_BEFORE_UNFOLLOW, code: "move_pending" });
    removePlaylist(playlist.id);
    forgetPlaylistChannel(playlist.id);
    store.deleteSyncState(playlist.id);
    logger.info("youtube", `Unfollowed playlist ${playlist.title} (${playlist.id}); files and video records kept`);
    broadcast("youtube:playlist", { playlistId: playlist.id });
    res.json({ ok: true });
  });

  app.post("/api/youtube/playlists/:id/sync", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    try {
      res.json({ ok: true, ...(await worker.checkPlaylist(playlist)) });
    } catch (error) {
      res.status(laneErrorStatus(error, 502)).json({ error: message(error) });
    }
  });

  app.post("/api/youtube/playlists/:id/backfill", async (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const backfill = parseBackfill(req.body?.backfill, today());
    if (!backfill.ok) return res.status(400).json({ error: backfill.error });
    if (!worker.startFilterChange(playlist.id)) return res.status(409).json({ error: FILTER_BUSY });
    try {
      const change = await changeBackfill(store, playlist, backfill.value, worker.syncDeps());
      const current = findPlaylist(playlist.id);
      if (current) savePlaylist({ ...current, backfill: backfill.value });
      logger.info(
        "youtube",
        `Changed backfill of ${playlist.title}: ${change.released} released, ${change.skipped} skipped`,
      );
      const unconfirmed = store.unconfirmedDates(playlist.id);
      if (unconfirmed > 0) logger.warn("youtube", unconfirmedDatesNote(playlist.title, unconfirmed));
      broadcast("youtube:playlist", { playlistId: playlist.id });
      worker.kick();
      res.json({ ok: true, ...change });
    } catch (error) {
      res.status(laneErrorStatus(error, 400)).json({ error: message(error) });
    } finally {
      worker.finishFilterChange(playlist.id);
    }
  });

  // Needs no YouTube lookup, so it works during a cooldown.
  app.post("/api/youtube/playlists/:id/backfill/undo", (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    if (worker.isChangingFilter(playlist.id)) return res.status(409).json({ error: FILTER_BUSY });
    const undone = undoBackfillChange(store, playlist.id, new Date().toISOString());
    if (!undone) return res.status(409).json({ error: "There is no filter change to undo." });
    savePlaylist({ ...playlist, backfill: undone.from });
    logger.info("youtube", `Undid the backfill change of ${playlist.title}: ${undone.skipped} skipped again`);
    broadcast("youtube:playlist", { playlistId: playlist.id });
    res.json({ ok: true, skipped: undone.skipped });
  });

  app.delete("/api/youtube/playlists/:id/backfill/undo", (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    store.updateSyncState(playlist.id, { undoBackfill: null });
    broadcast("youtube:playlist", { playlistId: playlist.id });
    res.json({ ok: true });
  });

  // Picked from the list: the videos a backfill left out, chosen one by one.
  app.post("/api/youtube/playlists/:id/videos/download", (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const ids: unknown = req.body?.videoIds;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_PICKED_VIDEOS ||
      !ids.every((id) => typeof id === "string")
    ) {
      return res.status(400).json({ error: `videoIds must list 1 to ${MAX_PICKED_VIDEOS} video ids` });
    }
    const now = new Date().toISOString();
    let downloaded = 0;
    for (const videoId of new Set(ids as string[])) {
      const video = isVideoId(videoId) ? store.getVideo(videoId) : undefined;
      if (!video || video.playlist_id !== playlist.id) continue;
      try {
        store.applyUserAction(videoId, "download", now);
        downloaded += 1;
      } catch (error) {
        if (!(error instanceof IllegalTransitionError)) throw error;
      }
    }
    if (downloaded > 0) {
      logger.info("youtube", `Queued ${downloaded} picked videos of ${playlist.title}`);
      broadcast("youtube:playlist", { playlistId: playlist.id });
      worker.kick();
    }
    res.json({ downloaded, refused: new Set(ids as string[]).size - downloaded });
  });

  // Retry all on the Needs attention tab: one request, and the store retries every failed video in one transaction.
  app.post("/api/youtube/playlists/:id/videos/retry", (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const hold = folderMoveOfPlaylist(playlist.id);
    if (hold) return res.status(409).json({ error: heldMessage(hold), code: "folder_move_pending" });
    const result: RetryAllResult = store.retryFailed(playlist.id, new Date().toISOString());
    if (result.queued > 0) {
      logger.info("youtube", `Retrying ${result.queued} failed videos of ${playlist.title}`);
      broadcast("youtube:playlist", { playlistId: playlist.id });
      worker.kick();
    }
    res.json(result);
  });

  app.get("/api/youtube/playlists/:id/videos", (req, res) => {
    const playlist = withPlaylist(res, req.params.id);
    if (!playlist) return;
    const moving = pendingMove(playlist.id) !== null;
    const videos = store.playlistVideos(playlist.id).map((row) => {
      const { subtitle_plan, failure_cause: _failureCause, ...video } = row;
      const pct =
        video.status === "downloading" || video.status === "transcribing"
          ? worker.progressOf(video.video_id)
          : undefined;
      const subtitles = subtitle_plan ? JSON.parse(subtitle_plan) : null;
      const missing = video.status === "done" && !moving ? missingOutputs(row) : null;
      return {
        ...video,
        subtitles,
        failure: videoFailure(row),
        ...(pct === undefined ? {} : { pct }),
        ...(missing ? { missing } : {}),
      };
    });
    res.json({ videos });
  });
}
