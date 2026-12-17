export const QUALITY_KINDS = ["cps", "overlap", "long_line", "short"] as const;

export type QualityKind = (typeof QUALITY_KINDS)[number];

export const QUALITY_UNIT = {
  cps: "characters_per_second",
  overlap: "ms",
  long_line: "characters",
  short: "ms",
} as const satisfies Record<QualityKind, string>;

export interface QualityFlag {
  index: number;
  kind: QualityKind;
  value: number;
  limit: number;
}

/** How many cues carry a kind's flag, and how many of those a Fix of every kind clears. */
export interface QualityKindCount {
  kind: QualityKind;
  count: number;
  fixable: number;
}

export type QualityReport =
  | { status: "checked"; counts: QualityKindCount[] }
  | { status: "missing_output" }
  | { status: "unsupported_format" };

export interface QualityFixRequest {
  kinds: QualityKind[];
}

export interface QualityFixResult {
  ok: true;
  fixed: number;
  remaining: QualityKindCount[];
}

/** A finished translation's quality flags as last counted: every kind's together, and how many a Fix of every kind clears. */
export interface QualityTally {
  flagged: number;
  fixable: number;
}

export const tallyOf = (counts: readonly QualityKindCount[]): QualityTally => ({
  flagged: counts.reduce((sum, entry) => sum + entry.count, 0),
  fixable: counts.reduce((sum, entry) => sum + entry.fixable, 0),
});

/**
 * Why Fix left a file as it was: the job is no longer a finished translation,
 * another job writes the file or it is being translated, the file is gone, it
 * is not SRT or VTT, or it could not be read or written.
 */
export const QUALITY_FIX_REFUSALS = ["not_finished", "in_use", "missing", "unsupported", "failed"] as const;
export type QualityFixRefusal = (typeof QUALITY_FIX_REFUSALS)[number];

export interface BulkQualityFixRequest {
  ids: number[];
}

/** Fix of every kind run on many finished translations, one after another. */
export interface BulkQualityFixResult {
  ok: true;
  /** Lines changed, in every file together. */
  fixed: number;
  /** Files Fix changed. */
  files: number;
  /** Files Fix read and found nothing to change in. */
  unchanged: number;
  skipped: { id: number; reason: QualityFixRefusal }[];
}
