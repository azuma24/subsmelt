import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-corrections-originals-"));
process.env.CONFIG_DIR = path.join(root, "config");
process.env.DATA_DIR = path.join(root, "data");
process.env.MEDIA_DIR = path.join(root, "media");
const { compileCorrectionsFor } = await import("../shared/corrections.js");
const { correctionOriginalPath, correctSubtitleFile } = await import("./corrections.js");

const rules = (find: string, replace: string) =>
  compileCorrectionsFor(
    [
      {
        id: "set",
        name: "Set",
        enabled: true,
        paths: [""],
        rules: [
          { id: find, find, replace, stage: "both", match: "word", caseSensitive: true, languages: [], enabled: true },
        ],
      },
    ],
    "x.srt",
    "source",
  );
const srt = (text: string) => `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`;
const mediaFile = (relative: string, content: string) => {
  const file = path.join(process.env.MEDIA_DIR as string, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

test("the first rewrite keeps the original in the data folder, at the file's media path", () => {
  const file = mediaFile("Shows/S01/E01.srt", srt("Serenity rises."));
  const mtime = new Date("2026-01-02T03:04:05Z");
  fs.utimesSync(file, mtime, mtime);

  assert.equal(correctSubtitleFile(file, rules("Serenity", "Sereniti")).total, 1);

  const original = correctionOriginalPath(file);
  assert.equal(original, path.join(process.env.DATA_DIR as string, "corrections-originals", "Shows/S01/E01.srt"));
  assert.equal(fs.readFileSync(original, "utf8"), srt("Serenity rises."));
  assert.equal(fs.statSync(original).mtime.getTime(), mtime.getTime());
  assert.equal(fs.readFileSync(file, "utf8"), srt("Sereniti rises."));
});

test("a later rewrite never replaces the kept original", () => {
  const file = mediaFile("Shows/S01/E02.srt", srt("Anchor holds."));
  correctSubtitleFile(file, rules("Anchor", "Ankor"));
  correctSubtitleFile(file, rules("Ankor", "AnKor"));

  assert.equal(fs.readFileSync(file, "utf8"), srt("AnKor holds."));
  assert.equal(fs.readFileSync(correctionOriginalPath(file), "utf8"), srt("Anchor holds."));
  assert.deepEqual(fs.readdirSync(path.dirname(correctionOriginalPath(file))).sort(), ["E01.srt", "E02.srt"]);
});

test("a file no rule changes keeps no copy", () => {
  const file = mediaFile("Shows/S01/E03.srt", srt("Nothing to fix."));
  assert.equal(correctSubtitleFile(file, rules("Serenity", "Sereniti")).total, 0);
  assert.equal(fs.existsSync(correctionOriginalPath(file)), false);
});

test("a file outside the media folder keeps its original too", () => {
  const file = path.join(root, "elsewhere", "Clip.srt");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, srt("Serenity elsewhere."));

  assert.equal(correctSubtitleFile(file, rules("Serenity", "Sereniti")).total, 1);
  assert.equal(fs.readFileSync(correctionOriginalPath(file), "utf8"), srt("Serenity elsewhere."));
  assert.ok(
    correctionOriginalPath(file).startsWith(
      path.join(process.env.DATA_DIR as string, "corrections-originals", "_outside"),
    ),
  );
});

test("when the original cannot be kept, the file is not rewritten", () => {
  const file = mediaFile("Locked/E01.srt", srt("Serenity waits."));
  const lockedParent = path.join(process.env.DATA_DIR as string, "corrections-originals", "Locked");
  fs.mkdirSync(path.dirname(lockedParent), { recursive: true });
  fs.writeFileSync(lockedParent, "a file where the folder would go");

  const result = correctSubtitleFile(file, rules("Serenity", "Sereniti"));

  assert.equal(result.total, 0);
  assert.ok(result.error);
  assert.equal(fs.readFileSync(file, "utf8"), srt("Serenity waits."));
});
