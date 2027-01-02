import fs from "node:fs";
import path from "node:path";
import type { Response } from "express";
import type { FileTranslationTarget } from "../file-translation.js";
import { sanitizeLanguageName } from "../language-codes.js";
import { normalizeMediaSubfolder, resolveMediaSubfolder } from "../media-paths.js";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { parsePositiveInteger } from "./validation.js";

/** The language a request translates into, or what is wrong with it. */
export function parseTranslationTarget(body: Record<string, unknown>): FileTranslationTarget | string {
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

/** A folder a request names relative to the media folder ("" is the media folder itself), as a full path. */
export function parseMediaFolder(input: string): { dir: string } | { status: 400 | 404; error: string } {
  const folder = input === "" ? "" : normalizeMediaSubfolder(input);
  const dir = folder === null ? null : path.join(MEDIA_DIR, ...folder.split("/"));
  if (dir === null || (folder && !resolveMediaSubfolder(folder, MEDIA_DIR)) || !insideMediaRoot(dir))
    return { status: 400, error: "Folder must be inside the media folder" };
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { status: 404, error: "Folder not found" };
  return { dir };
}

function insideMediaRoot(dir: string): boolean {
  try {
    assertMediaPathAllowed(dir, MEDIA_DIR);
    return true;
  } catch {
    return false;
  }
}

/** Stops the work behind a response nobody waits for any more. */
export function abortOnDisconnect(res: Response): AbortSignal {
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}
