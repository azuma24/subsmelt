import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import express from "express";
import { cuesOf, parseSubtitle } from "../translator/convert.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-job-cues-"));
const media = path.join(root, "media");
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = media;
fs.mkdirSync(media);

const { createJob } = await import("../db.js");
const { createTask } = await import("../config.js");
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

const spanish = createTask({
  source_lang: "Automatic",
  target_lang: "Spanish",
  output_pattern: "{{name}}.{{lang_code}}.srt",
  lang_code: "spa",
}).lastInsertRowid;

type Format = "srt" | "vtt" | "ass";

const FILES: Record<Format, string> = {
  srt: "1\n00:00:01,000 --> 00:00:02,000\nUno\n\n2\n00:00:03,000 --> 00:00:04,000\nDos\nlíneas\n\n3\n00:00:05,000 --> 00:00:06,000\nTres\n",
  vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nUno\n\n00:00:03.000 --> 00:00:04.000 align:start position:10%\nDos\nlíneas\n\nc3\n00:00:05.000 --> 00:00:06.000 line:0\nTres\n",
  ass: "[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Uno\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\an8}Dos\\Nlíneas\nDialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,Tres\n",
};

let jobs = 0;
function jobWith(format: Format) {
  jobs++;
  const sourcePath = path.join(media, `e${jobs}.${format}`);
  const outputPath = path.join(media, `e${jobs}.spa.${format}`);
  fs.writeFileSync(sourcePath, FILES[format]);
  fs.writeFileSync(outputPath, FILES[format]);
  const id = Number(
    createJob({ task_id: spanish, srt_path: sourcePath, output_path: outputPath, video_path: null, status: "done" })
      .lastInsertRowid,
  );
  return { id, outputPath };
}

const readBack = (file: string, format: Format) =>
  cuesOf(parseSubtitle(fs.readFileSync(file, "utf8"), format)).map((cue) => [
    cue.data?.start,
    cue.data?.end,
    cue.data?.text,
  ]);

async function edit(format: Format, text: string) {
  const { id, outputPath } = jobWith(format);
  const response = await fetch(`${base}/${id}/cues`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ edits: [{ index: 2, text }] }),
  });
  const body = (await response.json()) as { code?: string; error?: string; line?: number };
  return {
    status: response.status,
    body,
    cues: readBack(outputPath, format),
    file: fs.readFileSync(outputPath, "utf8"),
  };
}

const TIMES: Record<Format, [unknown, unknown][]> = {
  srt: [
    [1000, 2000],
    [3000, 4000],
    [5000, 6000],
  ],
  vtt: [
    [1000, 2000],
    [3000, 4000],
    [5000, 6000],
  ],
  ass: [
    ["0:00:01.00", "0:00:02.00"],
    ["0:00:03.00", "0:00:04.00"],
    ["0:00:05.00", "0:00:06.00"],
  ],
};

/** Each edit the editor sent to 1.0.1 that players read as SubSmelt does, and the second cue's text as the app reads the saved file back. */
const SAVED_BY_1_0_1: [Format, string, string][] = [
  ["srt", "Hola", "Hola"],
  ["srt", "Hola\nmundo", "Hola\nmundo"],
  ["srt", "<i>Hola</i>\nmundo", "<i>Hola</i>\nmundo"],
  ["srt", "A --> B", "A --> B"],
  ["srt", "", ""],
  ["srt", "   ", ""],
  ["srt", "Hola   ", "Hola   "],
  ["srt", "  Hola", "  Hola"],
  ["srt", "Hola\r\nmundo", "Hola\nmundo"],
  ["srt", "Hola\n", "Hola"],
  ["srt", "\nHola", "Hola"],
  ["srt", "- ¿Quién?\n- Yo.", "- ¿Quién?\n- Yo."],
  ["srt", "Fiesta 🎉", "Fiesta 🎉"],
  ["srt", "Uno\nDos\nTres", "Uno\nDos\nTres"],
  ["srt", "Hola\tmundo", "Hola\tmundo"],
  ["srt", "Precio: 5 -> 6", "Precio: 5 -> 6"],
  ["srt", "<b>negrita</b>", "<b>negrita</b>"],
  ["srt", "Hola\r", "Hola"],
  ["srt", "2", "2"],
  ["vtt", "Hola", "Hola"],
  ["vtt", "<v Bob>Hola</v>", "<v Bob>Hola</v>"],
  ["vtt", "Hola\nmundo", "Hola\nmundo"],
  ["ass", "Hola", "Hola"],
  ["ass", "{\\an8}Hola\\Nmundo", "{\\an8}Hola\\Nmundo"],
  ["ass", "Hola\nmundo", "Hola\\Nmundo"],
  ["ass", "A --> B", "A --> B"],
  ["ass", "Hola\n\nmundo", "Hola\\N\\Nmundo"],
  ["ass", "", ""],
];

test("every edit 1.0.1 saved that players read as SubSmelt does is saved, and reads back with the same cue count and timings", async () => {
  for (const [format, text, expected] of SAVED_BY_1_0_1) {
    const label = `${format} ${JSON.stringify(text)}`;
    const { status, body, cues } = await edit(format, text);

    assert.equal(status, 200, `${label}: ${body.error}`);
    assert.deepEqual(
      cues,
      TIMES[format].map(([start, end], i) => [start, end, i === 1 ? expected : ["Uno", "", "Tres"][i]]),
      label,
    );
  }
});

/** Edits 1.0.1 saved that split their cue or added one when the file was read again, or that players read so. */
const REFUSED: [Format, string, string, RegExp][] = [
  ["srt", "Hola\n00:00:09,000 --> 00:00:10,000\ninyectado", "edit_timing_line", /timing line/],
  ["srt", "Hola\n00:00:09,000-->00:00:10,000\nmundo", "edit_timing_line", /timing line/],
  ["srt", "1\n00:00:09,000 --> 00:00:10,000", "edit_timing_line", /timing line/],
  ["srt", "Hola\n\n4\n00:00:09,000 --> 00:00:10,000\ninyectado", "edit_blank_line", /blank line/],
  ["srt", "Hola\n\nmundo", "edit_blank_line", /blank line/],
  ["vtt", "Hola\n00:00:09.000 --> 00:00:10.000\ninyectado", "edit_timing_line", /timing line/],
  ["vtt", "Hola\n\nNOTE nada", "edit_blank_line", /blank line/],
  ["vtt", "A --> B", "edit_vtt_arrow", /-->.*WebVTT/],
];

test("an edit players would read as more cues or less text is refused with its reason, names its line, and leaves the file as it was", async () => {
  for (const [format, text, code, reason] of REFUSED) {
    const label = `${format} ${JSON.stringify(text)}`;
    const { status, body, file } = await edit(format, text);

    assert.equal(status, 400, label);
    assert.equal(body.code, code, label);
    assert.equal(body.line, 2, label);
    assert.match(body.error ?? "", /^Line 2 /, label);
    assert.match(body.error ?? "", reason, label);
    assert.equal(file, FILES[format], label);
  }
});
