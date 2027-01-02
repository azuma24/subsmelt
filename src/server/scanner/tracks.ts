import path from "node:path";
import {
  canProbeEmbeddedSubtitles,
  type EmbeddedSubtitleProbe,
  parseLanguageList,
} from "../../shared/embedded-subtitles.js";
import { preferredChinese, type TranslationTask } from "../config.js";
import { createJob, type JobTaskStatus, listJobTaskStatuses } from "../db.js";
import { chooseTracks, languageKeys } from "../embedded/choose.js";
import { failedTracks, requestExtraction } from "../embedded/queue.js";
import { cachedTracks, probeCounts, probeTracks } from "../embedded/tracks.js";
import { sidecarPath } from "../embedded-subtitles.js";
import { writable } from "../folder-files.js";
import { taskTargetLanguage } from "../language-codes.js";
import { logger } from "../logger.js";
import { caseKey } from "../media-paths.js";
import { taskOutputName } from "../output-names.js";
import { readSettings } from "../settings-schema.js";
import { noSpeechVideos } from "../transcription-history.js";
import type { ScannedTracks } from "../../shared/scan.js";
import type { IntakeRequest } from "./intake.js";
import type { LibraryIndex } from "./library-index.js";
import type { ScanScope } from "./scope.js";
import { isPartialSubtitle, languagesBeside } from "./source-plans.js";

/** What a scan takes from the tracks inside one video. */
export interface TrackPlan {
  /** Task languages a track already holds, so nothing translates into them. */
  targets: ReadonlySet<string>;
  coversEveryTarget: boolean;
  revision: string;
  /** Stream indexes to extract, with the files they become. */
  extract: { index: number; file: string }[];
  /** The track to translate from, for a video with no subtitle beside it. */
  source: { index: number; srtPath: string; tasks: TranslationTask[] } | null;
}

export interface TrackPlans {
  plans: ReadonlyMap<string, TrackPlan>;
  unchecked: number;
}

/** One video the scan looks inside, and what it looks for there. */
interface Look {
  video: string;
  targets: string[];
  languages: string[];
  source: boolean;
  tasks: TranslationTask[];
  byRule: boolean;
}

// Most videos answer from the cache with one stat; the probe itself allows only a few reads at once.
const VIDEOS_AT_ONCE = 16;

export async function planTracks(scope: ScanScope, index: LibraryIndex, request: IntakeRequest): Promise<TrackPlans> {
  const settings = readSettings();
  const plans = new Map<string, TrackPlan>();
  if (!settings.embedded_subtitles) return { plans, unchecked: 0 };
  const preference = languageKeys(parseLanguageList(settings.embedded_languages));
  const jobs = listJobTaskStatuses();
  const looks = videosToLookInside(scope, index, jobs, {
    transcriptionAvailable: request.transcriptionAvailable,
    everyVideo: settings.embedded_scan_extract,
    languages: preference,
  });
  const failedSources = new Set(
    jobs.filter((job) => job.status === "error" && job.source_track !== null).map((job) => job.srt_path),
  );
  const before = { ...probeCounts };
  let unchecked = 0;
  for (let start = 0; start < looks.length; start += VIDEOS_AT_ONCE) {
    await Promise.all(
      looks.slice(start, start + VIDEOS_AT_ONCE).map(async (look) => {
        const probe = await readLook(look, request);
        if (probe === "unchecked") unchecked++;
        else if (probe) {
          const plan = planLook(look, probe, preference, failedSources);
          if (plan) plans.set(look.video, plan);
        }
      }),
    );
    request.signal?.throwIfAborted();
  }
  if (request.mode === "run" && looks.length > 0) logPlans(looks.length, plans, before);
  return { plans, unchecked };
}

/**
 * The tracks of one video. A preview answers the Library's page, so it knows only what an earlier look left
 * in the cache, except in a folder with a source language, whose preview has to read the video anyway.
 */
async function readLook(
  { video, byRule }: Look,
  { mode, signal }: IntakeRequest,
): Promise<EmbeddedSubtitleProbe | "unchecked" | null> {
  try {
    if (mode === "preview" && !byRule) return (await cachedTracks(video)) ?? "unchecked";
    return await probeTracks(video, { identify: true, requireClean: true, signal });
  } catch {
    // The reader logged why. The video is treated as one without tracks.
    signal?.throwIfAborted();
    return null;
  }
}

/**
 * The videos worth opening: those the scan would otherwise translate or
 * transcribe, which costs far more than a look. With extraction during scans
 * on, also every video that lacks a wanted language.
 */
function videosToLookInside(
  scope: ScanScope,
  index: LibraryIndex,
  jobs: readonly JobTaskStatus[],
  options: { transcriptionAvailable: boolean; everyVideo: boolean; languages: readonly string[] },
): Look[] {
  const preferred = preferredChinese();
  const beside = languagesBeside(index);
  const jobbed = new Set(jobs.map((job) => `${job.srt_path}\0${job.task_id}`));
  const sources = new Map<string, string[]>();
  for (const srtPath of index.srtFiles) {
    const video = index.matchingVideo(srtPath);
    // Nothing is translated from a forced subtitle, so the video's own dialogue track is still wanted.
    if (video && !isPartialSubtitle(index, srtPath)) sources.set(video, [...(sources.get(video) ?? []), srtPath]);
  }
  const folders = new Map<string, boolean>();
  const canWriteBeside = (video: string): boolean => {
    const dir = path.dirname(video);
    const known = folders.get(dir) ?? writable(dir);
    folders.set(dir, known);
    return known;
  };
  return index.videoFiles.flatMap((video) => {
    if (!canProbeEmbeddedSubtitles(video) || scope.leftAlone(video)) return [];
    const settings = scope.policy.at(scope.folderOf(video));
    const own = sources.get(video) ?? [];
    const present = beside.get(video) ?? new Set<string>();
    const allTasks = scope.tasksFor(scope.folderOf(video));
    const tasks = allTasks.filter(
      (task) =>
        !present.has(taskTargetLanguage(task, preferred)) &&
        !own.some((file) => jobbed.has(`${file}\0${task.id}`) || index.existingOutput(file, task) !== null),
    );
    const byRule = settings.source.value.kind === "language";
    const transcribes =
      own.length === 0 &&
      options.transcriptionAvailable &&
      settings.noSubtitle.value !== "ask" &&
      !noSpeechVideos.has(video);
    const languages = options.everyVideo ? options.languages.filter((language) => !present.has(language)) : [];
    const works = own.length > 0 || byRule ? tasks.length > 0 : transcribes;
    const wantsMore = options.everyVideo && (languages.length > 0 || (own.length === 0 && allTasks.length > 0));
    // Reading a track that cannot be saved costs a pass over the whole video.
    if ((!works && !wantsMore) || !canWriteBeside(video)) return [];
    return [
      {
        video,
        targets: [...new Set(tasks.map((task) => taskTargetLanguage(task, preferred)))],
        languages,
        // A folder with a source language picks its source by that rule.
        source: !byRule && own.length === 0 && (tasks.length > 0 || transcribes),
        tasks,
        byRule,
      },
    ];
  });
}

function planLook(
  look: Look,
  probe: EmbeddedSubtitleProbe,
  preference: readonly string[],
  failedSources: ReadonlySet<string>,
): TrackPlan | null {
  const { video } = look;
  const preferred = preferredChinese();
  const failed = failedTracks(video, probe.revision);
  const usable = probe.tracks.filter(
    (track) =>
      track.format !== null && !failed.has(track.index) && !failedSources.has(sidecarPath(video, track, track.format)),
  );
  const chosen = chooseTracks(usable, { ...look, preference, preferred });
  if (chosen.tracks.length === 0) return null;
  const targets = new Set(chosen.targets.map(({ language }) => language));
  const source = chosen.source;
  const left = look.tasks.filter((task) => !targets.has(taskTargetLanguage(task, preferred)));
  // The queue extracts a track it translates from; without a task for it, the track is only saved.
  const translates = source !== null && left.length > 0;
  return {
    targets,
    coversEveryTarget: look.targets.length > 0 && look.targets.every((language) => targets.has(language)),
    revision: probe.revision,
    extract: chosen.tracks
      .filter((track) => !(translates && track === source))
      .map((track) => ({ index: track.index, file: sidecarPath(video, track, track.format ?? "srt") })),
    source: translates
      ? { index: source.index, srtPath: sidecarPath(video, source, source.format ?? "srt"), tasks: left }
      : null,
  };
}

/** Queues what a plan takes from a video, or in a preview only tells it. Writes rows without awaiting. */
export function startTrackPlan(
  video: string,
  plan: TrackPlan,
  jobbed: (srtPath: string, taskId: number) => boolean,
  starts: boolean,
): { shown: ScannedTracks; newJobs: number } {
  const source = plan.source;
  const tasks = source?.tasks.filter((task) => !jobbed(source.srtPath, task.id)) ?? [];
  let newJobs = tasks.length;
  if (starts) {
    requestExtraction(
      video,
      plan.revision,
      plan.extract.map(({ index }) => index),
    );
    newJobs = 0;
    for (const task of tasks) {
      if (!source) break;
      const outputPath = path.join(path.dirname(source.srtPath), taskOutputName(source.srtPath, task));
      if (caseKey(outputPath) === caseKey(source.srtPath)) continue;
      newJobs += createJob({
        task_id: task.id,
        srt_path: source.srtPath,
        output_path: outputPath,
        video_path: video,
        source_track: source.index,
      }).changes;
    }
  }
  return {
    shown: {
      extract: plan.extract.map(({ file }) => path.basename(file)),
      source: source && { file: path.basename(source.srtPath), newTasks: tasks.map((task) => task.id) },
    },
    newJobs,
  };
}

function logPlans(looked: number, plans: ReadonlyMap<string, TrackPlan>, before: typeof probeCounts): void {
  const read = probeCounts.read - before.read;
  // A poll that found nothing new would say so every few minutes.
  if (read === 0 && plans.size === 0) return;
  const all = [...plans.values()];
  const translationsSaved = all.reduce((sum, plan) => sum + plan.targets.size, 0);
  const sources = all.filter((plan) => plan.source).length;
  logger.info(
    "scan",
    `Looked for subtitle tracks in ${looked} videos (${read} read, ${probeCounts.cached - before.cached} from the cache): ${translationsSaved} task languages are already inside, ${sources} videos are translated from a track`,
  );
}
