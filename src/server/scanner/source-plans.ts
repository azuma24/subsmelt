import path from "node:path";
import { preferredChinese, type TranslationTask } from "../config.js";
import { resolvedLanguage, taskTargetLanguage } from "../language-codes.js";
import { isForcedSubtitleName, langSuffixOf } from "../output-names.js";
import type { SubtitleIntakeDecision } from "../../shared/subtitle-intake.js";
import type { LibraryIndex } from "./library-index.js";
import type { ScanScope } from "./scope.js";

/** What a source subtitle translates for: its video, if any, and the tasks it starts. */
export interface SourcePlan {
  videoPath: string | null;
  effectiveTasks: TranslationTask[];
}

/**
 * The tasks a subtitle translates for. A forced subtitle translates for none;
 * a subtitle already in a task's language only shows that task once its output exists.
 */
function translates(index: LibraryIndex, srtPath: string): (task: TranslationTask) => boolean {
  const stem = path.basename(srtPath, path.extname(srtPath));
  const dir = path.dirname(srtPath);
  if (isForcedSubtitleName(stem, (videoStem) => index.videoWithStem(dir, videoStem) !== undefined)) return () => false;
  const preferred = preferredChinese();
  const suffix = langSuffixOf(stem);
  const language = suffix ? resolvedLanguage(suffix, preferred) : null;
  return (task: TranslationTask) => {
    const alreadyInTargetLanguage = taskTargetLanguage(task, preferred) === language;
    const outputShownAsDone = index.existingOutput(srtPath, task) !== null;
    return !alreadyInTargetLanguage || outputShownAsDone;
  };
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
): Map<string, SourcePlan> {
  const plans = new Map<string, SourcePlan>();
  for (const srtPath of sources) {
    const videoPath = index.matchingVideo(srtPath);
    const folder = scope.folderOf(srtPath);
    const effectiveTasks: TranslationTask[] = [];
    const decision = videoPath ? intake.get(videoPath) : undefined;
    const chosen = !decision || decision.file === path.basename(srtPath);
    if (chosen && (videoPath || scope.policy.at(folder).withoutVideo.value))
      effectiveTasks.push(...scope.tasksFor(folder));
    plans.set(srtPath, { videoPath, effectiveTasks: effectiveTasks.filter(translates(index, srtPath)) });
  }
  return plans;
}
