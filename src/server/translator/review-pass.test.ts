import test from "node:test";
import assert from "node:assert/strict";
import { compileCorrectionsFor, type CorrectionRuleSet } from "../../shared/corrections.js";
import { REVIEW_ISSUES, type ReviewFlag } from "../../shared/review.js";
import { DependencyUnavailableError } from "../dependency-unavailable.js";
import { controlledAbortError } from "./ai-client.js";
import { ContextOverflowError } from "./context-overflow.js";
import {
  buildReviewPrompt,
  proposeReview,
  REVIEW_BATCH_CUES,
  REVIEW_FAILED_PARTS_LIMIT,
  REVIEW_MAX_GLOSSARY_TERMS,
  REVIEW_NOTE_MAX_CHARS,
  REVIEW_REQUEST,
  REVIEW_RETRIES,
  REVIEW_SUGGESTION_MAX_CHARS,
  REVIEW_TIME_MAX_MS,
  REVIEW_TIME_MIN_MS,
  REVIEW_TIME_PER_LINE_MS,
  type ReviewContext,
  type ReviewLine,
  type ReviewProgress,
  reviewKey,
  reviewTimeLimitMs,
  settleSuggestions,
  type SuggestionGuard,
} from "./review-pass.js";

const line = (source: string, translation: string, keptSource = false): ReviewLine => ({
  source,
  translation,
  keptSource,
});
const LINES = [
  line("We met Serenity in March.", "Conocimos a Serenity en marzo."),
  line("She has two dogs.", "Él tiene tres perros."),
  line("", ""),
  line("I can't come.", "No puedo venir."),
  line("Thanks for watching", "", false),
];
const CONTEXT: ReviewContext = {
  sourceLang: "English",
  targetLang: "Spanish",
  notes: "Keep the tone casual.",
  glossary: [
    { term: "Serenity", translation: "Sereniti" },
    { term: "Anchor", translation: "AnKor" },
  ],
};
const START: ReviewProgress = { done: 0, flags: [] };
const noSave = () => {};
const answer = (flags: unknown) => async () => JSON.stringify({ flags });
const ASCII_TOKENS = (text: string) => Math.ceil(text.length / 4);
const payloadOf = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf("\n{\n") + 1));

test("a batch's prompt names both languages and sends only the lines with a source and a translation, numbered from 1", () => {
  const prompt = buildReviewPrompt(LINES, 0, LINES.length, CONTEXT);

  assert.match(prompt, /translated from English into Spanish/);
  assert.match(prompt, /one short sentence in Spanish/);
  assert.match(prompt, /Notes on this file:\nKeep the tone casual\./);
  assert.match(prompt, /- Serenity -> Sereniti/);
  assert.doesNotMatch(prompt, /AnKor/, "a term the batch does not mention is left out");
  assert.match(prompt, /Do not flag style, wording/);
  assert.match(prompt, /\{"flags": \[\]\} when nothing is wrong/);
  for (const issue of REVIEW_ISSUES) assert.match(prompt, new RegExp(`- "${issue}": `));
  assert.match(prompt, /"meaning": [^\n]*wrong speaker, gender or tense/);
  assert.deepEqual(payloadOf(prompt), {
    before: [],
    lines: [
      { index: 1, source: "We met Serenity in March.", translation: "Conocimos a Serenity en marzo." },
      { index: 2, source: "She has two dogs.", translation: "Él tiene tres perros." },
      { index: 4, source: "I can't come.", translation: "No puedo venir." },
    ],
    after: [],
  });
});

test("a detected source language is not named, and the neighbours of a batch are sent to read only", () => {
  const lines = Array.from({ length: 10 }, (_, i) => line(`source ${i + 1}`, `traducción ${i + 1}`));
  const prompt = buildReviewPrompt(lines, 4, 6, { ...CONTEXT, sourceLang: undefined, notes: "" });

  assert.match(prompt, /^These subtitle lines were translated into Spanish\./);
  assert.doesNotMatch(prompt, /Notes on this file/);
  assert.deepEqual(payloadOf(prompt).before, [
    { source: "source 3", translation: "traducción 3" },
    { source: "source 4", translation: "traducción 4" },
  ]);
  assert.deepEqual(
    payloadOf(prompt).lines.map((entry: { index: number }) => entry.index),
    [5, 6],
  );
  assert.deepEqual(payloadOf(prompt).after, [
    { source: "source 7", translation: "traducción 7" },
    { source: "source 8", translation: "traducción 8" },
  ]);
});

test("the prompt says what is not an error, to keep tags exactly, and not to flag when unsure", () => {
  const prompt = buildReviewPrompt(LINES, 0, LINES.length, CONTEXT);

  assert.match(prompt, /condensed[^\n]*fillers, repetitions or honorifics[^\n]*is not an omission/);
  assert.match(prompt, /subject or object the source leaves implied[^\n]*is not an addition/);
  assert.match(prompt, /moved to the next or previous line[^\n]*neither/);
  assert.match(prompt, /When unsure, do not flag\./);
  assert.ok(prompt.includes("<i>, {\\an8} and \\N exactly as they are"), "tags kept exactly");
  assert.doesNotMatch(prompt, /The translator was told/, "no instructions of the user's own, none sent");
});

test("a name or number is wrong when it means someone or something else, not when it is the same name in another script", () => {
  const prompt = buildReviewPrompt(LINES, 0, LINES.length, CONTEXT);
  const guide = /- "name_or_number": ([^\n]*)/.exec(prompt)?.[1] ?? "";

  assert.match(guide, /means a different person, place, thing or amount/);
  assert.match(
    guide,
    /same name written in another script[^\n]*katakana[^\n]*kanji[^\n]*standard Chinese[^\n]*is not an error/,
  );
  assert.doesNotMatch(guide, /differs from the source/);
});

test("notes cut for the request keep the analysis' characters, whose descriptions give their gender, and drop the other glossary entries", () => {
  const entries = Array.from(
    { length: 300 },
    (_, i) => `- term: Place${i} | description: a port | category: place | preferredTranslation: Puerto${i}`,
  );
  const notes = [
    "### 📝 Plot Summary",
    "Anchor and the captain flee the station.",
    "",
    "### 📚 Glossary",
    ...entries.slice(0, 150),
    "- term: Anchor | description: the pilot, a young man | category: person | preferredTranslation: AnKor",
    ...entries.slice(150),
    "- term: The captain | description: a woman who leads the crew | category: Person | preferredTranslation: La capitana",
  ].join("\n");
  const prompt = buildReviewPrompt(LINES, 0, LINES.length, { ...CONTEXT, notes, contextTokens: 4000 });

  assert.match(prompt, /Anchor and the captain flee the station\./);
  assert.match(prompt, /- term: Anchor \| description: the pilot, a young man \| category: person/);
  assert.match(prompt, /- term: The captain \| description: a woman who leads the crew/);
  assert.doesNotMatch(prompt, /Place\d+/);
});

test("the user's own translation instructions go to the reviewer, so it knows the style asked for", () => {
  const prompt = buildReviewPrompt(LINES, 0, LINES.length, {
    ...CONTEXT,
    instructions: "Keep honorifics such as -san. Casual Taiwanese Mandarin.",
  });

  assert.match(prompt, /The translator was told:\nKeep honorifics such as -san\. Casual Taiwanese Mandarin\./);
});

test("notes too long for the request lose their glossary entries first, so the characters and genders stay", () => {
  const glossary = (count: number, block: string) =>
    `${block}\n${Array.from({ length: count }, (_, i) => `- term: Name${i} | preferredTranslation: Nombre${i}`).join("\n")}`;
  const notes = [
    "Keep the tone casual.",
    glossary(300, "[Series Glossary]"),
    "[Context]\n### Characters\n- Anchor: male, the pilot.\n- The captain: female.",
    glossary(300, "### Glossary"),
  ].join("\n\n");
  const prompt = buildReviewPrompt(LINES, 0, LINES.length, { ...CONTEXT, notes, contextTokens: 4000 });

  assert.match(prompt, /Notes on this file:\nKeep the tone casual\./);
  assert.match(prompt, /- Anchor: male, the pilot\.\n- The captain: female\./);
  assert.doesNotMatch(prompt, /preferredTranslation/);
  assert.ok(ASCII_TOKENS(prompt) < 3000, `prompt of ${ASCII_TOKENS(prompt)} tokens`);
});

test("notes still too long after that are cut at a line end, and the glossary of the batch is capped", () => {
  const notes = Array.from({ length: 2000 }, (_, i) => `- Note ${i} about the story.`).join("\n");
  const glossary = Array.from({ length: REVIEW_MAX_GLOSSARY_TERMS + 10 }, (_, i) => ({
    term: `Term${i}`,
    translation: `Término${i}`,
  }));
  const source = glossary.map((entry) => entry.term).join(" ");
  const prompt = buildReviewPrompt([line(source, "traducción")], 0, 1, { ...CONTEXT, notes, glossary });

  assert.match(prompt, /Notes on this file:\n- Note 0 about the story\.\n/);
  assert.match(prompt, /- Note \d+ about the story\.\n\n/, "the notes end at a whole line");
  assert.doesNotMatch(prompt, /Note 1999/);
  assert.equal(prompt.match(/^- Term\d+ -> /gm)?.length, REVIEW_MAX_GLOSSARY_TERMS);
});

test("a flagged line keeps the translation it read, a trimmed note and its suggestion with Windows line ends made plain", async () => {
  const result = await proposeReview(
    LINES,
    CONTEXT,
    answer([
      {
        index: 2,
        issue: "name_or_number",
        note: `  ${"x".repeat(REVIEW_NOTE_MAX_CHARS + 50)}  `,
        suggestion: "Ella tiene\r\ndos perros.",
      },
    ]),
    START,
    noSave,
  );
  assert.deepEqual(result, {
    flags: [
      {
        index: 2,
        issue: "name_or_number",
        note: "x".repeat(REVIEW_NOTE_MAX_CHARS),
        suggestion: "Ella tiene\ndos perros.",
        translation: "Él tiene tres perros.",
        applied: false,
      },
    ],
    rejected: 0,
  });
});

test("entries outside the batch, on a line without both texts, with an unknown issue or no note, or for a line already flagged are dropped and counted", async () => {
  const result = await proposeReview(
    LINES,
    CONTEXT,
    async () =>
      JSON.stringify([
        { index: 2, issue: "meaning", note: "Wrong gender." },
        { index: 2, issue: "omission", note: "Second flag on the line." },
        { index: 0, issue: "meaning", note: "Before the batch." },
        { index: LINES.length + 1, issue: "meaning", note: "After the batch." },
        { index: 3, issue: "meaning", note: "An empty cue." },
        { index: 5, issue: "untranslated", note: "No translation." },
        { index: 1.5, issue: "meaning", note: "Not a cue number." },
        { index: "4", issue: "meaning", note: "A string index." },
        { index: 4, issue: "grammar", note: "Not an issue." },
        { index: 4, issue: "meaning", note: "   " },
        "line 4 is wrong",
        { index: 4, issue: "other", note: "Kept." },
      ]),
    START,
    noSave,
  );
  assert.deepEqual(
    result.flags.map((flag) => [flag.index, flag.issue, flag.note]),
    [
      [2, "meaning", "Wrong gender."],
      [4, "other", "Kept."],
    ],
  );
  assert.equal(result.rejected, 10);
});

test("a blank or over-long suggestion is dropped and its flag kept", async () => {
  const result = await proposeReview(
    LINES,
    CONTEXT,
    answer([
      { index: 1, issue: "meaning", note: "Blank.", suggestion: " \n " },
      { index: 2, issue: "meaning", note: "Too long.", suggestion: "y".repeat(REVIEW_SUGGESTION_MAX_CHARS + 1) },
      { index: 4, issue: "meaning", note: "Not text.", suggestion: 42 },
    ]),
    START,
    noSave,
  );
  assert.deepEqual(
    result.flags.map((flag) => [flag.index, "suggestion" in flag]),
    [
      [1, false],
      [2, false],
      [4, false],
    ],
  );
  assert.equal(result.rejected, 0);
});

test("a line every connection declined, which kept its source text, can only be flagged untranslated", async () => {
  const lines = [line("Good night.", "Good night.", true), line("See you.", "Good night.", true)];
  const result = await proposeReview(
    lines,
    CONTEXT,
    answer([
      { index: 1, issue: "untranslated", note: "Still English.", suggestion: "Buenas noches." },
      { index: 2, issue: "meaning", note: "Says something else." },
    ]),
    START,
    noSave,
  );
  assert.deepEqual(
    result.flags.map((flag) => [flag.index, flag.issue]),
    [[1, "untranslated"]],
  );
  assert.equal(result.rejected, 1);
});

const BATCHES = Array.from({ length: 3 * REVIEW_BATCH_CUES }, (_, i) => line(`line ${i + 1}`, `línea ${i + 1}`));
const flagOn = (index: number) => JSON.stringify({ flags: [{ index, issue: "meaning", note: `Line ${index}.` }] });

test("a batch answered with prose is asked again at a higher temperature, and its answer joins the other batches' flags", async () => {
  const asked: { batch: number; temperature: number }[] = [];
  const replies = [flagOn(1), "Sure! Here is my review.", flagOn(REVIEW_BATCH_CUES + 1), '{"flags": []}'];
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async (prompt, temperature) => {
      asked.push({ batch: Math.floor((payloadOf(prompt).lines[0].index - 1) / REVIEW_BATCH_CUES), temperature });
      return replies[asked.length - 1];
    },
    START,
    noSave,
  );
  assert.deepEqual(
    result.flags.map((flag) => flag.index),
    [1, REVIEW_BATCH_CUES + 1],
  );
  assert.deepEqual(asked, [
    { batch: 0, temperature: 0 },
    { batch: 1, temperature: 0 },
    { batch: 1, temperature: 0.2 },
    { batch: 2, temperature: 0 },
  ]);
});

test("a part never answered with a flag list is left unreviewed after its retries, and the parts after it are still reviewed", async () => {
  let asked = 0;
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async (prompt) => {
      asked++;
      const first = payloadOf(prompt).lines[0].index;
      return first === REVIEW_BATCH_CUES + 1 ? "I could not find any problem." : flagOn(first);
    },
    START,
    noSave,
  );
  assert.deepEqual(
    result.flags.map((flag) => flag.index),
    [1, 2 * REVIEW_BATCH_CUES + 1],
  );
  assert.deepEqual(result.gap, { lines: REVIEW_BATCH_CUES, of: BATCHES.length, reason: "no_answer" });
  assert.equal(asked, 1 + 1 + REVIEW_RETRIES + 1);
});

test("parts that fail in a row end the review after the third, and every line left counts as unreviewed", async () => {
  const lines = Array.from({ length: 5 * REVIEW_BATCH_CUES }, (_, i) => line(`line ${i + 1}`, `línea ${i + 1}`));
  let asked = 0;
  const result = await proposeReview(
    lines,
    CONTEXT,
    async () => {
      asked++;
      return "Looks fine.";
    },
    START,
    noSave,
  );
  assert.deepEqual(result, {
    flags: [],
    rejected: 0,
    gap: { lines: lines.length, of: lines.length, reason: "no_answer" },
  });
  assert.equal(asked, 3 * (1 + REVIEW_RETRIES));
});

test("a part no connection answered is not asked again, and the review goes on", async () => {
  const asked: number[] = [];
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async (prompt) => {
      const first = payloadOf(prompt).lines[0].index;
      asked.push(first);
      return first === REVIEW_BATCH_CUES + 1 ? null : flagOn(first);
    },
    START,
    noSave,
  );
  assert.deepEqual(asked, [1, REVIEW_BATCH_CUES + 1, 2 * REVIEW_BATCH_CUES + 1]);
  assert.deepEqual(result.gap, { lines: REVIEW_BATCH_CUES, of: BATCHES.length, reason: "no_answer" });
});

test("a review out of time stops its request at once, keeps what it found, and counts the lines it did not reach as out of time", async () => {
  const deadline = new AbortController();
  const asked: number[] = [];
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async (prompt) => {
      const first = payloadOf(prompt).lines[0].index;
      asked.push(first);
      if (first === 1) return flagOn(first);
      deadline.abort();
      throw new Error("STOP_REQUESTED");
    },
    START,
    noSave,
    deadline.signal,
  );
  assert.deepEqual(asked, [1, REVIEW_BATCH_CUES + 1]);
  assert.deepEqual(
    result.flags.map((flag) => flag.index),
    [1],
  );
  assert.deepEqual(result.gap, {
    lines: BATCHES.length - REVIEW_BATCH_CUES,
    of: BATCHES.length,
    reason: "out_of_time",
  });
});

test("a review whose time ran out between batches asks nothing more", async () => {
  let asked = 0;
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async () => {
      asked++;
      return '{"flags": []}';
    },
    START,
    noSave,
    AbortSignal.abort(),
  );
  assert.equal(asked, 0);
  assert.deepEqual(result.gap, { lines: BATCHES.length, of: BATCHES.length, reason: "out_of_time" });
});

test("a review may take time in proportion to its lines, never less than the floor nor more than the ceiling", () => {
  assert.equal(reviewTimeLimitMs(10), REVIEW_TIME_MIN_MS);
  assert.equal(reviewTimeLimitMs(300), 300 * REVIEW_TIME_PER_LINE_MS);
  assert.equal(reviewTimeLimitMs(100_000), REVIEW_TIME_MAX_MS);
  assert.ok(reviewTimeLimitMs(300) < 30 * 60_000, "well under the half hour a hung server held a file");
});

test("when no connection can be reached the review stops at once, keeps what it found, and the rest counts as unreachable", async () => {
  let asked = 0;
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async () => {
      if (++asked === 1) return flagOn(1);
      throw new DependencyUnavailableError("No LLM connection can be reached: connect ENETUNREACH");
    },
    START,
    noSave,
  );
  assert.equal(asked, 2);
  assert.deepEqual(
    result.flags.map((flag) => flag.index),
    [1],
  );
  assert.deepEqual(result.gap, { lines: 2 * REVIEW_BATCH_CUES, of: BATCHES.length, reason: "unreachable" });
});

test("a stop during the review is not caught", async () => {
  const controller = new AbortController();
  controller.abort(new Error("STOP_REQUESTED"));
  await assert.rejects(
    proposeReview(
      BATCHES,
      CONTEXT,
      async () => {
        throw controlledAbortError(controller.signal);
      },
      START,
      noSave,
    ),
  );
});

test("a batch with no line to review is not sent, and each finished batch is reported with the flags so far", async () => {
  const lines = BATCHES.map((entry, i) => (i < REVIEW_BATCH_CUES ? line(entry.source, "") : entry));
  const asked: number[] = [];
  const saved: ReviewProgress[] = [];
  await proposeReview(
    lines,
    CONTEXT,
    async (prompt) => {
      const first = payloadOf(prompt).lines[0].index;
      asked.push(first);
      return flagOn(first);
    },
    START,
    (progress) => saved.push(progress),
  );
  assert.deepEqual(asked, [REVIEW_BATCH_CUES + 1, 2 * REVIEW_BATCH_CUES + 1]);
  assert.deepEqual(
    saved.map((progress) => [progress.done, progress.flags.map((flag) => flag.index)]),
    [
      [REVIEW_BATCH_CUES, []],
      [2 * REVIEW_BATCH_CUES, [REVIEW_BATCH_CUES + 1]],
      [3 * REVIEW_BATCH_CUES, [REVIEW_BATCH_CUES + 1, 2 * REVIEW_BATCH_CUES + 1]],
    ],
  );
});

test("a review that goes on from saved progress asks only the lines left, and keeps the saved flags and unreviewed lines", async () => {
  const savedFlag: ReviewFlag = {
    index: 3,
    issue: "omission",
    note: "Saved.",
    translation: "línea 3",
    applied: false,
  };
  const asked: number[] = [];
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async (prompt) => {
      asked.push(payloadOf(prompt).lines[0].index);
      return '{"flags": []}';
    },
    { done: 2 * REVIEW_BATCH_CUES, flags: [savedFlag], missed: { lines: 7, reason: "no_answer" } },
    noSave,
  );
  assert.deepEqual(asked, [2 * REVIEW_BATCH_CUES + 1]);
  assert.deepEqual(result, {
    flags: [savedFlag],
    rejected: 0,
    gap: { lines: 7, of: BATCHES.length, reason: "no_answer" },
  });
});

const LONG = Array.from({ length: 3 * REVIEW_BATCH_CUES }, (_, i) =>
  line(`This is source line ${i + 1}, which says rather a lot.`, `Esta es la línea ${i + 1}, que dice bastante.`),
);
const overflow = (contextTokens: number | null) => new ContextOverflowError(contextTokens, "maximum context length");

test("with a known context window every request fits it: fewer lines a request, notes cut, and a quarter of the window left for the reply", async () => {
  const window = 2000;
  const sent: number[] = [];
  const result = await proposeReview(
    LONG,
    { ...CONTEXT, notes: `## Characters\n${"- A sailor who speaks a lot.\n".repeat(200)}`, contextTokens: window },
    async (prompt, _temperature, maxOutputTokens) => {
      assert.ok(maxOutputTokens !== undefined && maxOutputTokens <= window / 4, `reply room ${maxOutputTokens}`);
      const used = ASCII_TOKENS(`${REVIEW_REQUEST.system}${prompt}`) + maxOutputTokens;
      assert.ok(used <= window, `request of ${used} tokens`);
      sent.push(...payloadOf(prompt).lines.map((entry: { index: number }) => entry.index));
      return '{"flags": []}';
    },
    START,
    noSave,
  );
  assert.deepEqual(
    sent,
    LONG.map((_, i) => i + 1),
    "every line is sent once",
  );
  assert.equal(result.gap, undefined);
});

test("a request the server says is too long is sent again with fewer lines until it fits, and each line is reviewed once", async () => {
  let overflows = 0;
  const sent: number[] = [];
  const result = await proposeReview(
    LONG,
    CONTEXT,
    async (prompt) => {
      if (ASCII_TOKENS(prompt) > 1200) {
        overflows++;
        throw overflow(null);
      }
      sent.push(...payloadOf(prompt).lines.map((entry: { index: number }) => entry.index));
      return '{"flags": []}';
    },
    START,
    noSave,
  );
  assert.deepEqual(
    sent,
    LONG.map((_, i) => i + 1),
  );
  assert.equal(result.gap, undefined);
  assert.ok(overflows > 0 && overflows <= 3, `${overflows} requests overflowed`);
});

test("a window the overflow error names sizes every later request, the reply room included", async () => {
  const window = 3000;
  let overflows = 0;
  const sent: number[] = [];
  await proposeReview(
    LONG,
    CONTEXT,
    async (prompt, _temperature, maxOutputTokens = 0) => {
      if (ASCII_TOKENS(`${REVIEW_REQUEST.system}${prompt}`) + maxOutputTokens > window) {
        overflows++;
        throw overflow(window);
      }
      sent.push(...payloadOf(prompt).lines.map((entry: { index: number }) => entry.index));
      return '{"flags": []}';
    },
    START,
    noSave,
  );
  assert.equal(overflows, 1);
  assert.equal(sent.length, LONG.length);
});

test("a line too long for the window even alone counts as unreviewed with that reason, and the others are reviewed", async () => {
  const lines = [
    ...LONG.slice(0, 10),
    line(`${"word ".repeat(2000)}`, `${"palabra ".repeat(2000)}`),
    ...LONG.slice(10, 20),
  ];
  const result = await proposeReview(
    lines,
    CONTEXT,
    async (prompt) => {
      if (ASCII_TOKENS(prompt) > 2000) throw overflow(null);
      return '{"flags": []}';
    },
    START,
    noSave,
  );
  assert.deepEqual(result.gap, { lines: 1, of: lines.length, reason: "too_long" });
});

test("after one line too long for an unstated window, the review goes back to full batches: one huge line costs a few requests, not one a line", async () => {
  const lines = Array.from({ length: 300 }, (_, i) =>
    i === 150
      ? line("word ".repeat(20_000), "palabra ".repeat(20_000))
      : line(`This is source line ${i + 1}, which says rather a lot.`, `Esta es la línea ${i + 1}, que dice bastante.`),
  );
  let requests = 0;
  let overflows = 0;
  const reviewed: number[] = [];
  const result = await proposeReview(
    lines,
    CONTEXT,
    async (prompt) => {
      requests++;
      if (ASCII_TOKENS(prompt) > 4000) {
        overflows++;
        throw overflow(null);
      }
      reviewed.push(...payloadOf(prompt).lines.map((entry: { index: number }) => entry.index));
      return '{"flags": []}';
    },
    START,
    noSave,
  );
  const batches = Math.ceil(lines.length / REVIEW_BATCH_CUES);
  const narrowing = Math.ceil(Math.log2(REVIEW_BATCH_CUES)) + 1;
  assert.deepEqual(result.gap, { lines: 1, of: lines.length, reason: "too_long" });
  assert.deepEqual(
    reviewed,
    lines.flatMap((_, i) => (i === 150 ? [] : [i + 1])),
  );
  assert.ok(overflows <= narrowing, `${overflows} overflowed`);
  assert.ok(requests <= batches + 2 * narrowing, `${requests} requests for ${batches} batches`);
});

test("when even one line at a time never fits, the review ends after three such lines instead of asking line by line", async () => {
  let asked = 0;
  const result = await proposeReview(
    LONG,
    CONTEXT,
    async () => {
      asked++;
      throw overflow(null);
    },
    START,
    noSave,
  );
  assert.deepEqual(result.gap, { lines: LONG.length, of: LONG.length, reason: "too_long" });
  const narrowing = Math.ceil(Math.log2(REVIEW_BATCH_CUES)) + 1;
  assert.ok(asked <= REVIEW_FAILED_PARTS_LIMIT * narrowing, `${asked} requests`);
});

const RULES: CorrectionRuleSet = {
  id: "names",
  name: "Names",
  enabled: true,
  paths: [""],
  rules: [
    {
      id: "serenity",
      find: "Serenity",
      replace: "Sereniti",
      stage: "output",
      match: "word",
      caseSensitive: true,
      languages: [],
      enabled: true,
    },
  ],
};
const GUARD: SuggestionGuard = {
  ext: "srt",
  outputRules: compileCorrectionsFor([RULES], "show/ep1.srt", "output"),
  isUntranslated: (source, text) => source === text,
};
const flagged = (index: number, suggestion: string): ReviewFlag => ({
  index,
  issue: "meaning",
  note: "Wrong.",
  suggestion,
  translation: "",
  applied: false,
});

test("fix mode applies a suggestion that changes the line and keeps its line breaks and markup, after the output rules", () => {
  const lines = [line("Serenity called.\nShe left.", "<i>Llamó Anchor.</i>\nSe fue.")];
  const [flag] = settleSuggestions([flagged(1, "<i>Llamó Serenity.</i>\nSe fue.")], lines, "fix", GUARD);
  assert.equal(flag.suggestion, "<i>Llamó Sereniti.</i>\nSe fue.");
  assert.equal(flag.applied, true);
});

test("flag mode offers the suggestion corrected the same way and applies nothing", () => {
  const lines = [line("Serenity called.", "Llamó Anchor.")];
  const [flag] = settleSuggestions([flagged(1, "Llamó Serenity.")], lines, "flag", GUARD);
  assert.deepEqual([flag.suggestion, flag.applied], ["Llamó Sereniti.", false]);
});

const UNSAFE: [string, string, string][] = [
  ["Hi there.\nHow are you?", "Hola.\n¿Cómo estás?", "Hola. ¿Cómo estás?"],
  ["Hi there.", "Hola.", "Hola.\n00:00:09,000 --> 00:00:10,000\ninyectado"],
  ["Hi there.\nHow are you?", "Hola.\n¿Cómo estás?", "Hola.\n\n¿Qué tal?"],
  ["{\\an8}Look up.\\NNow.", "{\\an8}Mira abajo.\\NYa.", "{\\an8}Mira arriba.\nYa."],
  ["{\\an8}Look up.", "{\\an8}Mira abajo.", "Mira arriba."],
  ["<i>Look</i> <b>up</b>.", "<i>Mira</i> <b>abajo</b>.", "<b>Mira</b> <i>arriba</i>."],
  ["She left.", "Se fue.", "  Se fue.  "],
  ["Bonjour à tous", "Hola a todos", "Bonjour à tous"],
  ["Serenity called.", "Llamó Sereniti.", "Llamó Serenity."],
  ...["\u0000", "\u001b", "\u000b", "\t", "\u0085", "\ufeff", "\u2028", "\u2029", "\u007f"].map(
    (control): [string, string, string] => ["She left.", "Él se fue.", `Ella${control} se fue.`],
  ),
];

test("a suggestion that changes the line's breaks, adds a blank or timing line, changes its tags, holds a control character, repeats the line or leaves the source untranslated is dropped in both modes, and the flag keeps its note", () => {
  const lines = UNSAFE.map(([source, translation]) => line(source, translation));
  const flags = UNSAFE.map(([, , suggestion], i) => flagged(i + 1, suggestion));
  for (const mode of ["flag", "fix"] as const) {
    const settled = settleSuggestions(flags, lines, mode, GUARD);
    assert.deepEqual(
      settled.map((flag) => [flag.index, flag.note, flag.suggestion, flag.applied]),
      flags.map((flag) => [flag.index, "Wrong.", undefined, false]),
      mode,
    );
  }
});

/** Characters that change how a line shows without showing themselves, each in a suggestion for "She left." */
const GARBLING: [string, string, string][] = [
  ...["\u202a", "\u202b", "\u202c", "\u202d", "\u202e"].map((mark): [string, string, string] => [
    "srt",
    "Él se fue.",
    `Ella ${mark}se fue.`,
  ]),
  ["srt", "Él se fue.", "Ella \u2067se fue."],
  ["srt", "Él se fue.", "Ella se fue.\u2069"],
  ["srt", "Él se fue.", "Ella \u2069se \u2068fue."],
  ...["\ufff9", "\ufffa", "\ufffb"].map((mark): [string, string, string] => [
    "srt",
    "Él se fue.",
    `Ella ${mark}se fue.`,
  ]),
  ["srt", "Él se fue.", "Ella \ud800se fue."],
  ["srt", "Él se fue.", "Ella se fue.\udc00"],
  ["srt", "Él se fue.", "Ella \u{e0001}\u{e0065}\u{e006e}se fue."],
  ["srt", "Él se fue.", "Ella se fue. 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"],
  ["ass", "Él se fue.", "Ella { se fue."],
  ["ass", "Él se fue.", "Ella } se fue."],
  ["ass", "{\\an8}Él se fue.", "{\\an8}Ella {se fue."],
];

test("a suggestion holding a character that garbles how the line shows is dropped: bidi overrides, an isolate left open or never opened, annotation marks, tag characters, a lone surrogate, and a stray brace in ASS", () => {
  for (const [ext, translation, suggestion] of GARBLING) {
    const [flag] = settleSuggestions([flagged(1, suggestion)], [line("She left.", translation)], "fix", {
      ...GUARD,
      ext,
    });
    assert.equal(flag.suggestion, undefined, `${ext} ${JSON.stringify(suggestion)}`);
  }
});

test("right-to-left text keeps its suggestion: marks, joiners and isolates that close are no garbling", () => {
  const kept: [string, string, string][] = [
    ["srt", "قال مرحبا", "قال \u200fأهلا"],
    ["srt", "السلام", "\u061cالسلام عليكم"],
    ["srt", "میخواهم", "می\u200cخواهم"],
    ["srt", "Familia", "👨\u200d👩\u200d👧"],
    ["srt", "המחיר 5$", "המחיר 6\u200e$"],
    ["srt", "قال Serenity مرحبا", "قال \u2068Sereniti\u2069 أهلا"],
    ["srt", "שלום ABC\nעולם", "\u2066ABC\u2069 שלום\n\u2067עולם\u2069"],
    ["ass", "{\\i1}مرحبا{\\i0}", "{\\i1}أهلا{\\i0}"],
  ];
  for (const [ext, translation, suggestion] of kept) {
    const [flag] = settleSuggestions([flagged(1, suggestion)], [line("Hello", translation)], "fix", { ...GUARD, ext });
    assert.equal(flag.suggestion, suggestion, `${ext} ${JSON.stringify(suggestion)}`);
  }
});

test("a suggestion is kept whenever the cue editor would save it: an arrow in the text, and in ASS a blank line the file already had", () => {
  const kept: [string, string, string, string][] = [
    ["srt", "Price: 5 --> 6", "Precio: 5 -> 6", "Precio: 5 --> 6"],
    ["vtt", "From A --> to B", "A -> B", "A --> B"],
    ["ass", "From A --> to B", "A -> B", "A --> B"],
    ["ass", "Up\\N\\Nhere", "Arriba\\N\\Naquí", "Arriba\\N\\Nallí"],
    ["srt", "Up\n\nhere", "Arriba\n\naquí", "Arriba\n\nallí"],
  ];
  for (const [ext, source, translation, suggestion] of kept) {
    const [flag] = settleSuggestions([flagged(1, suggestion)], [line(source, translation)], "fix", { ...GUARD, ext });
    assert.deepEqual([flag.suggestion, flag.applied], [suggestion, true], `${ext} ${JSON.stringify(suggestion)}`);
  }
});

test("a suggestion that would split its cue when the file is read again is dropped, though it keeps the line's breaks", () => {
  const lines = [line("Up\nhere", "Arriba\naquí"), line("One\n\ntwo", "Uno\n\ndos")];
  const flags = [flagged(1, "Arriba\n00:00:09,000 --> 00:00:10,000"), flagged(2, "Uno\n\nNOTE dos")];
  const settled = settleSuggestions(flags, lines, "fix", { ...GUARD, ext: "vtt" });
  assert.deepEqual(
    settled.map((flag) => flag.suggestion),
    [undefined, undefined],
  );
});

test("a flag without a suggestion stays as it is in fix mode", () => {
  const flag = { ...flagged(1, ""), suggestion: undefined };
  assert.deepEqual(settleSuggestions([flag], [line("a b c", "x y z")], "fix", GUARD), [flag]);
});

test("the review key changes with the mode and with any reviewed line's text, and not with a line nobody reviews", () => {
  const key = reviewKey("flag", LINES);
  assert.equal(
    reviewKey(
      "flag",
      LINES.map((entry) => ({ ...entry })),
    ),
    key,
  );
  assert.notEqual(reviewKey("fix", LINES), key);
  const replaced = (index: number, entry: ReviewLine) => LINES.map((old, i) => (i === index ? entry : old));
  assert.notEqual(reviewKey("flag", replaced(1, line("She has two dogs.", "Ella tiene dos perros."))), key);
  assert.notEqual(reviewKey("flag", replaced(1, { ...LINES[1], keptSource: true })), key);
  assert.equal(reviewKey("flag", replaced(2, line("", "nada"))), key);
});
