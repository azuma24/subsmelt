import { FormData } from "undici";
import { z } from "zod";
import type { LemonadeModel } from "../../shared/transcription.js";
import {
  fetchJsonWithTimeout,
  resolveTranscribeTimeoutMs,
  SHORT_REQUEST_TIMEOUT_MS,
  throwBackendError,
} from "./http-shared.js";
import { logger } from "../logger.js";
import { audioPieces } from "./lemonade-audio.js";
import { decodeTranscript, endpoint } from "./scribecrate.js";
import type {
  BackendHealthResponse,
  BackendTranscriptionRequest,
  BackendTranscriptionResponse,
  TranscribeStreamingOptions,
} from "./types.js";

const NAME = "Lemonade";

const modelList = z.object({
  data: z.array(
    z.object({
      id: z.string().trim().min(1).max(256),
      labels: z.array(z.string()).default([]),
      recipe: z.string().optional(),
      size: z.number().positive().optional().catch(undefined),
      downloaded: z.boolean().default(true),
    }),
  ),
});

/**
 * Every Whisper size the server can run, downloaded or not. Its other speech
 * engines are left out: Moonshine is English only and gives no timed segments.
 */
export async function fetchLemonadeHealth(
  backendUrl: string,
  _model?: string,
  token?: string,
  signal?: AbortSignal,
): Promise<BackendHealthResponse> {
  const { api, headers } = endpoint(backendUrl, token, NAME);
  const { response, body } = await fetchJsonWithTimeout(
    api + "/models?show_all=true",
    { headers, signal, redirect: "error" },
    SHORT_REQUEST_TIMEOUT_MS,
    "Lemonade model check",
  );
  if (response.status === 401 || response.status === 403)
    return { service: "lemonade", ok: false, tokenAccepted: false };
  if (!response.ok) throwBackendError({}, response.status);
  const list = modelList.safeParse(body);
  if (!list.success) throw new Error("Invalid Lemonade model list. Check the backend URL and provider.");
  const lemonadeModels: LemonadeModel[] = list.data.data
    .filter(({ labels, recipe }) => labels.includes("transcription") && recipe === "whispercpp")
    .map(({ id, size, downloaded }) => ({ id, sizeGb: size, downloaded }))
    .sort((a, b) => (a.sizeGb ?? 0) - (b.sizeGb ?? 0));
  return {
    service: "lemonade",
    ok: true,
    tokenAccepted: true,
    capabilities: {
      models: lemonadeModels.map(({ id }) => id),
      lemonadeModels,
      audioStreamSelection: true,
      outputFormats: ["srt", "vtt", "ass", "txt"],
    },
  };
}

const whisperCppTranscript = z.looseObject({
  language: z.string().optional(),
  duration: z.number().positive().optional(),
  language_probabilities: z.record(z.string(), z.number()).optional(),
  segments: z.array(z.looseObject({ start: z.number(), end: z.number(), text: z.string() })),
});

/** The two-byte characters of an encoding: GB2312 holds Simplified Chinese, Big5 Traditional. */
function charactersOf(encoding: string, [firstLead, lastLead]: number[], firstTrail: number): Set<string> {
  const decoder = new TextDecoder(encoding);
  const characters = new Set<string>();
  for (let lead = firstLead; lead <= lastLead; lead++)
    for (let trail = firstTrail; trail <= 0xfe; trail++) characters.add(decoder.decode(Uint8Array.of(lead, trail)));
  return characters;
}
const simplified = charactersOf("gbk", [0xb0, 0xf7], 0xa1);
const traditional = charactersOf("big5", [0xa4, 0xf9], 0x40);

/**
 * whisper.cpp reports both scripts as "zh" and usually writes Simplified. The
 * file must not be named as Traditional then, or a scan would take it for a
 * finished Traditional subtitle.
 */
function chineseScript(text: string): "zh" | "zh-CN" | "zh-TW" {
  let balance = 0;
  for (const character of text) balance += Number(traditional.has(character)) - Number(simplified.has(character));
  return balance < 0 ? "zh-CN" : balance > 0 ? "zh-TW" : "zh";
}

/** Whisper continues in the script it is prompted with. Plain "zh" means Traditional across SubSmelt. */
const TRADITIONAL_REQUEST = /^zh(-(TW|HK|MO|Hant))?$/i;
const TRADITIONAL_PROMPT = "以下是臺灣繁體中文的字幕。";

const LANGUAGE_CODE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;
const SHORTEST_CUE_S = 0.1;

type WhisperCppTranscript = z.infer<typeof whisperCppTranscript>;

/** whisper.cpp names the language in English ("japanese") and puts its code only in the probabilities. */
function detectedLanguage(body: WhisperCppTranscript): { code: string; probability: number } | undefined {
  const [top] = Object.entries(body.language_probabilities ?? {}).sort((a, b) => b[1] - a[1]);
  if (top && LANGUAGE_CODE.test(top[0])) return { code: top[0], probability: top[1] };
  if (body.language && LANGUAGE_CODE.test(body.language)) return { code: body.language, probability: 0 };
}

/**
 * whisper.cpp hears music and noise as a lone ".", and rounds its last segment
 * up to a 30-second window. It can also give a segment no length, or start it a
 * moment before the previous one: repair that instead of losing a whole film.
 */
function spokenSegments({ segments, duration = Infinity }: WhisperCppTranscript) {
  let previous = 0;
  return segments
    .filter(({ start, text }) => start < duration && /[\p{L}\p{N}]/u.test(text))
    .map(({ start, end, text }) => {
      previous = Math.max(start, previous);
      return { start: previous, end: Math.max(Math.min(end, duration), previous + SHORTEST_CUE_S), text: text.trim() };
    });
}

/** One line filling much of a short stretch: Whisper is stuck. A chorus rarely comes this often. */
function isLooping(texts: string[]): boolean {
  return texts.some((text, i) => texts.slice(i, i + 20).filter((other) => other === text).length >= 8);
}

/** Below this, a guess from one piece must not decide the language of the rest. */
const SURE = 0.8;
const ATTEMPTS = 3;

export async function transcribeWithLemonade(
  backendUrl: string,
  request: BackendTranscriptionRequest,
  packedAudio: string,
  options: TranscribeStreamingOptions,
): Promise<BackendTranscriptionResponse> {
  const { api, headers } = endpoint(backendUrl, options.token, NAME);

  const recognize = async (wav: Blob, language?: string) => {
    const form = new FormData();
    form.set("file", wav, "audio.wav");
    form.set("model", request.model);
    form.set("response_format", "verbose_json");
    form.set("temperature", "0");
    if (language) form.set("language", language.split("-")[0]);
    if (language && TRADITIONAL_REQUEST.test(language)) form.set("prompt", TRADITIONAL_PROMPT);
    const { response, body } = await fetchJsonWithTimeout(
      api + "/audio/transcriptions",
      { method: "POST", headers, body: form, signal: options.signal, redirect: "error" },
      // One piece, so not the time allowed for the whole film. It may include a model download.
      resolveTranscribeTimeoutMs(undefined),
      "Lemonade transcription",
    );
    if (!response.ok) throwLemonadeError(body, response.status, request.model);
    const transcript = whisperCppTranscript.safeParse(body);
    if (!transcript.success) throw new Error("Invalid Lemonade transcript. Expected verbose JSON with timed segments.");
    return { spoken: spokenSegments(transcript.data), detected: detectedLanguage(transcript.data) };
  };

  const segments: { start: number; end: number; text: string }[] = [];
  let language = request.language === "auto" ? undefined : request.language;
  let guess: ReturnType<typeof detectedLanguage>;
  for await (const piece of audioPieces(packedAudio, options.signal)) {
    if (!piece.silent) {
      let asked = language;
      let { spoken, detected } = await recognize(piece.wav, asked);
      if (!language && spoken.length && detected) {
        if (detected.probability >= (guess?.probability ?? 0)) guess = detected;
        if (detected.probability >= SURE) language = detected.code;
        // Ask again in Traditional even when unsure, or a file could open in
        // Simplified and still be named Traditional for the rest of its text.
        if (detected.code === "zh") {
          asked = "zh";
          ({ spoken } = await recognize(piece.wav, asked));
        }
      }
      // Whisper samples differently each time, so another try can break a loop.
      for (let tries = 1; tries < ATTEMPTS && isLooping(spoken.map(({ text }) => text)); tries++)
        ({ spoken } = await recognize(piece.wav, asked));
      if (isLooping(spoken.map(({ text }) => text))) {
        logger.warn("system", `Lemonade repeated itself near ${Math.round(piece.startSeconds)}s; kept each line once`);
        spoken = spoken.filter(({ text }, i) => spoken.findIndex((other) => other.text === text) === i);
      }
      for (const { start, end, text } of spoken) {
        const segment = { start: piece.startSeconds + start, end: piece.startSeconds + end, text };
        segments.push(segment);
        options.onSegment?.(segment);
      }
    }
    options.onProgress?.({
      pct: Math.round((piece.endSeconds / piece.totalSeconds) * 100),
      processedSeconds: piece.endSeconds,
      totalSeconds: piece.totalSeconds,
    });
  }
  const code = language ?? guess?.code;
  const text = segments.map((segment) => segment.text).join("");
  const named = request.language === "auto" && code === "zh" ? chineseScript(text) : code;
  const decoded = decodeTranscript({ language: named ?? "und", segments }, request.output_format, false, NAME);
  return { ...decoded, language: named };
}

/** Say what to change, but never repeat the server's own text. */
function throwLemonadeError(body: unknown, status: number, model: string): never {
  const failure = z.object({ error: z.object({ code: z.string() }) }).safeParse(body);
  if (failure.success && failure.data.error.code === "model_not_found")
    throwBackendError(
      { message: `Lemonade has no model named ${model}. Choose another in Speech-to-text settings.` },
      status,
    );
  throwBackendError(status === 413 ? { message: "The audio is too large for Lemonade." } : {}, status);
}
