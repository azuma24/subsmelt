import type { WaitCause } from "../../shared/dependency-wait.js";
import { getAllSettings } from "../config.js";
import { DependencyUnavailableError, outageMessage, transportWaitCause } from "../dependency-unavailable.js";
import { type AskResult, DependencyWait } from "../dependency-wait.js";
import { transcriptionBackend, type TranscriptionBackend } from "./backend.js";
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

/** Check the configured server and its credentials before sending media. */
export async function ensureBackendAnswers(
  backend: TranscriptionBackend,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const health = await backend.health(undefined, signal);
    if (health.tokenAccepted === false)
      throw new DependencyUnavailableError(TOKEN_REJECTED_MESSAGE, { dependency: "whisper", waitCause: "auth" });
    // Keep the model that actually ran in history. The API's whisper-1
    // request field is a fixed compatibility alias.
    if (backend.id === "scribecrate") return health.capabilities?.models?.[0];
  } catch (error) {
    const outage = signal?.aborted ? null : asWhisperOutage(error);
    // The original native service had no health route. Only an absent
    // route is compatible, never a response from a different service.
    const status = (error as { backendStatus?: number })?.backendStatus;
    if (!signal?.aborted && backend.id === "whisper" && (status === 404 || status === 405)) return;
    throw outage ?? error;
  }
}

async function askBackend(): Promise<AskResult> {
  const settings = getAllSettings();
  const backend = transcriptionBackend(settings);
  if (settings.transcription_enabled !== "1" || !backend.url) return { answered: true };
  try {
    await ensureBackendAnswers(backend);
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
