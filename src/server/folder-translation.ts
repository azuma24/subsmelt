import fs from "node:fs";
import path from "node:path";
import { getTasks, preferredChinese, type TranslationTask } from "./config.js";
import db, { createJob, listJobTaskStatuses, retryJobInBatch } from "./db.js";
import { checkDestination } from "./embedded-subtitles.js";
import {
  resolveTask,
  saveTask,
  type FileTranslationTarget,
  type Rejected,
  type ResolvedTask,
} from "./file-translation.js";
import { resolvedLanguage, taskTargetLanguage } from "./language-codes.js";
import { logger } from "./logger.js";
import { caseKey, SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from "./media-paths.js";
import {
  isForcedSubtitleName,
  langSuffixOf,
  stripLangSuffix,
  taskOutputName,
  taskOutputNames,
} from "./output-names.js";
import { MEDIA_DIR } from "./scanner.js";
import { findTaskOutputs } from "./scanner/task-outputs.js";
import { folderPolicy, type FolderPolicy } from "./folder-settings.js";
import { createBatchSourceDecider, intakeCompanionStem, type BatchSource } from "./subtitle-intake.js";
import { estimateTranslation } from "./translation-estimate.js";
import { createBatch, setBatchTotal } from "./translation-batches.js";
import type { ResolvedSource } from "../shared/folder-settings.js";
import type {
  FolderScope,
  FolderTranslationPreview,
  FolderTranslationSkips,
  FolderTranslationSources,
} from "../shared/translation-batches.js";

const BYTES_PER_CUE = 55;
const DEFAULT_TRACK_CUES = 1_200;
const PROBES_AT_ONCE = 3;
const PICTURE_FORMATS = new Set([".sup", ".idx", ".sub"]);
const SIDECAR_FORMATS = new Set([".srt", ".ass", ".ssa", ".vtt", ...PICTURE_FORMATS]);

export interface FolderSelection {
  dir: string;
  scope: FolderScope;
  embedded: boolean;
}

interface PlannedTranslation {
  video: string;
  srtPath: string;
  outputPath: string;
  sourceTrack: number | null;
  origin: keyof FolderTranslationSources;
  bytes: number;
  retryJobId: number | null;
}

type VideoOutcome = { translate: PlannedTranslation } | { skip: keyof FolderTranslationSkips };

interface FolderPlan {
  source: ResolvedSource;
  videos: number;
  items: PlannedTranslation[];
  skip: FolderTranslationSkips;
}

type TaskShape = Pick<TranslationTask, "target_lang" | "lang_code" | "output_pattern"> & {
  id: number | null;
  former_lang_codes?: string[];
};

async function walk(dir: string, scope: FolderScope, signal?: AbortSignal): Promise<Map<string, string[]>> {
  const folders = new Map<string, string[]>();
  const pending = [dir];
  while (pending.length > 0) {
    signal?.throwIfAborted();
    const current = pending.shift()!;
    const entries = await fs.promises.readdir(current, { withFileTypes: true }).catch(() => []);
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      if (entry.isFile()) files.push(entry.name);
      else if (entry.isDirectory() && scope === "subfolders") pending.push(path.join(current, entry.name));
    }
    folders.set(current, files);
  }
  return folders;
}

function writable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function relativeFolder(dir: string): string {
  const relative = path.relative(path.resolve(MEDIA_DIR), path.resolve(dir)).split(path.sep).join("/");
  return relative === "." ? "" : relative;
}

function languageOfName(file: string): string | null {
  const suffix = langSuffixOf(path.basename(file, path.extname(file)));
  return suffix ? resolvedLanguage(suffix, preferredChinese()) : null;
}

interface PlanContext {
  selection: FolderSelection;
  task: TaskShape;
  target: string;
  preferred: ReturnType<typeof preferredChinese>;
  videoExts: ReadonlySet<string>;
  subtitleExts: ReadonlySet<string>;
  outputTasks: TaskShape[];
  jobs: Map<string, { id: number; status: string }>;
  busyOutputs: Set<string>;
  decide: ReturnType<typeof createBatchSourceDecider>;
  policy: FolderPolicy;
  signal?: AbortSignal;
}

interface FolderFiles {
  dir: string;
  names: string[];
  lowerNames: Set<string>;
  subtitles: string[];
  outputs: Set<string>;
  writable: boolean;
  source: ResolvedSource;
}

async function planVideo(ctx: PlanContext, folder: FolderFiles, videoName: string): Promise<VideoOutcome> {
  if (!folder.writable) return { skip: "notWritable" };
  const video = path.join(folder.dir, videoName);
  const stem = path.parse(videoName).name;
  const sources = folder.subtitles
    .filter((name) => {
      const own = path.parse(name).name;
      return own === stem || stripLangSuffix(own) === stem;
    })
    .map((name) => path.join(folder.dir, name));
  if (
    sources.some(
      (file) =>
        !isForcedSubtitleName(path.parse(file).name, (candidate) => candidate === stem) &&
        languageOfName(file) === ctx.target,
    )
  )
    return { skip: "alreadyTarget" };
  const allSidecars = folder.names
    .filter((name) => SIDECAR_FORMATS.has(path.extname(name).toLowerCase()) && intakeCompanionStem(name) === stem)
    .map((name) => path.join(folder.dir, name));
  const source = await ctx.decide({
    video,
    sources,
    untranslatedSources: sources.filter((file) => !folder.outputs.has(caseKey(file))),
    allSidecars,
    targetLanguage: ctx.target,
    source: folder.source,
    embedded: ctx.selection.embedded,
    preferredChinese: ctx.preferred,
    signal: ctx.signal,
  });
  return planSource(ctx, folder, video, allSidecars, source);
}

function chosenSource(
  ctx: PlanContext,
  video: string,
  { decision, track }: BatchSource,
): { srtPath: string; sourceTrack: number | null; language: string | null; bytes: number } | null {
  if (decision.action === "sidecar" && decision.file) {
    const srtPath = path.join(path.dirname(video), decision.file);
    const bytes = fs.statSync(srtPath, { throwIfNoEntry: false })?.size ?? 0;
    return { srtPath, sourceTrack: null, language: languageOfName(srtPath), bytes };
  }
  if (decision.action !== "embedded" || !track?.format) return null;
  try {
    return {
      srtPath: checkDestination(video, track, track.format),
      sourceTrack: track.index,
      language: track.language ? resolvedLanguage(track.language, ctx.preferred) : null,
      bytes: (track.cues ?? DEFAULT_TRACK_CUES) * BYTES_PER_CUE,
    };
  } catch {
    return null;
  }
}

function planSource(
  ctx: PlanContext,
  folder: FolderFiles,
  video: string,
  allSidecars: string[],
  source: BatchSource,
): VideoOutcome {
  const chosen = chosenSource(ctx, video, source);
  if (!chosen) {
    const pictures =
      source.tracks.some((track) => track.isBitmap && !track.isForced) ||
      allSidecars.some((file) => PICTURE_FORMATS.has(path.extname(file).toLowerCase()));
    return { skip: pictures ? "pictureOnly" : "noSubtitle" };
  }
  const { srtPath, sourceTrack, language, bytes } = chosen;
  if (language === ctx.target) return { skip: "alreadyTarget" };

  const job = ctx.task.id === null ? undefined : ctx.jobs.get(`${srtPath}\0${ctx.task.id}`);
  if (job?.status === "done" || job?.status === "skipped") return { skip: "alreadyTarget" };
  if (job?.status === "pending" || job?.status === "translating") return { skip: "alreadyQueued" };
  const outputPath = path.join(folder.dir, taskOutputName(srtPath, ctx.task));
  if (caseKey(outputPath) === caseKey(srtPath)) return { skip: "alreadyTarget" };
  if (taskOutputNames(srtPath, ctx.task).some((name) => folder.lowerNames.has(name.toLowerCase())))
    return { skip: "alreadyTarget" };
  if (!job && ctx.busyOutputs.has(caseKey(outputPath))) return { skip: "alreadyQueued" };

  const origin =
    sourceTrack !== null
      ? "embedded"
      : folder.source.kind === "language" && source.decision.fallbackLanguage
        ? "fallback"
        : "sidecar";
  return { translate: { video, srtPath, outputPath, sourceTrack, origin, bytes, retryJobId: job?.id ?? null } };
}

function readFolder(dir: string, names: string[], ctx: PlanContext): FolderFiles {
  const subtitles = names.filter((name) => ctx.subtitleExts.has(path.extname(name).toLowerCase()));
  return {
    dir,
    names,
    lowerNames: new Set(names.map((name) => name.toLowerCase())),
    subtitles,
    outputs: findTaskOutputs(
      subtitles.map((name) => path.join(dir, name)),
      ctx.outputTasks,
    ),
    writable: writable(dir),
    source: ctx.policy.at(relativeFolder(dir)).source.value,
  };
}

export async function planFolderTranslation(
  selection: FolderSelection,
  task: TaskShape,
  signal?: AbortSignal,
): Promise<FolderPlan> {
  const policy = folderPolicy(MEDIA_DIR);
  const preferred = preferredChinese();
  const jobRows = listJobTaskStatuses();
  const ctx: PlanContext = {
    selection,
    task,
    target: taskTargetLanguage(task, preferred),
    preferred,
    videoExts: VIDEO_EXTENSIONS,
    subtitleExts: SUBTITLE_EXTENSIONS,
    outputTasks: [...getTasks(), task],
    jobs: new Map(jobRows.map((job) => [`${job.srt_path}\0${job.task_id}`, job])),
    busyOutputs: new Set(
      jobRows
        .filter((job) => job.owns_output || job.status === "pending" || job.status === "translating")
        .map((job) => caseKey(job.output_path)),
    ),
    decide: createBatchSourceDecider(),
    policy,
    signal,
  };
  const plan: FolderPlan = {
    source: policy.at(relativeFolder(selection.dir)).source.value,
    videos: 0,
    items: [],
    skip: { alreadyTarget: 0, alreadyQueued: 0, noSubtitle: 0, pictureOnly: 0, notWritable: 0 },
  };

  for (const [dir, names] of await walk(selection.dir, selection.scope, signal)) {
    const videos = names.filter((name) => ctx.videoExts.has(path.extname(name).toLowerCase()));
    if (videos.length === 0) continue;
    const folder = readFolder(dir, names, ctx);
    for (let start = 0; start < videos.length; start += PROBES_AT_ONCE) {
      const outcomes = await Promise.all(
        videos.slice(start, start + PROBES_AT_ONCE).map((video) => planVideo(ctx, folder, video)),
      );
      signal?.throwIfAborted();
      for (const outcome of outcomes) {
        plan.videos += 1;
        if ("translate" in outcome) plan.items.push(outcome.translate);
        else plan.skip[outcome.skip] += 1;
      }
    }
  }
  return plan;
}

export function previewOf(plan: FolderPlan): FolderTranslationPreview {
  const translate: FolderTranslationSources = { sidecar: 0, fallback: 0, embedded: 0 };
  let bytes = 0;
  for (const item of plan.items) {
    translate[item.origin] += 1;
    bytes += item.bytes;
  }
  return {
    source: plan.source,
    videos: plan.videos,
    translate,
    skip: plan.skip,
    estimate: estimateTranslation(bytes),
  };
}

export function resolveTaskShape(
  target: FileTranslationTarget,
): { resolved: ResolvedTask; shape: TaskShape } | Rejected {
  const resolved = resolveTask(target);
  if (resolved.kind === "rejected") return resolved;
  const shape = resolved.kind === "existing" ? resolved.task : { ...resolved.draft, id: null };
  return { resolved, shape };
}

export type FolderTranslationResult = { kind: "queued"; batchId: number; queued: number; taskId: number } | Rejected;

export async function queueFolderTranslation(
  selection: FolderSelection,
  target: FileTranslationTarget,
  signal?: AbortSignal,
): Promise<FolderTranslationResult> {
  const task = resolveTaskShape(target);
  if ("kind" in task) return task;
  const plan = await planFolderTranslation(selection, task.shape, signal);
  if (plan.items.length === 0)
    return { kind: "rejected", status: 409, error: "Nothing in this folder needs translating" };

  const saved = saveTask(task.resolved);
  const folder = relativeFolder(selection.dir);
  const batch = queueBatch(folder, selection, saved, plan.items);
  if (!batch)
    return { kind: "rejected", status: 409, error: `${saved.target_lang} was deleted while the folder was planned` };
  const { batchId, queued } = batch;
  logger.info(
    "queue",
    `Folder translation #${batchId}: ${queued} file(s) in ${folder || "the library"} queued to ${saved.target_lang}`,
  );
  return { kind: "queued", batchId, queued, taskId: saved.id };
}

/** One batch with a job per planned file, or null when the task went away while the folder was planned. */
function queueBatch(
  folder: string,
  selection: FolderSelection,
  saved: TranslationTask,
  items: FolderPlan["items"],
): { batchId: number; queued: number } | null {
  try {
    return db.transaction(() => {
      const id = createBatch({ folder, scope: selection.scope, taskId: saved.id });
      let count = 0;
      for (const item of items) {
        const changes =
          item.retryJobId === null
            ? createJob({
                task_id: saved.id,
                srt_path: item.srtPath,
                output_path: item.outputPath,
                video_path: item.video,
                batch_id: id,
                source_track: item.sourceTrack,
              }).changes
            : retryJobInBatch(item.retryJobId, id);
        count += changes;
      }
      setBatchTotal(id, count);
      return { batchId: id, queued: count };
    })();
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_CONSTRAINT_FOREIGNKEY") return null;
    throw error;
  }
}
