import type { WaitCause } from "../../shared/dependency-wait.js";
import { getAllSettings } from "../config.js";
import { DependencyUnavailableError, outageMessage, transportWaitCause } from "../dependency-unavailable.js";
import { type AskResult, DependencyWait } from "../dependency-wait.js";
import { fetchTranscriptionHealth } from "./http-health.js";
import { RequestTimeoutError, TOKEN_REJECTED_MESSAGE } from "./http-shared.js";

/**
 * Why a transcription error says the backend is away rather than anything
 * about the file, or null. A request with no answer in time counts: a backend
 * that went to sleep answers nothing.
 */
export function whisperWaitCause(error: unknown): WaitCause | null {
  const transport = transportWaitCause(error);
  if (transport) return transport;
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof RequestTimeoutError) return "timeout";
  }
  return null;
}

/** `error` as the wait for the backend reads it, or null when it is about the file. */
export function asWhisperOutage(error: unknown): DependencyUnavailableError | null {
  if (error instanceof DependencyUnavailableError) return error;
  const waitCause = whisperWaitCause(error);
  if (!waitCause) return null;
  return new DependencyUnavailableError(outageMessage(error), { dependency: "whisper", waitCause, cause: error });
}

/**
 * Asks the backend's open /health, which also says whether it accepts the
 * token sent with it. Throws DependencyUnavailableError when the backend is
 * away or refuses the token, and nothing for any other answer.
 */
export async function ensureWhisperAnswers(
  backendUrl: string,
  token: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const health = await fetchTranscriptionHealth(backendUrl, undefined, token, signal);
    if (health.tokenAccepted === false)
      throw new DependencyUnavailableError(TOKEN_REJECTED_MESSAGE, { dependency: "whisper", waitCause: "auth" });
  } catch (error) {
    const outage = signal?.aborted ? null : asWhisperOutage(error);
    // Any other answer means the backend is there; the work itself then says what is wrong.
    if (outage || signal?.aborted) throw outage ?? error;
  }
}

async function askBackend(): Promise<AskResult> {
  const settings = getAllSettings();
  const backendUrl = (settings.transcription_backend_url || "").replace(/\/+$/, "");
  if (settings.transcription_enabled !== "1" || !backendUrl) return { answered: true };
  try {
    await ensureWhisperAnswers(backendUrl, settings.transcription_backend_token);
    return { answered: true };
  } catch (error) {
    const outage = asWhisperOutage(error);
    return outage ? { answered: false, cause: outage.waitCause, error: outageMessage(outage) } : { answered: true };
  }
}

/** Runs in a row of one file that may lose the backend after its check passed before the file fails instead of waiting again. */
export const BACKEND_LOSS_LIMIT = 3;

/** The wait for the Whisper backend that transcription work and the YouTube worker share. */
export const whisperWait = new DependencyWait("whisper", askBackend);
