import path from "node:path";
import { preferredChinese, type TranslationTask } from "../config.js";
import { resolvedLanguage, taskTargetLanguage } from "../language-codes.js";
import { isForcedSubtitleName, langSuffixOf } from "../output-names.js";
import type { SubtitleIntakeDecision } from "../../shared/subtitle-intake.js";
import type { LibraryIndex } from "./library-index.js";
import type { ScanScope } from "./scope.js";
import type { TrackPlan } from "./tracks.js";

/** What a source subtitle translates for: its video, if any, and the tasks it starts. */
export interface SourcePlan {
  videoPath: string | null;
  effectiveTasks: TranslationTask[];
}

/** Whether a subtitle's name calls it forced, signs and songs or commentary, so not the whole dialogue. */
export function isPartialSubtitle(index: LibraryIndex, srtPath: string): boolean {
  const { dir, name } = path.parse(srtPath);
  return isForcedSubtitleName(name, (videoStem) => index.videoWithStem(dir, videoStem) !== undefined);
}

/** The language a subtitle's name gives it, or null when it gives none or the file is not the whole dialogue. */
export function dialogueLanguage(index: LibraryIndex, srtPath: string): string | null {
  if (isPartialSubtitle(index, srtPath)) return null;
  const suffix = langSuffixOf(path.parse(srtPath).name);
  return suffix ? resolvedLanguage(suffix, preferredChinese()) : null;
}

/** The languages each video has a complete subtitle in, whoever made it. */
export function languagesBeside(index: LibraryIndex): Map<string, Set<string>> {
  const byVideo = new Map<string, Set<string>>();
  for (const srtPath of index.srtFiles) {
    const video = index.matchingVideo(srtPath);
    const language = video && dialogueLanguage(index, srtPath);
    if (!video || !language) continue;
    const languages = byVideo.get(video) ?? new Set();
    byVideo.set(video, languages.add(language));
  }
  return byVideo;
}

/**
 * The tasks a subtitle translates for. A forced subtitle translates for none;
 * a subtitle already in a task's language only shows that task once its output exists.
 */
function translates(index: LibraryIndex, srtPath: string): (task: TranslationTask) => boolean {
  if (isPartialSubtitle(index, srtPath)) return () => false;
  const preferred = preferredChinese();
  const suffix = langSuffixOf(path.parse(srtPath).name);
  const language = suffix ? resolvedLanguage(suffix, preferred) : null;
  return (task: TranslationTask) =>
    taskTargetLanguage(task, preferred) !== language || index.existingOutput(srtPath, task) !== null;
}

/**
 * The plan for each source, in the order given. A video whose intake chose a
 * subtitle translates from that one only; a subtitle without a video
 * translates only where the folder allows it.
 */
export function planSources(
  scope: ScanScope,
  index: LibraryIndex,
  sources: string[],
  intake: ReadonlyMap<string, SubtitleIntakeDecision>,
  tracks: ReadonlyMap<string, TrackPlan>,
): Map<string, SourcePlan> {
  const beside = languagesBeside(index);
  const preferred = preferredChinese();
  // A language the video has already, beside it or in a track about to be extracted, is not translated into.
  const isMissing = (videoPath: string | null, srtPath: string) => (task: TranslationTask) => {
    const language = taskTargetLanguage(task, preferred);
    const present =
      videoPath !== null &&
      (beside.get(videoPath)?.has(language) || tracks.get(videoPath)?.targets.has(language)) === true;
    return !present || index.existingOutput(srtPath, task) !== null;
  };
  const plans = new Map<string, SourcePlan>();
  for (const srtPath of sources) {
    const videoPath = index.matchingVideo(srtPath);
    const folder = scope.folderOf(srtPath);
    const effectiveTasks: TranslationTask[] = [];
    const decision = videoPath ? intake.get(videoPath) : undefined;
    const chosen = !decision || decision.file === path.basename(srtPath);
    if (chosen && (videoPath || scope.policy.at(folder).withoutVideo.value))
      effectiveTasks.push(...scope.tasksFor(folder));
    plans.set(srtPath, {
      videoPath,
      effectiveTasks: effectiveTasks.filter(translates(index, srtPath)).filter(isMissing(videoPath, srtPath)),
    });
  }
  return plans;
}
