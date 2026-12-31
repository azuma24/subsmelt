import type { FormData } from "undici";
import { z } from "zod";
import { stringifyAss } from "../translator/ass.js";
import { buildAssDocumentFromCues } from "../translator/convert.js";
import { isBlankCueText } from "../translator/cues.js";
import { stringifySubtitle, type SubtitleCueNode } from "../translator/srt-vtt.js";
import {
  fetchJsonWithTimeout,
  normalizeTranscriptionBackendUrl,
  resolveTranscribeTimeoutMs,
  SHORT_REQUEST_TIMEOUT_MS,
  throwBackendError,
  transcriptionAuthHeaders,
} from "./http-shared.js";
import type {
  BackendHealthResponse,
  BackendTranscriptionRequest,
  BackendTranscriptionResponse,
  TranscribeBackendOptions,
  TranscriptionOutputFormat,
} from "./types.js";

export function endpoint(backendUrl: string, token?: string, name = "ScribeCrate") {
  const url = normalizeTranscriptionBackendUrl(backendUrl);
  const parsed = URL.parse(url);
  if (!parsed || !/^https?:\/\//i.test(url) || parsed.username || parsed.password || /[?#\\\s]/.test(url))
    throw new Error(`${name} needs an HTTP(S) server URL without credentials, query or fragment`);
  return {
    api: url.endsWith("/v1") ? url : url + "/v1",
    headers: transcriptionAuthHeaders(token),
  };
}

const modelId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\r\n]+$/);
const model = z.object({
  id: modelId,
  object: z.literal("model").optional(),
  owned_by: z.literal("faster-whisper").optional(),
});
const modelList = z.object({ object: z.literal("list").optional(), data: z.array(model).min(1) });

// /health is public even on a protected server. /v1/models checks the key
// before uploading media and tells us which model the server actually runs.
export async function fetchScribeCrateHealth(
  backendUrl: string,
  _model?: string,
  token?: string,
  signal?: AbortSignal,
): Promise<BackendHealthResponse> {
  const { api, headers } = endpoint(backendUrl, token);
  const { response, body } = await fetchJsonWithTimeout(
    api + "/models",
    { headers, signal, redirect: "error" },
    SHORT_REQUEST_TIMEOUT_MS,
    "ScribeCrate model check",
  );
  if (response.status === 401 || response.status === 403)
    return { service: "scribecrate", ok: false, tokenAccepted: false };
  if (!response.ok) throwBackendError({}, response.status);
  const models = modelList.safeParse(body);
  if (!models.success) throw new Error("Invalid ScribeCrate model list. Check the backend URL and provider.");
  return {
    service: "scribecrate",
    ok: true,
    tokenAccepted: true,
    capabilities: {
      models: [models.data.data[0].id],
      audioStreamSelection: true,
      outputFormats: ["srt", "vtt", "ass", "txt"],
      vad: true,
      advancedOptions: { beamSize: true, initialPrompt: true, temperature: true, wordTimestamps: true },
    },
  };
}

const seconds = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER / 1000);
const transcript = z.object({
  task: z.literal("transcribe").optional(),
  language: z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i),
  duration: seconds.optional(),
  words: z.unknown().optional(),
  segments: z.array(
    z.object({
      start: seconds,
      end: seconds,
      text: z.string(),
      speaker: z
        .string()
        .regex(/^SPEAKER_\d+$/)
        .optional(),
    }),
  ),
});

const wordList = z.array(z.object({ word: z.string().trim().min(1), start: seconds, end: seconds }));

// ScribeCrate puts trimmed words in one list across all segments. Use those
// clocks only to trim silence around an exact match. Never rebuild the text.
function wordAlignment(raw: unknown) {
  const result = wordList.safeParse(raw);
  if (!result.success) return;
  const words = result.data;
  if (words.some((word, i) => word.end <= word.start || word.start < (words[i - 1]?.end ?? 0))) return;
  let next = 0;
  return (start: number, end: number, text: string) => {
    while (next < words.length && words[next].end <= start) next++;
    const first = next;
    while (next < words.length && words[next].start < end) next++;
    if (first === next || words[first].start < start || words[next - 1].end > end) return;
    const spoken = words
      .slice(first, next)
      .map(({ word }) => word)
      .join("");
    if (spoken.replace(/\s/g, "") !== text.replace(/\s/g, "")) return;
    return { start: Math.round(words[first].start * 1000), end: Math.round(words[next - 1].end * 1000) };
  };
}

function render(cues: SubtitleCueNode[], format: TranscriptionOutputFormat): string {
  if (!cues.length) return "";
  if (format === "txt") return cues.map(({ data }) => data.text).join("\n") + "\n";
  if (format === "ass") return stringifyAss(buildAssDocumentFromCues(cues));
  return stringifySubtitle(cues, format === "vtt" ? "WebVTT" : "SRT");
}

// Only timed segments may create speech, even when the server returns words.
export function decodeTranscript(
  body: unknown,
  format: TranscriptionOutputFormat,
  wordTiming: boolean,
  name = "ScribeCrate",
): BackendTranscriptionResponse {
  const result = transcript.safeParse(body);
  if (!result.success) throw new Error(`Invalid ${name} transcript. Expected verbose JSON with timed segments.`);
  const align = wordTiming ? wordAlignment(result.data.words) : undefined;
  const cues: SubtitleCueNode[] = [];
  const segments = result.data.segments;
  for (const [i, segment] of segments.entries()) {
    const text = segment.text.trim().replace(/[\r\n]+/g, " ");
    if (isBlankCueText(text, "srt")) continue;
    const start = Math.round(segment.start * 1000);
    const end = Math.round(segment.end * 1000);
    if (end <= start || start < (cues.at(-1)?.data.start ?? 0)) throw new Error(`Invalid ${name} segment timing`);
    const timing = align?.(segment.start, segment.end, text);
    // Overlapping segments and times collapsing at subtitle precision keep
    // their original boundaries.
    const useWords =
      timing &&
      timing.end - timing.start >= (format === "ass" ? 10 : 1) &&
      (segments[i - 1]?.end ?? 0) <= segment.start &&
      (segments[i + 1]?.start ?? Infinity) >= segment.end;
    // ASS truncates to centiseconds. Give a shorter cue at least one tick.
    const cueEnd = format === "ass" ? Math.max(end, (Math.floor(start / 10) + 1) * 10) : end;
    cues.push({
      type: "cue",
      data: {
        ...(useWords ? timing : { start, end: cueEnd }),
        text: segment.speaker ? "[" + segment.speaker + "] " + text : text,
      },
    });
  }
  return {
    ok: true,
    language: result.data.language,
    duration_seconds: result.data.duration,
    segments: cues.length,
    content: render(cues, format),
  };
}

const decodingOptions = z.object({
  temperature: z.number().min(0).max(1).default(0),
  beam_size: z.number().int().min(1).max(100).optional(),
  initial_prompt: z.string().max(2000).optional(),
  word_timestamps: z.boolean().default(false),
});

export function scribeCrateDecodingOptions(value: unknown) {
  const decoding = decodingOptions.safeParse(value ?? {});
  if (!decoding.success) throw new Error("Invalid ScribeCrate recognition settings");
  return decoding.data;
}

export async function transcribeWithScribeCrate(
  backendUrl: string,
  request: BackendTranscriptionRequest,
  form: FormData,
  options: TranscribeBackendOptions,
): Promise<BackendTranscriptionResponse> {
  const { api, headers } = endpoint(backendUrl, options.token);
  const { initial_prompt, beam_size, temperature, word_timestamps } = scribeCrateDecodingOptions(
    request.advanced_options,
  );
  // ScribeCrate's streaming responses contain text deltas without clocks.
  // Use the original language even when translation follows in the app.
  form.set("model", "whisper-1");
  form.set("response_format", "verbose_json");
  form.set("temperature", String(temperature));
  if (request.language !== "auto") form.set("language", request.language.split("-")[0]);
  if (initial_prompt?.trim()) form.set("prompt", initial_prompt);
  if (beam_size !== undefined) form.set("beam", String(beam_size));
  if (word_timestamps) form.set("timestamp_granularities[]", "word");
  const { response, body } = await fetchJsonWithTimeout(
    api + "/audio/transcriptions",
    { method: "POST", headers, body: form, signal: options.signal, redirect: "error" },
    resolveTranscribeTimeoutMs(options.timeoutSeconds),
    "ScribeCrate transcription",
  );
  if (!response.ok) {
    // Avoid reflecting a remote diagnostic containing a private prompt or token.
    const detail = z.object({ detail: z.string() }).safeParse(body);
    // Model startup needs the queue's busy backoff without charging the file a lost run.
    if (response.status === 503 && detail.success && detail.data.detail === "Model is not loaded yet. Please retry.")
      throwBackendError({ detail: { code: "backend_busy", message: "ScribeCrate is loading its model." } }, 503);
    if (response.status === 400 && beam_size !== undefined) {
      const limit = detail.success && /^beam must be less than or equal to (\d{1,3})\./.exec(detail.data.detail);
      if (limit)
        throwBackendError(
          {
            message: `ScribeCrate allows a beam size up to ${limit[1]}. Reduce Beam size or leave it blank in Speech-to-text settings.`,
          },
          400,
        );
    }
    if (response.status === 413)
      throwBackendError(
        { message: "ScribeCrate upload is too large. Check WHISPER_MAX_UPLOAD_MB and proxy limits." },
        413,
      );
    throwBackendError({}, response.status);
  }
  return decodeTranscript(body, request.output_format, word_timestamps);
}
