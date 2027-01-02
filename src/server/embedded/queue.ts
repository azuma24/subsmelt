import path from "node:path";
import type { EmbeddedSubtitleProbe, ExtractionState, ExtractionStatus } from "../../shared/embedded-subtitles.js";
import db from "../db.js";
import { EmbeddedSubtitleError, revisionStamp } from "../embedded-subtitles.js";
import { errorMessage } from "../errors.js";
import { folderMoveHolding, HeldByFolderMove } from "../folder-move-lock.js";
import { logger } from "../logger.js";
import { readSettings } from "../settings-schema.js";
import { broadcast } from "../sse.js";
import { clearExtractionWork, EXTRACTIONS_AT_ONCE } from "./extract.js";
import { saveTracks } from "./save.js";
import { probeTracks } from "./tracks.js";

interface Row {
  id: number;
  video_path: string;
  stamp: string;
  tracks: string;
  state: ExtractionState;
  attempts: number;
  error: string | null;
}

const MAX_ATTEMPTS = 2;
// The file is the same on the next try: its text, its folder's rights and FFmpeg itself do not change by waiting.
const FINAL_STATUSES = new Set([403, 404, 412, 503]);

const running = new Map<number, { video: string; abort: AbortController }>();
let announced = false;
/** What the queue did since it last stood empty. In memory: after a restart it counts what is left. */
let done = 0;
let failed = 0;

const count = db.prepare("SELECT COUNT(*) FROM embedded_extractions WHERE state IN ('pending', 'running')").pluck();
const rowOf = db.prepare("SELECT * FROM embedded_extractions WHERE video_path = ?");

/** The queue's progress, or null while it has nothing to do. */
export function extractionStatus(): ExtractionStatus | null {
  const left = count.get() as number;
  if (left === 0) return null;
  return {
    total: left + done + failed,
    done,
    failed,
    running: [...running.values()].map((r) => path.basename(r.video)),
  };
}

export function extractionOf(video: string): { state: ExtractionState; error: string | null } | null {
  const row = rowOf.get(video) as Row | undefined;
  return row ? { state: row.state, error: row.error } : null;
}

/** The tracks of this version of a video that could not be extracted. */
export function failedTracks(video: string, revision: string): ReadonlySet<number> {
  const row = rowOf.get(video) as Row | undefined;
  return new Set(
    row?.state === "error" && row.stamp === revisionStamp(revision) ? (JSON.parse(row.tracks) as number[]) : [],
  );
}

/**
 * Asks for tracks of a video, added to those already waiting for it. Writes
 * only the row, so a scan can call it among its other writes; the caller
 * starts the queue.
 */
export function requestExtraction(video: string, revision: string, tracks: readonly number[]): void {
  if (tracks.length === 0) return;
  const stamp = revisionStamp(revision);
  const row = rowOf.get(video) as Row | undefined;
  const merged = row && row.state !== "error" && row.stamp === stamp ? (JSON.parse(row.tracks) as number[]) : [];
  const all = JSON.stringify([...new Set([...merged, ...tracks])]);
  if (row?.state === "running" && all === row.tracks) return;
  db.prepare(
    `INSERT INTO embedded_extractions (video_path, stamp, tracks) VALUES (?, ?, ?)
     ON CONFLICT (video_path) DO UPDATE SET stamp = excluded.stamp, tracks = excluded.tracks,
       state = CASE state WHEN 'running' THEN 'running' ELSE 'pending' END, attempts = 0, error = NULL`,
  ).run(video, stamp, all);
}

/** Starts waiting extractions, up to the limit. Safe to call at any time. */
export function startExtractions(): void {
  while (running.size < EXTRACTIONS_AT_ONCE) {
    const row = nextRow();
    if (!row) break;
    db.prepare("UPDATE embedded_extractions SET state = 'running', attempts = attempts + 1 WHERE id = ?").run(row.id);
    const abort = new AbortController();
    running.set(row.id, { video: row.video_path, abort });
    void runRow(row, abort.signal).finally(() => {
      running.delete(row.id);
      announce();
      startExtractions();
    });
  }
  announce();
}

function nextRow(): Row | undefined {
  const rows = db.prepare("SELECT * FROM embedded_extractions WHERE state = 'pending' ORDER BY id").iterate();
  // A folder being moved keeps its rows waiting; the next scan or request starts them.
  for (const row of rows as IterableIterator<Row>) if (!folderMoveHolding(row.video_path)) return row;
  return undefined;
}

function announce(): void {
  const status = extractionStatus();
  if (!status) {
    done = 0;
    failed = 0;
  }
  if (status || announced) broadcast("extraction:update", status ?? {});
  announced = status !== null;
}

async function runRow(row: Row, signal: AbortSignal): Promise<void> {
  const name = path.basename(row.video_path);
  const started = Date.now();
  const wanted = JSON.parse(row.tracks) as number[];
  try {
    const probe = await probeTracks(row.video_path, { identify: true, signal });
    if (revisionStamp(probe.revision) !== row.stamp)
      throw new EmbeddedSubtitleError(412, "The video changed. Check its tracks again.");
    const results = await saveTracks(row.video_path, probe.revision, tracksAt(probe, wanted), {
      srtCopy: readSettings().embedded_srt_copy,
      signal,
    });
    const problems = results.filter((result) => result.result === "failed");
    const saved = results.filter((result) => result.result === "saved").length;
    logger.info(
      "scan",
      `Extraction from ${name}: ${saved} saved, ${results.length - saved - problems.length} already there, ${problems.length} failed, in ${((Date.now() - started) / 1000).toFixed(1)} s`,
    );
    if (problems.length === 0) return finish(row, wanted);
    fail(row, problems.map((problem) => `${problem.file}: ${problem.error}`).join(" "), [
      ...new Set(problems.map((problem) => problem.track)),
    ]);
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof HeldByFolderMove) {
      db.prepare("UPDATE embedded_extractions SET state = 'pending', attempts = 0 WHERE id = ?").run(row.id);
      return;
    }
    const final = error instanceof EmbeddedSubtitleError && FINAL_STATUSES.has(error.status);
    if (!final && row.attempts + 1 < MAX_ATTEMPTS) {
      db.prepare("UPDATE embedded_extractions SET state = 'pending' WHERE id = ?").run(row.id);
      logger.warn("scan", `Extraction from ${name} failed and is tried once more: ${errorMessage(error)}`);
      return;
    }
    fail(row, errorMessage(error), wanted);
  }
}

function tracksAt(probe: EmbeddedSubtitleProbe, indexes: readonly number[]) {
  return indexes.map((index) => {
    const track = probe.tracks.find((entry) => entry.index === index);
    if (!track) throw new EmbeddedSubtitleError(412, "The video changed. Check its tracks again.");
    return track;
  });
}

/** Takes a finished video off the queue, unless more of its tracks were asked for while it ran. */
function finish(row: Row, extracted: readonly number[]): void {
  const now = rowOf.get(row.video_path) as Row | undefined;
  const left = now ? (JSON.parse(now.tracks) as number[]).filter((index) => !extracted.includes(index)) : [];
  if (left.length > 0) {
    db.prepare("UPDATE embedded_extractions SET state = 'pending', attempts = 0, tracks = ? WHERE id = ?").run(
      JSON.stringify(left),
      row.id,
    );
    return;
  }
  db.prepare("DELETE FROM embedded_extractions WHERE id = ?").run(row.id);
  done++;
}

function fail(row: Row, error: string, tracks: readonly number[]): void {
  db.prepare("UPDATE embedded_extractions SET state = 'error', error = ?, tracks = ? WHERE id = ?").run(
    error,
    JSON.stringify(tracks),
    row.id,
  );
  failed++;
  logger.error("scan", `Extraction from ${path.basename(row.video_path)} failed: ${error}`);
}

/** Stops every extraction, or one video's. Files already saved stay. Returns how many were stopped. */
export function cancelExtractions(video?: string): number {
  for (const entry of running.values())
    if (video === undefined || entry.video === video) entry.abort.abort(new Error("Extraction cancelled"));
  const { changes } = db
    .prepare("DELETE FROM embedded_extractions WHERE state IN ('pending', 'running') AND (? IS NULL OR video_path = ?)")
    .run(video ?? null, video ?? null);
  if (changes > 0) logger.info("scan", `Cancelled ${changes} subtitle extraction(s)`);
  announce();
  return changes;
}

/** Takes up what a restart interrupted. A half-written file was never published, so the work starts over. */
export async function resumeExtractionsOnBoot(): Promise<void> {
  await clearExtractionWork();
  db.prepare("UPDATE embedded_extractions SET state = 'pending', attempts = 0 WHERE state = 'running'").run();
  startExtractions();
}
