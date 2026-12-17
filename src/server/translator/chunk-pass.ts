import { SETTINGS } from "../../shared/settings.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { awayFromDownMachines, type ChunkAttempt, type ChunkHedger, createChunkHedger } from "./chunk-hedge.js";
import type { ResolvedConnection } from "../connections.js";
import { type ChunkTranslator, createChunkTranslator, isAbort, type LineAnswer } from "./chunk-translator.js";
import { type ChunkOutcome, type ChunkRace, type ChunkWork, translateChunk } from "./chunk-worker.js";
import { type ConcurrencyGate, createConcurrencyGate } from "./concurrency-gate.js";
import { singleLineTimeoutMs } from "./fallback-policy.js";
import type { SplitRun } from "./split-run.js";
import { throwWhenEveryConnectionIsDown, type TranslationJob } from "./translation-job.js";
import type { SubtitleCue } from "./utils.js";

/** In parallel mode, up to this many distinct connections each get a worker. */
const MAX_PARALLEL_CONNECTIONS = 32;

/** What the workers of one chunk pass share. They change only the queue and the gate here. */
interface ChunkPass {
  readonly work: ChunkWork;
  /** Chunks not yet taken by a worker; an overflowed chunk goes back to its front. */
  readonly queue: SubtitleCue[][];
  readonly gate: ConcurrencyGate;
  /** Races a stalled chunk on another machine; set only for a split file. */
  readonly hedger: ChunkHedger | null;
}

/** The chunk pass's LLM calls, held to the job's connections, prompt and timeouts. */
export function createJobTranslator(job: TranslationJob, systemPrompt: string): ChunkTranslator {
  const { opts } = job;
  return createChunkTranslator({
    health: job.health,
    jobSignal: job.signal,
    outputExt: job.subtitle.outputExt,
    systemPrompt,
    temperature: opts.temperature,
    disableToolCalls: opts.disableToolCalls,
    chunkSize: opts.chunkSize,
    chunkTimeoutMs: opts.requestTimeoutMs,
    // Budgets for the cascade/fallback path live in fallback-policy.ts, where they
    // are covered by tests — they are the fix for a job that could run for hours
    // instead of failing.
    singleLineTimeoutMs: singleLineTimeoutMs(opts.requestTimeoutMs),
    markUsed: job.markUsed,
    usageFor: job.usageFor,
    onRetry: opts.onRetry,
    onConnectionError: opts.onConnectionError,
  });
}

/** Chunks translated at once. */
function workerCount(job: TranslationJob): number {
  const configured = Math.max(1, Math.min(SETTINGS.parallel_chunks.max, job.opts.parallelChunks || 1));
  if (job.split) return job.split.workerPrimaries.length;
  // In parallel mode, ensure enough workers to actually exercise every connection.
  if (job.llmMode === "parallel") {
    return Math.max(1, Math.min(MAX_PARALLEL_CONNECTIONS, Math.max(configured, job.connections.length)));
  }
  return configured;
}

/** Translates every chunk in `queue`. A failed worker stops the job's other LLM calls, and its error fails the job. */
export async function runChunkPass(work: ChunkWork, queue: SubtitleCue[][]): Promise<void> {
  const concurrency = workerCount(work.job);
  const pass: ChunkPass = {
    work,
    queue,
    gate: createConcurrencyGate(concurrency),
    hedger: work.job.split ? createHedger(work) : null,
  };
  await Promise.all(Array.from({ length: concurrency }, (_, i) => runWorker(pass, i)));
}

function createHedger(work: ChunkWork): ChunkHedger {
  const { job } = work;
  const { connections, health } = job;
  const hedger: ChunkHedger = createChunkHedger({
    connections,
    usable: (order) =>
      awayFromDownMachines(
        health.live(job.idleFirst(order)),
        connections,
        (id) => health.isUnavailable(id) || health.isDisabled(id),
      ),
    jobSignal: job.signal,
    runDuplicate: (block, attempt) => translateChunk(work, block, 0, { attempt, hedger }),
    timing: job.opts.split?.hedgeTiming,
  });
  return hedger;
}

/** Drains the shared queue. `workerIndex` picks the worker's primary connection in parallel mode. */
async function runWorker(pass: ChunkPass, workerIndex: number): Promise<void> {
  const { work, queue, gate, hedger } = pass;
  try {
    while (queue.length > 0) {
      const block = queue.shift();
      if (!block) break;
      const race = hedger ? { attempt: hedger.startOriginal(block), hedger } : undefined;
      await gate.acquire();
      const limitAtStart = gate.limit;
      let outcome: ChunkOutcome;
      try {
        outcome = race
          ? await runOriginal(work, block, workerIndex, race)
          : await translateChunk(work, block, workerIndex);
        if (outcome === "requeue") shrinkAfterOverflow(work.job.split, gate, race?.attempt, limitAtStart);
      } finally {
        gate.release();
      }
      if (outcome === "requeue") queue.unshift(block);
    }
    await hedger?.runIdleLoop();
  } catch (e) {
    work.job.abort(e);
    throw e;
  }
}

/** An original attempt of a raced chunk: a terminated loser is not a failure, and a duplicate can still save it. */
async function runOriginal(
  work: ChunkWork,
  block: SubtitleCue[],
  workerIndex: number,
  race: ChunkRace,
): Promise<ChunkOutcome> {
  const { attempt, hedger } = race;
  let outcome: ChunkOutcome;
  try {
    outcome = await translateChunk(work, block, workerIndex, race);
  } catch (e) {
    if (work.job.signal.aborted) throw e;
    if (!attempt.controller.signal.aborted) {
      await hedger.waitForDuplicate(attempt.record);
      if (!attempt.record.winner || attempt.record.winner === attempt) throw e;
    }
    outcome = "done";
  }
  if (outcome === "done") hedger.finish(block);
  return outcome;
}

function shrinkAfterOverflow(
  split: SplitRun | null,
  gate: ConcurrencyGate,
  attempt: ChunkAttempt | undefined,
  limitAtStart: number,
): void {
  const conn = attempt?.record.conn;
  if (split && conn && attempt) {
    if (split.halveFrom(conn, attempt.record.connLimit)) {
      logger.warn(
        "translate",
        `Chunks overflowed ${conn.label}'s shared context window; sending it ${split.limitOf(conn)} at a time`,
      );
    }
    return;
  }
  if (gate.halveFrom(limitAtStart)) {
    logger.warn(
      "translate",
      `Chunks overflowed the model's shared context window; translating ${gate.limit} at a time`,
    );
  }
}

/**
 * Gives each cue the chunks left untranslated one more try. It runs on the
 * same bounded budget as the in-chunk fallback: this sweep runs once per
 * leftover cue, so an unresponsive backend must not cost a full job timeout
 * (times five retries) per line here either.
 */
export async function translateLeftovers(work: ChunkWork): Promise<void> {
  const { subtitle } = work.job;
  for (const index of subtitle.leftovers(work.sources.texts)) {
    const source = subtitle.cues[index].data?.text || "";
    const text = await translateOrPassThrough(work, source);
    const echoed = text !== null && work.untranslated.echoes([source], [text]).length > 0;
    subtitle.completeLeftover(index, text ?? source, { keptSource: text === null, untranslated: echoed });
  }
}

/**
 * Every cue must end with some text, so a line the model declines keeps its
 * source. A connection that answers every request that way is failing rather
 * than declining, so the line passes through only when a connection that
 * declined it translates after that decline; otherwise its answer fails the
 * job. A line translated before the decline proves nothing: a server can
 * start turning everything down mid-sweep, as one does when credit runs out.
 * Null means the line keeps its source.
 */
async function translateOrPassThrough(work: ChunkWork, source: string): Promise<string | null> {
  const { job, translator } = work;
  let answer: LineAnswer;
  try {
    answer = await translator.translateSingleWithFallback(source, job.idleFirst(job.connections));
  } catch (e) {
    if (!isAbort(e)) throwWhenEveryConnectionIsDown(job, e);
    throw e;
  }
  if ("text" in answer) return answer.text;
  if (!(await anyTranslates(translator, answer.declinedBy))) throw answer.error;
  logger.warn(
    "translate",
    `Per-line fallback failed for a cue; passing source text through: ${errorMessage(answer.error) || answer.error}`,
  );
  return null;
}

async function anyTranslates(translator: ChunkTranslator, conns: ResolvedConnection[]): Promise<boolean> {
  for (const conn of conns) {
    if (await translator.translatesNow(conn)) return true;
  }
  return false;
}
