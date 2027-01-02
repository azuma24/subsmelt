import path from "node:path";
import type { Express, Request, Response } from "express";
import {
  canProbeEmbeddedSubtitles,
  EXTRACTION_CHOICES,
  type EmbeddedSubtitleList,
  type EmbeddedSubtitleTrack,
  type EmbeddedTrackPreview,
  type ExtractionChoice,
} from "../../shared/embedded-subtitles.js";
import { FOLDER_SCOPES, type FolderScope } from "../../shared/translation-batches.js";
import { type ExtractionScope, planExtraction, queueExtraction } from "../embedded/bulk.js";
import { readTracks, SAMPLE_MINUTES } from "../embedded/extract.js";
import { cancelExtractions, extractionOf, requestExtraction, startExtractions } from "../embedded/queue.js";
import { savedTracks } from "../embedded/save.js";
import { probeTracks } from "../embedded/tracks.js";
import { EmbeddedSubtitleError, sidecarPath } from "../embedded-subtitles.js";
import { queueFileTranslation } from "../file-translation.js";
import { writable } from "../folder-files.js";
import { HeldByFolderMove } from "../folder-move-lock.js";
import { findAnyCase } from "../output-names.js";
import { runQueueSafely } from "../queue.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription/request.js";
import { cuesOf, parseSubtitle } from "../translator/convert.js";
import { visibleCueText } from "../translator/cues.js";
import { abortOnDisconnect, parseMediaFolder, parseTranslationTarget } from "./media-request.js";

const PREVIEW_LINES = 40;
const MAX_SELECTED_VIDEOS = 5_000;

function allowedVideo(input: unknown): string {
  if (typeof input !== "string" || !canProbeEmbeddedSubtitles(input) || input.includes("\0")) {
    throw new EmbeddedSubtitleError(400, "Select a video in the Library.");
  }
  try {
    assertMediaPathAllowed(input, MEDIA_DIR);
    // Scans, jobs and the extraction tables all name a file by this path, not by where a symlink leads.
    return path.resolve(input);
  } catch {
    throw new EmbeddedSubtitleError(400, "Select a video in the Library.");
  }
}

/** Runs a route and answers its errors in words. Nothing is sent to a page that left. */
function route(fallback: string, handle: (req: Request, res: Response, signal: AbortSignal) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    const signal = abortOnDisconnect(res);
    try {
      await handle(req, res, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HeldByFolderMove) return void res.status(409).json({ error: error.message });
      const known = error instanceof EmbeddedSubtitleError;
      res.status(known ? error.status : 500).json({ error: known ? error.message : fallback });
    }
  };
}

/** The tracks a request names by stream index, in the version of the video the page showed. */
async function requestedTracks(body: Record<string, unknown>, indexes: unknown, signal: AbortSignal) {
  if (
    !Array.isArray(indexes) ||
    indexes.length === 0 ||
    !indexes.every((index) => Number.isSafeInteger(index) && index >= 0) ||
    typeof body.revision !== "string"
  )
    throw new EmbeddedSubtitleError(400, "Select an embedded subtitle track.");
  const video = allowedVideo(body.videoPath);
  const probe = await probeTracks(video, { identify: true, signal });
  if (probe.revision !== body.revision) throw new EmbeddedSubtitleError(412, "The video changed.");
  const tracks = [...new Set(indexes)].map((index) => extractable(probe.tracks.find((track) => track.index === index)));
  return { video, revision: probe.revision, tracks };
}

function extractable(track: EmbeddedSubtitleTrack | undefined): EmbeddedSubtitleTrack {
  if (!track) throw new EmbeddedSubtitleError(400, "This subtitle track was not found in the video.");
  if (track.isBitmap) throw new EmbeddedSubtitleError(422, "Image-based subtitle — OCR required, extraction skipped.");
  if (!track.format) throw new EmbeddedSubtitleError(422, "This subtitle format is not supported for import.");
  return track;
}

function requireWritable(video: string): void {
  if (!writable(path.dirname(video)))
    throw new EmbeddedSubtitleError(403, "SubSmelt cannot write to this video’s folder. Make the folder writable.");
}

async function listTracks(video: string, fresh: boolean, signal: AbortSignal): Promise<EmbeddedSubtitleList> {
  const probe = await probeTracks(video, { fresh, identify: true, signal });
  const saved = savedTracks(video, probe.revision);
  return {
    revision: probe.revision,
    writable: writable(path.dirname(video)),
    extraction: extractionOf(video),
    tracks: probe.tracks.map((track) => {
      const savedAs = saved.get(track.index);
      if (savedAs) return { ...track, fileName: savedAs, fileState: "extracted" };
      if (!track.format) return { ...track, fileName: null, fileState: "free" };
      const file = sidecarPath(video, track, track.format);
      return { ...track, fileName: path.basename(file), fileState: findAnyCase(file) ? "taken" : "free" };
    }),
  };
}

async function previewTrack(
  video: string,
  track: EmbeddedSubtitleTrack,
  signal: AbortSignal,
): Promise<EmbeddedTrackPreview> {
  const [read] = await readTracks(video, [track], { minutes: SAMPLE_MINUTES, signal });
  if (read.content === null)
    throw new EmbeddedSubtitleError(422, "The subtitle track is not UTF-8 text, or is larger than 16 MB.");
  const lines = cuesOf(parseSubtitle(read.content, read.format)).flatMap(({ data }) => {
    const text = visibleCueText(data?.text ?? "", read.format).trim();
    return text ? [{ start: String(data?.start ?? ""), end: String(data?.end ?? ""), text }] : [];
  });
  return { lines: lines.slice(0, PREVIEW_LINES), minutes: SAMPLE_MINUTES };
}

function parseExtraction(body: Record<string, unknown>): { scope: ExtractionScope; choice: ExtractionChoice } {
  if (!EXTRACTION_CHOICES.includes(body.choice as ExtractionChoice))
    throw new EmbeddedSubtitleError(400, "choice must be needed, languages or all");
  const choice = body.choice as ExtractionChoice;
  if (Array.isArray(body.videos)) {
    if (body.videos.length === 0 || body.videos.length > MAX_SELECTED_VIDEOS)
      throw new EmbeddedSubtitleError(400, `Select 1 to ${MAX_SELECTED_VIDEOS} videos.`);
    return { scope: { videos: body.videos.map(allowedVideo) }, choice };
  }
  if (typeof body.folder !== "string" || !FOLDER_SCOPES.includes(body.scope as FolderScope))
    throw new EmbeddedSubtitleError(400, "Name a folder and its scope, or a list of videos.");
  const folder = parseMediaFolder(body.folder);
  if ("error" in folder) throw new EmbeddedSubtitleError(folder.status, folder.error);
  return { scope: { dir: folder.dir, scope: body.scope as FolderScope }, choice };
}

export function registerEmbeddedSubtitleRoutes(app: Express): void {
  app.get(
    "/api/library/embedded-subtitles",
    route("Could not inspect this video.", async (req, res, signal) => {
      res.json(await listTracks(allowedVideo(req.query.videoPath), req.query.fresh === "1", signal));
    }),
  );

  app.get(
    "/api/library/embedded-subtitles/preview",
    route("Could not read this subtitle track.", async (req, res, signal) => {
      const video = allowedVideo(req.query.videoPath);
      const { tracks } = await probeTracks(video, { identify: true, signal });
      const track = extractable(tracks.find((entry) => String(entry.index) === req.query.index));
      res.json(await previewTrack(video, track, signal));
    }),
  );

  app.post(
    "/api/library/embedded-subtitles",
    route("Could not save the subtitle file.", async (req, res, signal) => {
      const { video, revision, tracks } = await requestedTracks(req.body, req.body.indexes, signal);
      requireWritable(video);
      const free = tracks.filter((track) => !findAnyCase(sidecarPath(video, track, track.format ?? "srt")));
      if (free.length === 0) throw new EmbeddedSubtitleError(409, "A subtitle file with this name already exists.");
      requestExtraction(
        video,
        revision,
        free.map((track) => track.index),
      );
      startExtractions();
      res.status(202).json({ queued: free.length });
    }),
  );

  app.post(
    "/api/library/embedded-subtitles/translate",
    route("Could not queue this translation.", async (req, res, signal) => {
      const target = parseTranslationTarget(req.body);
      if (typeof target === "string") throw new EmbeddedSubtitleError(400, target);
      const { video, revision, tracks } = await requestedTracks(req.body, [req.body.index], signal);
      const [track] = tracks;
      const extracted = savedTracks(video, revision).get(track.index);
      const srtPath = extracted
        ? path.join(path.dirname(video), extracted)
        : sidecarPath(video, track, track.format ?? "srt");
      if (!extracted) {
        requireWritable(video);
        if (findAnyCase(srtPath))
          throw new EmbeddedSubtitleError(
            409,
            `${path.basename(srtPath)} already exists and was not extracted from this track. Translate that file, or rename it first.`,
          );
      }
      const result = queueFileTranslation(srtPath, target, extracted ? undefined : { video, track: track.index });
      if (result.kind === "rejected") throw new EmbeddedSubtitleError(result.status, result.error);
      setTimeout(() => runQueueSafely([result.jobId]), 100);
      res.json({ jobId: result.jobId, taskId: result.taskId, created: result.kind === "queued" });
    }),
  );

  app.post(
    "/api/library/extractions/preview",
    route("Could not check these videos.", async (req, res, signal) => {
      const { scope, choice } = parseExtraction(req.body);
      res.json((await planExtraction(scope, choice, signal)).preview);
    }),
  );

  app.post(
    "/api/library/extractions",
    route("Could not start the extraction.", async (req, res) => {
      const { scope, choice } = parseExtraction(req.body);
      const queued = await queueExtraction(scope, choice);
      if (queued.videos === 0) throw new EmbeddedSubtitleError(409, "There is nothing to extract here.");
      res.status(202).json(queued);
    }),
  );

  app.post(
    "/api/library/extractions/cancel",
    route("Could not stop the extraction.", async (req, res) => {
      const video = req.body.videoPath === undefined ? undefined : allowedVideo(req.body.videoPath);
      res.json({ cancelled: cancelExtractions(video) });
    }),
  );
}
