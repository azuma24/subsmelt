import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCleanupPrompt,
  CLEANUP_BATCH_CUES,
  CLEANUP_CONTEXT_CUES,
  isAllowedFix,
  proposeCleanup,
} from "./transcript-cleanup.js";

const TEXTS = [
  "welcome back to the channel",
  "today we set up sir and eat e",
  "",
  "it's they're new router\nand it works",
  "thank you for watching",
];
const OPTIONS = { hints: ["Sereniti", "AnKor"] };
const reply = (edits: unknown) => async () => JSON.stringify({ edits });

test("a misheard name, a homophone and punctuation are fixed, and only the cues the model names change", async () => {
  const result = await proposeCleanup(
    TEXTS,
    OPTIONS,
    reply([
      { index: 2, text: "Today we set up Sereniti." },
      { index: 4, text: "It's their new router\nand it works." },
    ]),
  );
  assert.deepEqual(result, {
    edits: [
      { index: 2, text: "Today we set up Sereniti." },
      { index: 4, text: "It's their new router\nand it works." },
    ],
    rejected: 0,
    failedBatches: 0,
  });
});

test("a rewritten or translated line is refused and the transcript keeps it", async () => {
  const result = await proposeCleanup(
    TEXTS,
    OPTIONS,
    reply([
      { index: 1, text: "Bienvenue sur la chaîne" },
      { index: 5, text: "Thanks so much for watching, see you next week!" },
      { index: 2, text: "today we set up Sereniti" },
    ]),
  );
  assert.deepEqual(result.edits, [{ index: 2, text: "today we set up Sereniti" }]);
  assert.equal(result.rejected, 2);
});

test("a reply that is not an edit list, or a failed request, keeps that batch as transcribed", async () => {
  for (const ask of [async () => "Sure! Here are the fixes.", async () => null]) {
    const result = await proposeCleanup(TEXTS, OPTIONS, ask);
    assert.deepEqual(result, { edits: [], rejected: 0, failedBatches: 1 });
  }
});

test("edits to a cue outside the batch, an empty cue, a cue's line count or with a timing are refused", async () => {
  const texts = Array.from({ length: CLEANUP_BATCH_CUES + 2 }, (_, i) => `line number ${i + 1}`);
  texts[1] = "";
  const prompts: string[] = [];
  const result = await proposeCleanup(texts, OPTIONS, async (prompt) => {
    prompts.push(prompt);
    if (prompts.length > 1) return '{"edits": []}';
    return JSON.stringify({
      edits: [
        { index: CLEANUP_BATCH_CUES + 1, text: "line number 51." },
        { index: 0, text: "line number 0." },
        { index: 2, text: "Hello." },
        { index: 3, text: "line number\n3" },
        { index: 4, text: "00:00:01,000 --> 00:00:02,000" },
        { index: 5, text: "line number 5." },
        { index: 5, text: "Line number 5" },
        { index: "6", text: "line number 6." },
      ],
    });
  });
  assert.equal(prompts.length, 2, "one request per batch");
  assert.deepEqual(result.edits, [{ index: 5, text: "line number 5." }]);
  assert.equal(result.rejected, 7);
});

test("the prompt shows the cues around a batch to read only, and the terms to spell as written", () => {
  const texts = Array.from({ length: 2 * CLEANUP_BATCH_CUES }, (_, i) => `cue ${i + 1}`);
  const prompt = buildCleanupPrompt(texts, CLEANUP_BATCH_CUES, 2 * CLEANUP_BATCH_CUES, {
    language: "English",
    hints: ["Sereniti", "AnKor"],
  });
  const payload = JSON.parse(prompt.slice(prompt.indexOf("{\n"))) as {
    before: string[];
    lines: { index: number; text: string }[];
    after: string[];
  };
  assert.deepEqual(payload.before, texts.slice(CLEANUP_BATCH_CUES - CLEANUP_CONTEXT_CUES, CLEANUP_BATCH_CUES));
  assert.equal(payload.lines[0].index, CLEANUP_BATCH_CUES + 1);
  assert.equal(payload.lines.length, CLEANUP_BATCH_CUES);
  assert.deepEqual(payload.after, []);
  assert.match(prompt, /Sereniti, AnKor/);
  assert.match(prompt, /English/);
});

test("the size of an allowed fix scales with the line, with a floor for short lines", () => {
  assert.equal(isAllowedFix("yeah", "Yeah."), true);
  assert.equal(isAllowedFix("ok", "Okay then."), false);
  assert.equal(isAllowedFix("we use sir any tea at work", "We use Sereniti at work."), true);
  assert.equal(isAllowedFix("we use sir any tea at work", "Our office relies on it."), false);
});
