// Health and log calls to the Whisper backend: cheap, short-timeout requests
// used to check reachability before committing to a (possibly long)
// transcription call.

import type { BackendHealthResponse } from "./types.js";
import {
  fetchJsonWithTimeout,
  fetchWithTimeout,
  normalizeTranscriptionBackendUrl,
  SHORT_REQUEST_TIMEOUT_MS,
  throwBackendError,
  transcriptionAuthHeaders,
} from "./http-shared.js";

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
      redirect: "error",
    },
    SHORT_REQUEST_TIMEOUT_MS,
    "Transcription backend health check",
  );
  if (response.status === 401 || response.status === 403) return { ok: false, tokenAccepted: false };
  if (!response.ok) throwBackendError(body, response.status);
  // ScribeCrate also serves /health, but that public liveness response
  // cannot authorize an upload using SubSmelt's native protocol.
  const health = body as BackendHealthResponse | null;
  if (
    !health ||
    typeof health !== "object" ||
    health.ok === false ||
    (health.service !== undefined && health.service !== "subsmelt-whisper") ||
    (health.status === "ok" && "model" in health && !health.capabilities) ||
    !(health.ok === true || health.status === "ok" || health.service === "subsmelt-whisper" || health.capabilities)
  ) {
    throw new Error("Invalid SubSmelt health response. Check the backend URL and selected service.");
  }
  return health;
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
