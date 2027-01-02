import type { Express, Request, Response } from "express";
import type { FileTranslationTarget } from "../file-translation.js";
import {
  planFolderTranslation,
  previewOf,
  queueFolderTranslation,
  resolveTaskShape,
  type FolderSelection,
} from "../folder-translation.js";
import { runQueueSafely } from "../queue.js";
import { applyBatchAction, type BatchAction } from "../translation-batches.js";
import { FOLDER_SCOPES, type FolderScope } from "../../shared/translation-batches.js";
import { abortOnDisconnect, parseMediaFolder, parseTranslationTarget } from "./media-request.js";
import { parsePositiveInteger } from "./validation.js";

type Parsed = { selection: FolderSelection; target: FileTranslationTarget } | { status: 400 | 404; error: string };

function parseRequest(raw: unknown): Parsed {
  const body = (raw ?? {}) as Record<string, unknown>;
  if (typeof body.folder !== "string") return { status: 400, error: "folder is required" };
  if (!FOLDER_SCOPES.includes(body.scope as FolderScope))
    return { status: 400, error: "scope must be folder or subfolders" };
  if (body.embedded !== undefined && typeof body.embedded !== "boolean")
    return { status: 400, error: "embedded must be true or false" };
  const target = parseTranslationTarget(body);
  if (typeof target === "string") return { status: 400, error: target };

  const folder = parseMediaFolder(body.folder);
  if ("error" in folder) return folder;
  return {
    selection: { dir: folder.dir, scope: body.scope as FolderScope, embedded: body.embedded !== false },
    target,
  };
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
    res.json({
      ok: true,
      batchId: result.batchId,
      queued: result.queued,
      extracting: result.extracting,
      taskId: result.taskId,
    });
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
