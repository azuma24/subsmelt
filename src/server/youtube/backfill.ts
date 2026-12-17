import { needsExactDate } from "../../shared/posted-dates.js";
import type { Backfill } from "./playlists.js";

export interface BackfillEntry {
  videoId: string;
  /** YYYY-MM-DD, rounded by YouTube in a flat listing. */
  publishedAt: string | null;
}

export interface BackfillDeps {
  /** Exact upload date (YYYY-MM-DD) from one per-video metadata call, or null when unknown. */
  exactUploadDate: (videoId: string) => Promise<string | null>;
  today: string;
}

export interface BackfillSelection {
  selected: Set<string>;
  /** Videos only an exact date can decide, whose lookup found none: neither kept nor left out. */
  undecided: Set<string>;
  /** Exact upload dates looked up while deciding, to store in place of the rounded ones. */
  exactDates: Map<string, string>;
}

/** Decides which videos already in a playlist the backfill filter keeps. */
export async function selectBackfill(
  backfill: Backfill,
  entries: BackfillEntry[],
  deps: BackfillDeps,
): Promise<BackfillSelection> {
  const exactDates = new Map<string, string>();
  const undecided = new Set<string>();
  switch (backfill.kind) {
    case "all":
      return { selected: new Set(entries.map((e) => e.videoId)), undecided, exactDates };
    case "none":
      return { selected: new Set(), undecided, exactDates };
    case "posted_since": {
      const selected = new Set<string>();
      for (const entry of entries) {
        const lookUp = needsExactDate(entry.publishedAt, backfill.date, deps.today);
        const date = lookUp ? await deps.exactUploadDate(entry.videoId) : entry.publishedAt;
        if (lookUp && date) exactDates.set(entry.videoId, date);
        if (!date) undecided.add(entry.videoId);
        else if (date >= backfill.date) selected.add(entry.videoId);
      }
      return { selected, undecided, exactDates };
    }
  }
}
