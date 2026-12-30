import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logger } from "./logger.js";
import type {
  TranscriptionAttemptStatus,
  TranscriptionHistoryEntry,
  TranscriptionTimings,
} from "../shared/transcription.js";
import type {
  TranscribePostAction,
  TranscriptionAdvancedOptions,
  TranscriptionOutputFormat,
  TranscriptionSubtitleQualityOptions,
} from "./transcription-client.js";
import { errorMessage } from "./errors.js";

const DATA_DIR = process.env.DATA_DIR || "./data";
const HISTORY_FILE = path.join(DATA_DIR, "transcription-history.json");
const HISTORY_LIMIT = 100;
const NO_SPEECH_FILE = path.join(DATA_DIR, "transcription-no-speech.json");
const UNFINISHED_FILE = path.join(DATA_DIR, "transcription-unfinished.json");

/** The errorSummary of a run that found nothing to transcribe. */
export const NO_SPEECH_SUMMARY = "No speech found";

export type { TranscriptionAttemptStatus, TranscriptionHistoryEntry };

interface StartAttemptInput {
  provider?: TranscriptionHistoryEntry["provider"];
  inputPath: string;
  outputPath: string;
  model: string;
  language: string;
  outputFormat: TranscriptionOutputFormat;
  postAction: TranscribePostAction;
  subtitleQuality?: TranscriptionSubtitleQualityOptions | null;
  advancedOptions?: TranscriptionAdvancedOptions | null;
  device?: string;
  computeType?: string;
  overwrite?: boolean;
  audioStreamIndex?: number;
  audioOnlyUpload?: boolean;
  forceRecognition?: boolean;
  startedAt?: string;
}

interface FinishAttemptInput {
  status: Exclude<TranscriptionAttemptStatus, "running">;
  finishedAt?: string;
  durationSeconds?: number | null;
  errorSummary?: string | null;
  /** Where the transcript ended up, when that differs from the path the attempt started with. */
  outputPath?: string;
  timingsMs?: TranscriptionTimings;
  checkpointHit?: boolean;
  uploadedBytes?: number;
  audioOnlyUploaded?: boolean;
}

function safeJsonParse(raw: string): TranscriptionHistoryEntry[] {
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

/**
 * The error in one short line without host paths. A path inside `mediaDir`
 * is shown relative to it, as the user knows the file; any other path is
 * redacted. A quoted path is taken whole, spaces and apostrophes in its
 * name included: it ends at the quote that ends a word.
 */
export function summarizeTranscriptionError(error: unknown, mediaDir?: string): string {
  const raw =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? errorMessage(error)
        : String(error ?? "Transcription failed");
  const shown = (file: string) => {
    const rel = mediaDir && file.startsWith("/") ? path.posix.relative(mediaDir, file) : "";
    return rel && !rel.startsWith("../") && rel !== ".." ? rel : "[path]";
  };

  return (
    raw
      // One pass, so a path already shown relative is not read again.
      .replace(
        /(['"])(\/.*?|[A-Za-z]:\\.*?)\1(?=$|[\s,;:)])|[A-Za-z]:\\[^\s"'()]+|(?:\/[^/\s"'()]+)+/g,
        (match, quote: string | undefined, quoted: string | undefined) =>
          quote ? `${quote}${shown(quoted!)}${quote}` : shown(match),
      )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240) || "Transcription failed"
  );
}

export class TranscriptionHistoryStore {
  constructor(private readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  // In-memory cache is the source of truth once loaded. Serializing disk writes
  // through the chained promise below (instead of reading back from disk on each
  // op) avoids a read-after-write hazard where a deferred flush hasn't landed yet.
  private cache: TranscriptionHistoryEntry[] | null = null;

  // Serializes persistence through a single chained promise so concurrent
  // startAttempt/finishAttempt read-modify-write ops cannot interleave their disk
  // writes and lose updates. Each call's read+mutate runs synchronously in one
  // tick against the in-memory cache (atomic on the event loop), and the
  // resulting JSON snapshot is appended to this chain to flush in FIFO order.
  private writeChain: Promise<void> = Promise.resolve();

  /** True while the file on disk is behind the cache because a save of moved paths failed. */
  private behind = false;

  private read(): TranscriptionHistoryEntry[] {
    if (this.cache === null) {
      this.cache = fs.existsSync(this.filePath) ? safeJsonParse(fs.readFileSync(this.filePath, "utf8")) : [];
    }
    return this.cache;
  }

  private write(entries: TranscriptionHistoryEntry[]): void {
    const trimmed = entries
      .slice()
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
      .slice(0, HISTORY_LIMIT);
    // Update the cache synchronously so the next read sees this write, then
    // enqueue the disk flush onto the serialized chain.
    this.cache = trimmed;
    const json = JSON.stringify(trimmed, null, 2);
    // The catch must be part of the retained chain: chaining it separately
    // leaves writeChain itself rejected, and every later write would silently
    // never flush again.
    this.writeChain = this.writeChain
      .then(() => this.flush(json))
      .catch((error) => logger.error("system", `History flush failed: ${errorMessage(error) || error}`));
  }

  private flush(json: string): void {
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, json, "utf8");
    try {
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      fs.writeFileSync(this.filePath, json, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }

  startAttempt(input: StartAttemptInput): TranscriptionHistoryEntry {
    const entry: TranscriptionHistoryEntry = {
      // crypto.randomUUID() avoids the collision risk of Date.now()+Math.random()
      // when multiple attempts start within the same millisecond under concurrency.
      id: crypto.randomUUID(),
      inputPath: input.inputPath,
      outputPath: input.outputPath,
      model: input.model,
      ...(input.provider && { provider: input.provider }),
      language: input.language,
      outputFormat: input.outputFormat,
      postAction: input.postAction,
      status: "running",
      startedAt: input.startedAt || new Date().toISOString(),
      finishedAt: null,
      durationSeconds: null,
      errorSummary: null,
      subtitleQuality: input.subtitleQuality ?? null,
      advancedOptions: input.advancedOptions ?? null,
      ...(input.device ? { device: input.device } : {}),
      ...(input.computeType ? { computeType: input.computeType } : {}),
      ...(input.overwrite ? { overwrite: true } : {}),
      ...(input.audioStreamIndex !== undefined ? { audioStreamIndex: input.audioStreamIndex } : {}),
      ...(input.audioOnlyUpload !== undefined ? { audioOnlyUpload: input.audioOnlyUpload } : {}),
      ...(input.forceRecognition ? { forceRecognition: true } : {}),
    };
    const entries = this.read();
    entries.unshift(entry);
    this.write(entries);
    return entry;
  }

  finishAttempt(id: string, input: FinishAttemptInput): TranscriptionHistoryEntry | null {
    const entries = this.read();
    const entry = entries.find((item) => item.id === id);
    if (!entry) return null;
    entry.status = input.status;
    entry.finishedAt = input.finishedAt || new Date().toISOString();
    entry.durationSeconds = input.durationSeconds ?? entry.durationSeconds ?? null;
    entry.errorSummary = input.errorSummary ?? null;
    if (input.outputPath) entry.outputPath = input.outputPath;
    if (input.timingsMs && Object.keys(input.timingsMs).length) entry.timingsMs = { ...input.timingsMs };
    if (input.checkpointHit !== undefined) entry.checkpointHit = input.checkpointHit;
    if (input.uploadedBytes !== undefined) entry.uploadedBytes = input.uploadedBytes;
    if (input.audioOnlyUploaded !== undefined) entry.audioOnlyUploaded = input.audioOnlyUploaded;
    this.write(entries);
    return entry;
  }

  /**
   * Marks any lingering "running" attempts as failed. Called at startup so an
   * attempt that was in-flight when the process restarted does not stay
   * "running" forever. Returns the number of entries reconciled.
   */
  reconcileRunning(reason = "Transcription interrupted by server restart"): number {
    const entries = this.read();
    let reconciled = 0;
    const now = new Date().toISOString();
    for (const entry of entries) {
      if (entry.status === "running") {
        entry.status = "failed";
        entry.finishedAt = entry.finishedAt || now;
        entry.errorSummary = entry.errorSummary || reason;
        reconciled += 1;
      }
    }
    if (reconciled > 0) this.write(entries);
    return reconciled;
  }

  /**
   * Drops every finished attempt from history. Attempts still marked "running"
   * are kept so an in-flight transcription can still be finished (and stays
   * visible to the user). Returns the number of entries removed.
   */
  clear(): number {
    const entries = this.read();
    const kept = entries.filter((entry) => entry.status === "running");
    const removed = entries.length - kept.length;
    if (removed > 0) this.write(kept);
    return removed;
  }

  /** Removes a single attempt by id. Returns false when the id is unknown. */
  remove(id: string): boolean {
    const entries = this.read();
    const kept = entries.filter((entry) => entry.id !== id);
    if (kept.length === entries.length) return false;
    this.write(kept);
    return true;
  }

  /**
   * Gives every attempt whose files a folder move took their new paths. Resolves once the history is on
   * disk and rejects when it could not be saved; calling it again saves it, so the move can repeat it.
   */
  async movePaths(moved: (file: string) => string | null): Promise<number> {
    const entries = this.read();
    let changed = 0;
    for (const entry of entries) {
      const input = moved(entry.inputPath);
      const output = moved(entry.outputPath);
      if (input === null && output === null) continue;
      entry.inputPath = input ?? entry.inputPath;
      entry.outputPath = output ?? entry.outputPath;
      changed += 1;
    }
    if (changed === 0 && !this.behind) return 0;
    this.behind = true;
    const json = JSON.stringify(entries, null, 2);
    const saved = this.writeChain.then(() => this.flush(json));
    this.writeChain = saved.catch(() => undefined);
    await saved;
    this.behind = false;
    return changed;
  }

  listRecent(limit = 20): TranscriptionHistoryEntry[] {
    return this.read().slice(0, Math.max(1, limit));
  }

  get(id: string): TranscriptionHistoryEntry | undefined {
    return this.read().find((entry) => entry.id === id);
  }
}

export const transcriptionHistory = new TranscriptionHistoryStore(HISTORY_FILE);

/** A video's modification time, or null when it cannot be read. */
export function videoMtime(videoPath: string): number | null {
  try {
    return fs.statSync(videoPath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Videos scans skip because of how their last run ended, with the
 * modification time each had then. A video replaced on disk (new mtime) is no
 * longer marked, and a run that ends well clears its mark.
 */
export class VideoMarks {
  private entries: Record<string, number> | null = null;

  constructor(private readonly filePath: string) {}

  /** Marks the video as it was at `mtimeMs`; a video that cannot be read is not marked. */
  mark(videoPath: string, mtimeMs = videoMtime(videoPath)): void {
    if (mtimeMs === null) return;
    this.read()[videoPath] = mtimeMs;
    this.save();
  }

  clear(videoPath: string): void {
    const entries = this.read();
    if (!(videoPath in entries)) return;
    delete entries[videoPath];
    this.save();
  }

  /** True while the video is unchanged since it was marked. */
  has(videoPath: string): boolean {
    const recorded = this.read()[videoPath];
    return recorded !== undefined && recorded === videoMtime(videoPath);
  }

  /**
   * Lists every marked video a folder move took under its new path; a rename keeps the time it is told
   * apart by. Throws when the list cannot be saved; calling it again saves it.
   */
  movePaths(moved: (file: string) => string | null): number {
    const entries = this.read();
    // A list that could not be read is not an empty one: its paths were not carried.
    if (this.unread) throw this.unread;
    let changed = 0;
    for (const [videoPath, mtimeMs] of Object.entries(entries)) {
      const target = moved(videoPath);
      if (target === null) continue;
      delete entries[videoPath];
      entries[target] = mtimeMs;
      changed += 1;
    }
    if (changed === 0 && !this.behind) return 0;
    this.behind = true;
    this.persist();
    this.behind = false;
    return changed;
  }

  private behind = false;
  private unread: Error | null = null;

  private read(): Record<string, number> {
    if (this.entries === null) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
        this.entries =
          parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, number>) : {};
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        if (!missing && !(error instanceof SyntaxError)) this.unread = error as Error;
        this.entries = {};
      }
    }
    return this.entries;
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(this.read(), null, 2), "utf8");
  }

  private save(): void {
    try {
      this.persist();
    } catch (error) {
      logger.error("system", `Saving ${path.basename(this.filePath)} failed: ${errorMessage(error) || error}`);
    }
  }
}

/** Videos whose last run found no speech: silence, music, or VAD removed it all. No scan transcribes them again. */
export const noSpeechVideos = new VideoMarks(NO_SPEECH_FILE);

/** Videos whose last queued run failed or was cancelled. Automatic scans skip them; the Scan button tries them again. */
export const unfinishedVideos = new VideoMarks(UNFINISHED_FILE);

/** Every list of marked videos, for whatever changes a video's path or modification time. */
export const videoMarkLists: readonly VideoMarks[] = [noSpeechVideos, unfinishedVideos];
