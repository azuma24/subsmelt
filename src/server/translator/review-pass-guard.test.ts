import "../scratch-state.fixtures.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { compileCorrectionsFor, type CorrectionRuleSet } from "../../shared/corrections.js";
import type { ActiveReviewMode, ReviewFlag } from "../../shared/review.js";
import { cuesOf, parseSubtitle } from "./convert.js";
import { applyCueEdits, saveTranslated } from "./cue-edits.js";
import { playerCueTexts } from "./player-reader.fixtures.js";
import { proposeReview, type ReviewLine, type SuggestionGuard, settleSuggestions } from "./review-pass.js";

let seed = 12345;
const rand = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
const LINE_BREAK = /\n|\\[Nn]/g;
const MARKUP = /<[^>]*>|\{[^}]*\}/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what no suggestion may hold
const FORBIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ufeff\u2028\u2029]/;
const CONTROL = ["\u0000", "\u001b", "\u0085", "\ufeff", "\v", "\f", "\r", "\r\n", "\t", "\u2028", "\u2029", "\u200b"];

function makeLines(n: number, ass: boolean): ReviewLine[] {
  const br = ass ? "\\N" : "\n";
  return Array.from({ length: n }, (_, i) => {
    const kind = i % 5;
    let source = `line ${i + 1} says hello`;
    if (kind === 1) source = `<i>line ${i + 1}</i>${br}second part`;
    if (kind === 2) source = ass ? `{\\an8}line ${i + 1}${br}top` : `<b>line</b> ${i + 1} <i>x</i>`;
    if (kind === 3) source = `- Who?${br}- Me, line ${i + 1}.`;
    if (kind === 4) source = `line ${i + 1}${br}middle${br}end`;
    const translation = source.replace(/line/g, "línea").replace(/hello/g, "hola").replace(/Who/g, "Quién");
    return { source, translation, keptSource: i % 13 === 7 };
  });
}

function badSuggestion(line: ReviewLine): unknown {
  const t = line.translation;
  const options: (() => unknown)[] = [
    () => `${t}\nextra`,
    () => t.replace(/\n|\\N/, " "),
    () => t.replace(/\\N/g, "\n"),
    () => t.replace(/\n/g, "\\N"),
    () => t.replace(/<[^>]*>/g, ""),
    () => t.replace(/\{[^}]*\}/g, ""),
    () => t.replace("<i>", "</i>").replace("</i>", "<i>"),
    () => `${t}\n00:00:09,000 --> 00:00:10,000\ninjected`,
    () => t.replace(/(\n|\\N)/, "$1$1"),
    () => `${t.split(/\n|\\N/)[0]} --> ${t}`,
    () => "",
    () => "   ",
    () => t,
    () => ` ${t} `,
    () => line.source,
    () => "x".repeat(10_000),
    () => `${t}${pick(CONTROL)}`,
    () => t.replace("a", pick(CONTROL)),
    () => `${pick(CONTROL)}${t}`,
    () => 42,
    () => null,
    () => ({ text: t }),
    () => t.replace("línea", "renglón"),
    () => t.replace("línea", "renglón").replace(/\n/, "\n\n"),
    () => t.replace("middle", " "),
    () => t.replace(/[^\n\\]+$/, "00:00:09,000-->00:00:10,000"),
    () => t.replace("línea", "A --> B"),
  ];
  return pick(options)();
}

function entry(lines: ReviewLine[], start: number, end: number): unknown {
  const inBatch = start + 1 + Math.floor(rand() * (end - start));
  const index = pick<unknown>([inBatch, inBatch, inBatch, 0, -1, end + 1, start, 1.5, String(inBatch), null, 1e9]);
  const valid = typeof index === "number" && Number.isInteger(index) && index >= 1 && index <= lines.length;
  return {
    index,
    issue: pick<unknown>(["meaning", "omission", "untranslated", "other", "style", "", null, "name_or_number"]),
    note: pick<unknown>(["Wrong.", "", "  ", "n".repeat(5000), 7, "Falta \u0000 algo"]),
    suggestion: badSuggestion(valid ? lines[(index as number) - 1] : lines[0]),
  };
}

function reply(lines: ReviewLine[], prompt: string): string {
  const payload = JSON.parse(prompt.slice(prompt.lastIndexOf("\n{\n") + 1)) as { lines: { index: number }[] };
  const start = Math.min(...payload.lines.map((l) => l.index)) - 1;
  const end = Math.max(...payload.lines.map((l) => l.index));
  const r = rand();
  if (r < 0.05) return "All good, nothing to flag.";
  if (r < 0.08) return '{"flags": [{"index": 3, "issue": "meaning", "note": "x", "sugg';
  if (r < 0.1) return JSON.stringify(Array.from({ length: 2_000 }, () => entry(lines, start, end)));
  const flags = Array.from({ length: Math.floor(rand() * 8) }, () => entry(lines, start, end));
  if (rand() < 0.3 && flags.length > 0) flags.push(flags[0]);
  return rand() < 0.2
    ? `Sure! Here you go:\n\`\`\`json\n${JSON.stringify({ flags })}\n\`\`\``
    : JSON.stringify({ flags });
}

const breaks = (s: string) => (s.match(LINE_BREAK) ?? []).join("|");
const tags = (s: string) => JSON.stringify(s.match(MARKUP) ?? []);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-guard-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function subtitleFile(lines: ReviewLine[], ext: string): string {
  const separator = ext === "vtt" ? "." : ",";
  const clock = (ms: number) =>
    `00:00:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}${separator}${String(ms % 1000).padStart(3, "0")}`;
  if (ext !== "ass") {
    const cues = lines
      .map((l, i) => `${i + 1}\n${clock(i * 600)} --> ${clock(i * 600 + 500)}\n${l.translation}\n`)
      .join("\n");
    return ext === "vtt" ? `WEBVTT\n\n${cues}` : cues;
  }
  const events = lines.map((l, i) => {
    const second = String(i % 60).padStart(2, "0");
    return `Dialogue: 0,0:00:${second}.00,0:00:${second}.50,Default,,0,0,0,,${l.translation}`;
  });
  return `[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${events.join("\n")}\n`;
}

const shape = (content: string, ext: string) =>
  cuesOf(parseSubtitle(content, ext)).map((cue) => ({
    start: cue.data?.start,
    end: cue.data?.end,
    text: cue.data?.text,
  }));

function assertWrittenSafely(lines: ReviewLine[], texts: Map<number, string>, ext: string) {
  const content = subtitleFile(lines, ext);
  const expected = shape(content, ext).map((cue, i) => ({ ...cue, text: texts.get(i + 1) ?? cue.text }));
  const edited = applyCueEdits(
    content,
    ext,
    [...texts].map(([index, text]) => ({ index, text })),
  ).output;
  assert.deepEqual(shape(edited, ext), expected, "Apply keeps every cue, timing and text");
  assert.deepEqual(
    playerCueTexts(edited, ext).map((text) => text.trim()),
    expected.map((cue) => String(cue.text).trim()),
    "a strict player reads the same cues and texts",
  );

  const parsed = parseSubtitle(content, ext);
  const cues = cuesOf(parsed);
  for (const [index, text] of texts) {
    const data = cues[index - 1].data;
    if (data) data.translatedText = text;
  }
  const out = path.join(dir, `out.${ext}`);
  saveTranslated(out, parsed, ext, cues);
  assert.deepEqual(shape(fs.readFileSync(out, "utf8"), ext), expected, "a fix keeps every cue, timing and text");
}

for (const ext of ["srt", "vtt", "ass"]) {
  const ass = ext === "ass";
  test(`every suggestion the review keeps, in flag or fix mode, writes into ${ext === "vtt" ? "a" : "an"} ${ext.toUpperCase()} file without changing a cue's structure, as SubSmelt and a strict player read it`, async () => {
    const guard = {
      ext,
      outputRules: [],
      isUntranslated: (s: string, t: string) => s.trim() === t.trim(),
    };
    for (let run = 0; run < 200; run++) {
      const lines = makeLines(5 + Math.floor(rand() * 90), ass);
      const ask = async (prompt: string) => reply(lines, prompt);
      const proposal = await proposeReview(
        lines,
        { targetLang: "Spanish", notes: "", glossary: [] },
        ask,
        { done: 0, flags: [] },
        () => {},
      );
      if (!proposal) continue;
      for (const mode of ["flag", "fix"] as ActiveReviewMode[]) {
        const kept = new Map<number, string>();
        for (const flag of settleSuggestions(proposal.flags, lines, mode, guard)) {
          if (flag.suggestion === undefined) continue;
          const line = lines[flag.index - 1];
          const s = flag.suggestion;
          assert.equal(flag.applied, mode === "fix", "fix applies every suggestion it keeps, flag none");
          assert.equal(breaks(s), breaks(line.translation), `breaks ${JSON.stringify(s)}`);
          assert.equal(tags(s), tags(line.translation), `tags ${JSON.stringify(s)}`);
          if (!ass) assert.ok(!s.split(LINE_BREAK).some((p) => !p.trim()), `blank line in ${JSON.stringify(s)}`);
          assert.ok(!FORBIDDEN.test(s), `control character in ${JSON.stringify(s)}`);
          assert.notEqual(s.trim(), line.translation.trim());
          kept.set(flag.index, s);
        }
        assertWrittenSafely(lines, kept, ext);
      }
    }
  });
}

const line = (source: string, translation: string): ReviewLine => ({ source, translation, keptSource: false });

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
  ["Look.", "<i>Mira.</i>", "<i>&nbsp;\u200b</i>"],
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
  ["srt", "Él se fue.", "Ella se fue. 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}"],
  ["srt", "Él se fue.", "Ella se fue. 🏴\u{e007f}"],
  ["srt", "Él se fue.", "Ella se fue. 😀\u{e0067}\u{e0062}\u{e007f}"],
  ["srt", "Él se fue.", "Ella se fue. \u{e0067}\u{e0062}\u{e007f}"],
  ["srt", "Él se fue.", "Ella 🏴\u{e0067}\u{e007f}\u{e007f} se fue."],
  ["srt", "Él se fue.", "Ella 🏴\u{e0067}\u{e0001}\u{e007f} se fue."],
  ["ass", "Él se fue.", "Ella { se fue."],
  ["ass", "Él se fue.", "Ella } se fue."],
  ["ass", "{\\an8}Él se fue.", "{\\an8}Ella {se fue."],
];

test("a suggestion holding a character that garbles how the line shows is dropped: bidi overrides, an isolate left open or never opened, annotation marks, tag characters outside an emoji tag sequence, a lone surrogate, and a stray brace in ASS", () => {
  for (const [ext, translation, suggestion] of GARBLING) {
    const [flag] = settleSuggestions([flagged(1, suggestion)], [line("She left.", translation)], "fix", {
      ...GUARD,
      ext,
    });
    assert.equal(flag.suggestion, undefined, `${ext} ${JSON.stringify(suggestion)}`);
  }
});

test("right-to-left text and flags keep their suggestion: marks, joiners, isolates that close and emoji tag sequences are no garbling", () => {
  const kept: [string, string, string][] = [
    ["srt", "قال مرحبا", "قال \u200fأهلا"],
    ["srt", "السلام", "\u061cالسلام عليكم"],
    ["srt", "میخواهم", "می\u200cخواهم"],
    ["srt", "Familia", "👨\u200d👩\u200d👧"],
    ["srt", "המחיר 5$", "המחיר 6\u200e$"],
    ["srt", "قال Serenity مرحبا", "قال \u2068Sereniti\u2069 أهلا"],
    ["srt", "שלום ABC\nעולם", "\u2066ABC\u2069 שלום\n\u2067עולם\u2069"],
    ["ass", "{\\i1}مرحبا{\\i0}", "{\\i1}أهلا{\\i0}"],
    ["srt", "Vamos, Inglaterra", "Vamos, 🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"],
    ["srt", "Escocia 🏴", "Escocia 🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}"],
  ];
  for (const [ext, translation, suggestion] of kept) {
    const [flag] = settleSuggestions([flagged(1, suggestion)], [line("Hello", translation)], "fix", { ...GUARD, ext });
    assert.equal(flag.suggestion, suggestion, `${ext} ${JSON.stringify(suggestion)}`);
  }
});

test("a suggestion is kept whenever the cue editor would save it: an arrow in SRT and ASS text, and in ASS a blank line the file already had", () => {
  const kept: [string, string, string, string][] = [
    ["srt", "Price: 5 --> 6", "Precio: 5 -> 6", "Precio: 5 --> 6"],
    ["ass", "From A --> to B", "A -> B", "A --> B"],
    ["ass", "Up\\N\\Nhere", "Arriba\\N\\Naquí", "Arriba\\N\\Nallí"],
    ["ass", "Up\n\nhere", "Arriba\n\naquí", "Arriba\n\nallí"],
  ];
  for (const [ext, source, translation, suggestion] of kept) {
    const [flag] = settleSuggestions([flagged(1, suggestion)], [line(source, translation)], "fix", { ...GUARD, ext });
    assert.deepEqual([flag.suggestion, flag.applied], [suggestion, true], `${ext} ${JSON.stringify(suggestion)}`);
  }
});

test("a suggestion players would read as more cues or less text is dropped, though the line had the same breaks: a blank line in SRT or VTT, a timing line without spaces, and --> in VTT", () => {
  const dropped: [string, string, string][] = [
    ["srt", "Arriba\n\naquí", "Arriba\n\nallí"],
    ["vtt", "Arriba\n\naquí", "Arriba\n\nallí"],
    ["srt", "Dos\n \ncuatro", "Dos\n \ncinco"],
    ["srt", "Hola\nmundo\nadiós", "Hola\n00:00:09,000-->00:00:10,000\nmundo"],
    ["vtt", "Hola\nmundo\nadiós", "Hola\n00:00:09.000-->00:00:10.000\nmundo"],
    ["vtt", "A -> B", "A --> B"],
  ];
  for (const mode of ["flag", "fix"] as const) {
    for (const [ext, translation, suggestion] of dropped) {
      const [flag] = settleSuggestions([flagged(1, suggestion)], [line("Source", translation)], mode, {
        ...GUARD,
        ext,
      });
      assert.deepEqual(
        [flag.suggestion, flag.applied],
        [undefined, false],
        `${mode} ${ext} ${JSON.stringify(suggestion)}`,
      );
    }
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
