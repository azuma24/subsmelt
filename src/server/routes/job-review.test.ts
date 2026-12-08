import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import type { JobPreview } from "../../shared/jobs.js";
import type { JobReview } from "../../shared/review.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-job-review-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media);

const { claimJobOutput, createJob } = await import("../db.js");
const { createTask } = await import("../config.js");
const { saveJobReview } = await import("../review-flags.js");
const { registerJobsRoutes } = await import("./jobs.js");
const app = express();
app.use(express.json());
registerJobsRoutes(app);
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs`;
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const english = createTask({
  source_lang: "Automatic",
  target_lang: "English",
  output_pattern: "{{name}}.{{lang_code}}.srt",
  lang_code: "eng",
}).lastInsertRowid;

const srt = (...texts: string[]) =>
  texts.map((text, i) => `${i + 1}\n00:00:0${i + 1},000 --> 00:00:0${i + 1},900\n${text}\n`).join("\n");
const TRANSLATED = srt("Hello there", "I can come.");
const REVIEW: JobReview = {
  outcome: { status: "reviewed", mode: "flag" },
  flags: [
    {
      index: 2,
      issue: "meaning",
      note: "The source says the opposite.",
      suggestion: "I can't come.",
      translation: "I can come.",
      applied: false,
    },
  ],
};

function reviewedJob(name: string) {
  const sourcePath = path.join(media, `${name}.srt`);
  const outputPath = path.join(media, `${name}.eng.srt`);
  fs.writeFileSync(sourcePath, srt("Hallo", "Ich kann nicht kommen."));
  fs.writeFileSync(outputPath, TRANSLATED);
  const id = Number(
    createJob({ task_id: english, srt_path: sourcePath, output_path: outputPath, video_path: null, status: "done" })
      .lastInsertRowid,
  );
  saveJobReview(id, REVIEW);
  return { id, outputPath };
}

const preview = async (id: number) => (await (await fetch(`${base}/${id}/preview`)).json()) as JobPreview;
const edit = (id: number, text: string) =>
  fetch(`${base}/${id}/cues`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ edits: [{ index: 2, text }] }),
  });

test("writing a flag's suggestion over the line marks the flag applied", async () => {
  const { id, outputPath } = reviewedJob("applied");

  assert.equal((await edit(id, "I can't come.")).status, 200);

  assert.equal(fs.readFileSync(outputPath, "utf8"), srt("Hello there", "I can't come."));
  assert.deepEqual((await preview(id)).review, {
    outcome: REVIEW.outcome,
    flags: [{ ...REVIEW.flags[0], applied: true }],
  });
});

test("an edit of an output another job writes is refused, and the flags stay as they were", async () => {
  const { id, outputPath } = reviewedJob("owned");
  const rival = createJob({
    task_id: english,
    srt_path: path.join(media, "rival.srt"),
    output_path: outputPath,
    video_path: null,
    status: "translating",
  });
  assert.ok(claimJobOutput(Number(rival.lastInsertRowid), outputPath));

  const refused = await edit(id, "I can't come.");

  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { code?: string }).code, "output_in_use");
  assert.equal(fs.readFileSync(outputPath, "utf8"), TRANSLATED);
  assert.deepEqual((await preview(id)).review, REVIEW);
});
