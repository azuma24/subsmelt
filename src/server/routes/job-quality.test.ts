import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import express from "express";
import { emptyFolderSettings } from "../../shared/folder-settings.js";
import type { JobPreview, JobsResponse } from "../../shared/jobs.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-job-quality-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media);

const { claimJobOutput, createJob } = await import("../db.js");
const { createTask, setSetting } = await import("../config.js");
const { registerJobsRoutes } = await import("./jobs.js");
const { registerJobQualityRoutes } = await import("./job-quality.js");
const { removeFolderSettings, saveFolderSettings } = await import("../folder-settings.js");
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
const TRANSLATED = srt(
  ["00:00:01,000", "00:00:04,000", LONG],
  ["00:00:03,500", "00:00:05,000", "How are you?"],
  ["00:00:05,000", "00:00:05,400", "Goodbye"],
);

function fixture(name: string, options: { status?: string; source?: string; output?: string; ext?: string } = {}) {
  const sourcePath = path.join(media, `${name}.srt`);
  const outputPath = path.join(media, `${name}.eng.${options.ext ?? "srt"}`);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, options.source ?? SOURCE);
  fs.writeFileSync(outputPath, options.output ?? TRANSLATED);
  const { lastInsertRowid } = createJob({
    task_id: english,
    srt_path: sourcePath,
    output_path: outputPath,
    video_path: null,
    status: options.status ?? "done",
  });
  return { id: Number(lastInsertRowid), outputPath };
}

function useQualityChecks(t: TestContext) {
  setSetting("quality_checks", "1");
  t.after(() => setSetting("quality_checks", "0"));
}

const preview = async (id: number) => (await (await fetch(`${base}/${id}/preview`)).json()) as JobPreview;
const fix = (id: number | string, body: unknown) =>
  fetch(`${base}/${id}/quality-fix`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const ALL_KINDS = ["cps", "overlap", "long_line", "short"];
// Ending the first cue where the second starts leaves its 59 characters 2.5 s: too fast, with no free time to extend into.
const TRIMMED_TOO_FAST = { kind: "cps", count: 1, fixable: 0 };

test("the preview carries each line's quality flags only while quality checks are on", async (t) => {
  const { id } = fixture("flags");
  const off = await preview(id);
  assert.equal(
    off.lines.some((line) => "flags" in line),
    false,
  );

  useQualityChecks(t);
  const on = await preview(id);
  assert.deepEqual(
    on.lines.map((line) => line.flags),
    [
      [
        { index: 1, kind: "overlap", value: 500, limit: 0 },
        { index: 1, kind: "long_line", value: 59, limit: 42 },
      ],
      [],
      [{ index: 3, kind: "short", value: 400, limit: 833 }],
    ],
  );
});

test("the preview counts each kind's flags and how many of them Fix can clear by rule", async (t) => {
  useQualityChecks(t);
  const words = "Every word in this line stays on one row because it is a single unbroken run";
  const output = srt(
    ["00:00:01,000", "00:00:04,000", LONG],
    ["00:00:03,500", "00:00:05,000", "How are you?"],
    ["00:00:05,000", "00:00:05,400", words.replaceAll(" ", "_")],
    ["00:00:05,500", "00:00:07,500", "Fine."],
  );
  const { id } = fixture("counts", { output });
  assert.deepEqual((await preview(id)).quality, {
    status: "checked",
    counts: [
      { kind: "cps", count: 1, fixable: 0 },
      { kind: "overlap", count: 1, fixable: 1 },
      { kind: "long_line", count: 2, fixable: 1 },
      { kind: "short", count: 1, fixable: 0 },
    ],
  });
});

test("the preview says when a finished job's output is missing or not SRT or VTT", async (t) => {
  useQualityChecks(t);
  const gone = fixture("gone-preview");
  fs.rmSync(gone.outputPath);
  assert.deepEqual((await preview(gone.id)).quality, { status: "missing_output" });
  const ass = fixture("styled-preview", {
    ext: "ass",
    output: "[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,0:00:01.00,0:00:01.10,Hi\n",
  });
  assert.deepEqual((await preview(ass.id)).quality, { status: "unsupported_format" });
  const checked = fixture("checked-preview");
  assert.equal((await preview(checked.id)).quality?.status, "checked");
  setSetting("quality_checks", "0");
  assert.equal("quality" in (await preview(checked.id)), false);
});

test("a preview of a translation missing a cue shows each flag on its source row", async (t) => {
  useQualityChecks(t);
  const output = srt(["00:00:01,000", "00:00:04,000", LONG], ["00:00:05,000", "00:00:05,400", "Goodbye"]);
  const { id } = fixture("missing-cue", { output });
  assert.deepEqual(
    (await preview(id)).lines.map((line) => line.flags),
    [
      [{ index: 1, kind: "long_line", value: 59, limit: 42 }],
      [],
      [{ index: 2, kind: "short", value: 400, limit: 833 }],
    ],
  );
});

test("a preview has no flags for an unfinished job or an ASS output", async (t) => {
  useQualityChecks(t);
  const translating = fixture("unfinished", { status: "translating" });
  const ass = fixture("styled", {
    ext: "ass",
    output: "[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,0:00:01.00,0:00:01.10,Hi\n",
  });
  for (const id of [translating.id, ass.id]) {
    assert.equal(
      (await preview(id)).lines.some((line) => "flags" in line),
      false,
    );
  }
  assert.equal("quality" in (await preview(translating.id)), false);
});

test("a quality fix rewrites the output by the rules, whatever the setting, and a second run changes nothing", async (t) => {
  const { id, outputPath } = fixture("fix");
  const response = await fix(id, { kinds: ALL_KINDS });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, fixed: 2, remaining: [TRIMMED_TOO_FAST] });
  assert.equal(
    fs.readFileSync(outputPath, "utf8"),
    srt(
      ["00:00:01,000", "00:00:03,500", "This translated line is far\ntoo long to fit on a single row"],
      ["00:00:03,500", "00:00:05,000", "How are you?"],
      ["00:00:05,000", "00:00:05,833", "Goodbye"],
    ),
  );

  const bytes = fs.readFileSync(outputPath);
  const again = await fix(id, { kinds: ALL_KINDS });
  assert.deepEqual(await again.json(), { ok: true, fixed: 0, remaining: [TRIMMED_TOO_FAST] });
  assert.ok(fs.readFileSync(outputPath).equals(bytes), "a fix with nothing to do leaves the file as it was");

  useQualityChecks(t);
  assert.deepEqual(
    (await preview(id)).lines.map((line) => line.flags?.map((flag) => flag.kind)),
    [["cps"], [], []],
  );
});

test("after a timing fix, a translation missing a cue keeps its rows, and an edit lands on the cue it shows", async (t) => {
  useQualityChecks(t);
  const source = srt(
    ["00:00:01,000", "00:00:03,000", "One"],
    ["00:00:04,000", "00:00:06,000", "Two"],
    ["00:00:07,000", "00:00:07,400", "Three"],
    ["00:00:09,000", "00:00:11,000", "Four"],
  );
  const output = srt(
    ["00:00:01,000", "00:00:03,000", "Un"],
    ["00:00:07,000", "00:00:07,400", "Trois"],
    ["00:00:09,000", "00:00:11,000", "Quatre"],
  );
  const { id, outputPath } = fixture("dropped-cue", { source, output });
  assert.deepEqual(await (await fix(id, { kinds: ["short"] })).json(), { ok: true, fixed: 1, remaining: [] });

  const rows = (await preview(id)).lines;
  assert.deepEqual(
    rows.map((line) => [line.original, line.translated, line.flags?.length]),
    [
      ["One", "Un", 0],
      ["Two", "", 0],
      ["Three", "Trois", 0],
      ["Four", "Quatre", 0],
    ],
  );

  const save = await fetch(`${base}/${id}/cues`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ edits: [{ index: 3, text: "Trois, revu" }] }),
  });
  assert.deepEqual(await save.json(), { ok: true, updated: 1 });
  assert.equal(
    fs.readFileSync(outputPath, "utf8"),
    srt(
      ["00:00:01,000", "00:00:03,000", "Un"],
      ["00:00:07,000", "00:00:07,833", "Trois, revu"],
      ["00:00:09,000", "00:00:11,000", "Quatre"],
    ),
  );
});

test("after a timing fix the bilingual download is still offered and keeps the fixed end times", async () => {
  const { id } = fixture("bilingual-fixed");
  assert.equal((await preview(id)).canDownloadBilingual, true);
  assert.deepEqual(await (await fix(id, { kinds: ["overlap", "short"] })).json(), {
    ok: true,
    fixed: 2,
    remaining: [TRIMMED_TOO_FAST, { kind: "long_line", count: 1, fixable: 1 }],
  });

  assert.equal((await preview(id)).canDownloadBilingual, true);
  const download = await fetch(`${base}/${id}/download?format=bilingual`);
  assert.equal(download.status, 200);
  assert.equal(
    await download.text(),
    srt(
      ["00:00:01,000", "00:00:03,500", `Hello there\n${LONG}`],
      ["00:00:03,500", "00:00:05,000", "How are you?\nHow are you?"],
      ["00:00:05,000", "00:00:05,833", "Bye\nGoodbye"],
    ),
  );
});

test("a quality fix touches only the kinds it is asked for", async () => {
  const { id, outputPath } = fixture("only-short");
  assert.deepEqual(await (await fix(id, { kinds: ["short"] })).json(), {
    ok: true,
    fixed: 1,
    remaining: [
      { kind: "overlap", count: 1, fixable: 1 },
      { kind: "long_line", count: 1, fixable: 1 },
    ],
  });
  assert.equal(fs.readFileSync(outputPath, "utf8"), TRANSLATED.replace("00:00:05,400", "00:00:05,833"));
});

test("a fix with nothing to change leaves a CRLF file and a WebVTT file with cue identifiers byte for byte", async () => {
  const crlf = fixture("crlf", { output: TRANSLATED.replace("00:00:05,400", "00:00:07,000").replaceAll("\n", "\r\n") });
  const captions = fixture("named-cues", {
    ext: "vtt",
    output:
      "WEBVTT\n\nintro\n00:00:01.000 --> 00:00:03.000\nHello\n\nNOTE kept as written\n\noutro\n00:00:05.000 --> 00:00:07.000\nBye\n",
  });
  for (const { id, outputPath } of [crlf, captions]) {
    const bytes = fs.readFileSync(outputPath);
    const response = await fix(id, { kinds: ["short"] });
    assert.equal((await response.json()).fixed, 0);
    assert.ok(fs.readFileSync(outputPath).equals(bytes), path.basename(outputPath));
  }
});

test("a quality fix of a WebVTT output keeps its header and cue settings", async () => {
  const output =
    "WEBVTT - Serenity\n\n00:00:01.000 --> 00:00:01.400 align:start position:10%\nHi\n\n00:00:05.000 --> 00:00:07.000 line:0\nThere\n";
  const { id, outputPath } = fixture("captions", { ext: "vtt", output });
  assert.deepEqual(await (await fix(id, { kinds: ["short"] })).json(), { ok: true, fixed: 1, remaining: [] });
  assert.equal(
    fs.readFileSync(outputPath, "utf8"),
    "WEBVTT - Serenity\n\n1\n00:00:01.000 --> 00:00:01.833 align:start position:10%\nHi\n\n2\n00:00:05.000 --> 00:00:07.000 line:0\nThere\n",
  );
});

test("a quality fix refuses a request it cannot carry out and leaves the file alone", async () => {
  const done = fixture("refused");
  const expectRefusal = async (id: number | string, body: unknown, status: number, error?: RegExp) => {
    const response = await fix(id, body);
    assert.equal(response.status, status, JSON.stringify(body));
    const json = (await response.json()) as { error: string; code?: string };
    if (error) assert.match(json.error, error);
    return json;
  };

  await expectRefusal(999_999, { kinds: ["short"] }, 404, /Job not found/);
  for (const body of [{}, { kinds: [] }, { kinds: "short" }, { kinds: ["short", "typo"] }]) {
    await expectRefusal(done.id, body, 400);
  }
  await expectRefusal(fixture("pending", { status: "pending" }).id, { kinds: ["short"] }, 409);

  const outside = createJob({
    task_id: english,
    srt_path: path.join(media, "outside.srt"),
    output_path: path.join(root, "outside.eng.srt"),
    video_path: null,
    status: "done",
  });
  await expectRefusal(Number(outside.lastInsertRowid), { kinds: ["short"] }, 400);

  const owned = fixture("owned");
  const rival = createJob({
    task_id: english,
    srt_path: path.join(media, "rival.srt"),
    output_path: owned.outputPath,
    video_path: null,
    status: "translating",
  });
  assert.ok(claimJobOutput(Number(rival.lastInsertRowid), owned.outputPath));
  const refused = await expectRefusal(
    owned.id,
    { kinds: ["short"] },
    409,
    /belongs to another job or is being translated/,
  );
  assert.equal(refused.code, "output_in_use");
  const edit = await fetch(`${base}/${owned.id}/cues`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ edits: [{ index: 1, text: "Changed" }] }),
  });
  assert.equal(edit.status, 409, "a manual edit is refused the same way");
  assert.equal(((await edit.json()) as { code?: string }).code, "output_in_use");
  assert.equal(fs.readFileSync(owned.outputPath, "utf8"), TRANSLATED);

  const missing = fixture("gone");
  fs.rmSync(missing.outputPath);
  await expectRefusal(missing.id, { kinds: ["short"] }, 404, /Output file not found/);

  const ass = fixture("styled-fix", { ext: "ass", output: "[Events]\n" });
  await expectRefusal(ass.id, { kinds: ["short"] }, 409, /SRT and VTT/);
  assert.equal(fs.readFileSync(ass.outputPath, "utf8"), "[Events]\n");
  assert.equal(fs.readFileSync(done.outputPath, "utf8"), TRANSLATED);
});

test("the editor, a review suggestion and Fix refuse a translation that an unfinished folder move covers, by the playlist's name", async (t) => {
  const { takeFolderMoveLock } = await import("../folder-move-lock.js");
  const job = fixture("held-by-a-move");
  const hold = { playlistId: "PLserenity000001", title: "Serenity", covers: (file: string) => file === job.outputPath };
  const lock = takeFolderMoveLock(hold.playlistId, hold);
  t.after(() => lock?.release());
  const before = fs.readFileSync(job.outputPath, "utf8");
  const db = (await import("../db.js")).default;
  db.prepare(
    "INSERT INTO job_review_flags (job_id, cue_index, issue, note, suggestion, translation) VALUES (?, 3, 'meaning', 'n', 'Bye', 'Goodbye')",
  ).run(job.id);

  for (const [method, url, body] of [
    ["PUT", `${base}/${job.id}/cues`, { edits: [{ index: 1, text: "edited" }] }],
    ["POST", `${base}/${job.id}/review-flags/3/apply`, {}],
    ["POST", `${base}/${job.id}/quality-fix`, { kinds: ["long_line"] }],
  ] as const) {
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer = (await res.json()) as { code: string; error: string; playlistId: string };
    assert.deepEqual(
      [res.status, answer.code, answer.playlistId],
      [409, "folder_move_pending", "PLserenity000001"],
      url,
    );
    assert.match(answer.error, /The folder of the playlist Serenity is being moved/);
  }
  assert.equal(fs.readFileSync(job.outputPath, "utf8"), before);
});

test("quality checks follow the folder of the job's source, down to its subfolders", async (t) => {
  await saveFolderSettings({ ...emptyFolderSettings("Movies"), qualityChecks: "on" }, media);
  await saveFolderSettings({ ...emptyFolderSettings("YouTube"), qualityChecks: "off" }, media);
  t.after(() => ["Movies", "YouTube"].forEach(removeFolderSettings));
  const movie = fixture("Movies/Classics/Serenity");
  const talk = fixture("YouTube/Anchor talk");
  const listed = async () => {
    const { jobs } = (await (await fetch(base)).json()) as JobsResponse;
    return [movie.id, talk.id].map((id) => jobs.find((job) => job.id === id)?.quality_options.qualityChecks);
  };

  assert.equal((await preview(movie.id)).quality?.status, "checked", "on in Movies while the global setting is off");
  assert.equal((await preview(talk.id)).quality, undefined);
  assert.deepEqual(await listed(), [true, false]);

  useQualityChecks(t);
  assert.equal((await preview(talk.id)).quality, undefined, "off in YouTube while the global setting is on");
  assert.equal((await preview(fixture("Serenity root").id)).quality?.status, "checked");
  assert.deepEqual(await listed(), [true, false]);
});
