import test from "node:test";
import assert from "node:assert/strict";
import { compileCorrectionsFor, type CorrectionRuleSet } from "../../shared/corrections.js";
import { REVIEW_ISSUES, type ReviewFlag } from "../../shared/review.js";
import {
  buildReviewPrompt,
  proposeReview,
  REVIEW_BATCH_CUES,
  REVIEW_MAX_GLOSSARY_TERMS,
  REVIEW_NOTE_MAX_CHARS,
  REVIEW_NOTES_MAX_CHARS,
  REVIEW_RETRIES,
  REVIEW_SUGGESTION_MAX_CHARS,
  type ReviewContext,
  type ReviewLine,
  type ReviewProgress,
  reviewKey,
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

test("long notes are cut at the last line end within the cap, and the glossary is capped", () => {
  const head = "a".repeat(REVIEW_NOTES_MAX_CHARS - 10);
  const notes = `${head}\nthis line crosses the cap ${"b".repeat(20)}\nlast line`;
  const glossary = Array.from({ length: REVIEW_MAX_GLOSSARY_TERMS + 10 }, (_, i) => ({
    term: `Term${i}`,
    translation: `Término${i}`,
  }));
  const source = glossary.map((entry) => entry.term).join(" ");
  const prompt = buildReviewPrompt([line(source, "traducción")], 0, 1, { ...CONTEXT, notes, glossary });

  assert.match(prompt, new RegExp(`Notes on this file:\\n${head}\\n\\n`));
  assert.doesNotMatch(prompt, /crosses the cap/);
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
    result?.flags.map((flag) => [flag.index, flag.issue, flag.note]),
    [
      [2, "meaning", "Wrong gender."],
      [4, "other", "Kept."],
    ],
  );
  assert.equal(result?.rejected, 10);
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
    result?.flags.map((flag) => [flag.index, "suggestion" in flag]),
    [
      [1, false],
      [2, false],
      [4, false],
    ],
  );
  assert.equal(result?.rejected, 0);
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
    result?.flags.map((flag) => [flag.index, flag.issue]),
    [[1, "untranslated"]],
  );
  assert.equal(result?.rejected, 1);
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
    result?.flags.map((flag) => flag.index),
    [1, REVIEW_BATCH_CUES + 1],
  );
  assert.deepEqual(asked, [
    { batch: 0, temperature: 0 },
    { batch: 1, temperature: 0 },
    { batch: 1, temperature: 0.2 },
    { batch: 2, temperature: 0 },
  ]);
});

test("a batch never answered with a flag list ends the review after its retries, and later batches are not sent", async () => {
  let asked = 0;
  const result = await proposeReview(
    BATCHES,
    CONTEXT,
    async () => (++asked === 1 ? flagOn(1) : "I could not find any problem."),
    START,
    noSave,
  );
  assert.equal(result, null);
  assert.equal(asked, 1 + 1 + REVIEW_RETRIES);
});

test("a batch no connection answered ends the review at once, without asking again", async () => {
  let asked = 0;
  const result = await proposeReview(BATCHES, CONTEXT, async () => (++asked === 1 ? flagOn(1) : null), START, noSave);
  assert.equal(result, null);
  assert.equal(asked, 2);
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
      [1, []],
      [2, [REVIEW_BATCH_CUES + 1]],
      [3, [REVIEW_BATCH_CUES + 1, 2 * REVIEW_BATCH_CUES + 1]],
    ],
  );
});

test("a review that goes on from saved progress asks only the batches left and keeps the saved flags", async () => {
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
    { done: 2, flags: [savedFlag] },
    noSave,
  );
  assert.deepEqual(asked, [2 * REVIEW_BATCH_CUES + 1]);
  assert.deepEqual(result, { flags: [savedFlag], rejected: 0 });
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

test("flag mode corrects the suggestion the same way and applies nothing", () => {
  const lines = [line("Serenity called.", "Llamó Anchor.")];
  const [flag] = settleSuggestions([flagged(1, "Llamó Serenity.")], lines, "flag", GUARD);
  assert.deepEqual([flag.suggestion, flag.applied], ["Llamó Sereniti.", false]);
});

test("fix mode refuses a suggestion that moves a line break, drops markup, repeats the line or leaves the source untranslated, and keeps the flag", () => {
  const lines = [
    line("Hi there.\nHow are you?", "Hola.\n¿Cómo estás?"),
    line("{\\an8}Look up.", "{\\an8}Mira abajo."),
    line("She left.", "Se fue."),
    line("Bonjour à tous", "Hola a todos"),
    line("Serenity called.", "Llamó Sereniti."),
  ];
  const settled = settleSuggestions(
    [
      flagged(1, "Hola. ¿Cómo estás?"),
      flagged(2, "Mira arriba."),
      flagged(3, "  Se fue.  "),
      flagged(4, "Bonjour à tous"),
      flagged(5, "Llamó Serenity."),
    ],
    lines,
    "fix",
    GUARD,
  );
  assert.deepEqual(
    settled.map((flag) => [flag.index, flag.applied, flag.suggestion !== undefined]),
    [
      [1, false, true],
      [2, false, true],
      [3, false, true],
      [4, false, true],
      [5, false, true],
    ],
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
