import fs from "node:fs";
import { logger } from "../logger.js";
import { errorMessage } from "../errors.js";
import { writeFileAtomically } from "../shared-files.js";
import { isReviewIssue, REVIEW_SKIPS, type ReviewFlag } from "../../shared/review.js";
import type { ReviewProgress } from "./review-pass.js";

/**
 * Which cues of a stopped job are really translated. The `.part` subtitle cannot
 * say: it shows the source text for a cue with no translation yet, so a translated
 * cue and an untranslated one look alike. This sidecar sits beside it, tied to the
 * job's work key, and goes away when the job finishes.
 */
const CUE_PROGRESS_SUFFIX = ".part.json";

interface StoredProgress {
  workKey: string;
  cues: Record<string, string>;
  /** Labels of the connections that translated them, since the job row is reset between runs. */
  connections?: string[];
  /** Cues whose saved text the model sent back untranslated, retried or not. */
  untranslated?: number[];
  review?: SavedReview;
}

export interface SavedReview extends ReviewProgress {
  key: string;
}

export interface CueProgress {
  cues: Map<number, string>;
  connections: string[];
  untranslated: number[];
  review?: SavedReview;
}

export function cueProgressPath(outputPath: string): string {
  return `${outputPath}${CUE_PROGRESS_SUFFIX}`;
}

export function removeCueProgress(outputPath: string): void {
  fs.rmSync(cueProgressPath(outputPath), { force: true });
  fs.rmSync(`${cueProgressPath(outputPath)}.tmp`, { force: true });
}

/** The translated cues saved for this exact work, by cue index. Anything else is discarded. */
export function loadCueProgress(outputPath: string, workKey: string): CueProgress {
  const file = cueProgressPath(outputPath);
  let stored: StoredProgress;
  try {
    stored = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    removeCueProgress(outputPath);
    return { cues: new Map(), connections: [], untranslated: [] };
  }
  if (stored?.workKey !== workKey || typeof stored.cues !== "object" || stored.cues === null) {
    removeCueProgress(outputPath);
    return { cues: new Map(), connections: [], untranslated: [] };
  }
  return {
    cues: new Map(
      Object.entries(stored.cues)
        .filter(([, text]) => typeof text === "string")
        .map(([index, text]) => [Number(index), text]),
    ),
    connections: Array.isArray(stored.connections)
      ? stored.connections.filter((label) => typeof label === "string")
      : [],
    untranslated: Array.isArray(stored.untranslated) ? stored.untranslated.filter(Number.isSafeInteger) : [],
    ...readReview(stored.review),
  };
}

function readReview(raw: unknown): { review?: SavedReview } {
  if (!raw || typeof raw !== "object") return {};
  const { key, done, flags, missed, unread } = raw as Record<string, unknown>;
  if (typeof key !== "string" || !isCount(done) || !Array.isArray(flags)) return {};
  const read = flags.map(readFlag);
  if (!read.every((flag) => flag !== null)) return {};
  const left = readMissed(missed);
  return { review: { key, done, flags: read, ...(left && { missed: left, unread: readUnread(unread) }) } };
}

function readUnread(raw: unknown): [number, number][] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((range): [number, number][] =>
    Array.isArray(range) && range.length === 2 && range.every(isCount) ? [[range[0], range[1]]] : [],
  );
}

function readMissed(raw: unknown): ReviewProgress["missed"] {
  if (!raw || typeof raw !== "object") return undefined;
  const { lines, reason } = raw as Record<string, unknown>;
  const skip = REVIEW_SKIPS.find((known) => known === reason);
  return isCount(lines) && skip ? { lines, reason: skip } : undefined;
}

function readFlag(raw: unknown): ReviewFlag | null {
  if (!raw || typeof raw !== "object") return null;
  const { index, issue, note, suggestion, translation, applied } = raw as Record<string, unknown>;
  if (!isCount(index) || index < 1 || !isReviewIssue(issue)) return null;
  if (typeof note !== "string" || typeof translation !== "string" || typeof applied !== "boolean") return null;
  if (suggestion !== undefined && typeof suggestion !== "string") return null;
  return { index, issue, note, ...(suggestion !== undefined && { suggestion }), translation, applied };
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Best-effort, like the `.part` save: a failure only means less to resume. Written whole, then renamed. */
export function saveCueProgress(
  outputPath: string,
  workKey: string,
  cues: ReadonlyMap<number, string>,
  connections: readonly string[] = [],
  untranslated: Iterable<number> = [],
  review?: SavedReview,
): void {
  const file = cueProgressPath(outputPath);
  try {
    const stored: StoredProgress = {
      workKey,
      cues: Object.fromEntries(cues),
      connections: [...connections],
      untranslated: [...untranslated],
      ...(review && { review }),
    };
    writeFileAtomically(file, JSON.stringify(stored));
  } catch (error) {
    logger.warn("translate", `Could not save translation progress for ${outputPath}: ${errorMessage(error) || error}`);
  }
}
