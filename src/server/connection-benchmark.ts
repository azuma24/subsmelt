import type { BenchmarkResult, BenchmarkUpdate } from "../shared/benchmark.js";
import { getAllSettings, getTasks } from "./config.js";
import { parseConnections, type RequestedConnection } from "./connections.js";
import { errorMessage } from "./errors.js";
import { logger } from "./logger.js";
import { serverOf } from "./machine.js";
import { getActiveJobConnections } from "./queue/state.js";
import { broadcast } from "./sse.js";
import { benchmarkPlan, runBenchmark } from "./translator/benchmark.js";
import { createBenchmarkRequest } from "./translator/benchmark-request.js";
import { buildTranslationSystemPrompt } from "./translator/prompt.js";
import { readAdvertisedLimit } from "./translator/server-limit.js";

/** The one benchmark allowed at a time: two would load the same GPUs and measure each other. */
let running: { runId: string; controller: AbortController } | null = null;

/**
 * The label of a translating job's connection on the server the benchmark
 * would load, or null when that server is free. A job's numbers and the
 * benchmark's would each skew the other.
 */
export function busyWith(conn: RequestedConnection, connectionId: string | undefined): string | null {
  const saved = parseConnections(getAllSettings());
  const target = serverOf({ id: connectionId ?? "benchmark", apiHost: conn.apiHost, provider: conn.provider });
  const active = getActiveJobConnections().find((job) => {
    const provider = saved.find((c) => c.id === job.id)?.provider;
    const server = serverOf({ id: job.id, apiHost: job.host, provider: provider === "local" ? undefined : provider });
    return job.id === connectionId || server === target;
  });
  return active?.label ?? null;
}

/** The first enabled task's target language: the language the benchmark asks for, like a real job would. */
function targetLanguage(): string {
  return getTasks().find((task) => task.enabled)?.target_lang || "English";
}

function summary(result: BenchmarkResult): string {
  const steps = result.steps.map((s) => `${s.concurrency}: ${Math.round(s.tokensPerSecond)} tok/s`).join(", ");
  return `${steps || "no step"}; stopped by ${result.stoppedBy}; recommended ${result.recommended ?? "none"}`;
}

async function benchmarkInBackground(
  runId: string,
  conn: RequestedConnection,
  connectionId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const emit = (update: BenchmarkUpdate) => broadcast("connection:benchmark", { runId, ...update });
  try {
    const advertised = await readAdvertisedLimit(conn, signal);
    const plan = benchmarkPlan(advertised?.limit ?? null);
    emit({ type: "start", plan, advertised });
    const settings = getAllSettings();
    const systemPrompt = buildTranslationSystemPrompt({
      prompt: settings.prompt || "",
      lang: targetLanguage(),
      sourceLang: "English",
      additional: "",
    });
    const result = await runBenchmark({
      plan,
      send: createBenchmarkRequest(conn, systemPrompt),
      signal,
      isBusy: () => busyWith(conn, connectionId) !== null,
      onStepStart: (concurrency, index) => emit({ type: "step-start", concurrency, index }),
      onStep: (step) => emit({ type: "step", step }),
    });
    emit({ type: "done", result });
    logger.info("system", `Benchmark of ${conn.model} at ${conn.apiHost}: ${summary(result)}`);
  } catch (error) {
    const message = errorMessage(error) || "Benchmark failed";
    emit({ type: "error", message });
    logger.error("system", `Benchmark of ${conn.model} at ${conn.apiHost} failed: ${message}`);
  }
}

/** Starts a benchmark in the background, or returns false when one already holds the slot. */
export function startBenchmark(runId: string, conn: RequestedConnection, connectionId: string | undefined): boolean {
  if (running) return false;
  const controller = new AbortController();
  const run = { runId, controller };
  running = run;
  void benchmarkInBackground(runId, conn, connectionId, controller.signal).finally(() => {
    if (running === run) running = null;
  });
  return true;
}

export function cancelBenchmark(): boolean {
  const cancelled = running !== null;
  running?.controller.abort();
  return cancelled;
}
