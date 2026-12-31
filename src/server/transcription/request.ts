import fs from "node:fs";
import { scribeCrateDecodingOptions } from "./scribecrate.js";
import path from "node:path";

import type {
  BackendTranscriptionRequest,
  BuildTranscriptionRequestOptions,
  TranscriptionOutputFormat,
} from "./types.js";
import { transcribePostActionValues } from "./types.js";
import {
  LEMONADE_DEFAULT_MODEL,
  TRANSCRIPTION_COMPUTE_TYPE,
  TRANSCRIPTION_OUTPUT_FORMAT,
  transcriptionProvider,
} from "../../shared/transcription.js";
// The language-alias table (2-letter codes + ISO-3 aliases) lives with the
// subtitle routing, which already normalizes the same labels for translation.
import { languageKey } from "../youtube/subtitle-routes.js";

/**
 * Resolve symlinks as far as the path actually exists.
 *
 * A purely lexical resolve lets a symlink INSIDE the media dir point anywhere on
 * the filesystem and still pass the prefix check. realpath needs an existing
 * path, so walk up to the deepest existing ancestor, resolve that, and re-attach
 * the remainder — output paths that do not exist yet still resolve sensibly.
 */
function resolveSymlinks(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  let existing = resolved;
  const trailing: string[] = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return resolved;
    trailing.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync(existing), ...trailing);
  } catch {
    return resolved;
  }
}

export function assertMediaPathAllowed(inputPath: string, mediaDir: string): string {
  // Both sides go through realpath so a symlinked MEDIA_DIR (common with Docker
  // mounts) compares correctly, and a symlink inside it cannot escape.
  const mediaRoot = resolveSymlinks(mediaDir);
  const resolved = resolveSymlinks(inputPath);
  if (resolved !== mediaRoot && !resolved.startsWith(`${mediaRoot}${path.sep}`)) {
    throw new Error(`Transcription input is outside media directory: ${inputPath}`);
  }
  return resolved;
}

function setting(raw: string | undefined, fallback: string): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  return value || fallback;
}

function isOutputFormat(raw: unknown): raw is TranscriptionOutputFormat {
  return raw === "vtt" || raw === "txt" || raw === "srt" || raw === "ass";
}

// Language codes are two or three lowercase letters with an optional region
// subtag (en, yue, zh-TW). The language is part of the subtitle filename
// (Episode.en.srt), so a separator or dot in it could move the written file
// out of the video's folder.
const LANGUAGE_PATTERN = /^(auto|[a-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/;

// The common subtitle standard: 42 characters a line, a cue at most 6 seconds.
const SUBTITLE_QUALITY = { max_line_length: 42, max_subtitle_duration: 6 } as const;

export function localTranscriptionOutputPath(
  inputPath: string,
  language: string,
  outputFormat: TranscriptionOutputFormat,
): string {
  const parsed = path.parse(inputPath);
  const suffix = !language || language === "auto" ? outputFormat : `${language}.${outputFormat}`;
  return path.join(parsed.dir, `${parsed.name}.${suffix}`);
}

export function buildTranscriptionRequest(options: BuildTranscriptionRequestOptions): BackendTranscriptionRequest {
  assertMediaPathAllowed(options.videoPath, options.mediaDir);
  return transcriptionRunOptions(options);
}

/** Everything a backend request carries: Settings, then per-run overrides. */
function transcriptionRunOptions(
  options: Pick<BuildTranscriptionRequestOptions, "settings" | "outputFormat" | "postAction" | "overrides">,
): BackendTranscriptionRequest {
  const requestedAction = options.postAction ?? "transcribe_only";
  const postAction = transcribePostActionValues.includes(requestedAction) ? requestedAction : "transcribe_only";
  // Per-run overrides (Whisper page) win over Settings. setting() ignores
  // empty/whitespace, so an unset override falls through to Settings.
  const ov = options.overrides ?? {};
  const active = transcriptionProvider(options.settings.transcription_provider);
  const origin = ov.advanced_options?.provider;
  const sameProvider = !origin || origin === active;
  const local = sameProvider ? ov : {};
  const { provider, temperature, ...advanced } = local.advanced_options ?? {};

  if (options.outputFormat !== undefined && !isOutputFormat(options.outputFormat)) {
    throw new Error(`Unsupported transcription output format: ${options.outputFormat}`);
  }
  const audioStreamIndex = ov.audio_stream_index;
  if (audioStreamIndex !== undefined) assertAudioStreamIndex(audioStreamIndex);
  const language = setting(ov.language ?? options.settings.transcription_language, "auto");
  // A saved setting may carry a 3-letter ISO code ("kor" — the form the
  // translation tasks use); the backend catalog and faster-whisper both want
  // the short form. Only bare 3-letter codes fold — region subtags like
  // "zh-TW" name the subtitle file and must pass through untouched.
  const normalizedLanguage = language === "auto" || !/^[a-z]{3}$/.test(language) ? language : languageKey(language);
  if (!LANGUAGE_PATTERN.test(normalizedLanguage)) throw new Error(`Unsupported transcription language: ${language}`);

  const common = {
    output_format: options.outputFormat ?? TRANSCRIPTION_OUTPUT_FORMAT,
    language: normalizedLanguage,
    use_vad: true,
    post_action: postAction,
    ...(audioStreamIndex !== undefined ? { audio_stream_index: audioStreamIndex } : {}),
  };

  // ScribeCrate chooses its model and hardware on the server. Keep native
  // overrides out of the work preview and history as well as the upload.
  if (active === "scribecrate") {
    // A replay already carries the settings used by the attempt, including
    // whether the server chose the beam size. Only fresh work needs defaults.
    const replay =
      provider === "scribecrate" &&
      temperature !== undefined &&
      advanced.word_timestamps !== undefined &&
      advanced.initial_prompt !== undefined;
    const defaults = replay ? {} : options.settings;
    const beam =
      advanced.beam_size ?? (defaults.scribecrate_beam_size ? Number(defaults.scribecrate_beam_size) : undefined);
    return {
      ...common,
      model: "whisper-1",
      device: "auto",
      compute_type: "auto",
      advanced_options: {
        provider: "scribecrate",
        ...scribeCrateDecodingOptions({
          // Omit a server-selected beam entirely so a plan survives a JSON round trip.
          ...(beam !== undefined && { beam_size: beam }),
          temperature: temperature ?? Number(defaults.scribecrate_temperature ?? 0),
          initial_prompt: advanced.initial_prompt ?? defaults.scribecrate_initial_prompt ?? "",
          word_timestamps: advanced.word_timestamps ?? defaults.scribecrate_word_timestamps === "1",
        }),
      },
    };
  }
  if (active === "lemonade") {
    // A model named without its provider was picked for SubSmelt's own backend.
    const model = provider === "lemonade" ? local.model : undefined;
    return {
      ...common,
      model: setting(model ?? options.settings.lemonade_model, LEMONADE_DEFAULT_MODEL),
      device: "auto",
      compute_type: "auto",
      advanced_options: { provider: "lemonade" },
    };
  }
  return {
    ...common,
    model: setting(local.model ?? options.settings.transcription_model, "small"),
    device: setting(local.device ?? options.settings.transcription_device, "cpu"),
    compute_type: setting(local.compute_type, TRANSCRIPTION_COMPUTE_TYPE),
    ...(local.force_recognition === true ? { force_recognition: true } : {}),
    subtitle_quality: { ...SUBTITLE_QUALITY },
    ...(Object.keys(advanced).length > 0 && { advanced_options: advanced }),
    chinese_script: "zh-TW",
  };
}

export function assertAudioStreamIndex(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new Error("Audio stream index must be a non-negative integer");
  }
}

const MIN_TIMEOUT_S = 1800;
// A run can take longer than the media plays on a slow device.
const TIMEOUT_PER_MEDIA_SECOND = 1.25;

/** 30 minutes, or longer for media long enough to need it. */
export function transcribeTimeoutSeconds(mediaSeconds: number | undefined): number {
  return Math.max(MIN_TIMEOUT_S, Math.ceil((mediaSeconds ?? 0) * TIMEOUT_PER_MEDIA_SECOND));
}
