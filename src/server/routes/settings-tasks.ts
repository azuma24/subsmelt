import { createHash } from "node:crypto";
import type { Express } from "express";
import {
  AUTO_SOURCE_LANGUAGE,
  defaultSetting,
  getAllSettings,
  getConfigLoadFailure,
  replaceBrokenConfig,
  setSettings,
  getSetting,
  isWritableSettingKey,
  getTask,
  getTasks,
  preferredChinese,
  createTask,
  taskCreationRefusal,
  updateTask,
  deleteTask,
  validateTaskLangCode,
} from "../config.js";
import { getJobOutputsForTask } from "../db.js";
import { dropFolderSettingsThatInheritEverything } from "../folder-settings.js";
import { removeJobPartialOutput } from "../job-output.js";
import { standardTaskLangCode } from "../language-codes.js";
import { MEDIA_DIR } from "../scanner.js";
import {
  REDACTED_SECRET,
  connectionsLeavingTheirKey,
  llmConfigured,
  parseConnections,
  readConnectionList,
  restoreRedactedApiKeys,
} from "../connections.js";
import { namedSpeechSettings, speechConnection, speechConnections } from "../speech-settings.js";
import { whisperWait } from "../transcription/backend-wait.js";
import { movesToAnotherServer } from "../../shared/llm.js";
import { logger } from "../logger.js";
import { normalizeMediaSubfolder } from "../media-paths.js";
import { getWatcherStatus, syncWatcher } from "../watcher.js";
import { parseTaskUpdate, settingError, validateOutputPattern } from "./validation.js";
import { correctionRuleSetsErrors } from "../../shared/corrections.js";
import { withinCorrectionLimit } from "../correction-limit.js";
import { errorMessage } from "../errors.js";
import { SECRET_SETTING_KEYS, SETTINGS } from "../settings-schema.js";
import { pendingMoves } from "../youtube/folder-move/intent.js";
import { placementRunning } from "../youtube/placement/run.js";

function correctionRuleSetsError(raw: string): string | null {
  try {
    return withinCorrectionLimit(() => correctionRuleSetsErrors(raw)).join("; ") || null;
  } catch (error) {
    return errorMessage(error);
  }
}

const DOWNLOAD_DIR_HELD =
  "The YouTube download folder cannot change while a folder move of a playlist is unfinished. Finish the move on the YouTube page first.";

// Which keys are secrets is part of the settings schema (src/shared/settings.ts).
// Recorded by the server and shown to clients, so they send it back with the whole
// form. Ignored there, not refused: nobody tried to change anything.
const SERVER_RECORDED_SETTING_KEYS = new Set(["media_scanned"]);
// Each secret is sent to the server the setting beside it names. A request that
// moves that setting from one server to another has to set the secret again.
const SECRETS_BY_SERVER_SETTING = Object.values(speechConnections);

// A whole list stored as one JSON value. A save rewrites the whole list, so one
// based on an older list would undo what was changed since; each carries the
// revision it was based on, and a stale one is refused with the current list.
// Other settings are single values, where the last save wins.
const LIST_SETTING_KEYS = Object.entries(SETTINGS)
  .filter(([, spec]) => spec.kind === "json")
  .map(([key]) => key);

const revisionOf = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

function listRevisions(): Record<string, string> {
  return Object.fromEntries(LIST_SETTING_KEYS.map((key) => [key, revisionOf(getSetting(key))]));
}

function stringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function redactSettings(settings: Record<string, string>): Record<string, string> {
  const redacted = { ...settings };
  for (const key of SECRET_SETTING_KEYS) {
    if (redacted[key]) redacted[key] = REDACTED_SECRET;
  }

  const connections = readConnectionList(settings.llm_connections) ?? [];
  redacted.llm_connections = JSON.stringify(
    connections.map((connection) => ({ ...connection, apiKey: connection.apiKey ? REDACTED_SECRET : "" })),
  );
  return redacted;
}

export function registerSettingsTasksRoutes(app: Express): void {
  // ======== Settings ========
  app.get("/api/settings", (_req, res) => {
    res.json({
      ...redactSettings(getAllSettings()),
      _media_dir: MEDIA_DIR,
      _watcher_running: getWatcherStatus().running,
      _llm_configured: llmConfigured(parseConnections(getAllSettings())),
      _default_prompt: defaultSetting("prompt"),
      _revisions: listRevisions(),
      // config.json exists but could not be parsed; the UI offers to replace it.
      _config_load_error: getConfigLoadFailure(),
    });
  });

  // The explicit confirmation a broken config.json waits for before it is overwritten.
  app.post("/api/settings/replace-broken-config", (_req, res) => {
    const failure = getConfigLoadFailure();
    replaceBrokenConfig();
    if (failure)
      logger.warn(
        "system",
        `Replaced unreadable ${failure.file} with the current settings; the original is kept at ${failure.backup}`,
      );
    res.json({ ok: true });
  });

  app.post("/api/settings", (req, res) => {
    const loadFailure = getConfigLoadFailure();
    if (loadFailure) {
      return res.status(409).json({
        error: `${loadFailure.file} could not be read, so settings are not saved. Fix the file and restart, or replace it from Settings (a copy is at ${loadFailure.backup}).`,
      });
    }
    const shown = redactSettings(getAllSettings());
    const input = req.body && typeof req.body === "object" ? { ...req.body } : {};
    const provider =
      typeof input.transcription_provider === "string" ? input.transcription_provider : shown.transcription_provider;
    const settings = namedSpeechSettings(input, provider, shown);
    const baseRevisions = stringMap(settings._base_revisions);
    const tokenUrls = stringMap(settings._speech_token_urls);
    const revisions = listRevisions();
    // Each list changed since the request's base, with what it holds now.
    const changedElsewhere: Record<string, { value: string; revision: string }> = {};
    // Each refused key with its reason. One refusal refuses the whole request, and
    // the client, told which keys, can send the others again on their own.
    const invalid: Record<string, string> = {};
    if (typeof settings.youtube_download_dir === "string") {
      const folder = normalizeMediaSubfolder(settings.youtube_download_dir);
      if (folder) settings.youtube_download_dir = folder.replace(/\/+$/, "");
      else {
        invalid.youtube_download_dir = "The YouTube download folder must be a folder inside the media folder";
        delete settings.youtube_download_dir;
      }
    }
    // A record of a move names its folders below the download folder: under another one it cannot be read.
    if (settings.youtube_download_dir !== undefined && settings.youtube_download_dir !== shown.youtube_download_dir) {
      if (pendingMoves().length > 0 || placementRunning()) {
        invalid.youtube_download_dir = DOWNLOAD_DIR_HELD;
        delete settings.youtube_download_dir;
      }
    }
    const changedKeys: string[] = [];
    // Reject any key not on the writable allow-list (derived from the settings
    // schema). Underscore-prefixed keys are read-only computed fields; unknown
    // keys are silently skipped and reported back in `rejected` so a misbehaving
    // or malicious client can't inject arbitrary config entries.
    const rejected: string[] = [];
    // Build a validated patch first, then write once via setSettings (a single
    // disk write, no per-key concurrent-clobber window).
    const patch: Record<string, string> = {};
    const connectionListError = "llm_connections must contain an array of valid LLM connections with unique IDs";
    for (const [key, value] of Object.entries(settings)) {
      if (key.startsWith("_") || SERVER_RECORDED_SETTING_KEYS.has(key)) continue;
      if (!isWritableSettingKey(key)) {
        rejected.push(key);
        continue;
      }
      // Only accept string values. Non-strings (arrays/objects/numbers/booleans)
      // are rejected rather than silently coerced via String(value) — e.g.
      // ["a"] must not become "a".
      if (typeof value !== "string") {
        if (key === "llm_connections") invalid[key] = connectionListError;
        else rejected.push(key);
        continue;
      }
      // A list posted back as GET shows it is not an edit (a connection list is built
      // from the defaults until one is saved), whatever revision it came with.
      if (LIST_SETTING_KEYS.includes(key) && value === shown[key]) continue;
      if (LIST_SETTING_KEYS.includes(key) && baseRevisions[key] !== revisions[key]) {
        changedElsewhere[key] = { value: shown[key], revision: revisions[key] };
        continue;
      }
      const connectionList = key === "llm_connections" && value.trim() ? readConnectionList(value) : undefined;
      if (connectionList === null) {
        invalid[key] = connectionListError;
        continue;
      }
      const keysLeftBehind = connectionList
        ? connectionsLeavingTheirKey(connectionList, parseConnections(getAllSettings()))
        : [];
      if (keysLeftBehind.length > 0) {
        invalid[key] = keysLeftBehind
          .map(
            (label) =>
              `Connection "${label}" now points to another server, so its saved API key is not sent there. Enter the key again, or clear it.`,
          )
          .join(" ");
        continue;
      }
      // Secret values are never returned by GET. A client that saves unrelated
      // settings therefore sends the redaction marker back; preserve the
      // existing secret in that case, while an empty/new value still edits it.
      const resolved =
        SECRET_SETTING_KEYS.has(key) && value === REDACTED_SECRET
          ? getSetting(key)
          : key === "llm_connections"
            ? restoreRedactedApiKeys(
                connectionList ? JSON.stringify(connectionList) : value,
                parseConnections(getAllSettings()),
              )
            : value;
      // Clients (the Settings page included) PUT the whole settings object, so
      // most keys in any given request are unchanged. Writing and logging all of
      // them buried real edits under ~60 keys of noise on every save.
      if (resolved === getSetting(key)) continue;
      // Only changed values are checked, so a bad value already on disk never
      // blocks saving something else.
      const valueError =
        settingError(key, resolved) ?? (key === "correction_rule_sets" ? correctionRuleSetsError(resolved) : null);
      if (valueError) {
        invalid[key] = valueError;
        continue;
      }
      patch[key] = resolved;
      changedKeys.push(key);
    }
    for (const { server, secret, name } of SECRETS_BY_SERVER_SETTING) {
      // A token-only edit may come from a stale tab. Compare with the actual
      // destination of this patch, without ever using the precondition as a URL.
      if (
        settings._speech_token_urls !== undefined &&
        secret in settings &&
        tokenUrls[secret] !== (patch[server] ?? getSetting(server))
      ) {
        invalid[secret] = `The backend URL changed. Reload Settings and check the server before changing the ${name}.`;
      }
      if (!(server in patch) || !movesToAnotherServer(getSetting(server), patch[server]) || !getSetting(secret))
        continue;
      const secretSetAgain = typeof settings[secret] === "string" && settings[secret] !== REDACTED_SECRET;
      if (!secretSetAgain)
        invalid[server] = `The saved ${name} is not sent to a new server. Enter it again, or clear it.`;
    }
    const stale = Object.keys(changedElsewhere).length > 0;
    // A page loaded before list revisions sends none: its other settings still save.
    const fromOldPage = settings._base_revisions === undefined;
    if (stale && !fromOldPage)
      return res.status(409).json({
        error: "Changed in another tab or by another device",
        code: "changed_elsewhere",
        current: changedElsewhere,
      });
    if (Object.keys(invalid).length > 0)
      return res.status(400).json({ error: Object.values(invalid).join("; "), invalid });
    if (changedKeys.length > 0) {
      setSettings(patch);
      logger.info("system", `Settings updated: ${changedKeys.join(", ")}`);
      if (whisperWait.isWaiting() && getSetting("transcription_enabled") === "1") {
        const { server, secret } = speechConnection(getSetting("transcription_provider"));
        if (server in patch || secret in patch || "transcription_provider" in patch || "transcription_enabled" in patch)
          void whisperWait.askNow();
      }
    }
    if (rejected.length > 0) {
      logger.info("system", `Settings rejected (unknown keys): ${rejected.join(", ")}`);
    }

    if (changedKeys.some((key) => key === "auto_scan_interval" || key === "watcher_paused")) syncWatcher();
    if (stale)
      return res.status(409).json({
        error:
          "This page is out of date, so its change to a list was not saved. Its other changes were saved. Reload the page, then make the list change again.",
        code: "changed_elsewhere",
        current: changedElsewhere,
      });
    res.json({ ok: true, rejected, revisions: listRevisions() });
  });

  // ======== Translation Tasks ========
  app.get("/api/tasks", (_req, res) => res.json(getTasks()));

  app.post("/api/tasks", (req, res) => {
    const { source_lang, target_lang, output_pattern, lang_code } = req.body;
    if (!target_lang || !lang_code) return res.status(400).json({ error: "target_lang and lang_code are required" });
    const refusal = taskCreationRefusal();
    if (refusal) return res.status(409).json({ error: refusal });
    if (output_pattern !== undefined && typeof output_pattern !== "string")
      return res.status(400).json({ error: "output_pattern must be a string" });
    // Saved as the standard code ("kor" is stored as "ko"), so check that one for duplicates.
    const langCodeError =
      validateTaskLangCode(String(lang_code)) ??
      validateTaskLangCode(
        standardTaskLangCode({ target_lang: String(target_lang), lang_code: String(lang_code) }, preferredChinese()),
      );
    if (langCodeError) return res.status(400).json({ error: langCodeError });
    const pattern = validateOutputPattern(typeof output_pattern === "string" ? output_pattern : "");
    if (!pattern.ok) return res.status(400).json({ error: pattern.error });
    const result = createTask({
      source_lang: source_lang || AUTO_SOURCE_LANGUAGE,
      target_lang,
      output_pattern: pattern.value,
      lang_code,
    });
    logger.info("system", `Created translation task: ${target_lang} (${lang_code})`);
    res.json({ ok: true, id: Number(result.lastInsertRowid) });
  });

  app.put("/api/tasks/:id", (req, res) => {
    const update = parseTaskUpdate(req.body);
    if (!update.ok) return res.status(400).json({ error: update.error });
    const id = parseInt(req.params.id, 10);
    if (update.value.lang_code !== undefined) {
      const targetLang = update.value.target_lang ?? getTask(id)?.target_lang ?? "";
      const langCodeError =
        validateTaskLangCode(update.value.lang_code, id) ??
        validateTaskLangCode(
          standardTaskLangCode({ target_lang: targetLang, lang_code: update.value.lang_code }, preferredChinese()),
          id,
        );
      if (langCodeError) return res.status(400).json({ error: langCodeError });
    }
    const result = updateTask(id, update.value);
    if (result.kind === "missing") return res.status(404).json({ error: "Translation task not found" });
    if (result.kind === "running")
      return res.status(409).json({
        error: "This task is translating a file now. Stop that job, then change the task's language.",
      });
    if (result.kind === "updated" && (result.dropped > 0 || result.movedFrom.length > 0)) {
      for (const output of result.movedFrom) removeJobPartialOutput(output);
      logger.info(
        "system",
        `Translation task #${id} now translates into ${getTask(id)?.target_lang}: forgot ${result.dropped} finished job(s) of its old language, whose files stay as they are, and moved ${result.movedFrom.length} waiting job(s) to the new language's file names`,
      );
    }
    res.json({ ok: true });
  });

  app.delete("/api/tasks/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const outputs = getJobOutputsForTask(id);
    const deletion = deleteTask(id);
    if (deletion === "running")
      return res
        .status(409)
        .json({ error: "This task is translating a file now. Stop that job, then delete the task." });
    if (deletion === "missing") return res.status(404).json({ error: "Translation task not found" });
    dropFolderSettingsThatInheritEverything();
    for (const output of outputs) removeJobPartialOutput(output);
    logger.info("system", `Deleted translation task #${id} and its ${outputs.length} job(s)`);
    res.json({ ok: true });
  });
}
