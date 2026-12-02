import type { Express, Request, Response } from "express";
import { parseFolderPath, parseFolderSettingsInput } from "../../shared/folder-settings.js";
import { getTasks } from "../config.js";
import { errorMessage } from "../errors.js";
import { listFolderSettings, removeFolderSettings, saveFolderSettings } from "../folder-settings.js";
import { scanAndEnqueue, type ScanRelease } from "../library-scan.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { hideHeldFolders } from "../scan-hold.js";

function rescan(): void {
  scanAndEnqueue("settings").catch((error) =>
    logger.warn("scan", `Scan after a folder settings change failed: ${errorMessage(error)}`),
  );
}

function parseHeldFolders(body: unknown): ScanRelease | null {
  const folders = (body as { folders?: unknown } | undefined)?.folders;
  if (folders === undefined) return "all";
  return Array.isArray(folders) && folders.every((folder) => folder === null || parseFolderPath(folder) !== null)
    ? (folders as (string | null)[])
    : null;
}

export function registerFolderSettingsRoutes(app: Express): void {
  app.get("/api/folder-settings", (_req, res) => {
    res.json({ folders: listFolderSettings() });
  });

  app.put("/api/folder-settings", async (req: Request, res: Response) => {
    const parsed = parseFolderSettingsInput(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const taskIds = new Set(getTasks().map((task) => task.id));
    if (!parsed.value.extraTaskIds.every((id) => taskIds.has(id))) {
      return res.status(400).json({ error: "An extra language names a task that does not exist." });
    }
    try {
      await saveFolderSettings(parsed.value, MEDIA_DIR);
    } catch (error) {
      return res
        .status(400)
        .json({ error: `Could not read ${parsed.value.path || "the media folder"}: ${errorMessage(error)}` });
    }
    rescan();
    res.json({ folders: listFolderSettings() });
  });

  app.delete("/api/folder-settings", (req: Request, res: Response) => {
    const folder = parseFolderPath(req.query.path);
    if (folder === null) return res.status(400).json({ error: "The folder must be a path inside the media folder." });
    removeFolderSettings(folder);
    rescan();
    res.json({ folders: listFolderSettings() });
  });

  app.post("/api/scan/hold/start", async (req: Request, res: Response) => {
    const release = parseHeldFolders(req.body);
    if (release === null) return res.status(400).json({ error: "Name the held folders to start, or none for all." });
    try {
      res.json(await scanAndEnqueue("past-hold", undefined, release));
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  app.post("/api/scan/hold/dismiss", (req: Request, res: Response) => {
    const folders = parseHeldFolders(req.body);
    if (folders === null) return res.status(400).json({ error: "Name the held folders to dismiss, or none for all." });
    res.json(hideHeldFolders(folders));
  });
}
