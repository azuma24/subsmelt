import { transcriptionProvider, type TranscriptionProvider } from "../../shared/transcription.js";
import { speechConnection } from "../speech-settings.js";
import { fetchTranscriptionHealth, fetchTranscriptionLogs } from "./http-health.js";
import {
  deleteBackendModel,
  downloadBackendModel,
  listBackendModels,
  requestBackendModelDownloadOperation,
} from "./http-models.js";
import { normalizeTranscriptionBackendUrl } from "./http-shared.js";
import { transcribeFileWithBackendUpload, type FileUploadOptions } from "./http-upload.js";
import { fetchLemonadeHealth } from "./lemonade.js";
import { fetchScribeCrateHealth } from "./scribecrate.js";
import type { BackendTranscriptionRequest, DownloadBackendModelOptions } from "./types.js";

const healthChecks = {
  whisper: fetchTranscriptionHealth,
  scribecrate: fetchScribeCrateHealth,
  lemonade: fetchLemonadeHealth,
};

// Bind one settings snapshot to the protocol that owns its credentials. Only
// Settings may probe an inactive connection. Jobs always use the active pair.
export function transcriptionBackend(settings: Record<string, string>, probe?: TranscriptionProvider) {
  const id = probe ?? transcriptionProvider(settings.transcription_provider);
  const { server, secret } = speechConnection(id);
  const url = normalizeTranscriptionBackendUrl((probe ? settings[server] : settings.transcription_backend_url) ?? "");
  const token = probe ? settings[secret] : settings.transcription_backend_token;
  const check = healthChecks[id];
  return {
    id,
    url,
    health: (model?: string, signal?: AbortSignal) => check(url, model, token, signal),
    transcribe: (
      request: BackendTranscriptionRequest,
      file: string,
      options: Omit<FileUploadOptions, "token" | "provider">,
    ) => transcribeFileWithBackendUpload(url, request, file, { ...options, token, provider: id }),
    logs: id === "whisper" ? (lines: number) => fetchTranscriptionLogs(url, lines, token) : undefined,
    models:
      id === "whisper"
        ? {
            list: () => listBackendModels(url, token),
            download: (model: string, onProgress: DownloadBackendModelOptions["onProgress"]) =>
              downloadBackendModel(url, model, { token, onProgress }),
            operation: (operation: string, cancel: boolean) =>
              requestBackendModelDownloadOperation(url, operation, token, cancel),
            remove: (model: string) => deleteBackendModel(url, model, token),
          }
        : undefined,
  };
}

export type TranscriptionBackend = ReturnType<typeof transcriptionBackend>;
