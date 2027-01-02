import path from "node:path";
import { preferredChinese } from "../config.js";
import { languageKeys } from "../embedded/choose.js";
import { taskTargetLanguage } from "../language-codes.js";
import { caseKey, SUBTITLE_EXTENSIONS } from "../media-paths.js";
import { readSettings } from "../settings-schema.js";
import { parseLanguageList } from "../../shared/embedded-subtitles.js";
import { decideSubtitleIntake, intakeCompanionStem } from "../subtitle-intake.js";
import type { SubtitleIntakeDecision } from "../../shared/subtitle-intake.js";
import type { LibraryIndex } from "./library-index.js";
import type { ScanScope } from "./scope.js";
import type { TrackPlan } from "./tracks.js";

/** How a walk asks about intake: a preview only reports, a run may also extract an embedded track. */
export interface IntakeRequest {
  mode: "preview" | "run";
  transcriptionAvailable: boolean;
  signal?: AbortSignal;
}

// The shared FFprobe gate also bounds simultaneous preview and run requests.
const VIDEOS_AT_ONCE = 3;
const SIDECAR_FORMATS = new Set([...SUBTITLE_EXTENSIONS, ".idx", ".sub", ".sup"]);

export const byNameLength = (a: string, b: string) => path.basename(a).length - path.basename(b).length;

function groupByVideo(files: string[], videoOf: (file: string) => string | null | undefined): Map<string, string[]> {
  const byVideo = new Map<string, string[]>();
  for (const file of files) {
    const video = videoOf(file);
    if (!video) continue;
    const group = byVideo.get(video) ?? [];
    group.push(file);
    byVideo.set(video, group);
  }
  return byVideo;
}

/**
 * The intake decision for each video in a folder whose settings name a source
 * language, in walk order: the subtitle it translates from, or what it lacks.
 */
export async function decideIntake(
  scope: ScanScope,
  index: LibraryIndex,
  taskOutputs: ReadonlySet<string>,
  request: IntakeRequest,
  tracks: ReadonlyMap<string, TrackPlan>,
): Promise<Map<string, SubtitleIntakeDecision>> {
  const decisions = new Map<string, SubtitleIntakeDecision>();
  const videos = index.videoFiles.filter(
    (video) =>
      scope.policy.at(scope.folderOf(video)).source.value.kind === "language" && !tracks.get(video)?.coversEveryTarget,
  );
  if (videos.length === 0) return decisions;
  const preference = languageKeys(parseLanguageList(readSettings().embedded_languages));
  const sourcesByVideo = groupByVideo(index.srtFiles, (file) => index.matchingVideo(file));
  const sidecarsByVideo = groupByVideo(
    index.files.filter((file) => SIDECAR_FORMATS.has(path.extname(file).toLowerCase())),
    (file) => index.matchingVideo(file) ?? index.videoWithStem(path.dirname(file), intakeCompanionStem(file)),
  );
  const decide = async (video: string) => {
    const settings = scope.policy.at(scope.folderOf(video));
    const source = settings.source.value;
    if (source.kind !== "language") return null;
    const noSubtitle = settings.noSubtitle.value;
    const sources = sourcesByVideo.get(video) ?? [];
    const decision = await decideSubtitleIntake({
      video,
      sources,
      untranslatedSources: sources.filter((source) => !taskOutputs.has(caseKey(source))),
      allSidecars: sidecarsByVideo.get(video) ?? [],
      targetLanguages: scope
        .tasksFor(scope.folderOf(video))
        .map((task) => taskTargetLanguage(task, preferredChinese())),
      rule: { ...source, fallback: noSubtitle === "ask" ? "off" : noSubtitle },
      preferredChinese: preferredChinese(),
      preference,
      run: request.mode === "run" && !scope.leftAlone(video),
      transcriptionAvailable: request.transcriptionAvailable,
      signal: request.signal,
    });
    return { video, decision };
  };
  for (let start = 0; start < videos.length; start += VIDEOS_AT_ONCE) {
    const batch = await Promise.all(videos.slice(start, start + VIDEOS_AT_ONCE).map(decide));
    request.signal?.throwIfAborted();
    for (const planned of batch) if (planned) decisions.set(planned.video, planned.decision);
  }
  return decisions;
}

/** Adds the subtitle each decision chose to the sources, and a track it extracted to the index. */
export function addIntakeSources(
  decisions: ReadonlyMap<string, SubtitleIntakeDecision>,
  sources: string[],
  index: LibraryIndex,
): void {
  if (decisions.size === 0) return;
  const added = new Set(sources);
  for (const [video, decision] of decisions) {
    if (!decision.file) continue;
    const source = path.join(path.dirname(video), decision.file);
    if (!added.has(source)) {
      sources.push(source);
      added.add(source);
    }
    if (decision.action === "imported") index.addImported(source);
  }
  sources.sort(byNameLength);
}
