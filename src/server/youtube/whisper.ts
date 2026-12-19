import { getAllSettings } from "../config.js";
import { getTranscriptionBackendUrl, NoSpeechError, runTranscriptionAttempt } from "../transcription/runtime.js";
import { asWhisperOutage, BACKEND_LOSS_LIMIT, ensureWhisperAnswers } from "../transcription/backend-wait.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import type { TranscribeRequest, TranscribeResult } from "./subtitles.js";

export const BACKEND_MISSING_REASON = "Transcription waits for a backend";
export const BACKEND_UNREACHABLE_REASON = "Transcription waits for the backend, which cannot be reached";
const BACKEND_LOST_REASON = "Transcription waits for the backend, which went away during the run";
/** The reasons a video keeps while it waits for the Whisper backend. */
export const BACKEND_WAIT_REASONS = [BACKEND_UNREACHABLE_REASON, BACKEND_LOST_REASON];

/** The subtitle step cannot run yet; the video keeps its place and attempts. */
export class NotYetError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "NotYetError";
  }
}

/**
 * The backend is off, away, busy or refuses the token; the video waits for it
 * like any other NotYetError. `lostTheRun` says the backend went away after
 * the health check passed, which counts toward the video's loss cap.
 */
export class BackendUnreachableError extends NotYetError {
  constructor(
    readonly outage: DependencyUnavailableError,
    readonly lostTheRun = false,
  ) {
    super(lostTheRun ? BACKEND_LOST_REASON : BACKEND_UNREACHABLE_REASON);
    this.name = "BackendUnreachableError";
  }
}

/** The backend went away during this video's run BACKEND_LOSS_LIMIT times: the video fails with the cause. */
export class BackendLostTooOftenError extends Error {
  constructor(readonly outage: DependencyUnavailableError) {
    super(
      `The Whisper backend went away ${BACKEND_LOSS_LIMIT} times while transcribing this video: ${outage.message}`,
      {
        cause: outage,
      },
    );
    this.name = "BackendLostTooOftenError";
  }
}

/** Whisper heard nothing in the media, so another run would hear nothing too. */
export function isNoSpeechError(error: unknown): boolean {
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof NoSpeechError) return true;
  }
  return false;
}

/** A run that lost the backend waits for it; a busy backend lost nothing of this video's. */
function waitIfUnreachable(error: unknown): void {
  const outage = asWhisperOutage(error);
  if (outage) throw new BackendUnreachableError(outage, outage.waitCause !== "busy");
}

export function transcriptionReady(settings = getAllSettings()): boolean {
  return settings.transcription_enabled === "1" && Boolean(getTranscriptionBackendUrl(settings));
}

/** Whisper through the app's own transcription path. */
export async function transcribeWithWhisper(
  req: TranscribeRequest,
  onProgress: (pct: number) => void,
): Promise<TranscribeResult> {
  const settings = getAllSettings();
  if (!transcriptionReady(settings)) throw new NotYetError(BACKEND_MISSING_REASON);
  // Asked first, so a backend that is off costs no packed audio and no failed row in the transcription history.
  await ensureWhisperAnswers(getTranscriptionBackendUrl(settings), settings.transcription_backend_token).catch(
    (error: unknown) => {
      throw error instanceof DependencyUnavailableError ? new BackendUnreachableError(error) : error;
    },
  );
  const { result, outputPath, model } = await runTranscriptionAttempt({
    videoPath: req.mediaPath,
    postAction: "transcribe_only",
    overrides: { language: req.language },
    settings,
    onProgress,
  }).catch((error: unknown) => {
    waitIfUnreachable(error);
    throw error;
  });
  return {
    outputPath,
    model,
    language: typeof result.language === "string" && result.language ? result.language : null,
  };
}
