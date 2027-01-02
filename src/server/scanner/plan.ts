import path from "node:path";
import { getSetting, setSetting, type TranslationTask } from "../config.js";
import { logger } from "../logger.js";
import { stripLangSuffix } from "../output-names.js";
import type { ScannedFile, ScanResult } from "../../shared/scan.js";
import type { SubtitleIntakeDecision } from "../../shared/subtitle-intake.js";
import { removeDeadJobs } from "../dead-jobs.js";
import { extractedPaths } from "../embedded/save.js";
import type { LibraryIndex } from "./library-index.js";
import type { ScanScope } from "./scope.js";
import type { SourcePlan } from "./source-plans.js";
import { ScanJobs, startJob } from "./task-state.js";
import { ScanTitles } from "./title-sidecars.js";
import { startTrackPlan, type TrackPlans } from "./tracks.js";
import { topFolderOf, type WalkedFiles } from "./walk.js";

/** What a walk found on disk. Planning from it reads the job rows and writes jobs without awaiting. */
export interface WalkedLibrary {
  scope: ScanScope;
  walked: WalkedFiles;
  index: LibraryIndex;
  intake: ReadonlyMap<string, SubtitleIntakeDecision>;
  tracks: TrackPlans;
  sources: ReadonlyMap<string, SourcePlan>;
  videoMtimes: ReadonlyMap<string, number | null>;
  orphanMtimes: ReadonlyMap<string, number | null>;
  jobRowMtimes: ReadonlyMap<string, number | null>;
  missingJobPaths: string[];
  goneSources: ReadonlySet<string>;
  scannedAt: string;
  signal?: AbortSignal;
}

type ScannedSubtitle = ScannedFile["subtitles"][number];

/** One plan of a walked library: the Library's rows by video, and the jobs a commit queues. */
class ScanPlan {
  // Keyed by video path, or "orphan:{srtPath}" for a subtitle without a video.
  private readonly grouped = new Map<string, ScannedFile>();
  private readonly jobs: ScanJobs;
  private readonly titles: ScanTitles;
  private newJobs = 0;
  private readonly extracted = extractedPaths();
  private readonly removedJobs: number;

  constructor(
    private readonly library: WalkedLibrary,
    private readonly createJobs: boolean,
    private readonly held: ReadonlySet<string | null>,
  ) {
    const { index, scope } = library;
    // Record media discovery with the rest of the synchronous scan writes.
    if (createJobs && index.videoFiles.length > 0 && getSetting("media_scanned") !== "1") {
      setSetting("media_scanned", "1");
    }
    for (const video of index.videoFiles) this.grouped.set(video, this.videoEntry(video));
    this.jobs = new ScanJobs(scope.tasksById, library.sources, library);
    this.removedJobs = createJobs ? removeDeadJobs(this.jobs.gone, "scan") : this.jobs.gone.length;
    this.titles = new ScanTitles(scope.mediaRoot, library.walked, [...index.videoFiles, ...index.srtFiles]);
  }

  run(): ScanResult {
    const { index, scope, walked, signal } = this.library;
    for (const srtPath of index.srtFiles) this.addSubtitle(srtPath);
    for (const [video, row] of this.grouped) this.addTracks(video, row);
    const files = Array.from(this.grouped.values()).sort((a, b) =>
      (a.videoName || "").localeCompare(b.videoName || ""),
    );
    const { errors } = walked;
    if (this.createJobs) {
      logger.info(
        "scan",
        `Scan ${errors.length ? "incomplete" : "complete"}: ${index.srtFiles.length} subtitle files, ${index.videoFiles.length} videos, ${this.newJobs} new jobs created`,
      );
    }
    // Never prune a preview or a scan that could not read every directory in its scope.
    if (this.createJobs && !scope.handoff && errors.length === 0) {
      this.titles.prune(signal);
    }
    return {
      files,
      newJobs: this.newJobs,
      uncheckedVideos: this.library.tracks.unchecked,
      removedJobs: this.removedJobs,
      totalSubtitles: index.srtFiles.length,
      complete: errors.length === 0,
      errors,
      jobRowMtimes: Object.fromEntries(this.library.jobRowMtimes),
      missingJobPaths: this.library.missingJobPaths,
      scannedAt: this.library.scannedAt,
    };
  }

  /** What the scan takes from the tracks inside a video, queued when this plan commits. */
  private addTracks(video: string, row: ScannedFile): void {
    const plan = this.library.tracks.plans.get(video);
    if (!plan) return;
    const starts =
      this.createJobs && !row.leftAlone && !this.held.has(topFolderOf(this.library.scope.mediaRoot, video));
    const { shown, newJobs } = startTrackPlan(
      video,
      plan,
      (srtPath, taskId) => this.jobs.savedOutputPath(srtPath, taskId) !== undefined,
      starts,
    );
    row.tracks = shown;
    if (starts || !this.createJobs) this.newJobs += newJobs;
  }

  /** A video's row, listed even when it has no subtitle. */
  private videoEntry(video: string): ScannedFile {
    const { scope, intake, videoMtimes } = this.library;
    const alone = scope.leftAlone(video);
    return {
      videoPath: video,
      videoName: path.basename(video),
      videoMtime: videoMtimes.get(video) ?? null,
      subtitles: [],
      ...(intake.has(video) ? { intake: intake.get(video) } : {}),
      ...(alone && { leftAlone: alone }),
    };
  }

  /** The row a subtitle joins: its video's, or a row of its own. */
  private rowFor(srtPath: string, videoPath: string | null): ScannedFile {
    const key = videoPath || `orphan:${srtPath}`;
    const existing = this.grouped.get(key);
    if (existing) return existing;
    const alone = this.library.scope.leftAlone(srtPath);
    const row: ScannedFile = {
      videoPath,
      videoName: videoPath ? path.basename(videoPath) : null,
      videoMtime: videoPath ? (this.library.videoMtimes.get(videoPath) ?? null) : null,
      subtitleMtime: videoPath ? undefined : (this.library.orphanMtimes.get(srtPath) ?? null),
      subtitles: [],
      ...(alone && { leftAlone: alone }),
    };
    this.grouped.set(key, row);
    return row;
  }

  /**
   * Lists a source subtitle with its shown tasks. A subtitle with no shown
   * task is still listed: the Library must know the video has one, or it
   * offers to transcribe over it.
   */
  private addSubtitle(srtPath: string): void {
    const { scope, sources } = this.library;
    const source = sources.get(srtPath);
    if (!source) return;
    const { videoPath } = source;
    const shownTasks = this.jobs.shownTasks(srtPath, source.effectiveTasks);
    const row = this.rowFor(srtPath, videoPath);
    const startsOnItsOwn = !row.leftAlone && !this.held.has(topFolderOf(scope.mediaRoot, srtPath));
    const entry: ScannedSubtitle = {
      srtPath,
      srtName: path.basename(srtPath),
      ...(this.extracted.has(srtPath) ? { extracted: true as const } : {}),
      tasks: [],
    };
    // Same base rule as the queue's title step: video stem when present,
    // else the language-suffix-stripped subtitle stem.
    const titleBase = videoPath
      ? path.basename(videoPath, path.extname(videoPath))
      : stripLangSuffix(path.basename(srtPath, path.extname(srtPath)));
    this.titles.addBase(path.dirname(srtPath), titleBase);
    for (const task of shownTasks) {
      entry.tasks.push(this.taskEntry(srtPath, source, task, startsOnItsOwn, titleBase));
    }
    row.subtitles.push(entry);
  }

  /** One task's state on a subtitle, after queuing its job when the task is new and may start. */
  private taskEntry(
    srtPath: string,
    source: SourcePlan,
    task: TranslationTask,
    startsOnItsOwn: boolean,
    titleBase: string,
  ): ScannedSubtitle["tasks"][number] {
    const translates = source.effectiveTasks.some((t: TranslationTask) => t.id === task.id);
    let state = this.jobs.taskState(this.library.index, srtPath, task, translates);
    this.titles.addBase(path.dirname(state.outputPath), titleBase);
    const savedOutput = this.jobs.savedOutputPath(srtPath, task.id);
    if (savedOutput) this.titles.addBase(path.dirname(savedOutput), titleBase);
    if (state.takenBy && this.createJobs) {
      logger.info(
        "scan",
        `Skipped ${path.basename(srtPath)} (task #${task.id}): ${path.basename(state.takenBy.srtPath)} (task #${state.takenBy.taskId}) already translates to ${state.outputName}`,
      );
    }
    if (state.status === "new" && startsOnItsOwn) {
      const jobId = this.createJobs ? startJob(state, task, srtPath, source.videoPath) : null;
      if (!this.createJobs || jobId !== null) this.newJobs++;
      if (jobId !== null) state = { ...state, status: "pending", jobId };
    }
    return {
      taskId: task.id,
      targetLang: task.target_lang,
      langCode: task.lang_code,
      outputPath: state.outputPath,
      outputName: state.outputName,
      status: state.status,
      jobId: state.jobId,
      outputExists: state.outputExists,
      translatedTitle: this.titles.titleFor(state.outputPath, titleBase, task),
    };
  }
}

export function planScan(
  library: WalkedLibrary,
  createJobs: boolean,
  held: ReadonlySet<string | null> = new Set(),
): ScanResult {
  return new ScanPlan(library, createJobs, held).run();
}
