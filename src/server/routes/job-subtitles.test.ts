import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import type { JobPreview } from "../../shared/jobs.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-job-subtitles-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media);

const { claimPendingJob, createJob, requestJobReview, updateJob } = await import("../db.js");
const { registerJobsRoutes } = await import("./jobs.js");
const { registerAbort, releaseJob, setJobSubtitle, setJobAnalyzing } = await import("../queue/state.js");
const { SubtitleTranslation } = await import("../translator/subtitle-translation.js");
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

const source = "1\n00:00:00,009 --> 00:00:02,007\nNOTE TO SELF\nRemember the key\n";
const translated = "[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,0:00:00.00,0:00:02.00,{\\i1}Clé\n";

function fixture(name: string, status: string) {
  const sourcePath = path.join(media, `${name}.srt`);
  const outputPath = path.join(media, `${name}.fra.ass`);
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(outputPath, translated);
  const { lastInsertRowid } = createJob({
    task_id: 1,
    srt_path: sourcePath,
    output_path: outputPath,
    video_path: null,
    status,
  });
  return { id: Number(lastInsertRowid), sourcePath, outputPath };
}

test("a re-translation shows no previous output while it waits for the first partial save", async () => {
  const { id, outputPath } = fixture("retranslate", "translating");
  const response = await fetch(`${base}/${id}/preview`);
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.lines[0].translated, "");
  assert.equal(preview.completedLines, 0);
  assert.equal("translatedTitle" in preview, false);
  assert.equal(fs.readFileSync(outputPath, "utf8"), translated);
});

test("live preview uses exact cue completion and text instead of partial placeholders", async (t) => {
  const { id, sourcePath, outputPath } = fixture("live", "translating");
  fs.appendFileSync(sourcePath, "\n2\n00:00:03,004 --> 00:00:05,000\nTwo\n");
  const owner = new AbortController();
  registerAbort(id, owner);
  t.after(() => releaseJob(id, owner));
  const subtitle = SubtitleTranslation.open({ srtPath: sourcePath, outputPath });
  setJobSubtitle(id, owner, subtitle);
  fs.writeFileSync(`${outputPath}.part`, translated.replace("Clé", "stale partial"));
  const preview = async () => (await (await fetch(`${base}/${id}/preview`)).json()) as JobPreview;

  setJobAnalyzing(id, true);
  assert.equal((await preview()).stage, "analyzing");
  assert.equal((await preview()).translationElapsedMs, undefined);
  setJobAnalyzing(id, false);
  subtitle.startTranslation();
  subtitle.rewrite("text", (text) => text.replace("Two", "Corrected source"));
  subtitle.keep(1, "Corrected source");
  const live = await preview();
  assert.equal(live.stage, "translating");
  assert.equal(live.resumedLines, 0);
  assert.equal(live.completedLines, 1, "the live count does not wait for the database throttle");
  assert.deepEqual(
    live.lines.map((line) => line.completed),
    [false, true],
  );
  assert.deepEqual(
    live.lines.map((line) => line.translated),
    ["", "Corrected source"],
  );
  assert.equal(live.lines[1].original, "Corrected source");
  subtitle.finishTranslation();
  assert.equal((await preview()).stage, "finalizing");

  const outside = path.join(root, "live-outside.ass");
  fs.writeFileSync(outside, translated);
  fs.unlinkSync(`${outputPath}.part`);
  fs.symlinkSync(outside, `${outputPath}.part`);
  assert.equal((await fetch(`${base}/${id}/preview`)).status, 400);
  fs.unlinkSync(`${outputPath}.part`);

  updateJob(id, { status: "done" });
  assert.equal(requestJobReview(id, "flag"), 1);
  assert.equal(claimPendingJob(new Set([id]))?.id, id);
  const manualReview = await preview();
  assert.equal(manualReview.status, "done");
  assert.equal(manualReview.stage, undefined);
  assert.equal(manualReview.completedLines, undefined);
  assert.ok(manualReview.lines.every((line) => line.completed === undefined));
});

test("preview refuses an out-of-root partial subtitle and reads an ordinary one", async () => {
  const { id, outputPath } = fixture("preview", "translating");
  const outside = path.join(root, "outside.ass");
  const partial = `${outputPath}.part`;
  fs.writeFileSync(outside, translated.replace("Clé", "outside"));
  fs.symlinkSync(outside, partial);
  const refused = await fetch(`${base}/${id}/preview`);
  assert.equal(refused.status, 400);
  assert.doesNotMatch(await refused.text(), /Dialogue/);

  fs.unlinkSync(partial);
  fs.writeFileSync(partial, translated.replace("Clé", "partial"));
  const allowed = await fetch(`${base}/${id}/preview`);
  assert.equal(allowed.status, 200);
  const { lines, canDownloadBilingual } = await allowed.json();
  assert.equal(lines[0].original, "NOTE TO SELF\nRemember the key");
  assert.match(lines[0].translated, /partial/);
  assert.equal(canDownloadBilingual, false);
});

test("bilingual export downloads completed matching cues on the original clock", async () => {
  const { id, sourcePath, outputPath } = fixture("Movie", "done");
  const preview = async () => (await (await fetch(`${base}/${id}/preview`)).json()).canDownloadBilingual;
  assert.equal(await preview(), true);
  const res = await fetch(`${base}/${id}/download?format=bilingual`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("content-disposition"),
    `attachment; filename="Movie.fra.bilingual.srt"; filename*=UTF-8''Movie.fra.bilingual.srt`,
  );
  assert.equal(await res.text(), source.replace("Remember the key\n", "Remember the key\nClé\n"));
  assert.equal(fs.readFileSync(sourcePath, "utf8"), source);
  assert.equal(fs.readFileSync(outputPath, "utf8"), translated);

  // Replacing the result with a same-count file is still a mismatch when its start times differ.
  fs.writeFileSync(outputPath, translated.replace("0:00:00.00", "0:00:01.00"));
  assert.equal(await preview(), false);
  assert.equal((await fetch(`${base}/${id}/download?format=bilingual`)).status, 409);
  // An end time a quality fix moved keeps the pair, and the export ends the cue where the translation does.
  fs.writeFileSync(outputPath, translated.replace("0:00:02.00", "0:00:03.00"));
  assert.equal(await preview(), true);
  assert.match(
    await (await fetch(`${base}/${id}/download?format=bilingual`)).text(),
    /^1\n00:00:00,009 --> 00:00:03,000\n/,
  );
  fs.writeFileSync(outputPath, translated.replace("0:00:02.00", "0:00:00.00"));
  assert.equal(await preview(), false);
  assert.equal((await fetch(`${base}/${id}/download?format=bilingual`)).status, 409);
  const pending = fixture("pending", "pending");
  assert.equal((await fetch(`${base}/${pending.id}/download?format=bilingual`)).status, 409);
});

test("a download encodes every character RFC 5987 reserves in its name, so a browser keeps the name", async () => {
  const { id } = fixture("宁静's (Live) *1*", "done");
  const res = await fetch(`${base}/${id}/download`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("content-disposition"),
    `attachment; filename="__'s (Live) *1*.fra.ass"; filename*=UTF-8''%E5%AE%81%E9%9D%99%27s%20%28Live%29%20%2A1%2A.fra.ass`,
  );
});

test("a completed preview leaves a missing row blank and keeps empty cues editable", async () => {
  const { id, sourcePath, outputPath } = fixture("missing-cue", "done");
  fs.appendFileSync(sourcePath, "\n2\n00:00:03,004 --> 00:00:05,000\nTwo\n\n3\n00:00:06,008 --> 00:00:08,009\nThree\n");
  fs.appendFileSync(outputPath, "Dialogue: 0,0:00:06.00,0:00:08.00,\n");

  const response = await fetch(`${base}/${id}/preview`);
  assert.equal(response.status, 200);
  const { lines, canDownloadBilingual } = await response.json();
  assert.equal(canDownloadBilingual, false);
  assert.deepEqual(
    lines.map((line: { translated: string }) => line.translated),
    ["{\\i1}Clé", "", ""],
  );

  const save = await fetch(`${base}/${id}/cues`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      edits: [
        { index: 2, text: "Skipped" },
        { index: 3, text: "Trois" },
      ],
    }),
  });
  assert.equal(save.status, 200);
  assert.deepEqual(await save.json(), { ok: true, updated: 1 });
  const edited = await (await fetch(`${base}/${id}/preview`)).json();
  assert.equal(edited.lines[2].translated, "Trois");
});

test("a completed preview of an absent final file shows no translation, and unfinished jobs can lack cues", async () => {
  const done = fixture("missing-output", "done");
  fs.renameSync(done.outputPath, `${done.outputPath}.part`);
  const completed = await (await fetch(`${base}/${done.id}/preview`)).json();
  assert.equal(completed.lines[0].translated, "");
  assert.equal(completed.canDownloadBilingual, false);

  const pending = fixture("missing-pending", "pending");
  fs.appendFileSync(pending.sourcePath, "\n2\n00:00:03,000 --> 00:00:05,000\nTwo\n");
  const shortened = await fetch(`${base}/${pending.id}/preview`);
  assert.equal(shortened.status, 200);
  assert.equal((await shortened.json()).lines[1].translated, "");
  fs.unlinkSync(pending.outputPath);
  const absent = await fetch(`${base}/${pending.id}/preview`);
  assert.equal(absent.status, 200);
  assert.deepEqual(
    (await absent.json()).lines.map((line: { translated: string }) => line.translated),
    ["", ""],
  );
});

test("downloads keep the subtitle's own name, letters of every script included", async () => {
  const name = "015 宁静工程 Serenity, «Basis»";
  const { id } = fixture(name, "done");
  const savedAs = async (query: string) => {
    const disposition = (await fetch(`${base}/${id}/download${query}`)).headers.get("content-disposition") ?? "";
    const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
    const fallback = /filename="([^"]*)"/.exec(disposition)?.[1] ?? "";
    assert.match(fallback, /^[\x20-\x7e]+$/, "the plain filename fallback is ASCII");
    return encoded === undefined ? fallback : decodeURIComponent(encoded);
  };
  assert.equal(await savedAs(""), `${name}.fra.ass`);
  assert.equal(await savedAs("?format=bilingual"), `${name}.fra.bilingual.srt`);
});
