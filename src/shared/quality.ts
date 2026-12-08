/**
 * Subtitle quality checks on a finished translation: cues shown too briefly
 * to read, cues that overlap the next one, and lines too long for one row.
 * The server computes flags from the output file each time; only their count
 * is stored on the job.
 */
export const QUALITY_KINDS = ["cps", "overlap", "long_line", "short"] as const;

/**
 * - `cps`: more characters per second than a reader keeps up with.
 * - `overlap`: the cue is still on screen when the next one starts.
 * - `long_line`: one of its lines is wider than a subtitle row.
 * - `short`: on screen for less than the shortest readable duration.
 */
export type QualityKind = (typeof QUALITY_KINDS)[number];

export interface QualityFlag {
  /** 1-based position of the cue in the checked file. */
  index: number;
  kind: QualityKind;
  /** What was measured: characters per second, overlap in ms, line width in characters, or duration in ms. */
  value: number;
  /** The limit `value` broke, in the same unit. */
  limit: number;
}

/** The body of POST /api/jobs/:id/quality-fix. */
export interface QualityFixRequest {
  kinds: QualityKind[];
}

/** What POST /api/jobs/:id/quality-fix did to the output file. */
export interface QualityFixResult {
  ok: true;
  /** Cues whose timing or line breaks changed; 0 when the file already met every rule it could. */
  fixed: number;
  /** Flags left after the fix, which the rules cannot resolve (no free time before the next cue, a word wider than a row). */
  remaining: number;
}
