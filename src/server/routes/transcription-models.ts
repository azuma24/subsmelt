import type { Express, Request, Response } from "express";
import { getAllSettings, getSetting } from "../config.js";
import {
  deleteBackendModel,
  downloadBackendModel,
  listBackendModels,
  ModelDownloadCancelledError,
  requestBackendModelDownloadOperation,
} from "../transcription-client.js";
import { logger } from "../logger.js";
import { broadcast } from "../sse.js";
import { getTranscriptionBackendUrl } from "../transcription/runtime.js";
import { errorMessage } from "../errors.js";

// ======== Whisper Model Manager (proxy to whisper backend) ========
// The browser never talks to the whisper backend directly (it may live on
// another host with no CORS). These routes forward to the configured backend,
// attaching the shared-secret token, and relay download progress to the client
// over the existing SSE channel (event "model:download") for consistency with
// transcription progress.
export function registerTranscriptionModelsRoutes(app: Express): void {
  app.use("/api/whisper/models", (_req, res, next) => {
    if (getSetting("transcription_provider") === "scribecrate")
      return res.status(409).json({ error: "ScribeCrate models are managed on the server." });
    next();
  });

  app.get("/api/whisper/models", async (_req, res) => {
    const settings = getAllSettings();
    const backendUrl = getTranscriptionBackendUrl(settings);
    if (!backendUrl) return res.status(400).json({ error: "Transcription backend URL is not configured" });
    try {
      const models = await listBackendModels(backendUrl, settings.transcription_backend_token);
      return res.json({ models });
    } catch (error) {
      return res.status(502).json({ error: errorMessage(error) || "Failed to list whisper models" });
    }
  });

  app.post("/api/whisper/models/download", async (req, res) => {
    const settings = getAllSettings();
    const backendUrl = getTranscriptionBackendUrl(settings);
    if (!backendUrl) return res.status(400).json({ error: "Transcription backend URL is not configured" });
    const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    if (!model) return res.status(400).json({ error: "model is required" });
    // Reject anything outside a safe charset before forwarding to the backend —
    // blocks "../" path traversal and other injection into the model name.
    if (!/^[A-Za-z0-9._-]+$/.test(model)) {
      return res.status(400).json({ error: "Invalid model name" });
    }

    try {
      const result = await downloadBackendModel(backendUrl, model, {
        token: settings.transcription_backend_token,
        onProgress: ({ pct, downloadedMb, totalMb }) => {
          broadcast("model:download", { model, pct, downloadedMb, totalMb });
        },
      });
      broadcast("model:download", { model, pct: 100, done: true, cachePath: result.cachePath });
      logger.info("system", `Downloaded whisper model ${model}${result.cachePath ? ` → ${result.cachePath}` : ""}`);
      return res.json(result);
    } catch (error) {
      const message = errorMessage(error) || "Whisper model download failed";
      if (error instanceof ModelDownloadCancelledError) {
        broadcast("model:download", { model, cancelled: true });
        return res.status(409).json({ error: message, code: "model_download_cancelled" });
      }
      broadcast("model:download", { model, error: true, message });
      logger.error("system", `Whisper model download failed for ${model}: ${message}`);
      return res.status(502).json({ error: message });
    }
  });

  const operation = async (req: Request, res: Response) => {
    const settings = getAllSettings();
    const backendUrl = getTranscriptionBackendUrl(settings);
    if (!backendUrl) return res.status(400).json({ error: "Transcription backend URL is not configured" });
    const operationId = req.params.operationId;
    if (typeof operationId !== "string" || !/^[a-f0-9]{32}$/.test(operationId)) {
      return res.status(400).json({ error: "Invalid model download ID" });
    }
    try {
      return res.json(
        await requestBackendModelDownloadOperation(
          backendUrl,
          operationId,
          settings.transcription_backend_token,
          req.method === "POST",
        ),
      );
    } catch (error) {
      const status = (error as { backendStatus?: number }).backendStatus === 404 ? 404 : 502;
      return res.status(status).json({ error: errorMessage(error) || "Whisper model download request failed" });
    }
  };
  app.get("/api/whisper/models/download/:operationId", operation);
  app.post("/api/whisper/models/download/:operationId/cancel", operation);

  app.delete("/api/whisper/models/:model", async (req, res) => {
    const settings = getAllSettings();
    const backendUrl = getTranscriptionBackendUrl(settings);
    if (!backendUrl) return res.status(400).json({ error: "Transcription backend URL is not configured" });
    const model = typeof req.params.model === "string" ? req.params.model : "";
    if (!model) return res.status(400).json({ error: "model is required" });
    // Reject anything outside a safe charset before forwarding to the backend —
    // blocks "../" path traversal and other injection into the model name.
    if (!/^[A-Za-z0-9._-]+$/.test(model)) {
      return res.status(400).json({ error: "Invalid model name" });
    }
    try {
      const result = await deleteBackendModel(backendUrl, model, settings.transcription_backend_token);
      logger.info(
        "system",
        `Deleted whisper model ${model}${typeof result.freedMb === "number" ? ` (freed ${result.freedMb} MB)` : ""}`,
      );
      return res.json(result);
    } catch (error) {
      return res.status(502).json({ error: errorMessage(error) || "Failed to delete whisper model" });
    }
  });
}
