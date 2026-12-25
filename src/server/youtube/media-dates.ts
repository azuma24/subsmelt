import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "../errors.js";
import { changingFiles, folderMoveHolding } from "../folder-move-lock.js";
import { logger } from "../logger.js";
import { MEDIA_DIR } from "../scanner.js";
import { videoMarkLists } from "../transcription-history.js";
import type { YoutubeStore } from "./store.js";

// Some file systems keep modification times to the second or two.
const SAME_TIME_MS = 2000;
// The workers wait this long for the startup pass; a slow or hung media mount must not hold them back.
export const BOOT_DATING_WAIT_MS = 30_000;
// Past the wait, how long the workers still wait for the one file being dated; a change that hangs must not hold them.
export const IN_FLIGHT_DATING_WAIT_MS = 5_000;
// A file the startup pass could not date is looked at again at the first start after this, not at every start.
const UNDATED_RETRY_MS = 24 * 3_600_000;

const validDate = (date: Date) => (Number.isNaN(date.getTime()) ? null : date);

/** Noon UTC of a YYYY-MM-DD day: the same calendar day in every time zone from UTC-12 to UTC+11. */
const dayOnly = (day: string) => validDate(new Date(`${day}T12:00:00Z`));

/** When YouTube says the video went up: the exact second when the info JSON has it, else noon UTC of the day. */
export function uploadedAt(info: Record<string, unknown>): Date | null {
  if (typeof info.timestamp === "number" && Number.isFinite(info.timestamp))
    return validDate(new Date(info.timestamp * 1000));
  const day = typeof info.upload_date === "string" && /^\d{8}$/.test(info.upload_date) ? info.upload_date : null;
  return day ? dayOnly(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`) : null;
}

/**
 * Sets a downloaded media file's access and modification times to its upload
 * time. Only the media file: the scanner orders subtitle pairs by their own
 * times. A file that cannot be dated keeps its date, and the download stands.
 * A file scans skip keeps its mark, which is tied to its time.
 */
export async function dateMediaFile(file: string, date: Date): Promise<boolean> {
  try {
    const marked = videoMarkLists.filter((marks) => marks.has(file));
    await fs.promises.utimes(file, date, date);
    for (const marks of marked) marks.mark(file);
    return true;
  } catch (error) {
    logger.warn("youtube", `Could not date ${path.basename(file)} with its upload time: ${errorMessage(error)}`);
    return false;
  }
}

/** The upload time of a downloaded file: from the info JSON saved beside it, else the exact day looked up before. */
async function knownUploadTime(store: YoutubeStore, file: string, videoId: string): Promise<Date | null> {
  const info = path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.info.json`);
  try {
    const fromInfo = uploadedAt(JSON.parse(await fs.promises.readFile(info, "utf8")) as Record<string, unknown>);
    if (fromInfo) return fromInfo;
  } catch {
    // No info JSON, or one that does not parse: the exact-date table may still know the day.
  }
  const day = store.exactDate(videoId);
  return day ? dayOnly(day) : null;
}

export interface MediaDating {
  dated: number;
  alreadyDated: number;
  missing: number;
  unknown: number;
  failed: number;
}

const sameTime = (a: number, b: number) => Math.abs(a - b) < SAME_TIME_MS;

/**
 * Tells a startup pass to change no more files, and waits up to `waitMs` for
 * the one it is changing, if any. Resolves with that file while its change is
 * still running, else null.
 */
export class DatingStop {
  stopped = false;
  private changing: { file: string; change: Promise<unknown> } | null = null;

  changes<T>(file: string, change: Promise<T>): Promise<T> {
    const current = { file, change };
    this.changing = current;
    return change.finally(() => {
      if (this.changing === current) this.changing = null;
    });
  }

  async stop(waitMs: number): Promise<string | null> {
    this.stopped = true;
    const changing = this.changing;
    if (!changing) return null;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(changing.file), waitMs);
    });
    const outcome = await Promise.race([changing.change.then(() => null), late]);
    clearTimeout(timer);
    return outcome;
  }
}

/**
 * Dates the media files downloaded before downloads were dated. Runs at
 * every start, before anything that reads a media file's time, and changes
 * only files whose time differs from the upload time, so a second run, or one
 * after a crash, dates nothing twice. A file still at the time it was dated to
 * is not looked at again. A symlink at a media path is not a file SubSmelt
 * downloaded, so neither it nor what it points to is touched. A file missing,
 * without a known upload time or that could not be dated waits a day, so it
 * cannot use up a later start's wait. Once `stop` is told, the pass changes
 * no more files and leaves them to the next start.
 */
export async function dateDownloadedMedia(
  store: YoutubeStore,
  { stop = new DatingStop(), now = new Date() }: { stop?: DatingStop; now?: Date } = {},
): Promise<MediaDating> {
  const result: MediaDating = { dated: 0, alreadyDated: 0, missing: 0, unknown: 0, failed: 0 };
  const retryAt = new Date(now.getTime() + UNDATED_RETRY_MS).toISOString();
  const downloaded = store.downloadedMedia(now.toISOString());
  /** Dates one file; false once the pass was told to stop. */
  const dateOne = async ({ videoId, mediaPath, datedMtimeMs }: (typeof downloaded)[number]): Promise<boolean> => {
    if (stop.stopped) return false;
    // Read again: a folder move this file waited for has given it a new path.
    const file = path.join(MEDIA_DIR, store.getVideo(videoId)?.media_path ?? mediaPath);
    // A move that has not finished tells its files apart by their time: they are dated at a start after it ends.
    if (folderMoveHolding(file)) return true;
    const stat = await fs.promises.lstat(file).catch(() => null);
    if (!stat?.isFile()) {
      result.missing += 1;
      store.mediaDatingWaits(videoId, retryAt);
      return true;
    }
    if (datedMtimeMs !== null && sameTime(stat.mtimeMs, datedMtimeMs)) {
      result.alreadyDated += 1;
      return true;
    }
    const date = await knownUploadTime(store, file, videoId);
    if (!date) {
      result.unknown += 1;
      store.mediaDatingWaits(videoId, retryAt);
      return true;
    }
    if (sameTime(stat.mtimeMs, date.getTime())) result.alreadyDated += 1;
    else if (stop.stopped) return false;
    else if (await stop.changes(file, dateMediaFile(file, date))) result.dated += 1;
    else {
      result.failed += 1;
      store.mediaDatingWaits(videoId, retryAt);
      return true;
    }
    store.mediaDated(videoId, date.getTime());
    return true;
  };
  // A folder move tells its files apart by their time, so a file is dated only while no move runs.
  for (const media of downloaded) if (!(await changingFiles(() => dateOne(media)))) break;
  if (downloaded.length > 0)
    logger.info(
      "youtube",
      `Dated ${result.dated} downloaded file(s) with their YouTube upload time; ${result.alreadyDated} already dated, ${result.missing} missing, ${result.unknown} without a known date, ${result.failed} failed${stop.stopped ? "; the rest wait for the next start" : ""}`,
    );
  return result;
}

/**
 * The startup pass as the workers wait for it: at most `limitMs`, after which
 * the pass stops at the next file, and the workers start once the file it is
 * dating, if any, is done, or after `inFlightMs` more. Dating a file changes
 * its time, which an upload or a subtitle intake that started reading the
 * file takes for the file having changed, so the rest wait for the next
 * start; a file still being dated then may fail one upload, which is retried.
 * Resolves whether the pass finished in time.
 */
export async function dateDownloadedMediaAtBoot(
  store: YoutubeStore,
  limitMs = BOOT_DATING_WAIT_MS,
  inFlightMs = IN_FLIGHT_DATING_WAIT_MS,
): Promise<boolean> {
  const stop = new DatingStop();
  const pass = dateDownloadedMedia(store, { stop }).then(
    () => true,
    (error) => {
      logger.error("youtube", `Dating downloaded files failed: ${errorMessage(error)}`);
      return true;
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs);
  });
  const finished = await Promise.race([pass, waited]);
  clearTimeout(timer);
  if (!finished) {
    logger.warn(
      "youtube",
      `Dating downloaded files is taking more than ${limitMs / 1000} s; SubSmelt starts its work now and dates the rest at the next start`,
    );
    const late = await stop.stop(inFlightMs);
    if (late)
      logger.warn(
        "youtube",
        `Dating ${path.basename(late)} is still not done after ${inFlightMs / 1000} s; SubSmelt starts its work anyway, and an upload reading the file may fail once and is retried`,
      );
  }
  return finished;
}
