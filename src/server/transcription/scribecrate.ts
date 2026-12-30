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

function endpoint(backendUrl: string, token?: string) {
  const url = normalizeTranscriptionBackendUrl(backendUrl);
  const parsed = URL.parse(url);
  if (!parsed || !/^https?:\/\//i.test(url) || parsed.username || parsed.password || /[?#\\\s]/.test(url))
    throw new Error("ScribeCrate needs an HTTP(S) server URL without credentials, query or fragment");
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
const modelList = z.object({ data: z.array(z.object({ id: modelId })).min(1) });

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
      advancedOptions: { beamSize: true, initialPrompt: true },
    },
  };
}

const seconds = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER / 1000);
const transcript = z.object({
  language: z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i),
  duration: seconds.optional(),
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

function render(cues: SubtitleCueNode[], format: TranscriptionOutputFormat): string {
  if (!cues.length) return "";
  if (format === "txt") return cues.map(({ data }) => data.text).join("\n") + "\n";
  if (format === "ass") return stringifyAss(buildAssDocumentFromCues(cues));
  return stringifySubtitle(cues, format === "vtt" ? "WebVTT" : "SRT");
}

// Only timed segments may create speech. The aggregate text and word list
// cannot supply reliable cue boundaries, particularly during silence.
function decodeTranscript(body: unknown, format: TranscriptionOutputFormat): BackendTranscriptionResponse {
  const result = transcript.safeParse(body);
  if (!result.success) throw new Error("Invalid ScribeCrate transcript. Expected verbose JSON with timed segments.");
  const cues: SubtitleCueNode[] = [];
  for (const segment of result.data.segments) {
    const text = segment.text.trim().replace(/[\r\n]+/g, " ");
    if (isBlankCueText(text, "srt")) continue;
    const start = Math.round(segment.start * 1000);
    const end = Math.round(segment.end * 1000);
    if (end <= start || start < (cues.at(-1)?.data.start ?? 0)) throw new Error("Invalid ScribeCrate segment timing");
    cues.push({
      type: "cue",
      data: { start, end, text: segment.speaker ? "[" + segment.speaker + "] " + text : text },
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

export async function transcribeWithScribeCrate(
  backendUrl: string,
  request: BackendTranscriptionRequest,
  form: FormData,
  options: TranscribeBackendOptions,
): Promise<BackendTranscriptionResponse> {
  const { api, headers } = endpoint(backendUrl, options.token);
  // ScribeCrate's streaming responses contain text deltas without clocks.
  // Use the original language even when translation follows in the app.
  form.set("model", "whisper-1");
  form.set("response_format", "verbose_json");
  form.set("temperature", "0");
  if (request.language !== "auto") form.set("language", request.language.split("-")[0]);
  const { initial_prompt, beam_size } = request.advanced_options ?? {};
  if (typeof initial_prompt === "string" && initial_prompt.trim()) form.set("prompt", initial_prompt);
  if (beam_size !== undefined) {
    if (!Number.isSafeInteger(beam_size) || beam_size < 1)
      throw new Error("ScribeCrate beam size must be a positive integer");
    form.set("beam", String(beam_size));
  }
  const { response, body } = await fetchJsonWithTimeout(
    api + "/audio/transcriptions",
    { method: "POST", headers, body: form, signal: options.signal, redirect: "error" },
    resolveTranscribeTimeoutMs(options.timeoutSeconds),
    "ScribeCrate transcription",
  );
  if (!response.ok) {
    // Avoid reflecting a remote diagnostic containing a private prompt or token.
    if (response.status === 413)
      throwBackendError(
        { message: "ScribeCrate upload is too large. Check WHISPER_MAX_UPLOAD_MB and proxy limits." },
        413,
      );
    throwBackendError({}, response.status);
  }
  return decodeTranscript(body, request.output_format);
}
