import fs from "node:fs";
import path from "node:path";
import { parseSrtVtt } from "../translator/srt-vtt.js";
import { forgetCleanup } from "../cleanup-records.js";
import { getTask, preferredChinese, type TranslationTask } from "../config.js";
import { createJob, findJobForTask, getJobBySrtAndTask, resetJob } from "../db.js";
import { logger } from "../logger.js";
import { findAnyCase, outputNameFor } from "../output-names.js";
import { fileLangCodes } from "../language-codes.js";
import { copyCookiesInto } from "./cookies.js";
import type { YoutubePlaylist } from "./playlists.js";
import {
  languageFileCode,
  languageKey,
  planSubtitles,
  spokenCaption,
  creatorCaptionCandidates,
  taskLanguageKey,
  whisperLanguage,
  type SubtitleRoute,
} from "./subtitle-routes.js";
import { captionArgs, errorSummary, runYtdlp } from "./ytdlp.js";
import { createTranscript, shareFile, transcriptConflict } from "../shared-files.js";

const CAPTION_TIMEOUT_MS = 2 * 60_000;

export interface TranscribeRequest {
  mediaPath: string;
  /** Whisper's code for the spoken language, or "auto". */
  language: string;
}

export interface TranscribeResult {
  /** Where the transcript was written. */
  outputPath: string;
  /** The language Whisper used or detected, when it says. */
  language: string | null;
  /** The Whisper model that wrote it. */
  model: string | null;
}

export interface SubtitleDeps {
  /** Writes the creator caption `lang` to `dest`; false when YouTube has none. Runs on the YouTube lane. */
  fetchCaption: (videoId: string, lang: string, dest: string) => Promise<boolean>;
  transcribe: (req: TranscribeRequest) => Promise<TranscribeResult>;
  /** A caption fetch failed. Returning falls back to Whisper or a translation; throwing ends the step. */
  onCaptionError: (lang: string, error: unknown) => void;
}

export interface SubtitleInput {
  videoId: string;
  mediaPath: string;
  /** The transcript a previous run already wrote, if any. */
  knownTranscript: string | null;
  playlist: Pick<YoutubePlaylist, "captions" | "subtitleTaskIds"> | undefined;
}

export interface SubtitleResult {
  transcriptPath: string;
  /** "youtube_captions" or "whisper:<model>"; null for a transcript an earlier run left on disk. */
  transcriptSource: string | null;
  /** The spoken language's key, when known. */
  spoken: string | null;
  /** The route each picked language took; a caption YouTube did not have became a translation. */
  routes: SubtitleRoute[];
  jobsCreated: number;
}

interface InfoLanguages {
  language: string | null;
  captions: string[];
}

function readInfo(stem: string): InfoLanguages {
  try {
    const info = JSON.parse(fs.readFileSync(`${stem}.info.json`, "utf8")) as Record<string, unknown>;
    const subtitles =
      info.subtitles && typeof info.subtitles === "object"
        ? Object.entries(info.subtitles)
            .filter(([, tracks]) => Array.isArray(tracks) && tracks.length > 0)
            .map(([key]) => key)
        : [];
    return { language: typeof info.language === "string" && info.language ? info.language : null, captions: subtitles };
  } catch {
    return { language: null, captions: [] };
  }
}

const exists = (file: string) => fs.existsSync(file);

/** The language a transcript file is named with: "Talk [id].en.srt" gives "en". */
function suffixLanguage(file: string, stem: string): string | null {
  const suffix = path.basename(file, ".srt").slice(path.basename(stem).length + 1);
  return suffix ? languageKey(suffix) : null;
}

async function moveInto(from: string, to: string): Promise<void> {
  if (from !== to) {
    if (findAnyCase(to)) throw transcriptConflict(to);
    await createTranscript(from, to);
    forgetCleanup(to);
    await fs.promises.unlink(from);
  }
  shareFile(to);
}

/**
 * Makes the transcript in the spoken language and every picked subtitle
 * language for one downloaded video. Each output is checked on disk first,
 * so a second run after a crash only does what the first left undone.
 */
export async function produceSubtitles(input: SubtitleInput, deps: SubtitleDeps): Promise<SubtitleResult> {
  const stem = input.mediaPath.slice(0, -path.extname(input.mediaPath).length);
  const info = readInfo(stem);
  const creatorSource = input.playlist?.captions === "creator_source";
  const captionLangs = input.playlist?.captions === "whisper_only" ? [] : info.captions;
  let spoken = info.language ? languageKey(info.language) : null;
  const transcriptFor = (key: string | null) =>
    key ? `${stem}.${languageFileCode(key, preferredChinese())}.srt` : `${stem}.srt`;

  let transcriptPath: string | null = null;
  let transcriptSource: string | null = null;
  if (input.knownTranscript && exists(input.knownTranscript)) {
    transcriptPath = input.knownTranscript;
    if (creatorSource) {
      const previousCaption = creatorCaptionCandidates(info.language, captionLangs).find(
        (caption) => transcriptFor(languageKey(caption)).toLowerCase() === transcriptPath!.toLowerCase(),
      );
      spoken = previousCaption ? languageKey(previousCaption) : (suffixLanguage(transcriptPath, stem) ?? spoken);
    } else spoken ??= suffixLanguage(transcriptPath, stem);
  } else if (spoken) {
    // A transcript left by an earlier run counts in any spelling of its language ("Talk.en.srt" for "eng").
    const spokenCodes = fileLangCodes(
      { target_lang: spoken, lang_code: languageFileCode(spoken, preferredChinese()) },
      preferredChinese(),
    );
    transcriptPath = spokenCodes.map((code) => findAnyCase(`${stem}.${code}.srt`)).find(Boolean) ?? null;
  }

  const candidates = creatorSource
    ? creatorCaptionCandidates(info.language, captionLangs)
    : [spokenCaption(info.language, captionLangs)].filter((lang): lang is string => lang !== null);
  for (const caption of candidates) {
    if (transcriptPath) break;
    const sourceLanguage = creatorSource ? languageKey(caption) : spoken;
    const dest = transcriptFor(sourceLanguage);
    if (creatorSource && findAnyCase(dest)) {
      transcriptPath = findAnyCase(dest);
      spoken = sourceLanguage;
    } else if (
      creatorSource
        ? await deps.fetchCaption(input.videoId, caption, dest)
        : await fetchOrReport(deps, input.videoId, caption, dest)
    ) {
      transcriptPath = dest;
      spoken = sourceLanguage;
      transcriptSource = "youtube_captions";
    }
  }

  if (!transcriptPath) {
    const result = await deps.transcribe({
      mediaPath: input.mediaPath,
      language: (spoken && whisperLanguage(spoken)) || "auto",
    });
    spoken ??= result.language ? languageKey(result.language) : null;
    transcriptPath = transcriptFor(spoken);
    await moveInto(result.outputPath, transcriptPath);
    transcriptSource = `whisper:${result.model ?? "unknown"}`;
  }

  const tasks = (input.playlist?.subtitleTaskIds ?? []).map((id) => getTask(id)).filter((task) => task !== undefined);
  const planned = planSubtitles(
    spoken,
    tasks.map((task) => ({ taskId: task.id, lang: taskLanguageKey(task) })),
    creatorSource ? [] : captionLangs,
  );
  const routes: SubtitleRoute[] = [];
  let jobsCreated = 0;
  for (const route of planned) {
    const task = tasks.find((t) => t.id === route.taskId)!;
    const outputs = taskOutputPaths(stem, task);
    const outputPath = outputs[0];
    const isTranscript = (output: string) =>
      transcriptPath !== null && output.toLowerCase() === transcriptPath.toLowerCase();
    if (outputs.some(isTranscript) || outputs.some((output) => findAnyCase(output) !== null)) {
      routes.push(route);
      continue;
    }
    if (route.kind === "same") {
      fs.copyFileSync(transcriptPath, outputPath, fs.constants.COPYFILE_EXCL);
      shareFile(outputPath);
      routes.push(route);
      continue;
    }
    if (route.kind === "captions" && (await fetchOrReport(deps, input.videoId, route.captionLang, outputPath))) {
      routes.push(route);
      continue;
    }
    const created = createJob({
      task_id: task.id,
      srt_path: transcriptPath,
      output_path: outputPath,
      video_path: input.mediaPath,
    });
    jobsCreated += created.changes || requeueFinishedJob(transcriptPath, task.id, outputPath);
    // No job means none could be made: the task was deleted meanwhile, or cannot translate yet.
    if (created.changes > 0 || findJobForTask(transcriptPath, task.id))
      routes.push({ taskId: task.id, kind: "translate" });
  }
  return { transcriptPath, transcriptSource, spoken, routes, jobsCreated };
}

/**
 * A job already holds this transcript and task, so createJob inserted nothing.
 * When it finished or was skipped and its output is gone, it runs again. Returns how many
 * jobs were queued.
 */
function requeueFinishedJob(transcriptPath: string, taskId: number, outputPath: string): number {
  const existing = findJobForTask(transcriptPath, taskId);
  if (!existing || !["done", "error", "skipped"].includes(existing.status)) return 0;
  const queued = resetJob(existing.id, outputPath);
  if (queued > 0) {
    logger.info(
      "youtube",
      `Job #${existing.id} queued again: ${path.basename(outputPath)} no longer exists`,
      existing.id,
    );
  }
  return queued;
}

/** Every path a task's subtitle can have beside the media at `stem`: the name the task writes first, then older spellings of its language. */
function taskOutputPaths(stem: string, task: TranslationTask): string[] {
  return fileLangCodes(task, preferredChinese()).map((code) =>
    path.join(path.dirname(stem), outputNameFor(path.basename(stem), { ...task, lang_code: code }, "srt")),
  );
}

/**
 * Each planned translation of `transcriptPath` whose job ended in error and
 * left no subtitle beside `mediaPath` in any spelling, with a line naming the
 * language and the error. A task deleted since is not counted: the note leaves
 * it out too.
 */
export function translationFailures(
  mediaPath: string,
  transcriptPath: string,
  routes: readonly Pick<SubtitleRoute, "taskId" | "kind">[],
): { taskId: number; message: string }[] {
  const stem = mediaPath.slice(0, -path.extname(mediaPath).length);
  return routes.flatMap((route) => {
    if (route.kind !== "translate") return [];
    const task = getTask(route.taskId);
    const job = getJobBySrtAndTask(transcriptPath, route.taskId);
    if (!task || job?.status !== "error") return [];
    if (taskOutputPaths(stem, task).some((output) => findAnyCase(output) !== null)) return [];
    return [
      {
        taskId: route.taskId,
        message: `Translation to ${task.target_lang} failed: ${job.error ?? "no error recorded"}`,
      },
    ];
  });
}

/**
 * Check the transcript and all planned files using the same alternative
 * spellings as production. Ignore deleted tasks and translations in flight.
 */
export function missingSubtitles(
  mediaPath: string,
  transcriptPath: string,
  routes: readonly Pick<SubtitleRoute, "taskId" | "kind">[],
) {
  const stem = mediaPath.slice(0, -path.extname(mediaPath).length);
  let subtitles = !fs.existsSync(transcriptPath) && findAnyCase(transcriptPath) === null;
  const translations: number[] = [];
  for (const route of routes) {
    const task = getTask(route.taskId);
    if (!task) continue;
    const job = route.kind === "translate" ? findJobForTask(transcriptPath, route.taskId) : null;
    if (job?.status === "pending" || job?.status === "translating") continue;
    const written = taskOutputPaths(stem, task).some((output) => fs.existsSync(output) || findAnyCase(output) !== null);
    if (written) continue;
    if (route.kind === "translate") translations.push(route.taskId);
    else subtitles = true;
  }
  return { subtitles, translations };
}

async function fetchOrReport(deps: SubtitleDeps, videoId: string, lang: string, dest: string): Promise<boolean> {
  try {
    return await deps.fetchCaption(videoId, lang, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw transcriptConflict(dest);
    deps.onCaptionError(lang, error);
    return false;
  }
}

/** Downloads one creator caption with yt-dlp into `dest`, through a scratch folder. */
export async function fetchCaptionWithYtdlp(
  videoId: string,
  lang: string,
  dest: string,
  tmpDir: string,
): Promise<boolean> {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  const outDir = path.join(tmpDir, "out");
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const cookies = copyCookiesInto(tmpDir);
    const result = await runYtdlp(
      captionArgs({
        videoId,
        lang,
        tmpDir: path.join(tmpDir, "part"),
        homeDir: outDir,
        cookiesPath: cookies ?? undefined,
      }),
      { timeoutMs: CAPTION_TIMEOUT_MS },
    );
    if (result.timedOut) throw new Error("Caption download timed out");
    if (result.code !== 0) throw new Error(errorSummary(result.stderr, result.code));
    const file = fs.readdirSync(outDir).find((name) => name.endsWith(".srt"));
    if (!file) return false;
    const content = fs.readFileSync(path.join(outDir, file), "utf8");
    if (
      !parseSrtVtt(content).some(
        (node) => node.type === "cue" && node.data.end > node.data.start && node.data.text.trim(),
      )
    )
      return false;
    fs.copyFileSync(path.join(outDir, file), dest, fs.constants.COPYFILE_EXCL);
    shareFile(dest);
    return true;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
