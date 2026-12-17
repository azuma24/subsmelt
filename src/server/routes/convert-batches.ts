import type { Express } from "express";
import { startConvertBatches } from "../convert/batches.js";

export function registerConvertBatchRoutes(app: Express): void {
  const store = startConvertBatches();
  app.get("/api/convert/batches", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ batches: store.list() });
  });
  app.post("/api/convert/batches", (req, res) => {
    try {
      const id = store.create(req.body);
      res.status(202).json({ id });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid batch" });
    }
  });
  app.get("/api/convert/batches/:id", (req, res) => {
    const job = store.get(req.params.id as string);
    if (!job) return res.status(404).json({ error: "Batch not found" });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      id: job.id,
      status: job.status,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
      files: job.files,
    });
  });
  app.post("/api/convert/batches/:id/cancel", (req, res) => {
    const id = req.params.id as string;
    if (!store.get(id)) return res.status(404).json({ error: "Batch not found" });
    const result = store.cancel(id);
    if (!result) return res.status(409).json({ error: "The batch is already done" });
    res.json({ result });
  });
  app.get("/api/convert/batches/:id/files/:index", (req, res) => {
    const index = Number(req.params.index);
    const output = store.output(req.params.id as string, index);
    if (!output) return res.status(404).json({ error: "Output not found" });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(output.name)}`);
    res.type("text/plain; charset=utf-8").send(output.content);
  });
}
