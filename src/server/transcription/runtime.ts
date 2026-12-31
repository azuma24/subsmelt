import path from "node:path";
import fs from "node:fs";
import { getAllSettings, preferredChinese } from "../config.js";
import { MEDIA_DIR } from "../scanner.js";
import {
  assertAudioStreamIndex,
  buildTranscriptionRequest,
  localTranscriptionOutputPath,
  transcribeTimeoutSeconds,
  normalizeTranscriptionBackendUrl,
  type TranscribeStreamingOptions,
  type TranscriptionOverrides,
  type TranscribePostAction,
  type BackendTranscriptionRequest,
  type BackendTranscriptionResponse,
  type TranscriptionOutputFormat,
} from "../transcription-client.js";
import {
  NO_SPEECH_SUMMARY,
  noSpeechVideos,
  summarizeTranscriptionError,
  transcriptionHistory,
} from "../transcription-history.js";
import { transcriptionBackend, type TranscriptionBackend } from "./backend.js";
import { ensureBackendAnswers } from "./backend-wait.js";
import { broadcast } from "../sse.js";
import { findAnyCase } from "../output-names.js";
import { standardLangCode } from "../language-codes.js";
import { correctSubtitleFile, correctionsForFile } from "../corrections.js";
import { contentSha, markTranscribed } from "../transcript-marks.js";
import { logger } from "../logger.js";
import { describeCorrections, splitChecked } from "../../shared/corrections.js";
import type { TranscriptionHistoryEntry, TranscriptionTimings } from "../../shared/transcription.js";
import { startHeldQueue } from "../queue.js";
import { translationHoldsGpu, waitUntilTranscriptionMayStart } from "../gpu-gate.js";
import { beginTranscriptionRun, endTranscriptionRun, holdGpuForAbandonedRun } from "./in-flight.js";
import { errorMessage } from "../errors.js";
import { publishSubtitleSidecar, stageSubtitleSidecar } from "../embedded-subtitles.js";
import { forgetCleanup } from "../cleanup-records.js";
import { assertSubtitleIntakeStillMissing } from "../subtitle-intake.js";
import { assertNotHeld } from "../folder-move-lock.js";
import { probeMediaSeconds } from "./audio-tracks.js";
import { createTranscript, transcriptConflict } from "../shared-files.js";
import { fixDocument, qualityFormat } from "../translator/quality-file.js";
import { languageKey } from "../youtube/subtitle-routes.js";

const MAX_SUBTITLE_BYTES = 50 * 1024 * 1024; // 50 MB cap for written subtitle content

// ======== Speech-to-text / transcription ========
export function getTranscriptionBackendUrl(settings = getAllSettings()): string {
  return normalizeTranscriptionBackendUrl(settings.transcription_backend_url ?? "");
}

// --- Shared transcription concurrency gate ---
// A minimal async semaphore so every transcription (the work queue's and the
// YouTube worker's) stays within one limit. The limit is re-read at each
// acquire and release, so a changed limit takes effect without a restart.
// Waiters are admitted FIFO, and a release always follows an acquire via
// try/finally.
//
// One at a time: there is one GPU backend. The parallel path stays for when a
// higher limit returns (docs/TODO.md).
let maxConcurrentTranscriptions = 1;

export function transcriptionMaxConcurrent(): number {
  return maxConcurrentTranscriptions;
}

/** No setting raises the limit now, so tests set it to reach the parallel path. */
export function setTranscriptionMaxConcurrentForTests(limit: number): void {
  maxConcurrentTranscriptions = limit;
}

let transcriptionActive = 0;
const transcriptionWaiters: Array<() => void> = [];

function admitTranscriptionWaiters(): void {
  // Each waiter callback increments `transcriptionActive` itself, so the bound is re-checked every iteration.
  const limit = transcriptionMaxConcurrent();
  while (transcriptionActive < limit && transcriptionWaiters.length > 0) transcriptionWaiters.shift()?.();
}

function acquireTranscriptionSlot(signal: AbortSignal): Promise<void> {
  // A raised limit lets the runs already waiting in before this one.
  admitTranscriptionWaiters();
  if (transcriptionActive < transcriptionMaxConcurrent() && transcriptionWaiters.length === 0) {
    transcriptionActive += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const admit = () => {
      signal.removeEventListener("abort", onAbort);
      transcriptionActive += 1;
      resolve();
    };
    const onAbort = () => {
      transcriptionWaiters.splice(transcriptionWaiters.indexOf(admit), 1);
      reject(new Error("Transcription cancelled"));
    };
    if (signal.aborted) return reject(new Error("Transcription cancelled"));
    transcriptionWaiters.push(admit);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseTranscriptionSlot(): void {
  transcriptionActive = Math.max(0, transcriptionActive - 1);
  admitTranscriptionWaiters();
}

async function withTranscriptionSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  await acquireTranscriptionSlot(signal);
  try {
    return await fn();
  } finally {
    releaseTranscriptionSlot();
  }
}

/**
 * Holds a run until the GPU is free of translation (gpu_shared): the queue's,
 * and a Convert batch's when convert_gpu_shared is on. Tells the page why the
 * run has not started. The YouTube worker checks the same rule before
 * it calls in, so its runs rarely wait here.
 */
export function waitForGpu(runId: string, signal: AbortSignal): Promise<void> {
  return waitUntilTranscriptionMayStart(translationHoldsGpu, signal, () => {
    broadcast("transcription:progress", { path: runId, phase: "waiting_for_gpu" });
  });
}

/**
 * Ends a run's registration. A run the app gave up on may still be busy on the
 * backend, so the GPU gate keeps counting it for a while; either way a
 * translation start the gate held back gets another look.
 */
function settleTranscriptionRun(runId: string, controller: AbortController, abandoned: boolean): void {
  endTranscriptionRun(runId, controller);
  if (abandoned) holdGpuForAbandonedRun(startHeldQueue);
  else startHeldQueue();
}

/** A cancel or a timeout: the app let go of a run the backend may still be working on. */
function isAbandonedRun(error: unknown, controller: AbortController): boolean {
  if (controller.signal.aborted) return true;
  for (let cause: unknown = error; cause; cause = cause instanceof Error ? cause.cause : undefined) {
    const message = cause instanceof Error ? errorMessage(cause) : String(cause);
    if (/timed out/i.test(message)) return true;
  }
  return false;
}

/** One transcription as withTranscriptionRun hands it to its caller. */
export interface TranscriptionRun {
  /** Aborted by the caller's signal, POST /api/transcribe/cancel or cancel-all. */
  readonly controller: AbortController;
  readonly timingsMs: TranscriptionTimings;
  /** Takes a transcription slot, waits until the shared GPU is free, then calls `call` with the slot held. */
  withGpu<T>(call: () => Promise<T>): Promise<T>;
  /** From here the backend may stay busy after the app lets go, so a cancel or timeout keeps the GPU counted. */
  markReachedBackend(): void;
}

/**
 * Runs one transcription the way every entry point must: registered under
 * `runId` (one run per input, cancellable), counted against
 * the concurrency limit, held behind translation on a shared GPU, and
 * settled at the end so a translation start the GPU gate held back gets
 * another look.
 */
export async function withTranscriptionRun<T>(
  runId: string,
  signal: AbortSignal | undefined,
  body: (run: TranscriptionRun) => Promise<T>,
): Promise<T> {
  assertNotHeld(runId);
  const controller = beginTranscriptionRun(runId);
  const onCallerAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", onCallerAbort, { once: true });
  let reachedBackend = false;
  let abandoned = false;
  const run: TranscriptionRun = {
    controller,
    timingsMs: {},
    withGpu: (call) => {
      const started = performance.now();
      return withTranscriptionSlot(controller.signal, async () => {
        try {
          await waitForGpu(runId, controller.signal);
        } finally {
          run.timingsMs.gpuWait = Math.round(performance.now() - started);
        }
        return call();
      });
    },
    markReachedBackend: () => {
      reachedBackend = true;
    },
  };
  try {
    return await body(run);
  } catch (error) {
    abandoned = reachedBackend && isAbandonedRun(error, controller);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onCallerAbort);
    settleTranscriptionRun(runId, controller, abandoned);
  }
}

async function transcribeRelayingProgress(
  backend: TranscriptionBackend,
  request: BackendTranscriptionRequest,
  videoPath: string,
  run: TranscriptionRun,
  timeoutSeconds: number,
  observations: {
    onProgress?: (pct: number) => void;
    onSegment?: TranscribeStreamingOptions["onSegment"];
    onMetrics: NonNullable<TranscribeStreamingOptions["onMetrics"]>;
    audioOnlyUpload: boolean;
    onUploadPrepared: (bytes: number, audioOnly: boolean) => void;
  },
) {
  return backend.transcribe(request, videoPath, {
    timeoutSeconds,
    signal: run.controller.signal,
    onSegment: observations.onSegment,
    onProgress({ pct, processedSeconds, totalSeconds }) {
      broadcast("transcription:progress", { path: videoPath, pct, processedSeconds, totalSeconds });
      observations.onProgress?.(pct);
    },
    onPhase(phase) {
      broadcast("transcription:progress", { path: videoPath, phase });
    },
    onMetrics: observations.onMetrics,
    audioOnlyUpload: observations.audioOnlyUpload,
    onUploadPrepared(bytes, audioOnly) {
      observations.onUploadPrepared(bytes, audioOnly);
      run.markReachedBackend();
    },
  });
}

function isCancellationError(error: unknown): boolean {
  const message = error instanceof Error ? errorMessage(error) : String(error ?? "");
  return /Transcription cancelled/i.test(message);
}

// Extract per-run transcription overrides from a request body. Only string
// values are taken; empty/missing fields are dropped so buildTranscriptionRequest
// falls through to Settings.
export function overridesFromBody(body: unknown): TranscriptionOverrides | undefined {
  if (!body || typeof body !== "object") return undefined;
  const b = body as Record<string, unknown>;
  if (b.audioStreamIndex !== undefined) assertAudioStreamIndex(b.audioStreamIndex);
  const pick = (k: string): string | undefined => (typeof b[k] === "string" && b[k] ? (b[k] as string) : undefined);
  const ov: TranscriptionOverrides = {
    ...(pick("model") ? { model: pick("model") } : {}),
    ...(pick("language") ? { language: pick("language") } : {}),
    ...(pick("device") ? { device: pick("device") } : {}),
    ...(pick("computeType") ? { compute_type: pick("computeType") } : {}),
    ...(typeof b.audioStreamIndex === "number" ? { audio_stream_index: b.audioStreamIndex } : {}),
    ...(typeof b.audioOnlyUpload === "boolean" ? { audio_only_upload: b.audioOnlyUpload } : {}),
    ...(typeof b.forceRecognition === "boolean" ? { force_recognition: b.forceRecognition } : {}),
  };
  return Object.keys(ov).length ? ov : undefined;
}

/** A run that found nothing to transcribe: silence, music, or VAD removed it all. */
export class NoSpeechError extends Error {
  readonly noSpeech = true;
  constructor() {
    super(NO_SPEECH_SUMMARY);
    this.name = "NoSpeechError";
  }
}

/** True when the run produced no transcript: the backend reports zero segments or blank content. */
function foundNoSpeech(result: BackendTranscriptionResponse): boolean {
  return result.segments === 0 || (typeof result.content === "string" && !result.content.trim());
}

// The language the backend reports ends up in a file name, so only a plain
// code is taken (en, yue, ko-KR); anything else keeps the name the transcript
// was written with.
const REPORTED_LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/**
 * Where a transcript belongs once its language is known: named with the
 * standard code (Movie.eng.srt), whether the language was set ("en") or
 * detected. Null keeps the name it was written with: no usable language, or a
 * subtitle already there under the standard name that the user did not agree
 * to overwrite.
 */
function languageNamedPath(
  videoPath: string,
  requested: string,
  detected: string | undefined,
  format: TranscriptionOutputFormat,
  mayOverwrite: (named: string) => boolean,
): string | null {
  const language = requested === "auto" ? detected : requested;
  if (!language || !REPORTED_LANGUAGE.test(language)) return null;
  const named = localTranscriptionOutputPath(videoPath, standardLangCode(language, preferredChinese()), format);
  if (path.dirname(named) !== path.dirname(videoPath)) return null;
  if (findAnyCase(named) && !mayOverwrite(named)) return null;
  return named;
}

export interface TranscriptionAttemptOptions {
  videoPath: string;
  postAction: TranscribePostAction;
  outputFormat?: TranscriptionOutputFormat;
  overrides?: TranscriptionOverrides;
  settings?: Record<string, string>;
  onProgress?: (pct: number) => void;
  onSegment?: TranscribeStreamingOptions["onSegment"];
  /** Aborting it cancels the run, as POST /api/transcribe/cancel does. */
  signal?: AbortSignal;
  /**
   * The user confirmed replacing existing subtitles, so the transcript takes
   * the standard name even when a file is already there. Scans and other
   * unattended runs leave it off and never replace a subtitle.
   */
  overwrite?: boolean;
  replaces?: (named: string) => boolean;
  /** Told the corrected bytes a path is about to hold, before they are there. */
  onWrite?: (written: { path: string; sha256: string }) => void;
  forceRecognition?: boolean;
  /** An unattended intake may only publish while this revision still lacks a sidecar. */
  subtitleIntakeRevision?: string;
}

export async function runTranscriptionAttempt(opts: TranscriptionAttemptOptions) {
  const settings = opts.settings || getAllSettings();
  const backend = transcriptionBackend(settings);
  if (settings.transcription_enabled !== "1") throw new Error("Speech-to-text is disabled in settings");
  if (!backend.url) throw new Error("Transcription backend URL is not configured");

  const request = buildTranscriptionRequest({
    videoPath: opts.videoPath,
    mediaDir: MEDIA_DIR,
    settings,
    outputFormat: opts.outputFormat,
    postAction: opts.postAction,
    overrides:
      opts.forceRecognition === undefined
        ? opts.overrides
        : { ...opts.overrides, force_recognition: opts.forceRecognition },
  });
  const outputPath = localTranscriptionOutputPath(opts.videoPath, request.language, request.output_format);
  // The check and upload share one connection and cancellation signal.
  // A rejected key or offline server must not create a failed file attempt.
  return withTranscriptionRun(opts.videoPath, opts.signal, async (run) => {
    const serverModel = await ensureBackendAnswers(backend, run.controller.signal);
    run.controller.signal.throwIfAborted();
    return new TranscriptionAttempt({ opts, settings, backend, serverModel, request, outputPath, run }).perform();
  });
}

interface AttemptContext {
  opts: TranscriptionAttemptOptions;
  settings: Record<string, string>;
  backend: TranscriptionBackend;
  serverModel?: string;
  request: BackendTranscriptionRequest;
  /** Where the transcript goes when its language gives it no standard name. */
  outputPath: string;
  run: TranscriptionRun;
}

/** One recorded attempt: its history entry, the metrics the backend reports, and how it ended. */
class TranscriptionAttempt {
  private readonly audioOnlyUpload: boolean;
  private readonly entry: TranscriptionHistoryEntry;
  private checkpointHit: boolean | undefined;
  private uploadedBytes: number | undefined;
  private audioOnlyUploaded: boolean | undefined;
  private publishStarted: number | undefined;

  constructor(private readonly ctx: AttemptContext) {
    const { opts, settings, request, outputPath } = ctx;
    this.audioOnlyUpload = opts.overrides?.audio_only_upload ?? settings.transcription_audio_only_upload === "1";
    this.entry = transcriptionHistory.startAttempt({
      // Store the local SubSmelt media path so history retries re-run through
      // MEDIA_DIR validation.
      inputPath: opts.videoPath,
      outputPath,
      model: ctx.serverModel ?? request.model,
      provider: ctx.backend.id,
      language: request.language,
      outputFormat: request.output_format,
      postAction: request.post_action,
      subtitleQuality: request.subtitle_quality,
      advancedOptions: request.advanced_options,
      device: request.device,
      computeType: request.compute_type,
      overwrite: opts.overwrite === true,
      audioStreamIndex: request.audio_stream_index,
      audioOnlyUpload: this.audioOnlyUpload,
      forceRecognition: request.force_recognition,
    });
  }

  async perform() {
    try {
      const result = await this.recognize();
      this.publishStarted = performance.now();
      if (foundNoSpeech(result)) throw new NoSpeechError();
      const finalPath = await this.publish(result);
      return this.succeed(result, finalPath);
    } catch (error: unknown) {
      throw this.fail(error);
    }
  }

  private stopPublishClock(): void {
    if (this.publishStarted === undefined) return;
    this.ctx.run.timingsMs.publish = Math.round(performance.now() - this.publishStarted);
  }

  private get metrics() {
    const { checkpointHit, uploadedBytes, audioOnlyUploaded } = this;
    return { timingsMs: this.ctx.run.timingsMs, checkpointHit, uploadedBytes, audioOnlyUploaded };
  }

  private async recognize(): Promise<BackendTranscriptionResponse> {
    const { opts, request, run } = this.ctx;
    const intakeRevision = opts.subtitleIntakeRevision;
    const timeoutSeconds = transcribeTimeoutSeconds(await probeMediaSeconds(opts.videoPath));
    // A translation batch on a shared GPU finishes first, and the backend's
    // preflight waits with it: it measures free VRAM, which the batch's model holds.
    return run.withGpu(async () => {
      if (intakeRevision !== undefined) await assertSubtitleIntakeStillMissing(opts.videoPath, intakeRevision);
      return transcribeRelayingProgress(this.ctx.backend, request, opts.videoPath, run, timeoutSeconds, {
        onProgress: opts.onProgress,
        onSegment: opts.onSegment,
        audioOnlyUpload: this.audioOnlyUpload,
        onMetrics: (metrics) => {
          Object.assign(run.timingsMs, metrics.timingsMs);
          this.checkpointHit = metrics.checkpointHit ?? this.checkpointHit;
        },
        onUploadPrepared: (bytes, audioOnly) => {
          this.uploadedBytes = bytes;
          this.audioOnlyUploaded = audioOnly;
        },
      });
    });
  }

  /** Writes the transcript where it belongs and corrects it; returns where that is. */
  private async publish(result: BackendTranscriptionResponse): Promise<string> {
    const { opts, settings, request, run } = this.ctx;
    // Named with the standard code of its language (Movie.eng.srt), the one Whisper
    // was given or the one it detected, unless a subtitle is already there under
    // it and the user did not confirm an overwrite.
    const mayOverwrite = (file: string) => opts.overwrite === true || opts.replaces?.(file) === true;
    const namedPath = languageNamedPath(
      opts.videoPath,
      request.language,
      result.language,
      request.output_format,
      mayOverwrite,
    );
    const finalPath = namedPath ?? this.ctx.outputPath;
    const content = publishableContent(result, finalPath, request.language);
    const intakeRevision = opts.subtitleIntakeRevision;
    if (intakeRevision !== undefined) {
      await publishSubtitleSidecar(
        opts.videoPath,
        intakeRevision,
        finalPath,
        content,
        run.controller.signal,
        async (staged) => {
          applyTranscriptCorrections(staged, settings.correction_rule_sets, finalPath);
          await assertSubtitleIntakeStillMissing(opts.videoPath, intakeRevision);
          opts.onWrite?.({ path: finalPath, sha256: contentSha(fs.readFileSync(staged)) });
        },
      );
    } else {
      await stageSubtitleSidecar(finalPath, content, async (staged) => {
        applyTranscriptCorrections(staged, settings.correction_rule_sets, finalPath);
        run.controller.signal.throwIfAborted();
        const replace = fs.existsSync(finalPath);
        if (replace ? !mayOverwrite(finalPath) : findAnyCase(finalPath)) throw transcriptConflict(finalPath);
        opts.onWrite?.({ path: finalPath, sha256: contentSha(fs.readFileSync(staged)) });
        forgetCleanup(finalPath);
        if (replace) await fs.promises.rename(staged, finalPath);
        else await createTranscript(staged, finalPath);
      });
    }
    markTranscribed(finalPath);
    return finalPath;
  }

  private succeed(result: BackendTranscriptionResponse, finalPath: string) {
    const { opts, request } = this.ctx;
    this.stopPublishClock();
    const startedAtMs = Date.parse(this.entry.startedAt);
    const durationSeconds =
      typeof result.duration_seconds === "number"
        ? result.duration_seconds
        : Number.isFinite(startedAtMs)
          ? Math.max(0, (Date.now() - startedAtMs) / 1000)
          : null;
    if (request.audio_stream_index === undefined) noSpeechVideos.clear(opts.videoPath);
    const metrics = this.metrics;
    transcriptionHistory.finishAttempt(this.entry.id, {
      status: "succeeded",
      finishedAt: new Date().toISOString(),
      durationSeconds,
      outputPath: finalPath,
      ...metrics,
    });
    broadcast("transcription:progress", { path: opts.videoPath, pct: 100, done: true });
    return {
      attemptId: this.entry.id,
      result,
      outputPath: finalPath,
      provider: this.ctx.backend.id,
      model: this.entry.model,
      ...metrics,
    };
  }

  /** Records how the attempt failed and returns the error to throw. */
  private fail(error: unknown): unknown {
    const { opts, request, run } = this.ctx;
    this.stopPublishClock();
    if (error instanceof NoSpeechError) {
      // Not retried by scans: the video stays silent until it changes.
      if (request.audio_stream_index === undefined) noSpeechVideos.mark(opts.videoPath);
      this.finishFailed("failed", NO_SPEECH_SUMMARY);
      broadcast("transcription:progress", { path: opts.videoPath, error: true, noSpeech: true });
      return error;
    }
    const cancelled = isCancellationError(error) || run.controller.signal.aborted;
    const summary = summarizeTranscriptionError(error, MEDIA_DIR);
    this.finishFailed(cancelled ? "cancelled" : "failed", cancelled ? "Transcription cancelled" : summary);
    // A cancel is not a failure: broadcast {cancelled:true} WITHOUT error so the
    // client renders "cancelled" rather than an error state. Real failures still
    // carry error:true.
    broadcast(
      "transcription:progress",
      cancelled ? { path: opts.videoPath, cancelled: true } : { path: opts.videoPath, error: true },
    );
    // The cause keeps the full message, so withTranscriptionRun still sees a timeout the summary cut off.
    const rethrown = new Error(cancelled ? "Transcription cancelled" : summary, { cause: error });
    // Preserve the backend HTTP status so the route can still map a 5xx upstream
    // failure to 502 even though we summarize the message here.
    const carried = (error as { backendStatus?: number } | null)?.backendStatus;
    if (typeof carried === "number") (rethrown as Error & { backendStatus?: number }).backendStatus = carried;
    return rethrown;
  }

  private finishFailed(status: "failed" | "cancelled", errorSummary: string): void {
    transcriptionHistory.finishAttempt(this.entry.id, {
      status,
      finishedAt: new Date().toISOString(),
      errorSummary,
      ...this.metrics,
    });
  }
}

/** The transcript text, once it is known to be there and small enough to write. */
function publishableContent(result: BackendTranscriptionResponse, destination: string, requested: string): string {
  if (typeof result.content !== "string") {
    throw new Error("Transcription backend returned no subtitle content");
  }
  const contentBytes = Buffer.byteLength(result.content, "utf-8");
  if (contentBytes > MAX_SUBTITLE_BYTES) {
    throw new Error(`Subtitle content too large (${contentBytes} bytes, max ${MAX_SUBTITLE_BYTES})`);
  }
  // The backend wraps at a universal 42 characters. Only now is the spoken
  // language known for auto-detect. Use the same word boundaries as Quality Fix
  // without retiming speech or changing a transcript that already fits.
  const format = qualityFormat(destination);
  const language = requested === "auto" ? result.language : requested;
  if (format && language && REPORTED_LANGUAGE.test(language)) {
    const { output, fixed } = fixDocument(result.content, format, ["long_line"], languageKey(language));
    if (fixed > 0 && Buffer.byteLength(output) <= MAX_SUBTITLE_BYTES) return output;
  }
  return result.content;
}

/**
 * Source-stage subtitle corrections on a fresh transcript, so the file on disk
 * says "Sereniti" even when it is never translated. Never fails the
 * transcription: a rule problem is logged and the transcript kept as Whisper
 * wrote it (the translation still corrects it in memory).
 */
function applyTranscriptCorrections(transcriptPath: string, raw?: string, rulePath = transcriptPath): void {
  // Rules checked with the translator wait for the translation job, which has an LLM.
  const rules = splitChecked(correctionsForFile(rulePath, "source", [], raw)).plain;
  if (!rules.length) return;
  const name = path.basename(rulePath);
  const result = correctSubtitleFile(transcriptPath, rules);
  if (result.error) {
    logger.warn("system", `Transcript corrections not saved to ${name}: ${result.error}`);
    return;
  }
  if (!result.total) return;
  const details = describeCorrections(result.counts, rules);
  logger.info(
    "system",
    `Corrected ${result.total} term${result.total === 1 ? "" : "s"} in transcript ${name}: ${details
      .map((d) => `${d.find} → ${d.replace} ×${d.count}`)
      .join(", ")}`,
    undefined,
    { stage: "corrections", corrections: details },
  );
}
