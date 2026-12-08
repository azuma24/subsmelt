import type { Express, Request, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import type { FileTranslationTarget } from "../file-translation.js";
import {
  planFolderTranslation,
  previewOf,
  queueFolderTranslation,
  resolveTaskShape,
  type FolderSelection,
} from "../folder-translation.js";
import { MEDIA_DIR } from "../scanner.js";
import { normalizeMediaSubfolder, resolveMediaSubfolder } from "../media-paths.js";
import { runQueueSafely } from "../queue.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { applyBatchAction, type BatchAction } from "../translation-batches.js";
import { FOLDER_SCOPES, type FolderScope } from "../../shared/translation-batches.js";
import { parsePositiveInteger } from "./validation.js";
import { sanitizeLanguageName } from "../language-codes.js";

type Parsed = { selection: FolderSelection; target: FileTranslationTarget } | { status: 400 | 404; error: string };

function parseTarget(body: Record<string, unknown>): FileTranslationTarget | string {
  if (body.taskId !== undefined) {
    const taskId = parsePositiveInteger(body.taskId);
    return taskId === null ? "taskId must be a positive integer" : { taskId };
  }
  const langCode = typeof body.langCode === "string" ? body.langCode.trim() : "";
  const targetLang = typeof body.targetLang === "string" ? sanitizeLanguageName(body.targetLang) : "";
  return langCode && targetLang
    ? { langCode, targetLang }
    : "Either taskId, or both langCode and targetLang, are required";
}

function insideMediaRoot(dir: string): boolean {
  try {
    assertMediaPathAllowed(dir, MEDIA_DIR);
    return true;
  } catch {
    return false;
  }
}

function parseRequest(raw: unknown): Parsed {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.folder !== "string") return { status: 400, error: "folder is required" };
  if (!FOLDER_SCOPES.includes(body.scope as FolderScope))
    return { status: 400, error: "scope must be folder or subfolders" };
  if (body.embedded !== undefined && typeof body.embedded !== "boolean")
    return { status: 400, error: "embedded must be true or false" };
  const target = parseTarget(body);
  if (typeof target === "string") return { status: 400, error: target };

  const folder = body.folder === "" ? "" : normalizeMediaSubfolder(body.folder);
  const dir = folder === null ? null : folder === "" ? MEDIA_DIR : path.join(MEDIA_DIR, ...folder.split("/"));
  if (dir === null || (folder && !resolveMediaSubfolder(folder, MEDIA_DIR)) || !insideMediaRoot(dir))
    return { status: 400, error: "Folder must be inside the media folder" };
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { status: 404, error: "Folder not found" };
  return {
    selection: { dir, scope: body.scope as FolderScope, embedded: body.embedded !== false },
    target,
  };
}

function abortOnDisconnect(res: Response): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

const ACTIONS: readonly BatchAction[] = ["pause", "resume", "cancel"];

export function registerTranslationBatchRoutes(app: Express): void {
  app.post("/api/translation-batches/preview", async (req: Request, res: Response) => {
    const parsed = parseRequest(req.body);
    if ("error" in parsed) return res.status(parsed.status).json({ error: parsed.error });
    const task = resolveTaskShape(parsed.target);
    if ("kind" in task) return res.status(task.status).json({ error: task.error });
    const signal = abortOnDisconnect(res);
    try {
      const plan = await planFolderTranslation(parsed.selection, task.shape, signal);
      res.json(previewOf(plan));
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  });

  app.post("/api/translation-batches", async (req: Request, res: Response) => {
    const parsed = parseRequest(req.body);
    if ("error" in parsed) return res.status(parsed.status).json({ error: parsed.error });
    const result = await queueFolderTranslation(parsed.selection, parsed.target);
    if (result.kind === "rejected") return res.status(result.status).json({ error: result.error });
    setTimeout(() => runQueueSafely(), 100);
    res.json({ ok: true, batchId: result.batchId, queued: result.queued, taskId: result.taskId });
  });

  app.post("/api/translation-batches/:id/:action", (req, res) => {
    const id = parsePositiveInteger(req.params.id);
    const action = req.params.action as BatchAction;
    if (id === null || !ACTIONS.includes(action)) return res.status(404).json({ error: "Not found" });
    const result = applyBatchAction(id, action);
    if (result.kind === "missing") return res.status(404).json({ error: "Folder translation not found" });
    if (result.kind === "refused")
      return res.status(409).json({ error: `This folder translation cannot ${action} now` });
    if (action === "resume") setTimeout(() => runQueueSafely(), 100);
    res.json({ ok: true, state: result.state });
  });
}
