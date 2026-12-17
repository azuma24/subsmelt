import path from "node:path";
import type { Express, Response } from "express";
import { errorMessage } from "../errors.js";
import { inFlightTranscriptions } from "../transcription/in-flight.js";
import {
  AgainRefused,
  againTarget,
  checkedPath,
  planAgain,
  transcribeAgainInput,
  transcriptsOf,
} from "../transcription/again-plan.js";
import { transcriptionWork } from "../transcription/work.js";

function transcribing(video: string): boolean {
  const queued = transcriptionWork.store
    .list()
    .some((item) => item.input === video && (item.status === "queued" || item.status === "running"));
  return queued || inFlightTranscriptions.has(video);
}

function refuse(res: Response, error: unknown): void {
  if (error instanceof AgainRefused) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(400).json({ error: errorMessage(error) });
}

const queryFields = (query: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(query).filter(([, value]) => typeof value === "string"));

export function registerTranscribeAgainRoutes(app: Express): void {
  app.get("/api/transcribe/again", (req, res) => {
    try {
      res.json({ transcripts: transcriptsOf(checkedPath(req.query.video, "video")) });
    } catch (error) {
      refuse(res, error);
    }
  });
  app.get("/api/transcribe/again/plan", (req, res) => {
    try {
      const target = againTarget(queryFields(req.query));
      res.json(planAgain(target, transcribing(target.video)));
    } catch (error) {
      refuse(res, error);
    }
  });
  app.post("/api/transcribe/again", (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const video = typeof body.video === "string" ? path.resolve(body.video) : "";
      const input = transcribeAgainInput(body, transcribing(video));
      const [item] = transcriptionWork.store.enqueue([input]);
      transcriptionWork.start();
      res.status(202).json({ item: { id: item.id, input: item.input, status: item.status } });
    } catch (error) {
      refuse(res, error);
    }
  });
}
