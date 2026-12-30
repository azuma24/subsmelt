import type { WaitCause } from "../../shared/dependency-wait.js";
import { getAllSettings } from "../config.js";
import { DependencyUnavailableError, outageMessage, transportWaitCause } from "../dependency-unavailable.js";
import { type AskResult, DependencyWait } from "../dependency-wait.js";
import { configuredHealth } from "./http-health.js";
import type { TranscriptionSettings } from "./types.js";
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
  settings: TranscriptionSettings,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const health = await configuredHealth(settings, undefined, signal);
    if (health.tokenAccepted === false)
      throw new DependencyUnavailableError(TOKEN_REJECTED_MESSAGE, { dependency: "whisper", waitCause: "auth" });
    // Keep the model that actually ran in history. The API's whisper-1
    // request field is a fixed compatibility alias.
    if (settings.transcription_provider === "scribecrate") return health.capabilities?.models?.[0];
  } catch (error) {
    const outage = signal?.aborted ? null : asWhisperOutage(error);
    // Legacy Whisper servers may lack health checks. ScribeCrate always has a model list.
    if (outage || signal?.aborted || settings.transcription_provider === "scribecrate") throw outage ?? error;
  }
}

async function askBackend(): Promise<AskResult> {
  const settings = getAllSettings();
  const backendUrl = (settings.transcription_backend_url || "").replace(/\/+$/, "");
  if (settings.transcription_enabled !== "1" || !backendUrl) return { answered: true };
  try {
    await ensureBackendAnswers(settings);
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
