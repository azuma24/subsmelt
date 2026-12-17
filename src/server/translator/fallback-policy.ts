import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { errorMessage } from "../errors.js";
/**
 * Budgets for the cascade-and-fallback path, and the loop that walks a line
 * through it.
 *
 * These numbers are the fix for a job that could occupy ~10 hours instead of
 * failing: the per-line fallback used to inherit the full job timeout AND its
 * own retry budget, so one unresponsive backend turned a single 20-line chunk
 * into twenty sequential multi-minute stalls. They lived as constants inside
 * `translateFile`, where no test could reach them.
 */

/** Per-line calls are small; they must not inherit a multi-minute job timeout. */
export const SINGLE_LINE_TIMEOUT_CAP_MS = 60_000;
/**
 * The longest Retry-After a single line waits out before its one retry. The
 * chunk pass already tried hard, so a line is asked again only when its server
 * is busy, and fails when the server asks for a longer wait.
 */
export const SINGLE_LINE_RETRY_AFTER_CAP_MS = 30_000;
/** Consecutive line failures before the whole fallback is abandoned. */
export const SINGLE_LINE_FAILURE_LIMIT = 3;
/**
 * A chunk whose replies did not fit it (unparsed, miscounted, cut off, or too
 * long for the model's context) is sent again in halves, and each half that
 * still does not fit is halved again. A piece this short goes line by line.
 */
export const MIN_HALVED_CHUNK_LINES = 5;

/**
 * Pieces of MIN_HALVED_CHUNK_LINES or fewer that may fail to fit before a
 * file stops halving: a model that never returns the right line count would
 * otherwise cost every chunk a cascade of halves before it goes line by line.
 */
export const HALVING_MISFITS_PER_FILE = 2;

/** Whether a file still sends a chunk that did not fit again in halves. */
export interface Halving {
  readonly allowed: boolean;
  /** Counts a piece of MIN_HALVED_CHUNK_LINES or fewer that did not fit. */
  noteMinimumMisfit(): void;
}

export function createHalving(): Halving {
  let misfits = 0;
  return {
    get allowed() {
      return misfits < HALVING_MISFITS_PER_FILE;
    },
    noteMinimumMisfit() {
      misfits += 1;
    },
  };
}

/**
 * When a chunk's line counts as untranslated (see untranslated-line.ts), and
 * how much asking again may cost. A flagged line is asked again with the
 * chunk's other flagged lines in one request: one round per chunk, and at
 * most `roundsPerFile` rounds per file, so a model that never writes the
 * target language costs a bounded number of extra requests.
 */
export const UNTRANSLATED_RETRY = {
  /** A source with fewer letters than this is too short to judge. */
  minLetters: 4,
  /** The share of a line's letters in the source's script, not the target's, that marks it untranslated. */
  sourceScriptShare: 0.8,
  /** Words an unchanged line needs to count when source and target share a script. */
  minWordsWhenSameScript: 3,
  /**
   * The share of a file's letters in scripts the target does not use above
   * which its lines in the target's script read as already translated, as
   * English lines of a Japanese file do in a job into English.
   */
  foreignFileShare: 0.5,
  /** The share of a line's words that are code above which it is code, kept as written and never untranslated. */
  codeShare: 0.5,
  /**
   * How much lower a retry's share of source-script letters must be than the
   * first answer's for the retry to replace it. Above 1 - sourceScriptShare,
   * so a retry that still reads as untranslated never does.
   */
  retryMargin: 0.25,
  roundsPerChunk: 1,
  roundsPerFile: 20,
  /** Rounds a resumed run spends on lines an earlier run saved untranslated, apart from roundsPerFile. */
  roundsPerResume: 5,
};

/**
 * Timeout for a single-line call: the job timeout, capped. An unset job timeout
 * still gets the cap rather than running unbounded.
 */
export function singleLineTimeoutMs(jobTimeoutMs: number | undefined): number {
  return jobTimeoutMs ? Math.min(jobTimeoutMs, SINGLE_LINE_TIMEOUT_CAP_MS) : SINGLE_LINE_TIMEOUT_CAP_MS;
}

export interface LineFallbackResult {
  /** Translations by index; a slot stays null when that line could not be done. */
  translations: (string | null)[];
  /** Lines that failed before the run was abandoned. */
  failures: number;
}

export interface LineFallbackOptions {
  /** Translate one line, or throw. */
  translateLine: (lineText: string, index: number) => Promise<string>;
  /** Consecutive failures tolerated before giving up. */
  failureLimit?: number;
  /** Called for the error that triggered the abort. */
  onAbort?: (error: unknown, consecutiveFailures: number) => void;
}

/**
 * Walk lines through the per-line fallback, abandoning the whole run once the
 * backend has clearly stopped answering.
 *
 * Throws on abort (and propagates STOP_REQUESTED and an outage immediately) so the caller
 * fails the chunk rather than grinding through every remaining line at one full
 * timeout each — which is exactly what made jobs look hung.
 */
export async function runLineFallback(lines: string[], options: LineFallbackOptions): Promise<LineFallbackResult> {
  const limit = options.failureLimit ?? SINGLE_LINE_FAILURE_LIMIT;
  const translations: (string | null)[] = new Array(lines.length).fill(null);
  let consecutiveFailures = 0;
  let failures = 0;

  for (let index = 0; index < lines.length; index++) {
    try {
      translations[index] = await options.translateLine(lines[index], index);
      consecutiveFailures = 0;
    } catch (error) {
      if (errorMessage(error) === "STOP_REQUESTED" || error instanceof DependencyUnavailableError) throw error;
      consecutiveFailures += 1;
      failures += 1;
      if (consecutiveFailures >= limit) {
        options.onAbort?.(error, consecutiveFailures);
        throw new Error(
          `Per-line fallback aborted after ${consecutiveFailures} consecutive failures: ${errorMessage(error) || error}`,
        );
      }
    }
  }

  return { translations, failures };
}
