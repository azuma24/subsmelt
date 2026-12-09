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
