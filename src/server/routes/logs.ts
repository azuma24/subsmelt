import type { Express } from "express";
import { LOG_SUMMARY_RANGES, type LogSummaryRange } from "../../shared/logs.js";
import { clearLogs, getLogs } from "../db.js";
import { buildLogSummary } from "../log-summary.js";
import { logger } from "../logger.js";
import { parseLogsQuery } from "./validation.js";

const DEFAULT_RANGE: LogSummaryRange = "24h";

const isLogSummaryRange = (value: unknown): value is LogSummaryRange =>
  typeof value === "string" && (LOG_SUMMARY_RANGES as readonly string[]).includes(value);

export function registerLogsRoutes(app: Express): void {
  app.get("/api/logs", (req, res) => {
    const query = parseLogsQuery(req.query);
    if (!query.ok) return res.status(400).json({ error: query.error });
    res.json(getLogs(query.value));
  });

  app.get("/api/logs/summary", (req, res) => {
    const range = req.query.range ?? DEFAULT_RANGE;
    if (!isLogSummaryRange(range)) {
      res.status(400).json({ error: `range must be one of ${LOG_SUMMARY_RANGES.join(", ")}` });
      return;
    }
    res.json(buildLogSummary(range));
  });

  app.delete("/api/logs", (_req, res) => {
    clearLogs();
    logger.info("system", "Logs cleared");
    res.json({ ok: true });
  });
}
