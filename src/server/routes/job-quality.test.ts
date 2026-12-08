import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import express from "express";
import type { JobPreview } from "../../shared/jobs.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-job-quality-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media);

const { createJob } = await import("../db.js");
const { createTask, setSetting } = await import("../config.js");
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

const srt = (...cues: [string, string, string][]) =>
  cues.map(([start, end, text], i) => `${i + 1}\n${start} --> ${end}\n${text}\n`).join("\n");

const LONG = "This translated line is far too long to fit on a single row";
const SOURCE = srt(
  ["00:00:01,000", "00:00:04,000", "Hello there"],
  ["00:00:03,500", "00:00:05,000", "How are you?"],
  ["00:00:05,000", "00:00:05,400", "Bye"],
);
// Cue 1 runs into cue 2 and holds a 59-character line; cue 3 is on screen for 400 ms.
const TRANSLATED = srt(
  ["00:00:01,000", "00:00:04,000", LONG],
  ["00:00:03,500", "00:00:05,000", "How are you?"],
  ["00:00:05,000", "00:00:05,400", "Goodbye"],
);

function fixture(name: string, options: { status?: string; output?: string; ext?: string } = {}) {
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
  return { id: Number(lastInsertRowid), outputPath };
}

function useQualityChecks(t: TestContext) {
  setSetting("quality_checks", "1");
  t.after(() => setSetting("quality_checks", "0"));
}

const preview = async (id: number) => (await (await fetch(`${base}/${id}/preview`)).json()) as JobPreview;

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
});
