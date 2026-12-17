import type { BenchmarkResult, BenchmarkStep, BenchmarkStop } from "../../shared/benchmark.js";
import { SETTINGS } from "../../shared/settings.js";
import { errorMessage } from "../errors.js";

/** Concurrency doubles from one request up to the most a connection may be set to. */
const STEP_CONCURRENCY = [1, 2, 4, 8, 16, 32].filter((n) => n <= SETTINGS.parallel_chunks.max);
/** A step still running after this is aborted and ends the run, so a slow server never holds the dialog. */
export const STEP_BUDGET_MS = 8_000;
/** No step starts unless it can finish inside this, counted from the first step. */
export const RUN_BUDGET_MS = 40_000;
/** A step must raise throughput by this much over the one before, or the run stops. */
const MIN_GAIN = 1.1;
/** A step whose median request takes longer than this many times the one before ends the run. */
const MAX_LATENCY_GROWTH = 3;
/** Steps within this share of the best throughput are as good as the best. */
const NEAR_BEST = 0.9;

/** One request's outcome. `finished` is false when the step's budget or a cancel cut it off. */
export interface RequestSample {
  outputTokens: number;
  estimated: boolean;
  latencyMs: number;
  finished: boolean;
}

export interface BenchmarkRun {
  /** The concurrency of each step, from {@link benchmarkPlan}. */
  plan: number[];
  /** Sends one request; rejects when it fails. Must stop and resolve with what it has once `signal` aborts. */
  send: (signal: AbortSignal) => Promise<RequestSample>;
  signal?: AbortSignal;
  /** Checked before each step: the connection began translating, so its numbers would mean nothing. */
  isBusy?: () => boolean;
  onStepStart?: (concurrency: number, index: number) => void;
  onStep?: (step: BenchmarkStep) => void;
  stepBudgetMs?: number;
  runBudgetMs?: number;
  now?: () => number;
}

/** The steps to run: doubling from 1, never past the server's own limit or the most a connection may be set to. */
export function benchmarkPlan(advertisedLimit: number | null): number[] {
  const cap = Math.min(SETTINGS.parallel_chunks.max, advertisedLimit ?? Number.POSITIVE_INFINITY);
  const plan = STEP_CONCURRENCY.filter((n) => n <= cap);
  return plan.includes(cap) ? plan : [...plan, cap];
}

/** The lowest concurrency within 90% of the best throughput among the steps that finished cleanly. */
export function recommendConcurrency(steps: BenchmarkStep[]): number | null {
  const clean = steps.filter((step) => step.status === "ok");
  if (clean.length === 0) return null;
  const best = Math.max(...clean.map((step) => step.tokensPerSecond));
  return Math.min(...clean.filter((step) => step.tokensPerSecond >= best * NEAR_BEST).map((s) => s.concurrency));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Sends `concurrency` requests at once and measures them together. */
async function runStep(run: BenchmarkRun, concurrency: number, now: () => number): Promise<BenchmarkStep> {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), run.stepBudgetMs ?? STEP_BUDGET_MS);
  const signal = run.signal ? AbortSignal.any([run.signal, budget.signal]) : budget.signal;
  const started = now();
  const settled = await Promise.allSettled(Array.from({ length: concurrency }, () => run.send(signal)));
  clearTimeout(timer);
  const wallMs = Math.max(1, now() - started);

  const samples = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  const failures = settled.filter((s) => s.status === "rejected");
  const outputTokens = samples.reduce((sum, s) => sum + s.outputTokens, 0);
  const finished = samples.filter((s) => s.finished);
  return {
    concurrency,
    status: failures.length > 0 ? "failed" : finished.length < concurrency ? "over-budget" : "ok",
    wallMs,
    outputTokens,
    tokensEstimated: samples.some((s) => s.estimated),
    tokensPerSecond: outputTokens / (wallMs / 1000),
    medianLatencyMs: median(finished.map((s) => s.latencyMs)),
    failures: failures.length,
    ...(failures.length > 0 ? { error: errorMessage((failures[0] as PromiseRejectedResult).reason) } : {}),
  };
}

/** Why a finished step ends the run, or null to go on. */
function stopAfter(step: BenchmarkStep, previous: BenchmarkStep | undefined): BenchmarkStop | null {
  if (step.status === "failed") return "failure";
  if (step.status === "over-budget") return "over-budget";
  if (!previous) return null;
  if (
    step.medianLatencyMs !== null &&
    previous.medianLatencyMs !== null &&
    step.medianLatencyMs > previous.medianLatencyMs * MAX_LATENCY_GROWTH
  ) {
    return "latency";
  }
  return step.tokensPerSecond < previous.tokensPerSecond * MIN_GAIN ? "plateau" : null;
}

/**
 * Finds how many chunk requests a server handles at once: each step sends
 * more requests together, and the run stops as soon as more stops paying.
 */
export async function runBenchmark(run: BenchmarkRun): Promise<BenchmarkResult> {
  const now = run.now ?? Date.now;
  const stepBudgetMs = run.stepBudgetMs ?? STEP_BUDGET_MS;
  const deadline = now() + (run.runBudgetMs ?? RUN_BUDGET_MS);
  const steps: BenchmarkStep[] = [];
  const finish = (stoppedBy: BenchmarkStop): BenchmarkResult => ({
    steps,
    stoppedBy,
    recommended: recommendConcurrency(steps),
  });

  for (const [index, concurrency] of run.plan.entries()) {
    if (run.signal?.aborted) return finish("cancelled");
    if (run.isBusy?.()) return finish("busy");
    if (steps.length > 0 && now() + stepBudgetMs > deadline) return finish("time-budget");

    run.onStepStart?.(concurrency, index);
    const step = await runStep(run, concurrency, now);
    if (run.signal?.aborted) return finish("cancelled");
    steps.push(step);
    run.onStep?.(step);
    const stop = stopAfter(step, steps.at(-2));
    if (stop) return finish(stop);
  }
  return finish("finished");
}
