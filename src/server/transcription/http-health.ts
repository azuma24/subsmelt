// Health and log calls to the Whisper backend: cheap, short-timeout requests
// used to check reachability before committing to a (possibly long)
// transcription call.

import type { BackendHealthResponse, TranscriptionSettings } from "./types.js";
import { fetchScribeCrateHealth } from "./scribecrate.js";
import {
  fetchJsonWithTimeout,
  fetchWithTimeout,
  normalizeTranscriptionBackendUrl,
  SHORT_REQUEST_TIMEOUT_MS,
  throwBackendError,
  transcriptionAuthHeaders,
} from "./http-shared.js";

export function configuredHealth(
  settings: TranscriptionSettings,
  model?: string,
  signal?: AbortSignal,
): Promise<BackendHealthResponse> {
  const check = settings.transcription_provider === "scribecrate" ? fetchScribeCrateHealth : fetchTranscriptionHealth;
  return check(settings.transcription_backend_url ?? "", model, settings.transcription_backend_token, signal);
}

export async function fetchTranscriptionHealth(
  backendUrl: string,
  model?: string,
  token?: string,
  signal?: AbortSignal,
): Promise<BackendHealthResponse> {
  const url = normalizeTranscriptionBackendUrl(backendUrl);
  if (!url) throw new Error("Transcription backend URL is not configured");
  const qs = model ? `?${new URLSearchParams({ model }).toString()}` : "";
  const { response, body } = await fetchJsonWithTimeout(
    `${url}/health${qs}`,
    {
      headers: { ...transcriptionAuthHeaders(token) },
      signal,
    },
    SHORT_REQUEST_TIMEOUT_MS,
    "Transcription backend health check",
  );
  if (!response.ok) throwBackendError(body, response.status);
  return body as BackendHealthResponse;
}

/** Tail the Whisper backend's own log file.
 *
 * The backend writes to a file on its host, which for a Windows service or the
 * GUI's console-less child process is otherwise unreachable — you had to be at
 * the machine to read it. Authenticated on the backend side (log lines carry
 * media paths), so the token is required like the other gated routes. */
export async function fetchTranscriptionLogs(backendUrl: string, lines: number, token?: string): Promise<unknown> {
  const url = normalizeTranscriptionBackendUrl(backendUrl);
  if (!url) throw new Error("Transcription backend URL is not configured");
  const qs = `?${new URLSearchParams({ lines: String(lines) }).toString()}`;
  const response = await fetchWithTimeout(
    `${url}/logs${qs}`,
    {
      headers: { ...transcriptionAuthHeaders(token) },
    },
    SHORT_REQUEST_TIMEOUT_MS,
    "Transcription backend log fetch",
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throwBackendError(body, response.status);
  return body;
}
