import "./state-bootstrap.js";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MEDIA_DIR } from "./scanner.js";
import { listFolderTree } from "./scanner/folder-tree.js";
import { isQueueRunning, resumeQueueOnBoot } from "./queue.js";
import { transcriptionHistory } from "./transcription-history.js";
import { transcriptionWork } from "./transcription/work.js";
import { previewLibraryScan, scanAndEnqueue } from "./library-scan.js";
import { resumeExtractionsOnBoot } from "./embedded/queue.js";
import { getScanHold } from "./scan-hold.js";
import { registerFolderSettingsRoutes } from "./routes/folder-settings.js";
import { logger } from "./logger.js";
import { crossSiteGuard, createIngressGuard } from "./cross-site-guard.js";
import db, { resetInterruptedJobs } from "./db.js";
import { addSSEClient } from "./sse.js";
import { getWatcherStatus, syncWatcher } from "./watcher.js";
import { registerLogsRoutes } from "./routes/logs.js";

import { registerSettingsTasksRoutes } from "./routes/settings-tasks.js";
import { registerConvertBatchRoutes } from "./routes/convert-batches.js";
import { registerJobsRoutes } from "./routes/jobs.js";
import { registerJobQualityRoutes } from "./routes/job-quality.js";
import { registerTranslationBatchRoutes } from "./routes/translation-batches.js";
import { registerWatcherRoutes } from "./routes/watcher.js";
import { registerEmbeddedSubtitleRoutes } from "./routes/embedded-subtitles.js";
import { registerCorrectionsRoutes } from "./routes/corrections.js";
import { registerModelsRoutes } from "./routes/models.js";
import { registerConnectionBenchmarkRoutes } from "./routes/connection-benchmark.js";
import { registerLlmStatusRoutes } from "./routes/llm-status.js";
import { registerYoutubeRoutes } from "./routes/youtube.js";
import { registerUsageRoutes } from "./routes/usage.js";
import { dateDownloadedMediaAtBoot } from "./youtube/media-dates.js";
import { NOTES_ROOT, YoutubeStore } from "./youtube/store.js";
import { YoutubeWorker } from "./youtube/worker.js";
import { resumeFolderMoves } from "./youtube/folder-move/index.js";
import { renameLegacyDownloads } from "./youtube/rename-downloads.js";
import { registerTranscriptionRoutes } from "./routes/transcription.js";
import { errorMessage } from "./errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// Backstop for promises no caller owns (a timer callback, a SSE write racing a
// settle). Each producer catches its own rejections; this keeps one that
// slipped through from killing the process, and makes it visible.
process.on("unhandledRejection", (reason) => {
  logger.error("system", `Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

// An exception nothing caught leaves state unknown, so unlike a stray
// rejection it ends the process. It is logged first so the Logs page shows it;
// Docker then restarts the container and boot reconciles interrupted work.
process.on("uncaughtException", (error) => {
  logger.error(
    "system",
    `Uncaught exception: ${error instanceof Error ? (error.stack ?? error.message) : errorMessage(error)}`,
  );
  process.exit(1);
});

const PORT = parseInt(process.env.PORT || "3000", 10);
// Every interface by default so a container's published port works; set HOST
// to 127.0.0.1 behind a reverse proxy that should be the only way in.
const HOST = process.env.HOST || "0.0.0.0";

// The web UI is served same-origin from this server, so cross-origin browser
// requests are never needed. Disabling the allow-origin header prevents other
// sites from scripting this self-hosted API via the user's browser.
// CORS hides responses, but a foreign page can still fire a simple POST; this
// refuses those before any route acts on them.
app.use(createIngressGuard(process.env));
app.use(crossSiteGuard);
app.use(express.json({ limit: "25mb" }));
// Express 5 leaves req.body undefined when no parser matched the request (a
// bodyless POST, a non-JSON content type); the routes destructure it, so keep
// Express 4's empty object.
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Baseline browser hardening for a LAN-facing app: no MIME sniffing, no
// framing by other sites, no referrer leaking an internal address.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});

const staticDir = path.join(__dirname, "../../dist/client");
// Vite names every built asset by content hash, so those can be cached for a
// year and never revalidated; index.html and the favicon keep their names and
// must be checked on every load so a new release shows up.
app.use(
  "/assets",
  express.static(path.join(staticDir, "assets"), { immutable: true, maxAge: "1y", index: false, fallthrough: false }),
);
app.use(express.static(staticDir, { maxAge: 0, etag: true }));

// ======== SSE (Feature 6) ========
app.get("/api/events", (_req, res) => {
  addSSEClient(res);
});

registerSettingsTasksRoutes(app);
registerWatcherRoutes(app);
registerFolderSettingsRoutes(app);
registerConvertBatchRoutes(app);

app.get("/api/folders/tree", async (_req, res) => {
  res.json({ root: await listFolderTree(MEDIA_DIR) });
});

// ======== Scanner ========
app.post("/api/scan", async (_req, res) => {
  try {
    res.json(await scanAndEnqueue());
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) });
  }
});

app.get("/api/scan/hold", (_req, res) => {
  res.json(getScanHold());
});

app.get("/api/scan/preview", async (_req, res) => {
  try {
    res.json(await previewLibraryScan());
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) });
  }
});

registerJobsRoutes(app);
registerJobQualityRoutes(app);
registerTranslationBatchRoutes(app);
registerEmbeddedSubtitleRoutes(app);
registerCorrectionsRoutes(app);

registerLogsRoutes(app);

registerModelsRoutes(app);
registerConnectionBenchmarkRoutes(app);
registerLlmStatusRoutes(app);
registerUsageRoutes(app);

registerTranscriptionRoutes(app);

const youtubeStore = new YoutubeStore(db, { notesRoot: NOTES_ROOT });
const youtubeWorker = new YoutubeWorker(youtubeStore);
const transcribeInputs = () =>
  transcriptionWork.store
    .list()
    .filter((item) => item.status === "queued" || item.status === "running")
    .map((item) => item.input);
registerYoutubeRoutes(app, youtubeStore, youtubeWorker, { transcribeInputs });

// ======== Health ========
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    queueRunning: isQueueRunning(),
    watcherRunning: getWatcherStatus().running,
  });
});

// An API path no route answers is a 404 in the API's own shape, not the app's page.
app.use("/api", (req, res) => {
  res.status(404).json({ error: `No such API route: ${req.method} ${req.originalUrl.split("?")[0]}` });
});

// ======== SPA Fallback ========
app.get("/{*splat}", (_req, res) => {
  res.sendFile(path.join(staticDir, "index.html"), { dotfiles: "allow" });
});

// ======== Start ========
resetInterruptedJobs();
try {
  await resumeFolderMoves({ store: youtubeStore, worker: youtubeWorker, transcribeInputs });
} catch (error) {
  // The record stays, so its playlist stays held; the rest of SubSmelt still starts.
  logger.error("youtube", `A stopped folder move could not be resumed: ${errorMessage(error)}`);
}
try {
  // After the folder moves resume, so a playlist whose move did not finish keeps the names its record lists.
  await renameLegacyDownloads(youtubeStore, { transcribeInputs });
} catch (error) {
  logger.error("youtube", `Renaming downloads to their titles failed: ${errorMessage(error)}`);
}
app.listen(PORT, HOST, async (error?: Error) => {
  // Express also calls back when the server cannot listen, such as on a port already in use.
  if (error) {
    logger.error("system", `SubSmelt could not listen on ${HOST}:${PORT}: ${error.message}`);
    process.exit(1);
  }
  // Reconcile any transcription attempts left "running" by a previous process
  // (e.g. crash/restart mid-transcription) so they no longer hang in history.
  const reconciled = transcriptionHistory.reconcileRunning();
  if (reconciled > 0) {
    logger.info("system", `Reconciled ${reconciled} interrupted transcription attempt(s) as failed`);
  }

  logger.info("system", `SubSmelt started on ${HOST}:${PORT}`);
  logger.info("system", `Timezone: ${process.env.TZ || "UTC"}`);
  logger.info("system", `Media directory: ${MEDIA_DIR}`);
  console.log(`\n  SubSmelt`);
  console.log(`  → http://localhost:${PORT}\n`);

  // Before the workers start, up to a limit: dating changes a file's time, which an upload,
  // a subtitle intake and the no-speech list each read as the file having changed.
  await dateDownloadedMediaAtBoot(youtubeStore);
  transcriptionWork.store.recover();
  transcriptionWork.start();
  syncWatcher();
  void resumeExtractionsOnBoot();
  resumeQueueOnBoot();
  youtubeWorker.start();
});
