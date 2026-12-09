import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import type { JobPreview } from "../../shared/jobs.js";
import { type ApplyAllResult, countReviewFlags, type ReviewFlag } from "../../shared/review.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-review-actions-"));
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

const french = createTask({
  source_lang: "English",
  target_lang: "French",
  output_pattern: "{{name}}.{{lang_code}}.srt",
  lang_code: "fra",
}).lastInsertRowid;

const srt = (...texts: string[]) =>
  texts.map((text, i) => `${i + 1}\n00:00:0${i + 1},000 --> 00:00:0${i + 1},900\n${text}\n`).join("\n");
const TRANSLATED = ["Cap sur Serenity.", "Nous partons au crépuscule.", "Gardez <i>le</i> cap.", "Merci."];

const flag = (index: number, suggestion: string, extra: Partial<ReviewFlag> = {}): ReviewFlag => ({
  index,
  issue: "meaning",
  note: `Line ${index} says something else.`,
  suggestion,
  translation: TRANSLATED[index - 1],
  applied: false,
  ...extra,
});

function reviewedJob(name: string, flags: ReviewFlag[]) {
  const sourcePath = path.join(media, `${name}.srt`);
  const outputPath = path.join(media, `${name}.fra.srt`);
  fs.writeFileSync(
    sourcePath,
    srt("Set course for Anchor.", "We leave at dawn.", "Hold <i>the</i> course.", "Thanks."),
  );
  fs.writeFileSync(outputPath, srt(...TRANSLATED));
  const id = Number(
    createJob({ task_id: french, srt_path: sourcePath, output_path: outputPath, video_path: null, status: "done" })
      .lastInsertRowid,
  );
  saveJobReview(id, { outcome: { status: "reviewed", mode: "flag" }, flags });
  return { id, outputPath };
}

const json = { "Content-Type": "application/json" };
const preview = async (id: number) => (await (await fetch(`${base}/${id}/preview`)).json()) as JobPreview;
const dismiss = (id: number, index: number, dismissed: unknown) =>
  fetch(`${base}/${id}/review-flags/${index}`, { method: "PUT", headers: json, body: JSON.stringify({ dismissed }) });
const applyAll = (id: number) => fetch(`${base}/${id}/review-flags/apply`, { method: "POST" });
const outputTexts = (file: string) =>
  fs
    .readFileSync(file, "utf8")
    .trim()
    .split(/\n\n+/)
    .map((block) => block.split("\n").slice(2).join("\n"));

test("a dismissed flag leaves the counts and the open flags, and Undo brings it back", async () => {
  const { id } = reviewedJob("dismiss", [flag(1, "Cap sur Anchor."), flag(2, "Nous partons à l'aube.")]);

  assert.equal((await dismiss(id, 1, true)).status, 200);

  const dismissed = (await preview(id)).review?.flags ?? [];
  assert.deepEqual(
    dismissed.map((f) => [f.index, f.dismissed]),
    [
      [1, true],
      [2, false],
    ],
  );
  assert.deepEqual(countReviewFlags(dismissed), {
    counts: [{ issue: "meaning", count: 1 }],
    flagged: 1,
    applied: 0,
    open: 1,
  });

  assert.equal((await dismiss(id, 1, false)).status, 200);
  assert.equal(countReviewFlags((await preview(id)).review?.flags ?? []).open, 2);
});

test("Dismiss of a line with no flag is not found, and one without true or false is refused", async () => {
  const { id } = reviewedJob("dismiss-refused", [flag(1, "Cap sur Anchor.")]);

  assert.equal((await dismiss(id, 3, true)).status, 404);
  assert.equal((await dismiss(id, 1, "yes")).status, 400);
  assert.equal((await preview(id)).review?.flags[0].dismissed, false);
});

test("Apply all writes every suggestion on offer in one go, leaving dismissed and applied flags alone", async () => {
  const { id, outputPath } = reviewedJob("apply-all", [
    flag(1, "Cap sur Anchor."),
    flag(2, "Nous partons à l'aube."),
    flag(3, "Gardez <i>la</i> route.", { applied: true }),
    flag(4, "Merci bien."),
  ]);
  assert.equal((await dismiss(id, 4, true)).status, 200);

  const response = await applyAll(id);

  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()) as ApplyAllResult, { applied: [1, 2], skipped: [] });
  assert.deepEqual(outputTexts(outputPath), ["Cap sur Anchor.", "Nous partons à l'aube.", TRANSLATED[2], "Merci."]);
  const flags = (await preview(id)).review?.flags ?? [];
  assert.deepEqual(
    flags.map((f) => [f.index, f.applied, f.dismissed]),
    [
      [1, true, false],
      [2, true, false],
      [3, true, false],
      [4, false, true],
    ],
  );
});

test("Apply all skips a line changed since the review and a suggestion the guard refuses, and says why", async () => {
  const { id, outputPath } = reviewedJob("apply-some", [
    flag(1, "Cap sur Anchor."),
    flag(2, "Nous partons à l'aube."),
    flag(3, "Gardez la route."),
  ]);
  const edited = await fetch(`${base}/${id}/cues`, {
    method: "PUT",
    headers: json,
    body: JSON.stringify({ edits: [{ index: 1, text: "Cap sur Anchor, vite." }] }),
  });
  assert.equal(edited.status, 200);

  const result = (await (await applyAll(id)).json()) as ApplyAllResult;

  assert.deepEqual(result, {
    applied: [2],
    skipped: [
      { index: 1, reason: "changed" },
      { index: 3, reason: "unsafe" },
    ],
  });
  assert.deepEqual(outputTexts(outputPath), [
    "Cap sur Anchor, vite.",
    "Nous partons à l'aube.",
    TRANSLATED[2],
    "Merci.",
  ]);
});

test("Apply all on an output another job is writing is refused, and the file stays as it is", async () => {
  const { id, outputPath } = reviewedJob("apply-owned", [
    flag(1, "Cap sur Anchor."),
    flag(2, "Nous partons à l'aube."),
  ]);
  const rival = createJob({
    task_id: french,
    srt_path: path.join(media, "rival.srt"),
    output_path: outputPath,
    video_path: null,
    status: "translating",
  });
  assert.ok(claimJobOutput(Number(rival.lastInsertRowid), outputPath));

  const refused = await applyAll(id);

  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { code?: string }).code, "output_in_use");
  assert.deepEqual(outputTexts(outputPath), TRANSLATED);
});
