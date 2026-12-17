import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "subsmelt-transcript-marks-"));
process.env.DATA_DIR = path.join(root, "data");
process.env.CONFIG_DIR = path.join(root, "config");
process.env.MEDIA_DIR = path.join(root, "media");
fs.mkdirSync(process.env.MEDIA_DIR, { recursive: true });
const { contentSha, markTranscribed, markTranscript, transcriptMark } = await import("./transcript-marks.js");
const { correctSubtitleFile } = await import("./corrections.js");
const { compileCorrectionsFor } = await import("../shared/corrections.js");

const media = (name: string) => path.join(process.env.MEDIA_DIR as string, name);
const markOf = (file: string) => transcriptMark(contentSha(fs.readFileSync(file)));

test("a transcript is known by its bytes wherever it moves, and a hand-made subtitle is not", () => {
  const written = media("Talk.mkv.tmp.srt");
  fs.writeFileSync(written, "1\n00:00:01,000 --> 00:00:02,000\nwelcome to sereniti\n");
  markTranscribed(written);
  const moved = media("Talk.eng.srt");
  fs.renameSync(written, moved);
  const handMade = media("Movie.eng.srt");
  fs.writeFileSync(handMade, "1\n00:00:01,000 --> 00:00:02,000\nWelcome.\n");

  assert.equal(markOf(moved), "transcribed");
  assert.equal(markOf(handMade), null);
  fs.appendFileSync(moved, "\n");
  assert.equal(markOf(moved), null, "a transcript edited since is no longer SubSmelt's");
});

test("a correction rewrite keeps the mark on the new bytes, cleaned or not", () => {
  const rules = compileCorrectionsFor(
    [
      {
        id: "s",
        name: "Sereniti",
        enabled: true,
        paths: [""],
        rules: [
          {
            id: "r",
            find: "Serenity",
            replace: "Sereniti",
            stage: "source",
            match: "word",
            caseSensitive: true,
            languages: [],
            enabled: true,
          },
        ],
      },
    ],
    "x.srt",
    "source",
  );
  const transcript = media("Anchor.eng.srt");
  fs.writeFileSync(transcript, "1\n00:00:01,000 --> 00:00:02,000\nSerenity and Anchor\n");
  markTranscribed(transcript);
  markTranscript(contentSha(fs.readFileSync(transcript)), "cleaned");

  assert.equal(correctSubtitleFile(transcript, rules).total, 1);
  assert.equal(markOf(transcript), "cleaned");
});

test("bytes Whisper writes again are a transcript to clean, even if the same bytes were cleaned before", () => {
  const transcript = media("Again.eng.srt");
  fs.writeFileSync(transcript, "1\n00:00:01,000 --> 00:00:02,000\nagain\n");
  markTranscript(contentSha(fs.readFileSync(transcript)), "cleaned");
  markTranscribed(transcript);
  assert.equal(markOf(transcript), "transcribed");
});
