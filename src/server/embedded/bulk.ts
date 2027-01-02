import path from "node:path";
import {
  canProbeEmbeddedSubtitles,
  type EmbeddedSubtitleTrack,
  type ExtractionChoice,
  type ExtractionPreview,
  parseLanguageList,
} from "../../shared/embedded-subtitles.js";
import type { FolderScope } from "../../shared/translation-batches.js";
import { getTasks, preferredChinese } from "../config.js";
import { sidecarPath } from "../embedded-subtitles.js";
import { walkFolders, writable } from "../folder-files.js";
import { resolvedLanguage, taskTargetLanguage } from "../language-codes.js";
import { SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from "../media-paths.js";
import { isForcedSubtitleName, langSuffixOf, stripLangSuffix } from "../output-names.js";
import { readSettings } from "../settings-schema.js";
import { chooseTracks, languageKeys } from "./choose.js";
import { holdsDialogue } from "./identify.js";
import { requestExtraction, startExtractions } from "./queue.js";
import { sidecarFormats } from "./save.js";
import { probeTracks } from "./tracks.js";

/** The videos a bulk extraction covers: a folder, or the ones selected, as full paths. */
export type ExtractionScope = { dir: string; scope: FolderScope } | { videos: string[] };

interface PlannedVideo {
  video: string;
  revision: string;
  tracks: { index: number; files: string[] }[];
}

type Skip = "alreadySaved" | "pictureOnly" | "noTrack" | "unreadable" | "notWritable";

const VIDEOS_AT_ONCE = 8;
const EXAMPLES = 20;

async function videosOf(scope: ExtractionScope, signal?: AbortSignal): Promise<Map<string, string[]>> {
  if ("dir" in scope) return walkFolders(scope.dir, scope.scope, signal);
  const folders = new Map<string, string[]>();
  for (const dir of new Set(scope.videos.map((video) => path.dirname(video))))
    folders.set(dir, (await walkFolders(dir, "folder", signal)).get(dir) ?? []);
  return folders;
}

/** What a bulk extraction would do. Reads videos the cache does not know and writes nothing beside them. */
export async function planExtraction(
  scope: ExtractionScope,
  choice: ExtractionChoice,
  signal?: AbortSignal,
): Promise<{ items: PlannedVideo[]; preview: ExtractionPreview }> {
  const selected = "videos" in scope ? new Set(scope.videos) : null;
  const plan = chooser(choice);
  const items: PlannedVideo[] = [];
  const skipped: Record<Skip, number> = { alreadySaved: 0, pictureOnly: 0, noTrack: 0, unreadable: 0, notWritable: 0 };
  let videos = 0;
  for (const [dir, names] of await videosOf(scope, signal)) {
    const inFolder = names
      .filter((name) => VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()) && canProbeEmbeddedSubtitles(name))
      .map((name) => path.join(dir, name))
      .filter((video) => !selected || selected.has(video));
    videos += inFolder.length;
    if (inFolder.length > 0 && !writable(dir)) {
      skipped.notWritable += inFolder.length;
      continue;
    }
    for (let start = 0; start < inFolder.length; start += VIDEOS_AT_ONCE) {
      const planned = await Promise.all(
        inFolder.slice(start, start + VIDEOS_AT_ONCE).map((video) => planVideo(video, names, plan, signal)),
      );
      for (const outcome of planned) {
        if (typeof outcome === "string") skipped[outcome]++;
        else items.push(outcome);
      }
    }
  }
  const files = items.reduce((sum, item) => sum + item.tracks.flatMap((track) => track.files).length, 0);
  const examples = items.slice(0, EXAMPLES).map((item) => ({
    video: path.basename(item.video),
    files: item.tracks.flatMap((track) => track.files),
  }));
  return { items, preview: { videos, extract: { videos: items.length, files }, ...skipped, examples } };
}

type Choose = (tracks: readonly EmbeddedSubtitleTrack[], beside: ReadonlySet<string>) => EmbeddedSubtitleTrack[];

function chooser(choice: ExtractionChoice): Choose {
  const preferred = preferredChinese();
  const listed = languageKeys(parseLanguageList(readSettings().embedded_languages));
  const targets = [
    ...new Set(
      getTasks()
        .filter((task) => task.enabled && !task.restored)
        .map((task) => taskTargetLanguage(task, preferred)),
    ),
  ];
  return (tracks, beside) => {
    if (choice === "all") return tracks.filter((track) => track.format !== null);
    const missing = (languages: readonly string[]) => languages.filter((language) => !beside.has(language));
    return chooseTracks(tracks, {
      targets: choice === "needed" ? missing(targets) : [],
      languages: choice === "languages" ? missing(listed) : [],
      // A subtitle beside the video is the source already.
      source: choice === "needed" && beside.size === 0,
      preference: listed,
      preferred,
    }).tracks;
  };
}

async function planVideo(
  video: string,
  names: readonly string[],
  choose: Choose,
  signal?: AbortSignal,
): Promise<PlannedVideo | Skip> {
  const probe = await probeTracks(video, { identify: true, signal }).catch(() => null);
  signal?.throwIfAborted();
  if (!probe) return "unreadable";
  const beside = languagesOf(video, names);
  const chosen = choose(probe.tracks, beside);
  if (chosen.length === 0) {
    if (beside.size > 0 && probe.tracks.some((track) => track.format !== null)) return "alreadySaved";
    const pictures = probe.tracks.some((track) => track.isBitmap && holdsDialogue(track));
    return pictures && !probe.tracks.some((track) => track.format !== null) ? "pictureOnly" : "noTrack";
  }
  const srtCopy = readSettings().embedded_srt_copy;
  const taken = new Set(names.map((name) => name.toLowerCase()));
  const tracks: PlannedVideo["tracks"] = [];
  for (const track of chosen) {
    // Two tracks can share a name, such as two plain English ones: the first keeps it.
    const files = sidecarFormats(track, srtCopy)
      .map((format) => path.basename(sidecarPath(video, track, format)))
      .filter((file) => !taken.has(file.toLowerCase()));
    for (const file of files) taken.add(file.toLowerCase());
    if (files.length > 0) tracks.push({ index: track.index, files });
  }
  return tracks.length > 0 ? { video, revision: probe.revision, tracks } : "alreadySaved";
}

/** The languages of the complete subtitles beside a video. One without a language counts as "". */
function languagesOf(video: string, names: readonly string[]): Set<string> {
  const stem = path.parse(video).name;
  const languages = new Set<string>();
  for (const name of names) {
    const own = path.parse(name).name;
    if (!SUBTITLE_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
    if (own !== stem && stripLangSuffix(own) !== stem) continue;
    if (isForcedSubtitleName(own, (candidate) => candidate === stem)) continue;
    const suffix = own === stem ? null : langSuffixOf(own);
    languages.add(suffix ? resolvedLanguage(suffix, preferredChinese()) : "");
  }
  return languages;
}

export async function queueExtraction(
  scope: ExtractionScope,
  choice: ExtractionChoice,
): Promise<ExtractionPreview["extract"]> {
  const { items, preview } = await planExtraction(scope, choice);
  for (const item of items)
    requestExtraction(
      item.video,
      item.revision,
      item.tracks.map(({ index }) => index),
    );
  startExtractions();
  return preview.extract;
}
