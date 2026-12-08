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

export interface QualityFixRequest {
  kinds: QualityKind[];
}

export interface QualityFixResult {
  ok: true;
  fixed: number;
  remaining: number;
}
