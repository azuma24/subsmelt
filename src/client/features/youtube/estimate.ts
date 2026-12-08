import { needsExactDate } from "../../../shared/posted-dates";
import type { YoutubeBackfill, YoutubeMedia, YoutubePreviewEntry, YoutubeVideo } from "../../types";

// Rough sizes from yt-dlp downloads of real videos, in GB per hour of video.
const AUDIO_GB_PER_HOUR = 0.058;
const VIDEO_GB_PER_HOUR: Record<number, number> = { 480: 0.25, 720: 0.5, 1080: 0.9, 1440: 1.8, 2160: 4.0 };

export interface SelectionEstimate {
  videos: number;
  hours: number;
  gigabytes: number;
  /** Counted from YouTube's rounded-sm post dates; the real set is decided with exact dates. */
  approximate: boolean;
}

/** Whether a backfill keeps a video posted on `posted`, a date that may be rounded. */
function keeps(backfill: YoutubeBackfill, posted: string | null): boolean {
  switch (backfill.kind) {
    case "all":
      return true;
    case "none":
      return false;
    case "posted_since":
      return posted !== null && posted >= backfill.date;
  }
}

/** Whether changing the backfill from `from` to `to` can only leave videos out, never bring one in. */
export function onlyNarrows(from: YoutubeBackfill, to: YoutubeBackfill): boolean {
  if (to.kind === "none" || from.kind === "all") return true;
  if (to.kind === "all" || from.kind === "none") return false;
  return to.date >= from.date;
}

/**
 * The videos the filter left out that `backfill` can bring in. A rounded or
 * missing date near the cutoff counts too: the server keeps such a video when
 * its exact date falls on the near side, so this errs toward asking first.
 */
export function releasableCount(videos: YoutubeVideo[], backfill: YoutubeBackfill, today: string): number {
  const mayKeep = (posted: string | null) =>
    keeps(backfill, posted) || (backfill.kind === "posted_since" && needsExactDate(posted, backfill.date, today));
  return videos.filter(
    (v) =>
      v.status === "skipped" &&
      (v.skip_kind === "before_start" || v.skip_kind === "date_unknown") &&
      !v.removed_at &&
      mayKeep(v.published_at),
  ).length;
}

/** A followed playlist's listed videos in the shape a preview lists them. */
export function listedEntries(videos: YoutubeVideo[]): YoutubePreviewEntry[] {
  return videos
    .filter((v) => !v.removed_at && v.status !== "unavailable")
    .map((v) => ({ posted: v.published_at, durationS: v.duration_s, kind: v.content_kind }));
}

export function estimateSelection(
  entries: YoutubePreviewEntry[],
  backfill: YoutubeBackfill,
  media: YoutubeMedia,
): SelectionEstimate {
  const rows = entries.filter((e) => keeps(backfill, e.posted));
  const hours = rows.reduce((sum, e) => sum + (e.durationS ?? 0), 0) / 3600;
  const rate = media.type === "audio" ? AUDIO_GB_PER_HOUR : VIDEO_GB_PER_HOUR[media.maxHeight];
  return { videos: rows.length, hours, gigabytes: hours * rate, approximate: backfill.kind === "posted_since" };
}

/** "YYYY-MM" to the number of videos posted that month, from rounded-sm dates. */
export function postedPerMonth(entries: YoutubePreviewEntry[]): Map<string, number> {
  const months = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.posted) continue;
    const month = entry.posted.slice(0, 7);
    months.set(month, (months.get(month) ?? 0) + 1);
  }
  return months;
}

export function formatGigabytes(gb: number): string {
  return `${gb >= 10 ? gb.toFixed(0) : gb.toFixed(1)} GB`;
}

/** A channel's preview without the Shorts and live streams its follow leaves out. Playlist entries have no kind. */
export function includedEntries(
  entries: YoutubePreviewEntry[],
  include: { shorts: boolean; live: boolean },
): YoutubePreviewEntry[] {
  return entries.filter((e) => (e.kind === "short" ? include.shorts : e.kind === "live" ? include.live : true));
}
