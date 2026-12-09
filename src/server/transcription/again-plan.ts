import fs from "node:fs";
import path from "node:path";
import { getTask, preferredChinese } from "../config.js";
import db from "../db.js";
import { standardLangCode } from "../language-codes.js";
import { caseKey, SUBTITLE_EXTENSIONS } from "../media-paths.js";
import { findAnyCase, langSuffixOf, stripLangSuffix } from "../output-names.js";
import { MEDIA_DIR } from "../scanner.js";
import { isKnownLanguage, languageKey } from "../youtube/subtitle-routes.js";
import { fileStamp, modifiedAfter, transcriptState } from "./again-provenance.js";
import { assertMediaPathAllowed, localTranscriptionOutputPath } from "./request.js";
import { SUBTITLE_LANGUAGE_TAG } from "../../shared/subtitle-intake.js";
import { TRANSCRIPTION_OUTPUT_FORMAT, type TranscriptionOutputFormat } from "../../shared/transcription.js";
import type {
  AgainBlocker,
  ReplacedFile,
  ReplacedTranslation,
  TranscribeAgainPlan,
  TranscriptOnDisk,
} from "../../shared/transcribe-again.js";
import type { Replacement } from "./again-finish.js";
import type { WorkInput } from "./work.js";

export class AgainRefused extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TRANSCRIPT_FORMATS: ReadonlySet<string> = new Set<TranscriptionOutputFormat>(["srt", "vtt", "ass"]);
const MAX_PATH = 8192;
const MAX_FILES = 500;

/** A job's `updated_at` ("YYYY-MM-DD HH:MM:SS", UTC) in milliseconds. */
const jobTime = (updatedAt: string) => Date.parse(`${updatedAt.replace(" ", "T")}Z`);

const isJobOutput = (file: string) =>
  db.prepare("SELECT 1 FROM jobs WHERE output_claim = ?").get(caseKey(file)) !== undefined;

function languageOfName(file: string): string | null {
  const suffix = langSuffixOf(path.parse(file).name);
  if (!suffix) return null;
  const key = languageKey(suffix);
  return isKnownLanguage(key) ? key : suffix.toLowerCase();
}

function namedAfter(video: string, file: string): boolean {
  return (
    path.dirname(file) === path.dirname(video) &&
    SUBTITLE_EXTENSIONS.has(path.extname(file).toLowerCase()) &&
    stripLangSuffix(path.parse(file).name) === path.parse(video).name
  );
}

function listed(file: string, editedSince: boolean): ReplacedFile | null {
  const stamp = fileStamp(file);
  return stamp ? { path: file, name: path.basename(file), editedSince, stamp } : null;
}

function transcriptOnDisk(video: string, file: string): TranscriptOnDisk | null {
  if (!namedAfter(video, file) || isJobOutput(file)) return null;
  const state = transcriptState(file);
  const entry = state === "not-ours" ? null : listed(file, state === "edited");
  return entry && { ...entry, language: languageOfName(file) };
}

export function transcriptsOf(video: string): TranscriptOnDisk[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.dirname(video)).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => transcriptOnDisk(video, path.join(path.dirname(video), name)) ?? []);
}

interface TranslationRow {
  task_id: number;
  output_path: string;
  updated_at: string;
}

function translationsOf(transcript: string): ReplacedTranslation[] {
  const rows = db
    .prepare(
      "SELECT task_id, output_path, updated_at FROM jobs WHERE srt_path = ? AND status = 'done' AND output_claim IS NOT NULL ORDER BY output_path",
    )
    .all(transcript) as TranslationRow[];
  return rows.flatMap((row) => {
    const file = findAnyCase(row.output_path);
    const entry = file && listed(file, modifiedAfter(file, jobTime(row.updated_at)));
    return entry ? [{ ...entry, targetLang: getTask(row.task_id)?.target_lang ?? "" }] : [];
  });
}

function activeTranslation(transcript: string): string | null {
  const row = db
    .prepare("SELECT output_path FROM jobs WHERE srt_path = ? AND status IN ('pending', 'translating') LIMIT 1")
    .get(transcript) as { output_path: string } | undefined;
  return row ? path.basename(row.output_path) : null;
}

export function transcriptFormat(transcript: string): TranscriptionOutputFormat {
  const ext = path.extname(transcript).slice(1).toLowerCase();
  return TRANSCRIPT_FORMATS.has(ext) ? (ext as TranscriptionOutputFormat) : TRANSCRIPTION_OUTPUT_FORMAT;
}

function namedTranscript(video: string, language: string, transcript: string): string {
  return localTranscriptionOutputPath(
    video,
    standardLangCode(language, preferredChinese()),
    transcriptFormat(transcript),
  );
}

function blockerOf(
  plan: Omit<TranscribeAgainPlan, "blocker">,
  newPath: string | null,
  transcribing: boolean,
): AgainBlocker | null {
  if (transcribing) return { code: "transcription_active" };
  const active = activeTranslation(plan.transcript.path);
  if (active) return { code: "translation_active", name: active };
  const there = newPath && findAnyCase(newPath);
  const replaced = [plan.transcript, ...plan.translations].some(
    (file) => there && caseKey(file.path) === caseKey(there),
  );
  if (there && !replaced) return { code: "target_exists", name: path.basename(there) };
  return null;
}

const BLOCKER_MESSAGES: Record<AgainBlocker["code"], (name: string) => string> = {
  transcription_active: () => "This video is being transcribed already",
  translation_active: (name) => `${name} is queued or being translated from this transcript; stop it first`,
  target_exists: (name) => `${name} is already there; pick another language or remove that file first`,
};

export interface AgainTarget {
  video: string;
  transcript: string;
  language?: string;
}

export function checkedPath(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_PATH) {
    throw new AgainRefused(400, "invalid_request", `${field} must be a path`);
  }
  try {
    assertMediaPathAllowed(value, MEDIA_DIR);
  } catch {
    throw new AgainRefused(400, "invalid_request", `${field} is outside the media folder`);
  }
  return path.resolve(value);
}

const isLanguage = (value: unknown): value is string =>
  typeof value === "string" && (value === "auto" || SUBTITLE_LANGUAGE_TAG.test(value));

export function againTarget(body: Record<string, unknown>): AgainTarget {
  const { language } = body;
  if (language !== undefined && language !== "" && !isLanguage(language)) {
    throw new AgainRefused(400, "invalid_request", "language must be a language tag or auto");
  }
  return {
    video: checkedPath(body.video, "video"),
    transcript: checkedPath(body.transcript, "transcript"),
    ...(isLanguage(language) && { language }),
  };
}

function planWithPath(target: AgainTarget, transcribing: boolean) {
  const { video, transcript, language } = target;
  if (!fs.statSync(video, { throwIfNoEntry: false })?.isFile()) {
    throw new AgainRefused(404, "video_missing", `${path.basename(video)} is not there`);
  }
  const onDisk = transcriptOnDisk(video, transcript);
  if (!onDisk) {
    const name = path.basename(transcript);
    throw new AgainRefused(404, "not_a_transcript", `${name} is not a transcript SubSmelt made of this video`);
  }
  const newPath = language && language !== "auto" ? namedTranscript(video, language, transcript) : null;
  const files = {
    transcript: onDisk,
    newName: newPath && path.basename(newPath),
    translations: translationsOf(transcript),
  };
  return { plan: { ...files, blocker: blockerOf(files, newPath, transcribing) }, newPath };
}

export function planAgain(target: AgainTarget, transcribing = false): TranscribeAgainPlan {
  return planWithPath(target, transcribing).plan;
}

function confirmedFiles(value: unknown): Map<string, string> {
  const valid =
    Array.isArray(value) &&
    value.length <= MAX_FILES &&
    value.every((entry) => typeof entry?.path === "string" && typeof entry?.stamp === "string");
  if (!valid) throw new AgainRefused(400, "invalid_request", "confirmed must list each file's path and stamp");
  return new Map(
    value.map((entry: { path: string; stamp: string }) => [caseKey(path.resolve(entry.path)), entry.stamp]),
  );
}

export function transcribeAgainInput(body: Record<string, unknown>, transcribing = false): WorkInput {
  const target = againTarget(body);
  if (!target.language) throw new AgainRefused(400, "invalid_request", "Pick the language to transcribe in");
  const agreed = confirmedFiles(body.confirmed);
  const { plan, newPath } = planWithPath(target, transcribing);
  if (plan.blocker) {
    const name = "name" in plan.blocker ? plan.blocker.name : "";
    throw new AgainRefused(409, plan.blocker.code, BLOCKER_MESSAGES[plan.blocker.code](name));
  }
  const files = [plan.transcript, ...plan.translations];
  const known = new Map(files.map((file) => [caseKey(file.path), file.stamp]));
  if ([...agreed].some(([key, stamp]) => known.get(key) !== stamp)) {
    throw new AgainRefused(409, "plan_changed", "The files changed since they were listed; look at the list again");
  }
  const mustReplace = files.filter(
    (file) => file === plan.transcript || (newPath && caseKey(file.path) === caseKey(newPath)),
  );
  if (mustReplace.some((file) => !agreed.has(caseKey(file.path)))) {
    throw new AgainRefused(400, "replace_not_confirmed", "Confirm the files the new transcript replaces");
  }
  const replace: Replacement = {
    transcript: { path: plan.transcript.path, stamp: plan.transcript.stamp },
    translations: plan.translations.map(({ path: file, stamp }) => ({
      path: file,
      stamp,
      remove: agreed.has(caseKey(file)),
    })),
  };
  return {
    kind: "file",
    input: target.video,
    request: {
      postAction: "transcribe_only",
      language: target.language,
      outputFormat: transcriptFormat(target.transcript),
      // The backend would otherwise answer the same request from its saved recognition: the transcript being replaced.
      forceRecognition: true,
      replace,
    },
  };
}
