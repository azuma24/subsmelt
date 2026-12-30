import { getAllSettings } from "../config.js";
import { MEDIA_DIR } from "../scanner.js";
import { parseCorrectionRuleSets } from "../../shared/corrections.js";
import {
  assertMediaPathAllowed,
  buildTranscriptionRequest,
  type BackendTranscriptionRequest,
  type TranscriptionOutputFormat,
} from "../transcription-client.js";
import { overridesFromBody } from "./runtime.js";
import type { WorkInput } from "./work.js";

export interface WorkPlan {
  settings: Record<string, string>;
  effective: BackendTranscriptionRequest;
  origins: { runOverrides: string[] };
  exportNote: boolean;
  audioOnlyUpload: boolean;
  blockers?: string[];
}

const ADVANCED_KEYS = [
  "provider",
  "temperature",
  "beam_size",
  "patience",
  "condition_on_previous_text",
  "word_timestamps",
  "initial_prompt",
] as const;

export function acceptedAdvancedOptions(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  return Object.fromEntries(
    ADVANCED_KEYS.filter((key) => ["number", "string", "boolean"].includes(typeof source[key])).map((key) => [
      key,
      source[key],
    ]),
  );
}

export function workOverrides(request: Record<string, unknown>, resolvedAudio?: number) {
  const advancedOptions = acceptedAdvancedOptions(request.advancedOptions);
  return {
    ...(resolvedAudio !== undefined && { audio_stream_index: resolvedAudio }),
    ...overridesFromBody(request),
    ...(advancedOptions && { advanced_options: advancedOptions }),
  };
}

function effectiveRequest(
  item: WorkInput,
  settings: Record<string, string>,
  useOverrides: boolean,
  resolvedAudio?: number,
): WorkPlan["effective"] {
  const { input, request } = item;
  const options = {
    settings,
    ...(useOverrides && {
      outputFormat: request.outputFormat as TranscriptionOutputFormat | undefined,
      overrides: workOverrides(request, resolvedAudio),
    }),
  };
  return buildTranscriptionRequest({
    ...options,
    videoPath: input,
    mediaDir: MEDIA_DIR,
    postAction: request.postAction === "transcribe_and_translate" ? "transcribe_and_translate" : "transcribe_only",
  });
}

export function createWorkPlan(item: WorkInput, settings = getAllSettings()): WorkPlan {
  const { input, request } = item;
  assertMediaPathAllowed(input, MEDIA_DIR);
  // Credentials, address and provider are resolved together when work runs.
  // Keep the native defaults here so switching providers cannot turn a
  // ScribeCrate API alias into a local Whisper model choice.
  const baseline = effectiveRequest(item, { ...settings, transcription_provider: "whisper" }, false);
  const snapshot = {
    ...(settings.transcription_provider === "scribecrate" && {
      scribecrate_beam_size: settings.scribecrate_beam_size ?? "",
      scribecrate_temperature: settings.scribecrate_temperature ?? "0",
      scribecrate_initial_prompt: settings.scribecrate_initial_prompt ?? "",
      scribecrate_word_timestamps: settings.scribecrate_word_timestamps ?? "0",
    }),
    transcription_model: baseline.model,
    transcription_language: baseline.language,
    transcription_device: baseline.device,
    transcription_audio_only_upload: settings.transcription_audio_only_upload || "1",
    correction_rule_sets: JSON.stringify(parseCorrectionRuleSets(settings.correction_rule_sets ?? "[]")),
  };
  const effective = effectiveRequest(item, { ...settings, ...snapshot }, true, baseline.audio_stream_index);
  return {
    settings: snapshot,
    effective,
    origins: {
      runOverrides: [...Object.keys(workOverrides(request)), ...(request.outputFormat ? ["outputFormat"] : [])],
    },
    exportNote: request.exportNote === true,
    audioOnlyUpload: workOverrides(request).audio_only_upload ?? snapshot.transcription_audio_only_upload === "1",
    blockers: [
      ...(settings.transcription_enabled !== "1" ? ["speechDisabled"] : []),
      ...(!settings.transcription_backend_url?.trim() ? ["backendMissing"] : []),
    ],
  };
}

/** Keep saved operational defaults out of the response. */
export function publicWorkPlan(plan: WorkPlan | undefined) {
  if (!plan) return undefined;
  const {
    settings: _settings,
    effective: { advanced_options, ...effective },
    ...rest
  } = plan;
  const { initial_prompt: _prompt, ...advanced } = advanced_options ?? {};
  return {
    ...rest,
    effective: { ...effective, ...(advanced_options && { advanced_options: advanced }) },
  };
}
