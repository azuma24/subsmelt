import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { BenchmarkPreview, BenchmarkResult, BenchmarkUpdate } from "../../shared/benchmark.js";
import { getAllSettings, getTasks } from "../config.js";
import { parseConnections } from "../connections.js";
import { errorMessage } from "../errors.js";
import { logger } from "../logger.js";
import { serverOf } from "../machine.js";
import { getActiveJobConnections } from "../queue/state.js";
import { broadcast } from "../sse.js";
import { benchmarkPlan, runBenchmark } from "../translator/benchmark.js";
import { createBenchmarkRequest } from "../translator/benchmark-request.js";
import { buildTranslationSystemPrompt } from "../translator/prompt.js";
import { readAdvertisedLimit } from "../translator/server-limit.js";
import { type RequestedConnection, requestedConnection } from "./models.js";

const RUN_ID = /^[A-Za-z0-9-]{1,64}$/;

/** The one benchmark allowed at a time: two would load the same GPUs and measure each other. */
let running: { runId: string; controller: AbortController } | null = null;

/**
 * The label of a translating job's connection on the server the benchmark
 * would load, or null when that server is free. A job's numbers and the
 * benchmark's would each skew the other.
 */
function busyWith(conn: RequestedConnection, connectionId: string | undefined): string | null {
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

export function registerConnectionBenchmarkRoutes(app: Express): void {
  app.post("/api/connections/benchmark/limit", async (req, res) => {
    const { conn } = requestedConnection(req.body);
    const advertised = await readAdvertisedLimit(conn);
    const preview: BenchmarkPreview = { advertised, plan: benchmarkPlan(advertised?.limit ?? null) };
    res.json(preview);
  });

  // Answers at once; progress and the result arrive as `connection:benchmark` SSE events.
  app.post("/api/connections/benchmark", (req, res) => {
    if (running) {
      res.status(409).json({ error: "A benchmark is already running.", code: "benchmark_running" });
      return;
    }
    const { conn, connectionId } = requestedConnection(req.body);
    if (!conn.model) {
      res.status(400).json({ error: "Choose a model first.", code: "no_model" });
      return;
    }
    const busy = busyWith(conn, connectionId);
    if (busy) {
      res.status(409).json({
        error: `${busy} is translating a job on this server. Stop the queue or let the job finish, then run the benchmark.`,
        code: "connection_busy",
      });
      return;
    }
    const requested = (req.body as { runId?: unknown } | undefined)?.runId;
    const runId = typeof requested === "string" && RUN_ID.test(requested) ? requested : randomUUID();
    const controller = new AbortController();
    const run = { runId, controller };
    running = run;
    res.status(202).json({ runId });
    void benchmarkInBackground(runId, conn, connectionId, controller.signal).finally(() => {
      if (running === run) running = null;
    });
  });

  app.delete("/api/connections/benchmark", (_req, res) => {
    const cancelled = running !== null;
    running?.controller.abort();
    res.json({ cancelled });
  });
}
