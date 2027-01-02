import { removeJobPartialOutput } from "./job-output.js";
import fs from "node:fs";
import path from "node:path";
import {
  AUTO_SOURCE_LANGUAGE,
  DEFAULT_OUTPUT_PATTERN,
  createTask,
  getTask,
  getTasks,
  preferredChinese,
  restoredTaskError,
  taskCreationRefusal,
  validateTaskLangCode,
  type TranslationTask,
} from "./config.js";
import { getJob, createJob, findJobForTask, findUnfinishedJobForOutput, getJobOutputOwner, resetJob } from "./db.js";
import { removeDeadJobsFor } from "./dead-jobs.js";
import { logger } from "./logger.js";
import { MEDIA_DIR } from "./scanner.js";
import { existingTaskOutput, findAnyCase, stripLangSuffix, taskOutputName } from "./output-names.js";
import { standardTaskLangCode } from "./language-codes.js";
import { assertMediaPathAllowed } from "./transcription-client.js";
import { SUBTITLE_EXTENSIONS, VIDEO_EXTENSIONS } from "./media-paths.js";

export type FileTranslationTarget = { taskId: number } | { langCode: string; targetLang: string };

export type FileTranslationResult =
  | { kind: "queued"; jobId: number; taskId: number }
  | { kind: "already-queued"; jobId: number; taskId: number }
  | { kind: "rejected"; status: 400 | 404 | 409; error: string };

export type Rejected = Extract<FileTranslationResult, { kind: "rejected" }>;

const reject = (status: Rejected["status"], error: string): Rejected => ({ kind: "rejected", status, error });

function checkSource(srtPath: string): Rejected | null {
  try {
    assertMediaPathAllowed(srtPath, MEDIA_DIR);
  } catch {
    return reject(400, "Subtitle must be inside the media folder");
  }
  if (!SUBTITLE_EXTENSIONS.has(path.extname(srtPath).toLowerCase())) return reject(400, "File is not a subtitle");
  if (!fs.statSync(srtPath, { throwIfNoEntry: false })?.isFile()) return reject(404, "Subtitle file not found");
  return null;
}

/** A task to translate with: one that exists, or a new one saved only once the request is accepted. */
export type ResolvedTask =
  | { kind: "existing"; task: TranslationTask }
  | { kind: "new"; draft: { target_lang: string; lang_code: string; output_pattern: string } };

export function resolveTask(target: FileTranslationTarget): ResolvedTask | Rejected {
  if ("taskId" in target) {
    const task = getTask(target.taskId);
    if (!task) return reject(404, "Translation task not found");
    return task.restored ? reject(409, restoredTaskError(task)) : { kind: "existing", task };
  }

  // "kor" and "ko" are one language: match and save on the standard code.
  const wanted = standardTaskLangCode(
    { target_lang: target.targetLang, lang_code: target.langCode },
    preferredChinese(),
  );
  const existing = getTasks().find((t) => standardTaskLangCode(t, preferredChinese()) === wanted);
  if (existing?.restored) return reject(409, restoredTaskError(existing));
  if (existing) return { kind: "existing", task: existing };

  const refusal = taskCreationRefusal();
  if (refusal) return reject(409, refusal);
  const langCodeError = validateTaskLangCode(target.langCode) ?? validateTaskLangCode(wanted);
  if (langCodeError) return reject(400, langCodeError);
  return {
    kind: "new",
    draft: { target_lang: target.targetLang, lang_code: wanted, output_pattern: DEFAULT_OUTPUT_PATTERN },
  };
}

/**
 * A language with no task gets a disabled one: the queue runs its jobs, but a
 * library scan never applies it to every subtitle.
 */
export function saveTask(resolved: ResolvedTask): TranslationTask {
  if (resolved.kind === "existing") return resolved.task;
  const { draft } = resolved;
  const { lastInsertRowid } = createTask({ ...draft, source_lang: AUTO_SOURCE_LANGUAGE, enabled: 0 });
  logger.info(
    "system",
    `Created translation task with library-wide translation off: ${draft.target_lang} (${draft.lang_code})`,
  );
  return getTask(lastInsertRowid)!;
}

/** Same companion rule as the scanner: a video named like the subtitle, with or without its language suffix. */
function findCompanionVideo(srtPath: string): string | null {
  const dir = path.dirname(srtPath);
  const stem = path.basename(srtPath, path.extname(srtPath));
  const stems = new Set([stem, stripLangSuffix(stem)]);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const tryStem of stems) {
    const match = names.find((name) => {
      const ext = path.extname(name);
      return VIDEO_EXTENSIONS.has(ext.toLowerCase()) && path.basename(name, ext) === tryStem;
    });
    if (match) return path.join(dir, match);
  }
  return null;
}

/**
 * Queue one library subtitle for translation into one language, without touching the global tasks.
 * With `inside`, the subtitle is a track still inside that video, which the queue extracts first.
 */
export function queueFileTranslation(
  srtPathInput: string,
  target: FileTranslationTarget,
  inside?: { video: string; track: number },
): FileTranslationResult {
  // Scan results name subtitles by their resolved path under MEDIA_DIR, and the
  // jobs table keys on that exact string.
  const srtPath = path.resolve(srtPathInput);
  const sourceProblem = inside ? null : checkSource(srtPath);
  if (sourceProblem) return sourceProblem;

  const resolved = resolveTask(target);
  if (resolved.kind === "rejected") return resolved;
  const shape = resolved.kind === "existing" ? resolved.task : resolved.draft;

  const existing = resolved.kind === "existing" ? findJobForTask(srtPath, resolved.task.id) : undefined;
  if (existing?.status === "pending" || existing?.status === "translating") {
    return { kind: "already-queued", jobId: existing.id, taskId: existing.task_id };
  }
  // A finished job whose translation was deleted is queued again, as a scan would.
  const finishedOutput =
    existing?.status === "done" || existing?.status === "skipped" ? getJob(existing.id)?.output_path : undefined;
  if (finishedOutput !== undefined && findAnyCase(finishedOutput) !== null)
    return reject(
      409,
      `${path.basename(srtPath)} is already translated to ${shape.lang_code}; use re-translate on its job instead`,
    );

  const outputPath = path.join(path.dirname(srtPath), taskOutputName(srtPath, shape));
  if (outputPath === srtPath)
    return reject(409, `Translating to ${shape.lang_code} would overwrite the source subtitle`);
  const already = existingTaskOutput(srtPath, shape);
  if (already) return reject(409, `${path.basename(already)} already exists`);
  removeDeadJobsFor(outputPath);
  if (findUnfinishedJobForOutput(outputPath, existing?.id ?? null))
    return reject(409, `Another job is already writing ${path.basename(outputPath)}`);
  const owner = getJobOutputOwner(outputPath);
  if (owner && owner.id !== existing?.id) return reject(409, `Another job already owns ${path.basename(outputPath)}`);

  const task = saveTask(resolved);
  if (existing) {
    const previousOutput = getJob(existing.id)?.output_path ?? outputPath;
    if (resetJob(existing.id, outputPath) === 0) return { kind: "already-queued", jobId: existing.id, taskId: task.id };
    if (previousOutput !== outputPath) removeJobPartialOutput(previousOutput);
    logger.info("queue", `Job #${existing.id} reset to pending (one-off translation)`, existing.id);
    return { kind: "queued", jobId: existing.id, taskId: task.id };
  }

  const { lastInsertRowid } = createJob({
    task_id: task.id,
    srt_path: srtPath,
    output_path: outputPath,
    video_path: inside?.video ?? findCompanionVideo(srtPath),
    source_track: inside?.track,
    status: "pending",
  });
  const jobId = Number(lastInsertRowid);
  logger.info("queue", `Queued one-off translation of ${path.basename(srtPath)} to ${task.target_lang}`, jobId);
  return { kind: "queued", jobId, taskId: task.id };
}
