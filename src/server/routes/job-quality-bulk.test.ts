import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import type { JobPreview, JobsResponse } from "../../shared/jobs.js";
import { type BulkQualityFixResult, tallyOf } from "../../shared/quality.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-job-quality-bulk-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media);

const { claimJobOutput, createJob } = await import("../db.js");
const { createTask, setSetting } = await import("../config.js");
const { registerJobsRoutes } = await import("./jobs.js");
const { registerJobQualityRoutes } = await import("./job-quality.js");
const app = express();
app.use(express.json());
registerJobsRoutes(app);
registerJobQualityRoutes(app);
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

const srt = (...cues: [string, string, string][]) =>
  cues.map(([start, end, text], i) => `${i + 1}\n${start} --> ${end}\n${text}\n`).join("\n");

const LONG = "This translated line is far too long to fit on a single row";
const SOURCE = srt(
  ["00:00:01,000", "00:00:04,000", "Hello there"],
  ["00:00:03,500", "00:00:05,000", "How are you?"],
  ["00:00:05,000", "00:00:05,400", "Bye"],
);
// An overlap and a long line on the first cue, and a cue too short on the third: Fix changes two cues.
const TRANSLATED = srt(
  ["00:00:01,000", "00:00:04,000", LONG],
  ["00:00:03,500", "00:00:05,000", "How are you?"],
  ["00:00:05,000", "00:00:05,400", "Goodbye"],
);

function fixture(name: string, options: { status?: string; ext?: string; output?: string } = {}) {
  const sourcePath = path.join(media, `${name}.srt`);
  const outputPath = path.join(media, `${name}.eng.${options.ext ?? "srt"}`);
  fs.writeFileSync(sourcePath, SOURCE);
  fs.writeFileSync(outputPath, options.output ?? TRANSLATED);
  const { lastInsertRowid } = createJob({
    task_id: english,
    srt_path: sourcePath,
    output_path: outputPath,
    video_path: null,
    status: options.status ?? "done",
  });
  return { id: Number(lastInsertRowid), sourcePath, outputPath };
}

const fixAll = async (ids: unknown) =>
  fetch(`${base}/quality-fix`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
  });
const preview = async (id: number) => (await (await fetch(`${base}/${id}/preview`)).json()) as JobPreview;
const listed = async (id: number) =>
  ((await (await fetch(base)).json()) as JobsResponse).jobs.find((job) => job.id === id);
const words = (file: string) =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line && !line.includes("-->") && !/^\d+$/.test(line))
    .join(" ")
    .replace(/\s+/g, " ");

test("Fix quality on many files fixes each in turn, says why it skipped the rest, and a second run changes nothing", async (t) => {
  setSetting("quality_checks", "1");
  t.after(() => setSetting("quality_checks", "0"));
  const first = fixture("Serenity 01");
  const second = fixture("Serenity 02");
  const clean = fixture("Serenity 03", {
    output: srt(
      ["00:00:01,000", "00:00:03,000", "Hello there"],
      ["00:00:03,500", "00:00:05,000", "How are you?"],
      ["00:00:05,000", "00:00:07,000", "Goodbye"],
    ),
  });
  const owned = fixture("Anchor 01");
  const rival = createJob({
    task_id: english,
    srt_path: path.join(media, "Anchor rival.srt"),
    output_path: owned.outputPath,
    video_path: null,
    status: "translating",
  });
  assert.ok(claimJobOutput(Number(rival.lastInsertRowid), owned.outputPath));
  const gone = fixture("Anchor 02");
  fs.rmSync(gone.outputPath);
  const styled = fixture("Anchor 03", { ext: "ass", output: "[Events]\n" });
  const waiting = fixture("Anchor 04", { status: "pending" });
  const ids = [first.id, second.id, clean.id, owned.id, gone.id, styled.id, waiting.id, 999_999];

  const response = await fixAll(ids);
  assert.equal(response.status, 200);
  const expectedSkips: BulkQualityFixResult["skipped"] = [
    { id: owned.id, reason: "in_use" },
    { id: gone.id, reason: "missing" },
    { id: styled.id, reason: "unsupported" },
    { id: waiting.id, reason: "not_finished" },
    { id: 999_999, reason: "not_finished" },
  ];
  assert.deepEqual(await response.json(), {
    ok: true,
    fixed: 4,
    files: 2,
    unchanged: 1,
    skipped: expectedSkips,
  } satisfies BulkQualityFixResult);

  for (const { id, sourcePath, outputPath } of [first, second]) {
    assert.equal(fs.readFileSync(sourcePath, "utf8"), SOURCE, "the source subtitle stays as it was");
    assert.equal(words(outputPath), words(owned.outputPath), "the words stay as they were");
    // Listed before the preview, which would store a count of its own.
    const tally = (await listed(id))?.quality_tally;
    const report = (await preview(id)).quality;
    assert.ok(report?.status === "checked");
    assert.deepEqual(tally, tallyOf(report.counts), "the list counts the file as Fix left it");
  }
  assert.equal(fs.readFileSync(owned.outputPath, "utf8"), TRANSLATED, "a file another job writes is left alone");

  const fixedBytes = fs.readFileSync(first.outputPath);
  const again = await fixAll(ids);
  assert.deepEqual(await again.json(), { ok: true, fixed: 0, files: 0, unchanged: 3, skipped: expectedSkips });
  assert.ok(fs.readFileSync(first.outputPath).equals(fixedBytes), "a second run leaves the files byte for byte");
});

test("Fix quality on many files refuses a request without job ids", async () => {
  for (const ids of [undefined, [], "1", [0], [1.5]]) {
    const response = await fixAll(ids);
    assert.equal(response.status, 400, JSON.stringify(ids));
  }
});
