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
import { cuesOf, parseSubtitle } from "../translator/convert.js";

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
      dismissed: false,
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

const apply = (id: number, index: number) => fetch(`${base}/${id}/review-flags/${index}/apply`, { method: "POST" });
const codeOf = async (response: Response) => ((await response.json()) as { code?: string }).code;
const cueShape = (file: string) =>
  cuesOf(parseSubtitle(fs.readFileSync(file, "utf8"), "srt")).map((cue) => [cue.data?.start, cue.data?.end]);

test("Apply writes the flag's suggestion into its line and marks the flag applied", async () => {
  const { id, outputPath } = reviewedJob("apply");

  assert.equal((await apply(id, 2)).status, 200);

  assert.equal(fs.readFileSync(outputPath, "utf8"), srt("Hello there", "I can't come."));
  assert.equal((await preview(id)).review?.flags[0].applied, true);
});

test("Apply of a line edited since the review is refused with a code, and the edit stays", async () => {
  const { id, outputPath } = reviewedJob("stale");
  assert.equal((await edit(id, "I could come.")).status, 200);

  const refused = await apply(id, 2);

  assert.equal(refused.status, 409);
  assert.equal(await codeOf(refused), "review_line_changed");
  assert.equal(fs.readFileSync(outputPath, "utf8"), srt("Hello there", "I could come."));
  assert.equal((await preview(id)).review?.flags[0].applied, false);
});

test("Apply refuses a stored suggestion that would add a cue or a blank line, and the file stays as it is", async () => {
  for (const suggestion of [
    "I can't come.\n00:00:09,000 --> 00:00:10,000\ninjected",
    "I can't\n\ncome.",
    "I can\u0000't come.",
  ]) {
    const { id, outputPath } = reviewedJob(`unsafe-${suggestion.length}`);
    saveJobReview(id, { ...REVIEW, flags: [{ ...REVIEW.flags[0], suggestion }] });

    const refused = await apply(id, 2);

    assert.equal(refused.status, 422, JSON.stringify(suggestion));
    assert.equal(await codeOf(refused), "review_suggestion_unsafe");
    assert.equal(fs.readFileSync(outputPath, "utf8"), TRANSLATED);
  }
});

test("Apply of a flag with no suggestion, or of a line with no flag, is not found", async () => {
  const { id } = reviewedJob("nothing");
  saveJobReview(id, { ...REVIEW, flags: [{ ...REVIEW.flags[0], suggestion: undefined }] });

  assert.equal((await apply(id, 2)).status, 404);
  assert.equal((await apply(id, 1)).status, 404);
});

test("a manual edit that would split its cue or add one is refused with a code, and the file stays as it is", async () => {
  for (const [text, code] of [
    ["I can't come.\n00:00:09,000 --> 00:00:10,000\ninjected", "edit_timing_line"],
    ["I can't\r\n\r\n3\r\n00:00:09,000 --> 00:00:10,000\r\ncome.", "edit_blank_line"],
  ]) {
    const { id, outputPath } = reviewedJob(`manual-${text.length}`);

    const refused = await edit(id, text);

    assert.equal(refused.status, 400, JSON.stringify(text));
    assert.equal(await codeOf(refused), code);
    assert.equal(fs.readFileSync(outputPath, "utf8"), TRANSLATED);
  }
});

test("a manual edit loses the blank lines at its ends and its Windows line ends", async () => {
  const { id, outputPath } = reviewedJob("trimmed");

  assert.equal((await edit(id, "\r\nI can't\r\ncome.\n \n")).status, 200);

  assert.equal(fs.readFileSync(outputPath, "utf8"), srt("Hello there", "I can't\ncome."));
});

test("every manual edit the route accepts keeps the file's cue count and timings", async () => {
  const texts = [
    "I can't come.",
    "I can't\ncome.",
    "I can't come.\n",
    "",
    "a --> b",
    "1\n00:00:09,000 --> 00:00:10,000",
    "x\n\n3\n00:00:09,000 --> 00:00:10,000\nz",
    "x\r\n\r\ny",
    "x\u2028y",
    " \n ",
    "WEBVTT",
    "<i>x</i>",
  ];
  const { id, outputPath } = reviewedJob("accepted");
  const before = cueShape(outputPath);
  for (const text of texts) {
    const response = await edit(id, text);
    assert.ok([200, 400].includes(response.status), `${response.status} for ${JSON.stringify(text)}`);
    assert.deepEqual(cueShape(outputPath), before, JSON.stringify(text));
  }
});
