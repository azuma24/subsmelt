import { z } from "zod";
import { SETTINGS } from "../../shared/settings.js";
import type { TranscriptionProvider } from "../../shared/transcription.js";
import { getAllSettings } from "../config.js";
import { MEDIA_DIR } from "../scanner.js";
import { parseCorrectionRuleSets } from "../../shared/corrections.js";
import {
  type TranscriptionOverrides,
  buildTranscriptionRequest,
  type BackendTranscriptionRequest,
  type TranscriptionOutputFormat,
} from "../transcription-client.js";
import { overridesFromBody } from "./runtime.js";
import type { WorkInput } from "./work.js";

export interface WorkPlan {
  provider?: TranscriptionProvider;
  settings: Record<string, string>;
  effective: BackendTranscriptionRequest;
  origins: { runOverrides: string[] };
  exportNote: boolean;
  audioOnlyUpload: boolean;
  blockers?: string[];
}

const advancedOptions = z.object({
  provider: z.enum(SETTINGS.transcription_provider.values).optional(),
  temperature: z.number().optional(),
  beam_size: z.number().optional(),
  patience: z.number().optional(),
  condition_on_previous_text: z.boolean().optional(),
  word_timestamps: z.boolean().optional(),
  initial_prompt: z.string().optional(),
});

export function acceptedAdvancedOptions(value: unknown) {
  if (value == null) return undefined;
  const result = advancedOptions.safeParse(value);
  if (!result.success) throw new Error("Invalid advanced transcription options");
  return result.data;
}

/** Old plans predate the explicit provider field. */
export function planProvider(plan: WorkPlan): TranscriptionProvider {
  const { advanced_options, model, device } = plan.effective;
  return (
    plan.provider ??
    advanced_options?.provider ??
    (model === "whisper-1" && device === "auto" ? "scribecrate" : "whisper")
  );
}

/** Only replay the resolved plan. A raw request may contain settings the
 * original provider ignored, including a prompt meant for a different server. */
export function workOverrides(request: Record<string, unknown>, plan?: WorkPlan): TranscriptionOverrides {
  if (!plan) {
    const advanced = acceptedAdvancedOptions(request.advancedOptions);
    return { ...overridesFromBody(request), advanced_options: { provider: "whisper", ...advanced } };
  }
  const effective = plan.effective;
  return {
    model: effective.model,
    language: effective.language,
    device: effective.device,
    compute_type: effective.compute_type,
    audio_stream_index: effective.audio_stream_index,
    audio_only_upload: plan.audioOnlyUpload,
    force_recognition: effective.force_recognition,
    advanced_options: { ...effective.advanced_options, provider: planProvider(plan) },
  };
}

export function createWorkPlan(item: WorkInput, settings = getAllSettings()): WorkPlan {
  const { input, request } = item;
  const advanced = acceptedAdvancedOptions(request.advancedOptions);
  const overrides = { ...overridesFromBody(request), ...(advanced && { advanced_options: advanced }) };
  const effective = buildTranscriptionRequest({
    settings,
    overrides,
    outputFormat: request.outputFormat as TranscriptionOutputFormat | undefined,
    videoPath: input,
    mediaDir: MEDIA_DIR,
    postAction: request.postAction === "transcribe_and_translate" ? "transcribe_and_translate" : "transcribe_only",
  });
  return {
    provider: settings.transcription_provider === "scribecrate" ? "scribecrate" : "whisper",
    settings: { correction_rule_sets: JSON.stringify(parseCorrectionRuleSets(settings.correction_rule_sets ?? "[]")) },
    effective,
    origins: {
      runOverrides: [...Object.keys(overrides), ...(request.outputFormat ? ["outputFormat"] : [])],
    },
    exportNote: request.exportNote === true,
    audioOnlyUpload: overrides.audio_only_upload ?? (settings.transcription_audio_only_upload || "1") === "1",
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
    provider: planProvider(plan),
    effective: { ...effective, ...(advanced_options && { advanced_options: advanced }) },
  };
}
