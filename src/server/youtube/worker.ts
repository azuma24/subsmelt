import fs from "node:fs";
import path from "node:path";
import { countOpenJobsForSubtitle } from "../db.js";
import { gpuShared, setYoutubeBacklogSource, transcriptionMayStart, translationHoldsGpu } from "../gpu-gate.js";
import { logger } from "../logger.js";
import { playlistFolder, type PlaylistFolder } from "./playlist-folder.js";
import { folderMoveOfPlaylist } from "../folder-move-lock.js";
import { learnChannel } from "./channels.js";
import { runQueueSafely, startHeldQueue } from "../queue.js";
import { MEDIA_DIR } from "../scanner.js";
import { broadcast } from "../sse.js";
import {
  downloadVideo,
  findDownloadedMedia,
  tidyPlaylistFolder,
  upcomingRetryAt,
  type DownloadResult,
} from "./download.js";
import { findPlaylist, nextCheckAt, readPlaylists, setYoutubeTitle, type YoutubePlaylist } from "./playlists.js";
import type { Cooldown, CooldownCause, SubtitlePlan, VideoRow, YoutubeStore } from "./store.js";
import type { MissingOutputs } from "../../shared/youtube.js";
import { CooldownError, type Lane, onMetadataLane, onVideoLane } from "./lanes.js";
import {
  fetchCaptionWithYtdlp,
  missingSubtitles,
  produceSubtitles,
  translationFailures,
  type TranscribeRequest,
  type TranscribeResult,
} from "./subtitles.js";
import { exportNoteForVideo, NoteExportError } from "./note-export.js";
import { reconcileSavedNotes } from "./note-reconcile.js";
import {
  liveSyncDeps,
  retryWaitingDates,
  syncPlaylist,
  unconfirmedDatesNote,
  type SyncDeps,
  type SyncResult,
} from "./sync.js";
import type { VideoStatus } from "./video-status.js";
import {
  BackendLostTooOftenError,
  BACKEND_UNREACHABLE_REASON,
  BACKEND_WAIT_REASONS,
  BackendUnreachableError,
  isNoSpeechError,
  NotYetError,
  transcribeWithWhisper,
  transcriptionReady,
} from "./whisper.js";
import { classifyYtdlpError, youtubeTmpRoot, type YtdlpErrorClass } from "./ytdlp.js";
import { inContainerFilesystem } from "./mounts.js";
import { downloadFailureCause, subtitleFailureCause, type FailureCause } from "./failure-cause.js";
import { BACKEND_LOSS_LIMIT, whisperWait } from "../transcription/backend-wait.js";
import type { Waiter } from "../dependency-wait.js";
import { outageMessage } from "../dependency-unavailable.js";
import { errorMessage } from "../errors.js";

const TICK_MS = 30_000;
// Waits after the first, second and third ordinary failure; the fourth sets failed.
const BACKOFF_MS = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
// A video whose subtitles cannot be made yet looks again after this; asking YouTube again waits longer.
const NOT_YET_MS = 2 * 60_000;
const NOT_YET_AFTER_YOUTUBE_MS = 60 * 60_000;
const PROGRESS_EVERY_MS = 500;
const PROGRESS_STEP = 5;
// Saved notes are checked against the notes folder this often, this many at a time.
const NOTE_RECONCILE_EVERY_MS = 10 * 60_000;
const NOTE_RECONCILE_BATCH = 200;

export { youtubeTmpRoot };

export class PlaylistGoneError extends Error {
  constructor(id: string) {
    super(`Playlist ${id} is no longer followed`);
    this.name = "PlaylistGoneError";
  }
}

const message = (error: unknown) => (error instanceof Error ? errorMessage(error) : String(error));

/**
 * When a translation the video's subtitle step planned ended in error: the
 * reason, and the plan with exactly those translations flagged.
 */
function failedTranslations(video: VideoRow): { reason: string; subtitlePlan: SubtitlePlan } | null {
  if (!video.media_path || !video.subtitle_path || !video.subtitle_plan) return null;
  const plan = JSON.parse(video.subtitle_plan) as SubtitlePlan;
  const failures = translationFailures(
    path.join(MEDIA_DIR, video.media_path),
    path.join(MEDIA_DIR, video.subtitle_path),
    plan.routes,
  );
  if (failures.length === 0) return null;
  const failed = new Set(failures.map((failure) => failure.taskId));
  return {
    reason: failures.map((failure) => failure.message).join("; "),
    subtitlePlan: {
      spoken: plan.spoken,
      routes: plan.routes.map((route) =>
        route.kind === "translate"
          ? { taskId: route.taskId, kind: route.kind, ...(failed.has(route.taskId) ? { failed: true as const } : {}) }
          : route,
      ),
    },
  };
}

/** What a done video lacks on disk now, or null when nothing is missing. */
export function missingOutputs(video: VideoRow): MissingOutputs | null {
  const media = video.media_path === null || !fs.existsSync(path.join(MEDIA_DIR, video.media_path));
  const plan = video.subtitle_plan ? (JSON.parse(video.subtitle_plan) as SubtitlePlan) : null;
  const { subtitles, translations } =
    video.media_path && video.subtitle_path
      ? missingSubtitles(
          path.join(MEDIA_DIR, video.media_path),
          path.join(MEDIA_DIR, video.subtitle_path),
          plan?.routes ?? [],
        )
      : { subtitles: false, translations: [] };
  return media || subtitles || translations.length > 0
    ? { media, ...(subtitles && { subtitles: true }), translations }
    : null;
}

const isCooldownCause = (cls: YtdlpErrorClass): cls is CooldownCause => cls === "rate_limited" || cls === "bot_check";

/** The line logged before a download into a folder that a recreated container would lose. */
export const unmountedFolderMessage = (rel: string) =>
  `Download folder ${rel} is not on a mounted volume: files written there stay inside the container and are lost when it is recreated`;

/** The translation queue as the worker sees it. */
export interface QueueControl {
  /** Starts a run through the GPU gate. */
  start: () => void;
  /** Starts a run the gate held back, if it has opened. */
  startHeld: () => void;
  /** Translation holds the shared GPU, so Whisper waits. */
  running: () => boolean;
}

export interface WorkerOptions {
  now?: () => Date;
  announce?: (event: string, data: Record<string, unknown>) => void;
  transcribe?: (req: TranscribeRequest, onProgress: (pct: number) => void) => Promise<TranscribeResult>;
  queue?: QueueControl;
}

const liveQueue: QueueControl = {
  start: () => runQueueSafely(),
  startHeld: startHeldQueue,
  running: translationHoldsGpu,
};

export interface ReconcileResult {
  requeued: number;
  adopted: number;
}

/**
 * Owns the YouTube lane: scheduled playlist checks, the serial download step,
 * the cooldown after YouTube pushes back, and the boot reconciliation that
 * makes a restart at any point converge.
 */
export class YoutubeWorker {
  private readonly now: () => Date;
  private readonly announce: (event: string, data: Record<string, unknown>) => void;
  private readonly checks = new Map<string, Promise<SyncResult>>();
  private readonly dateRetries = new Map<string, Promise<void>>();
  /**
   * Playlists whose videos a filter change is moving. The change awaits
   * exact-date lookups, so a second change, or date retries under the filter
   * it replaces, would leave the videos and the saved filter disagreeing.
   */
  private readonly changingFilter = new Set<string>();
  /** Download folders already logged as not on a mounted volume: one error per folder, not one per download. */
  private readonly reportedUnmounted = new Set<string>();
  private readonly progress = new Map<string, number>();
  /** Videos whose onSubtitlesComplete is still running. */
  private readonly completing = new Set<string>();
  private subtitling: string | null = null;
  private readonly abort = new AbortController();
  private readonly transcribe: NonNullable<WorkerOptions["transcribe"]>;
  private readonly queue: QueueControl;
  private passScheduled = false;
  private subtitlePassScheduled = false;
  private subtitleLane: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private notesReconciledAt = 0;
  private notesReconcileAfter: string | null = null;
  /** The last Whisper call never reached the backend; no call since has. */
  /** The worker's part in the wait for the Whisper backend: videos that came round meanwhile look again once it answers. */
  /** Runs in a row per video that lost the backend after its check passed; in memory, so a restart starts the count again. */
  private readonly backendLosses = new Map<string, number>();
  private readonly backendWaiter: Waiter = {
    engine: "youtube",
    hasWork: () => !this.stopped && this.store.videosInStatus("transcribing").length > 0,
    resume: () => {
      // A video set aside for the backend looks again now, not when its retry time comes.
      this.store.releaseRetries(BACKEND_WAIT_REASONS, this.now().toISOString(), this.activeCooldown()?.until ?? null);
      this.kickSubtitles();
    },
  };

  constructor(
    private readonly store: YoutubeStore,
    options: WorkerOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.announce = options.announce ?? broadcast;
    this.transcribe = options.transcribe ?? transcribeWithWhisper;
    this.queue = options.queue ?? liveQueue;
  }

  start(): void {
    const { requeued, adopted } = this.reconcile();
    if (requeued || adopted)
      logger.info("youtube", `Boot: ${requeued} interrupted download(s) queued again, ${adopted} already on disk`);
    setYoutubeBacklogSource(() => this.whisperBacklog());
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** Stops without touching video rows, as a crash would; the next boot reconciles them. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.abort.abort();
  }

  tick(): void {
    this.checkDuePlaylists();
    this.kick();
    this.kickSubtitles();
    // A store read or a note export failing here must not become an unhandled
    // rejection — the worker keeps ticking and the next pass retried it.
    this.finishTranslated().catch((error) =>
      logger.error("youtube", `Finishing translated videos failed: ${message(error)}`),
    );
    this.reconcileNotes();
    this.queue.startHeld();
  }

  /**
   * Clears every scratch folder, puts interrupted downloads back in the
   * queue, and moves queued videos whose file is already in the playlist
   * folder past the download. Running it twice changes nothing more.
   */
  reconcile(): ReconcileResult {
    fs.rmSync(youtubeTmpRoot(), { recursive: true, force: true });
    const nowIso = this.now().toISOString();
    let requeued = 0;
    for (const video of this.store.videosInStatus("downloading")) {
      this.move(video, "queued", { now: nowIso, retryAfter: video.retry_after });
      requeued += 1;
    }
    let adopted = 0;
    for (const video of this.store.videosInStatus("queued")) {
      const playlist = findPlaylist(video.playlist_id);
      const folder = playlist ? playlistFolder(playlist) : null;
      if (folder && this.adoptExisting(video, folder)) adopted += 1;
    }
    return { requeued, adopted };
  }

  activeCooldown(): Cooldown | null {
    return this.store.activeCooldown(this.now());
  }

  /** The last reported download percentage of a video in progress. */
  progressOf(videoId: string): number | undefined {
    return this.progress.get(videoId);
  }

  /** Runs a video's YouTube call on the video lane, refused while a cooldown is in force when its turn comes. */
  videoCall<T>(task: () => Promise<T>): Promise<T> {
    return this.guarded(onVideoLane, task);
  }

  /** Runs a short metadata call (listing, lookup) on the metadata lane, with the same cooldown rules. */
  metadataCall<T>(task: () => Promise<T>): Promise<T> {
    return this.guarded(onMetadataLane, task);
  }

  /** Sync deps whose every yt-dlp call is its own metadata-lane turn, so a long first sync never holds the lane. */
  syncDeps(): SyncDeps {
    const live = liveSyncDeps();
    return {
      ...live,
      listPlaylist: (id, options) =>
        this.metadataCall(() => {
          // Re-read when the lane reaches us: the playlist may have been unfollowed while queued.
          if (!findPlaylist(id)) throw new PlaylistGoneError(id);
          return live.listPlaylist(id, options);
        }),
      exactUploadDate: (videoId) => this.metadataCall(() => live.exactUploadDate(videoId)),
    };
  }

  private guarded<T>(lane: Lane, task: () => Promise<T>): Promise<T> {
    return lane(async () => {
      const cooldown = this.activeCooldown();
      if (cooldown) throw new CooldownError(cooldown);
      try {
        return await task();
      } catch (error) {
        const cls = classifyYtdlpError(message(error));
        if (isCooldownCause(cls)) this.enterCooldown(cls);
        throw error;
      }
    });
  }

  isChecking(playlistId: string): boolean {
    return this.checks.has(playlistId);
  }

  activeVideos(): ReadonlySet<string> {
    return new Set([...this.completing, ...(this.subtitling ? [this.subtitling] : [])]);
  }

  isChangingFilter(playlistId: string): boolean {
    return this.changingFilter.has(playlistId);
  }

  /** Marks a filter change of the playlist as being applied, or returns false when one already is. */
  startFilterChange(playlistId: string): boolean {
    if (this.changingFilter.has(playlistId)) return false;
    this.changingFilter.add(playlistId);
    return true;
  }

  finishFilterChange(playlistId: string): void {
    this.changingFilter.delete(playlistId);
  }

  /**
   * Looks up some of the upload dates the playlist's filter waits for, or
   * joins the lookups already running. A cooldown stops them until the next
   * check without failing anything.
   */
  retryDates(playlistId: string): Promise<void> {
    const running = this.dateRetries.get(playlistId);
    if (running) return running;
    const run = this.decideWaitingDates(playlistId).finally(() => this.dateRetries.delete(playlistId));
    this.dateRetries.set(playlistId, run);
    return run;
  }

  private async decideWaitingDates(playlistId: string): Promise<void> {
    try {
      const moved = await retryWaitingDates(this.store, playlistId, {
        ...this.syncDeps(),
        currentPlaylist: findPlaylist,
        changingFilter: (id) => this.isChangingFilter(id),
      });
      if (moved === 0) return;
      this.announce("youtube:playlist", { playlistId });
      this.kick();
    } catch (error) {
      const title = findPlaylist(playlistId)?.title ?? playlistId;
      if (error instanceof CooldownError || isCooldownCause(classifyYtdlpError(message(error))))
        logger.warn(
          "youtube",
          `Upload date lookups of ${title} stopped while YouTube asks SubSmelt to slow down; the next check tries again`,
        );
      else logger.error("youtube", `Upload date lookups of ${title} failed: ${message(error)}`);
    }
  }

  /**
   * Starts a check of one playlist, or joins the one already running. After
   * a (re-)follow, `asNewFollow` queues a first sync behind any check still
   * running for the old follow, whose settings may be stale.
   */
  checkPlaylist(playlist: YoutubePlaylist, { asNewFollow = false } = {}): Promise<SyncResult> {
    const running = this.checks.get(playlist.id);
    if (running && !asNewFollow) return running;
    const start = () => this.syncAndAnnounce(playlist, asNewFollow);
    const run: Promise<SyncResult> = (running ? running.then(start, start) : start()).finally(() => {
      if (this.checks.get(playlist.id) === run) this.checks.delete(playlist.id);
    });
    this.checks.set(playlist.id, run);
    return run;
  }

  /** Schedules a pass of the download step on the lane unless one is already waiting. */
  kick(): void {
    if (this.passScheduled || this.stopped) return;
    this.passScheduled = true;
    onVideoLane(() => {
      this.passScheduled = false;
      return this.downloadNext();
    })
      .then((worked) => {
        if (worked) this.kick();
      })
      .catch((error) => logger.error("youtube", `Download step failed: ${message(error)}`));
  }

  /** Runs download passes until nothing is left to take. */
  async drain(): Promise<void> {
    while (await onVideoLane(() => this.downloadNext()));
  }

  /** Schedules a pass of the subtitle step unless one is already waiting. */
  kickSubtitles(): void {
    if (this.subtitlePassScheduled || this.stopped) return;
    this.subtitlePassScheduled = true;
    this.onSubtitleLane(() => {
      this.subtitlePassScheduled = false;
      return this.subtitleNext();
    })
      .then((worked) => {
        if (worked) this.kickSubtitles();
      })
      .catch((error) => logger.error("youtube", `Subtitle step failed: ${message(error)}`));
  }

  /** Runs subtitle passes until no video is ready for one. */
  async drainSubtitles(): Promise<void> {
    while (await this.onSubtitleLane(() => this.subtitleNext()));
  }

  /**
   * Hands every translating video whose translation jobs have all settled to
   * onSubtitlesComplete. A failed translation settles too, and fails the video there.
   */
  finishTranslated(): Promise<void> {
    const runs: Promise<void>[] = [];
    for (const video of this.store.videosInStatus("translating")) {
      if (!video.subtitle_path || this.completing.has(video.video_id)) continue;
      if (countOpenJobsForSubtitle(path.join(MEDIA_DIR, video.subtitle_path)) > 0) continue;
      this.completing.add(video.video_id);
      runs.push(this.onSubtitlesComplete(video.video_id).finally(() => this.completing.delete(video.video_id)));
    }
    return Promise.all(runs).then(() => undefined);
  }

  /**
   * The one place a video leaves translating: its subtitles and every
   * translation are finished. The note export goes inside the try; when it
   * throws, the video stays translating with the error as its reason and the
   * next tick tries again, unless the transcript is gone, which fails the video.
   * A translation that ended in error fails the video too, after the note is
   * written: the transcript is worth keeping, and Retry runs the job again.
   */
  async onSubtitlesComplete(videoId: string): Promise<void> {
    const video = this.store.getVideo(videoId);
    if (video?.status !== "translating") return;
    try {
      await exportNoteForVideo({ store: this.store, announce: this.announce }, videoId);
      const failed = failedTranslations(video);
      if (failed) {
        this.move(video, "failed", { now: this.now().toISOString(), ...failed, failure: "translation_failed" });
        logger.warn("youtube", `Video ${videoId} failed: ${failed.reason}`);
        return;
      }
      this.move(video, "done", { now: this.now().toISOString() });
      logger.info("youtube", `Subtitles and translations of ${video.title} are finished`);
    } catch (error) {
      const reason = message(error);
      const nowIso = this.now().toISOString();
      if (error instanceof NoteExportError && error.kind === "no_transcript") {
        this.move(video, "failed", { now: nowIso, reason, failure: "no_transcript" });
        logger.warn("youtube", `Note of ${videoId} failed: ${reason}`);
        return;
      }
      if (reason !== video.reason) logger.warn("youtube", `Note of ${videoId} is not written yet: ${reason}`);
      this.store.noteExportFailed(videoId, reason, nowIso);
      this.announce("youtube:video", { videoId, playlistId: video.playlist_id, status: video.status });
    }
  }

  /**
   * Checks a batch of saved notes against the notes folder every few minutes,
   * so a note deleted or restored outside SubSmelt reaches the change journal.
   * Nothing is checked while the folder is missing or empty: an unmounted
   * folder must never read as every note deleted.
   */
  private reconcileNotes(): void {
    const now = this.now();
    if (now.getTime() - this.notesReconciledAt < NOTE_RECONCILE_EVERY_MS) return;
    this.notesReconciledAt = now.getTime();
    try {
      const result = reconcileSavedNotes(this.store, {
        root: this.store.notesRoot,
        now: now.toISOString(),
        after: this.notesReconcileAfter,
        limit: NOTE_RECONCILE_BATCH,
      });
      this.notesReconcileAfter = result.next;
      if (result.events > 0)
        logger.info("youtube", `Note check: ${result.events} change(s) among ${result.checked} saved note(s)`);
    } catch (error) {
      logger.error("youtube", `Note check failed: ${message(error)}`);
    }
  }

  /** The followed playlists whose folder no move holds: the only ones the download lane takes videos from. */
  private downloadablePlaylists(): YoutubePlaylist[] {
    return readPlaylists().filter((p) => !folderMoveOfPlaylist(p.id));
  }

  /**
   * Videos that will still need Whisper. Queued ones wait out a cooldown and do
   * not count during it. A video neither lane will take does not count, or
   * translation on a shared GPU would wait for it without end.
   */
  whisperBacklog(): number {
    const downloadable = new Set(this.activeCooldown() ? [] : this.downloadablePlaylists().map((p) => p.id));
    const whisperReady = this.whisperReady();
    let backlog = 0;
    for (const { status, playlist_id, n } of this.store.whisperTotals(this.now().toISOString())) {
      if (status === "queued" && !downloadable.has(playlist_id)) continue;
      if (status === "transcribing" && (!whisperReady || folderMoveOfPlaylist(playlist_id))) continue;
      backlog += n;
    }
    return backlog;
  }

  /** Whisper is set up and no work waits for its backend. */
  whisperReady(): boolean {
    return transcriptionReady() && !whisperWait.isWaiting();
  }

  /**
   * Asks Whisper, unless other work already waits for the backend: then the
   * video waits with it and asks nothing. A backend that is away puts the video
   * in the wait; one that went away during the video's run BACKEND_LOSS_LIMIT
   * times fails it, so a file that brings the backend down cannot wait without end.
   */
  private async askWhisper(
    videoId: string,
    req: TranscribeRequest,
    report: (pct: number) => void,
  ): Promise<TranscribeResult> {
    if (whisperWait.join(this.backendWaiter)) throw new NotYetError(BACKEND_UNREACHABLE_REASON);
    try {
      const result = await this.transcribe(req, report);
      this.backendLosses.delete(videoId);
      return result;
    } catch (error) {
      if (!(error instanceof BackendUnreachableError)) throw error;
      const losses = (this.backendLosses.get(videoId) ?? 0) + (error.lostTheRun ? 1 : 0);
      if (losses >= BACKEND_LOSS_LIMIT) {
        this.backendLosses.delete(videoId);
        throw new BackendLostTooOftenError(error.outage);
      }
      this.backendLosses.set(videoId, losses);
      whisperWait.enter(this.backendWaiter, error.outage);
      throw error;
    }
  }

  private onSubtitleLane<T>(task: () => Promise<T>): Promise<T> {
    const run = this.subtitleLane.then(task, task);
    this.subtitleLane = run.catch(() => undefined);
    return run;
  }

  /** Makes the subtitles of the next downloaded video. False when no video could be taken. */
  private async subtitleNext(): Promise<boolean> {
    if (this.stopped) return false;
    const nowIso = this.now().toISOString();
    const video = this.store
      .videosInStatus("transcribing")
      .filter((v) => !folderMoveOfPlaylist(v.playlist_id))
      .find((v) => v.media_path && (!v.retry_after || v.retry_after <= nowIso));
    if (!video) return false;
    const playlist = findPlaylist(video.playlist_id);
    const mediaPath = path.join(MEDIA_DIR, video.media_path!);
    const report = this.progressReporter(video, "transcribing");
    let askedYoutube = false;
    let captionFailure: FailureCause | undefined;
    this.subtitling = video.video_id;
    try {
      const result = await produceSubtitles(
        {
          videoId: video.video_id,
          mediaPath,
          knownTranscript: video.subtitle_path
            ? {
                path: path.join(MEDIA_DIR, video.subtitle_path),
                language: video.subtitle_plan ? (JSON.parse(video.subtitle_plan) as SubtitlePlan).spoken : null,
              }
            : null,
          playlist,
        },
        {
          fetchCaption: (videoId, lang, dest) => {
            askedYoutube = true;
            return this.videoCall(() =>
              fetchCaptionWithYtdlp(videoId, lang, dest, path.join(youtubeTmpRoot(), `${videoId}-captions`)),
            );
          },
          onCaptionError: (lang, error) => {
            // YouTube pushed back, now or on an earlier call: the captions are still worth waiting for.
            const cooldown = this.activeCooldown();
            if (cooldown) throw new NotYetError(new CooldownError(cooldown).message);
            if (playlist?.captions === "creator_source") {
              captionFailure = downloadFailureCause(message(error));
              throw error;
            }
            logger.warn("youtube", `Captions ${lang} of ${video.video_id} could not be fetched: ${message(error)}`);
          },
          transcribe: (req) => {
            if (!transcriptionMayStart(gpuShared(), this.queue.running()))
              throw new NotYetError("Transcription waits for the translation batch to finish");
            return this.askWhisper(video.video_id, req, report);
          },
        },
      );
      this.progress.delete(video.video_id);
      const subtitlePath = path.relative(MEDIA_DIR, result.transcriptPath).split(path.sep).join("/");
      const subtitlePlan = {
        spoken: result.spoken,
        routes: result.routes.map(({ taskId, kind }) => ({ taskId, kind })),
      };
      this.move(video, "translating", {
        now: this.now().toISOString(),
        attempts: 0,
        subtitlePath,
        subtitlePlan,
        ...(result.transcriptSource ? { transcriptSource: result.transcriptSource } : {}),
      });
      logger.info(
        "youtube",
        `Subtitles of ${video.title}: transcript from ${result.transcriptSource ?? "an earlier run"}, ${result.routes.map((r) => r.kind).join(", ") || "no other languages"}`,
      );
      if (result.jobsCreated > 0) this.queue.start();
      await this.finishTranslated();
      this.queue.startHeld();
      return true;
    } catch (error) {
      this.progress.delete(video.video_id);
      // Nothing is wrong with the video: the backend, the GPU or YouTube is not free yet.
      if (error instanceof NotYetError) {
        if (error instanceof BackendUnreachableError && video.reason !== error.message)
          logger.warn(
            "youtube",
            `Subtitles of ${video.video_id} wait for the transcription backend, which ${error.lostTheRun ? "went away during the run" : "cannot be reached"} (${error.outage.waitCause}: ${outageMessage(error.outage)})`,
          );
        this.notYet(video, errorMessage(error), askedYoutube);
      } else {
        const reason = message(error);
        if (!isNoSpeechError(error)) logger.warn("youtube", `Subtitles of ${video.video_id} failed: ${reason}`);
        if (isNoSpeechError(error)) this.skipSilent(video, reason);
        else if (error instanceof BackendLostTooOftenError)
          this.move(video, "failed", {
            now: this.now().toISOString(),
            reason,
            failure: "backend_lost",
            attempts: video.attempts + 1,
          });
        else this.retryOrFail(video, "transcribing", reason, captionFailure ?? subtitleFailureCause(error, mediaPath));
      }
      return true;
    } finally {
      this.subtitling = null;
    }
  }

  /** Whisper heard no speech: nothing failed, and there is nothing to transcribe or translate. */
  private skipSilent(video: VideoRow, reason: string): void {
    this.move(video, "skipped", { now: this.now().toISOString(), skipKind: "no_speech", reason });
    logger.info("youtube", `Skipped ${video.video_id}: ${reason}`);
  }

  /**
   * Puts a video whose subtitles cannot be made yet aside, keeping its
   * attempts, so the next video gets its turn. It looks again when a cooldown
   * ends, or after a short wait, or an hour when this pass already asked
   * YouTube for a caption that failed.
   */
  private notYet(video: VideoRow, reason: string, askedYoutube: boolean): void {
    const now = this.now();
    const cooldown = this.activeCooldown();
    const retryAfter =
      cooldown?.until ?? new Date(now.getTime() + (askedYoutube ? NOT_YET_AFTER_YOUTUBE_MS : NOT_YET_MS)).toISOString();
    const row = this.store.setStatus(video.video_id, "transcribing", { now: now.toISOString(), reason, retryAfter });
    // Every waiting video comes round every two minutes; only a new reason is news.
    if (video.reason !== reason)
      this.announce("youtube:video", { videoId: row.video_id, playlistId: row.playlist_id, status: row.status });
  }

  private async syncAndAnnounce(playlist: YoutubePlaylist, firstSync: boolean): Promise<SyncResult> {
    this.announce("youtube:playlist", { playlistId: playlist.id, checking: true });
    try {
      // Re-read: the playlist may have been edited or unfollowed while an earlier check ran.
      const fresh = findPlaylist(playlist.id);
      if (!fresh) throw new PlaylistGoneError(playlist.id);
      const cooldown = this.activeCooldown();
      if (cooldown) throw new CooldownError(cooldown);
      if (firstSync) this.store.deleteSyncState(playlist.id);
      // A first sync looks up every date it needs itself.
      const firstListing = !this.store.getSyncState(playlist.id).firstSyncAt;
      const result = await syncPlaylist(this.store, fresh, this.syncDeps());
      const current = findPlaylist(playlist.id);
      if (!current) this.store.deleteSyncState(playlist.id);
      else if (result.title && current.youtubeTitle !== result.title) setYoutubeTitle(current.id, result.title);
      if (current) learnChannel(current.id, result);
      const shown = current?.name ?? result.title;
      const { lastCheckedAt } = this.store.getSyncState(playlist.id);
      logger.info(
        "youtube",
        `Checked playlist ${shown}: ${result.total} listed, ${result.added} new, ${result.removed} removed`,
      );
      const unconfirmed = this.store.unconfirmedDates(playlist.id);
      if (unconfirmed > 0) logger.warn("youtube", unconfirmedDatesNote(shown, unconfirmed));
      this.announce("youtube:playlist", { playlistId: playlist.id, lastCheckedAt });
      this.kick();
      if (!firstListing && current) void this.retryDates(playlist.id);
      return result;
    } catch (error) {
      if (error instanceof PlaylistGoneError) {
        this.store.deleteSyncState(playlist.id);
        throw error;
      }
      logger.error("youtube", `Checking playlist ${playlist.title} failed: ${message(error)}`);
      this.announce("youtube:playlist", {
        playlistId: playlist.id,
        lastCheckedAt: this.store.getSyncState(playlist.id).lastCheckedAt,
        error: message(error),
      });
      throw error;
    }
  }

  private checkDuePlaylists(): void {
    if (this.stopped || this.activeCooldown()) return;
    const now = this.now().getTime();
    for (const playlist of readPlaylists()) {
      const due = nextCheckAt(playlist, this.store.getSyncState(playlist.id).lastCheckedAt);
      if (due && Date.parse(due) <= now) this.checkPlaylist(playlist).catch(() => undefined);
    }
  }

  private move(video: VideoRow, to: VideoStatus, fields: Parameters<YoutubeStore["setStatus"]>[2]): VideoRow {
    const row = this.store.setStatus(video.video_id, to, fields);
    this.announce("youtube:video", { videoId: row.video_id, playlistId: row.playlist_id, status: row.status });
    return row;
  }

  private enterCooldown(cause: CooldownCause): void {
    const cooldown = this.store.startCooldown(cause, this.now());
    logger.warn("youtube", `YouTube pushed back (${cause}); YouTube requests pause until ${cooldown.until}`);
    this.announce("youtube:cooldown", { until: cooldown.until, cause: cooldown.cause });
    // Queued videos stop holding translation while YouTube is paused.
    this.queue.startHeld();
  }

  /** An ordinary failure: back off 10 minutes, an hour, then 6 hours; the fourth failure sets failed. */
  private retryOrFail(
    video: VideoRow,
    retryStatus: "queued" | "transcribing",
    reason: string,
    failure: FailureCause,
  ): void {
    const nowIso = this.now().toISOString();
    const attempts = video.attempts + 1;
    if (attempts > BACKOFF_MS.length) {
      this.move(video, "failed", { now: nowIso, reason, failure, attempts });
      return;
    }
    const retryAfter = new Date(this.now().getTime() + BACKOFF_MS[attempts - 1]).toISOString();
    this.move(video, retryStatus, { now: nowIso, reason, failure, attempts, retryAfter });
  }

  /**
   * A queued video whose file is already on disk skips the download: the file it
   * recorded, even after the playlist's folder moved, or one in the playlist folder.
   */
  private adoptExisting(video: VideoRow, folder: PlaylistFolder): boolean {
    if (video.media_path && fs.existsSync(path.join(MEDIA_DIR, video.media_path))) {
      const nowIso = this.now().toISOString();
      this.store.setStatus(video.video_id, "downloading", { now: nowIso });
      this.move(video, "transcribing", { now: nowIso, attempts: 0, mediaPath: video.media_path });
      this.kickSubtitles();
      return true;
    }
    const meta = tidyPlaylistFolder(folder.abs, video.video_id);
    const file = findDownloadedMedia(folder.abs, video.video_id);
    if (!file) return false;
    const nowIso = this.now().toISOString();
    this.store.updateMetadata(video.video_id, meta, nowIso);
    this.store.setStatus(video.video_id, "downloading", { now: nowIso });
    this.move(video, "transcribing", { now: nowIso, attempts: 0, mediaPath: `${folder.rel}/${file}` });
    this.kickSubtitles();
    return true;
  }

  /** Takes the next queued video and downloads it. False when there was nothing to take. */
  private async downloadNext(): Promise<boolean> {
    // The route that moved the folder kicks both steps again when the move ends.
    if (this.stopped) return false;
    const nowIso = this.now().toISOString();
    for (const video of this.store.dueWaiting(nowIso)) this.move(video, "queued", { now: nowIso });
    if (this.activeCooldown()) return false;

    const playlists = this.downloadablePlaylists();
    const video = this.store.nextQueued(
      playlists.map((p) => p.id),
      nowIso,
    );
    if (!video) return false;
    const playlist = playlists.find((p) => p.id === video.playlist_id)!;
    const folder = playlistFolder(playlist);
    if (!folder) {
      this.store.setStatus(video.video_id, "downloading", { now: nowIso });
      this.move(video, "failed", {
        now: nowIso,
        reason: "The YouTube download folder is not inside the media folder",
        failure: "download_folder",
      });
      return true;
    }
    if (this.adoptExisting(video, folder)) return true;

    if (!this.reportedUnmounted.has(folder.rel) && inContainerFilesystem(folder.abs)) {
      this.reportedUnmounted.add(folder.rel);
      logger.error("youtube", unmountedFolderMessage(folder.rel));
    }
    this.move(video, "downloading", { now: nowIso, retryAfter: null });
    const cooldownBefore = this.store.getCooldown();
    const result = await downloadVideo({
      videoId: video.video_id,
      durationS: video.duration_s,
      profile: playlist.media,
      tmpDir: path.join(youtubeTmpRoot(), video.video_id),
      destDir: folder.abs,
      onProgress: this.progressReporter(video, "downloading"),
      signal: this.abort.signal,
    }).catch((error): DownloadResult => ({ ok: false, errorClass: "other", message: message(error) }));
    this.progress.delete(video.video_id);
    // Shutting down mid-download: the row stays downloading for the next boot to reconcile.
    if (this.stopped) return false;
    this.settle(video, folder, result, cooldownBefore);
    return true;
  }

  /** Records every percentage; announces one when it moved 5 points or half a second passed. */
  private progressReporter(video: VideoRow, status: "downloading" | "transcribing"): (pct: number) => void {
    let lastAt = 0;
    let lastSent = -PROGRESS_STEP;
    return (pct) => {
      if (this.progress.get(video.video_id) === pct) return;
      this.progress.set(video.video_id, pct);
      const at = Date.now();
      if (pct - lastSent < PROGRESS_STEP && at - lastAt < PROGRESS_EVERY_MS) return;
      lastAt = at;
      lastSent = pct;
      this.announce("youtube:video", { videoId: video.video_id, playlistId: video.playlist_id, status, pct });
    };
  }

  private settle(
    video: VideoRow,
    folder: PlaylistFolder,
    result: DownloadResult,
    cooldownBefore: Cooldown | null,
  ): void {
    const nowIso = this.now().toISOString();
    if (result.ok) {
      this.store.updateMetadata(video.video_id, result.meta, nowIso);
      this.store.clearCooldown(cooldownBefore);
      this.move(video, "transcribing", { now: nowIso, attempts: 0, mediaPath: `${folder.rel}/${result.mediaFile}` });
      logger.info("youtube", `Downloaded ${result.mediaFile} into ${folder.rel}`);
      this.kickSubtitles();
      return;
    }
    logger.warn("youtube", `Download of ${video.video_id} failed (${result.errorClass}): ${result.message}`);
    const reason = result.message;
    switch (result.errorClass) {
      case "rate_limited":
      case "bot_check":
        this.move(video, "queued", { now: nowIso, reason });
        this.enterCooldown(result.errorClass);
        return;
      case "unavailable":
        this.move(video, "unavailable", { now: nowIso, reason });
        return;
      case "members_only":
        this.move(video, "skipped", { now: nowIso, skipKind: "members_only", reason });
        return;
      case "upcoming":
        this.move(video, "waiting", { now: nowIso, reason, retryAfter: upcomingRetryAt(reason, this.now()) });
        return;
      case "format":
        this.move(video, "failed", { now: nowIso, reason, failure: "download_format" });
        return;
      case "other":
        this.retryOrFail(video, "queued", reason, downloadFailureCause(reason));
    }
  }
}
