import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { BenchmarkPreview } from "../../shared/benchmark.js";
import { busyWith, cancelBenchmark, startBenchmark } from "../connection-benchmark.js";
import { benchmarkPlan } from "../translator/benchmark.js";
import { readAdvertisedLimit } from "../translator/server-limit.js";
import { requestedConnection } from "./models.js";

const RUN_ID = /^[A-Za-z0-9-]{1,64}$/;

export function registerConnectionBenchmarkRoutes(app: Express): void {
  app.post("/api/connections/benchmark/limit", async (req, res) => {
    const { conn } = requestedConnection(req.body);
    const advertised = await readAdvertisedLimit(conn);
    const preview: BenchmarkPreview = { advertised, plan: benchmarkPlan(advertised?.limit ?? null) };
    res.json(preview);
  });

  // Answers at once; progress and the result arrive as `connection:benchmark` SSE events.
  app.post("/api/connections/benchmark", (req, res) => {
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
    if (!startBenchmark(runId, conn, connectionId)) {
      res.status(409).json({ error: "A benchmark is already running.", code: "benchmark_running" });
      return;
    }
    res.status(202).json({ runId });
  });

  app.delete("/api/connections/benchmark", (_req, res) => {
    res.json({ cancelled: cancelBenchmark() });
  });
}
