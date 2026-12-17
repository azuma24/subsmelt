import type { ResolvedConnection } from "../connections.js";
import { logger } from "../logger.js";
import { controlledAbortError } from "./ai-client.js";
import type { ChunkAttempt, ChunkHedger } from "./chunk-hedge.js";
import { type ChunkCallHooks, type ChunkTranslator, isAbort } from "./chunk-translator.js";
import { buildChunkGlossaryBlock, scanForGlossaryTerms } from "./context.js";
import { ContextOverflowError } from "./context-overflow.js";
import { translatedCueText } from "./cue-edits.js";
import { type Halving, MIN_HALVED_CHUNK_LINES, runLineFallback, UNTRANSLATED_RETRY } from "./fallback-policy.js";
import type { TranslationContext } from "./job-context.js";
import { refineChunk } from "./prompt.js";
import type { SplitRun } from "./split-run.js";
import type { CueSources } from "./subtitle-translation.js";
import { connectionOrder, throwWhenEveryConnectionIsDown, type TranslationJob } from "./translation-job.js";
import type { UntranslatedLines } from "./untranslated-line.js";
import type { SubtitleCue } from "./utils.js";

/** What every chunk of a file reads while it is translated; cue translations change only through `job.subtitle`. */
export interface ChunkWork {
  readonly job: TranslationJob;
  readonly context: TranslationContext;
  readonly sources: CueSources;
  readonly translator: ChunkTranslator;
  /** Finds the lines a chunk got back untranslated, and holds the file's budget for asking them again. */
  readonly untranslated: UntranslatedLines;
  readonly halving: Halving;
}

/** One attempt of a chunk that a split file races on two machines. */
export interface ChunkRace {
  readonly attempt: ChunkAttempt;
  readonly hedger: ChunkHedger;
}

/** "requeue" when the chunk overflowed a context shared with its siblings. */
export type ChunkOutcome = "done" | "requeue";

/** A chunk's place in the file, and what is sent for it. */
interface ChunkWindow {
  /** The chunk's cue indices, in file order. */
  indices: number[];
  /** The first of them; `lines` and every draft are offset from it. */
  start: number;
  /** Source lines from the chunk's first cue to its last. */
  lines: string[];
  hasSourceText: boolean;
  /** The chunk's glossary and read-only context lines, sent before its lines. */
  prompt: string;
}

/** Translations by offset from the window's start; null where a line has none. */
type Draft = (string | null)[];

/** Sent before the lines of a chunk asked again because they came back untranslated. */
const UNTRANSLATED_RETRY_NOTE =
  "These lines came back untranslated. Translate them; keep names, numbers, links, commands, code, product names and technical terms as written, and return a line unchanged if it is already right.\n";

interface FirstPass {
  draft: Draft | null;
  /** The connection that answered, which the refinement reuses. */
  conn: ResolvedConnection | null;
  /** No connection answered, each for the chunk's size or shape (see ChunkAnswer). */
  misfit: boolean;
}

/** A window with no source text needs no request: each of its lines stays blank. */
const blankPass = (window: ChunkWindow): FirstPass => ({
  draft: window.lines.map(() => ""),
  conn: null,
  misfit: false,
});

export async function translateChunk(
  work: ChunkWork,
  block: SubtitleCue[],
  workerIndex: number,
  race?: ChunkRace,
): Promise<ChunkOutcome> {
  if (race?.attempt.record.winner) return "done";
  const window = chunkWindow(work, block);
  // Each connection gets 2 attempts via retryTranslate; on exhaustion we cascade
  // to the next connection. Schema failures are usually systematic, not transient.
  const order = connectionOrder(work.job, workerIndex);
  const signal = race?.attempt.signal ?? work.job.signal;
  if (signal.aborted) throw controlledAbortError(signal);
  const first = window.hasSourceText ? await firstPass(work, window, order, race?.attempt) : blankPass(window);
  if (typeof first === "string") return first;

  let draft = first.draft;
  if (!draft) {
    // A running duplicate may still answer the whole chunk: hear it out first.
    if (race) {
      await race.hedger.waitForDuplicate(race.attempt.record);
      if (race.attempt.record.winner) return "done";
    }
    const pieces = await translateUnanswered(work, block, first.misfit, order, race?.attempt);
    if (pieces === "requeue") return "requeue";
    draft = pieces;
  }
  // A null line stays out of the preview and checkpoint. Only that line goes to the leftover sweep.
  const { outputExt } = work.job.subtitle;
  draft = draft.map((text, i) => (window.lines[i] && text !== null ? translatedCueText(text, outputExt) : text));
  ({ draft } = await retryUntranslated(work, window, draft, order, work.untranslated.takeRound, race?.attempt));
  if (work.job.opts.refinePass && window.hasSourceText && isComplete(draft)) {
    // Reuse the connection that produced pass-1; the primary stands in only
    // when pass-1 came from the single-line fallback path.
    const refined = await refine(work, window, draft, first.conn ?? order[0], race?.attempt);
    if (refined)
      draft = draft.map((text, i) => (window.lines[i] ? (translatedCueText(refined[i], outputExt) ?? text) : text));
  }
  // The first complete answer wins. A partial per-line result must not end a
  // duplicate that could still answer every line.
  if (race) {
    if (!isComplete(draft)) await race.hedger.waitForDuplicate(race.attempt.record);
    if (!race.hedger.claimWin(race.attempt)) return "done";
  }
  keepChunk(work, block, window, draft);
  return "done";
}

/**
 * Asks again for the untranslated lines of chunks an earlier run saved, on the
 * resume budget, until a request goes unanswered: a server that fails it
 * fails the chunks still to translate too, and should fail the job as fast.
 */
export async function retrySavedUntranslated(work: ChunkWork, blocks: SubtitleCue[][]): Promise<void> {
  const { subtitle } = work.job;
  for (const block of blocks) {
    const window = chunkWindow(work, block);
    const saved: Draft = window.lines.map(
      (_, offset) => subtitle.cues[window.start + offset].data?.translatedText ?? null,
    );
    const order = connectionOrder(work.job, 0);
    const retry = await retryUntranslated(work, window, saved, order, work.untranslated.takeResumeRound);
    keepChunk(work, block, window, retry.draft);
    if (retry.unanswered) return;
  }
}

/**
 * Context lines go in the prompt as read-only "preceding/following context",
 * and only the chunk's own lines are sent for translation, so a reply is
 * checked against a stable line count. Sending the padded window instead
 * failed whenever a thinking model translated only the core lines.
 */
function chunkWindow(work: ChunkWork, block: SubtitleCue[]): ChunkWindow {
  const { job, sources, context } = work;
  const indices = block.map((cue) => job.subtitle.indexOf(cue)).sort((a, b) => a - b);
  const start = indices[0];
  const end = indices[indices.length - 1];
  const contextSize = job.opts.contextSize;
  const before = sources.flat.slice(Math.max(0, start - contextSize), start);
  const after = sources.flat.slice(end + 1, Math.min(job.subtitle.total - 1, end + contextSize) + 1);
  const lines = sources.flat.slice(start, end + 1);
  // Active Glossary Injection (§1) — only the terms present in this chunk's
  // own lines, as a compact direct-instruction block; empty when none are.
  const glossary = buildChunkGlossaryBlock(scanForGlossaryTerms(lines.join("\n"), context.glossary));
  return {
    indices,
    start,
    lines,
    hasSourceText: lines.some((text) => text.length > 0),
    prompt: glossary + contextPrefix(before, after),
  };
}

function contextPrefix(before: string[], after: string[]): string {
  let prefix = "";
  if (before.length > 0) prefix += `[Preceding context — DO NOT translate these]\n${before.join("\n")}\n\n`;
  if (after.length > 0) prefix += `[Following context — DO NOT translate these]\n${after.join("\n")}\n\n`;
  return prefix ? `${prefix}[Translate ONLY the lines below]\n` : "";
}

function firstPass(
  work: ChunkWork,
  window: ChunkWindow,
  order: ResolvedConnection[],
  attempt?: ChunkAttempt,
): Promise<FirstPass | ChunkOutcome> {
  if (attempt?.targetConn) return duplicatePass(work, window, attempt, attempt.targetConn);
  return originalPass(work, window, order, attempt);
}

/** A duplicate tries its one connection and ends quietly on any failure: the original attempt is still running and owns the fallback path. */
async function duplicatePass(
  work: ChunkWork,
  window: ChunkWindow,
  attempt: ChunkAttempt,
  target: ResolvedConnection,
): Promise<FirstPass | "done"> {
  try {
    const answer = await work.translator.translateChunkWithFallback(window.lines, [target], window.prompt, {
      signal: attempt.signal,
    });
    return answer.result ? { draft: answer.result, conn: answer.conn, misfit: false } : "done";
  } catch {
    return "done";
  }
}

async function originalPass(
  work: ChunkWork,
  window: ChunkWindow,
  order: ResolvedConnection[],
  attempt?: ChunkAttempt,
): Promise<FirstPass | "requeue"> {
  try {
    const answer = await work.translator.translateChunkWithFallback(
      window.lines,
      order,
      window.prompt,
      raceHooks(work.job.split, attempt),
    );
    return answer.result
      ? { draft: answer.result, conn: answer.conn, misfit: false }
      : { draft: null, conn: null, misfit: answer.misfit };
  } catch (e) {
    if (isAbort(e)) throw e;
    // Only an overflow on a shared server escapes the cascade: requeue it.
    if (e instanceof ContextOverflowError) return "requeue";
    return { draft: null, conn: null, misfit: false };
  }
}

/**
 * A chunk no connection answered. While its replies did not fit, it is sent
 * again in halves, and a half that still does not fit is halved again. A piece
 * of MIN_HALVED_CHUNK_LINES or fewer, or one that failed on its server, goes
 * line by line, and so does every chunk once the file has stopped halving.
 */
async function translateUnanswered(
  work: ChunkWork,
  block: SubtitleCue[],
  misfit: boolean,
  order: ResolvedConnection[],
  attempt?: ChunkAttempt,
): Promise<Draft | "requeue"> {
  const window = chunkWindow(work, block);
  const minimum = block.length <= MIN_HALVED_CHUNK_LINES;
  if (misfit && minimum) work.halving.noteMinimumMisfit();
  if (!misfit || minimum || !work.halving.allowed) return translateLineByLine(work, window, order, attempt);
  const draft: Draft = new Array(window.lines.length).fill(null);
  const middle = Math.ceil(block.length / 2);
  for (const half of [block.slice(0, middle), block.slice(middle)]) {
    const piece = chunkWindow(work, half);
    const answer = work.halving.allowed
      ? await translateHalf(work, half, piece, order, attempt)
      : await translateLineByLine(work, piece, order, attempt);
    if (answer === "requeue") return "requeue";
    draft.splice(piece.start - window.start, answer.length, ...answer);
  }
  return draft;
}

async function translateHalf(
  work: ChunkWork,
  half: SubtitleCue[],
  piece: ChunkWindow,
  order: ResolvedConnection[],
  attempt?: ChunkAttempt,
): Promise<Draft | "requeue"> {
  const pass = piece.hasSourceText ? await originalPass(work, piece, order, attempt) : blankPass(piece);
  if (pass === "requeue") return "requeue";
  return pass.draft ?? translateUnanswered(work, half, pass.misfit, order, attempt);
}

function raceHooks(split: SplitRun | null, attempt?: ChunkAttempt): ChunkCallHooks {
  if (!attempt || !split) return {};
  return {
    signal: attempt.signal,
    // The duplicate already holds that connection's slot for this very chunk.
    skip: (conn) => attempt.record.duplicate?.targetConn === conn,
    onConnection: (conn) => {
      attempt.record.conn = conn;
      attempt.record.connLimit = split.limitOf(conn);
    },
  };
}

/**
 * Asks again for the lines that came back untranslated, together in one
 * request, while the chunk has retry rounds left and `takeRound` grants one.
 * A retry replaces a line only when it translates more of it: a translation
 * can keep commands, names and terms as written on purpose.
 */
async function retryUntranslated(
  work: ChunkWork,
  window: ChunkWindow,
  draft: Draft,
  order: ResolvedConnection[],
  takeRound: () => boolean,
  attempt?: ChunkAttempt,
): Promise<{ draft: Draft; unanswered: boolean }> {
  let flagged = work.untranslated.find(window.lines, draft);
  let rounds = 0;
  let unanswered = false;
  while (flagged.length > 0 && rounds < UNTRANSLATED_RETRY.roundsPerChunk && takeRound()) {
    rounds += 1;
    const answer = await askAgain(work, window, flagged, order, attempt);
    if (!answer) {
      unanswered = true;
      break;
    }
    draft = draft.map((text, offset) => {
      const at = flagged.indexOf(offset);
      if (at < 0 || text === null) return text;
      const next = translatedCueText(answer[at], work.job.subtitle.outputExt);
      return next && work.untranslated.improves(window.lines[offset], text, next) ? next : text;
    });
    flagged = work.untranslated.find(window.lines, draft);
  }
  if (flagged.length > 0) {
    logger.warn(
      "translate",
      `${flagged.length} line(s) came back untranslated${rounds > 0 ? " again after a retry" : ""}; keeping the model's answer`,
    );
  }
  return { draft, unanswered };
}

/** The lines at `offsets` translated anew, or null when no connection answered them. */
async function askAgain(
  work: ChunkWork,
  window: ChunkWindow,
  offsets: number[],
  order: ResolvedConnection[],
  attempt?: ChunkAttempt,
): Promise<string[] | null> {
  const lines = offsets.map((offset) => window.lines[offset]);
  const prompt = window.prompt + UNTRANSLATED_RETRY_NOTE;
  // A duplicate keeps to its one connection, as its first pass did.
  const target = attempt?.targetConn;
  try {
    const answer = target
      ? await work.translator.translateChunkWithFallback(lines, [target], prompt, { signal: attempt.signal })
      : await work.translator.translateChunkWithFallback(lines, order, prompt, raceHooks(work.job.split, attempt));
    return answer.result;
  } catch (e) {
    if (isAbort(e)) throw e;
    return null;
  }
}

/** Bails out once the backend is clearly not answering, instead of walking every line at one full timeout each (see fallback-policy.ts). */
async function translateLineByLine(
  work: ChunkWork,
  window: ChunkWindow,
  order: ResolvedConnection[],
  attempt?: ChunkAttempt,
): Promise<Draft> {
  const { job, sources } = work;
  const signal = attempt?.signal ?? job.signal;
  const { translations } = await runLineFallback(
    window.indices.map((idx) => sources.texts[idx]),
    {
      translateLine: async (lineText, i) => {
        const text = lineText ? await translateLine(work, lineText, order, signal) : "";
        // A raced chunk publishes only its winner's answer, so its lines wait for that.
        if (lineText && !attempt) {
          job.subtitle.show(window.indices[i], text);
          job.subtitle.saveProgress();
        }
        return text;
      },
    },
  );
  const draft: Draft = new Array(window.lines.length).fill(null);
  window.indices.forEach((idx, i) => {
    draft[idx - window.start] = translations[i];
  });
  return draft;
}

/** A declined line stays untranslated here; the leftover sweep decides whether it keeps its source. */
async function translateLine(
  work: ChunkWork,
  lineText: string,
  order: ResolvedConnection[],
  signal: AbortSignal,
): Promise<string> {
  const answer = await work.translator.translateSingleWithFallback(lineText, order, signal).catch((e) => {
    throwWhenEveryConnectionIsDown(work.job, e);
    throw e;
  });
  if ("text" in answer) return answer.text;
  throw answer.error;
}

/**
 * Refinement Pass (Pass 2) — optional editor pass over the pass-1 output,
 * accepted solely when it returns the exact same line count. A refine failure
 * (null, mismatch, network/abort/schema throw) must never discard a good
 * pass-1 translation, so any of them returns null and pass-1 stays.
 */
async function refine(
  work: ChunkWork,
  window: ChunkWindow,
  draft: string[],
  conn: ResolvedConnection,
  attempt?: ChunkAttempt,
): Promise<string[] | null> {
  const { job, context } = work;
  try {
    return await job.health.withConnection(
      conn,
      () =>
        refineChunk(window.lines, draft, {
          apiKey: conn.apiKey,
          apiHost: conn.apiHost,
          model: conn.model,
          provider: conn.provider,
          lang: job.opts.lang,
          additional: context.additional,
          temperature: conn.temperature ?? job.opts.temperature,
          abortSignal: attempt?.signal ?? job.signal,
          disableToolCalls: job.opts.disableToolCalls,
          requestTimeoutMs: job.opts.requestTimeoutMs,
          onUsage: job.usageFor("refine", conn),
        }),
      attempt?.signal,
    );
  } catch (e) {
    if (isAbort(e)) throw e;
    return null;
  }
}

function isComplete(draft: Draft): draft is string[] {
  return draft.every((text) => typeof text === "string");
}

/**
 * Writes a finished chunk into the output and its checkpoint, noting the lines
 * that still read as untranslated; a blank source cue keeps its own text.
 */
function keepChunk(work: ChunkWork, block: SubtitleCue[], window: ChunkWindow, draft: Draft): void {
  const { subtitle } = work.job;
  const untranslated = new Set(work.untranslated.echoes(window.lines, draft));
  for (const cue of block) {
    const idx = subtitle.indexOf(cue);
    const offset = idx - window.start;
    const text = work.sources.texts[idx] ? draft[offset] : (cue.data?.text ?? "");
    if (typeof text === "string") subtitle.keep(idx, text, untranslated.has(offset));
  }
  subtitle.saveProgress();
}
