import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCleanupPrompt,
  CLEANUP_BATCH_CUES,
  CLEANUP_CONTEXT_CUES,
  CLEANUP_RETRIES,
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
  assert.deepEqual(result, { edits: [{ index: 2, text: "today we set up Sereniti" }], rejected: 2 });
});

const THREE_BATCHES = Array.from({ length: 3 * CLEANUP_BATCH_CUES }, (_, i) => `line number ${i + 1}`);
const fix = (index: number) => JSON.stringify({ edits: [{ index, text: `Line number ${index}.` }] });

test("a batch answered with prose is asked again, and its answer joins the other batches' edits", async () => {
  const prompts: string[] = [];
  const result = await proposeCleanup(THREE_BATCHES, OPTIONS, async (prompt) => {
    prompts.push(prompt);
    return [fix(1), "Sure! Here are the fixes.", fix(CLEANUP_BATCH_CUES + 1), fix(2 * CLEANUP_BATCH_CUES + 1)][
      prompts.length - 1
    ];
  });
  assert.deepEqual(
    result?.edits.map((edit) => edit.index),
    [1, CLEANUP_BATCH_CUES + 1, 2 * CLEANUP_BATCH_CUES + 1],
  );
  assert.equal(prompts.length, 4);
});

test("a batch that is never answered with an edit list gives up the whole cleanup after its retries, and the batches after it are not sent", async () => {
  const prompts: string[] = [];
  const result = await proposeCleanup(THREE_BATCHES, OPTIONS, async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? fix(1) : "Sure! Here are the fixes.";
  });
  assert.equal(result, null);
  assert.equal(prompts.length, 1 + 1 + CLEANUP_RETRIES);
});

test("a batch no connection answered gives up the whole cleanup at once, without asking again", async () => {
  const prompts: string[] = [];
  const result = await proposeCleanup(THREE_BATCHES, OPTIONS, async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? fix(1) : null;
  });
  assert.equal(result, null);
  assert.equal(prompts.length, 2);
});

test("an ask that throws ends the cleanup at once and is not asked again", async () => {
  const prompts: string[] = [];
  const cleanup = proposeCleanup(THREE_BATCHES, OPTIONS, async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return "Sure! Here are the fixes.";
    throw new Error("No LLM connection can be reached");
  });
  await assert.rejects(cleanup, /No LLM connection can be reached/);
  assert.equal(prompts.length, 2);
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
  assert.deepEqual(result, { edits: [{ index: 5, text: "line number 5." }], rejected: 7 });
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

test("a short English line takes a typo or punctuation fix but is never replaced wholesale", () => {
  assert.equal(isAllowedFix("teh", "the"), true);
  assert.equal(isAllowedFix("no", "No."), true);
  assert.equal(isAllowedFix("yes", "no"), false);
  assert.equal(isAllowedFix("ok", "no"), false);
});

test("a short Chinese or Japanese line, where one character is a word or a syllable, may change only a character or two", () => {
  assert.equal(isAllowedFix("他在来一次", "他再来一次"), true, "one homophone");
  assert.equal(isAllowedFix("我们今天去", "你们明日来"), false, "four of five characters");
  assert.equal(isAllowedFix("对", "错"), false, "a one-character line replaced");
  assert.equal(isAllowedFix("はい", "はい。"), true);
  assert.equal(isAllowedFix("はい", "いいえ"), false);
  assert.equal(isAllowedFix("これわペンです", "これはペンです"), true);
  assert.equal(isAllowedFix("これわペンです", "それは本でした"), false);
});

test("an ASS line break, hard or soft, counts as a line the edit must keep", () => {
  assert.equal(isAllowedFix("line a\\Nline b", "Line a\\Nline b."), true);
  assert.equal(isAllowedFix("line a\\Nline b", "Line a line b."), false);
  assert.equal(isAllowedFix("line a\\nline b", "Line a line b."), false);
});

test("an ASS edit that leaves a line empty is refused, wherever the break moves", () => {
  assert.equal(isAllowedFix("{\\an8}line a\\Nline b", "\\N{\\an8}line aline b"), false, "a break moved to the start");
  assert.equal(isAllowedFix("{\\fnNoto Sans}okay\\Nyes then", "{\\fnNoto Sans}okay\\N   "), false, "a line blanked");
  assert.equal(
    isAllowedFix("we set up the new router\\nyes", "we set up the new router\\n"),
    false,
    "a soft break left empty",
  );
});

test("cleanup splits oversized requests, shrinks the reply reservation and retains cue indexes", async () => {
  const { ContextOverflowError } = await import("./context-overflow.js");
  const asks: number[] = [];
  const result = await proposeCleanup(THREE_BATCHES.slice(0, 5), OPTIONS, async (prompt, _, maxTokens) => {
    const { lines } = JSON.parse(prompt.slice(prompt.indexOf("{\n")));
    asks.push(lines.length);
    if (lines.length > 2) throw new ContextOverflowError(2048, "too long");
    assert.ok(maxTokens !== undefined && maxTokens < 2048);
    return fix(lines[0].index);
  });
  assert.deepEqual(asks, [5, 3, 2, 2, 1]);
  assert.deepEqual(
    result?.edits.map((edit) => edit.index),
    [1, 3, 5],
  );
  let count = 0;
  assert.equal(
    await proposeCleanup(["line"], OPTIONS, async () => {
      count++;
      throw new ContextOverflowError(null, "too long");
    }),
    null,
  );
  assert.equal(count, 1);
});

test("cleanup protects amounts, dates and non-Latin digits while allowing punctuation changes", () => {
  assert.equal(isAllowedFix("I paid 12.50 in cash", "I paid 1250 in cash"), false);
  assert.equal(isAllowedFix("Meet me on 12/03 at the station", "Meet me on 03/12 at the station"), false);
  assert.equal(isAllowedFix("今天上午９點會議", "今天上午８點會議"), false);
  assert.equal(isAllowedFix("we met in 2026", "We met in 2026."), true);
});
