import "../scratch-state.fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { cuesOf, parseSubtitle } from "./convert.js";
import { applyCueEdits, type CueEditRefusal, cueTextForEdit } from "./cue-edits.js";
import { playerCueTexts } from "./player-reader.fixtures.js";
import { isSafeReplacement } from "./review-pass.js";

const FILES: Record<string, string> = {
  srt: "1\n00:00:01,000 --> 00:00:02,000\nUno\n\n2\n00:00:03,000 --> 00:00:04,000\nDos\nlíneas\n\n3\n00:00:05,000 --> 00:00:06,000\nTres\n",
  vtt: "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nUno\n\n00:00:03.000 --> 00:00:04.000 align:start position:10%\nDos\nlíneas\n\nc3\n00:00:05.000 --> 00:00:06.000 line:0\nTres\n",
  ass: "[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Uno\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\an8}Dos\\Nlíneas\nDialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,Tres\n",
};
FILES.ssa = FILES.ass;

type Outcome = { saved: string } | { refused: CueEditRefusal };
const saved = (text: string): Outcome => ({ saved: text });
const refused = (reason: CueEditRefusal): Outcome => ({ refused: reason });

/** The edits the editor sent 1.0.1 and the round trip of 61e90ce saved, as the player rule now settles them. */
const ORDINARY: [string, string, Outcome][] = [
  ["srt", "Hola", saved("Hola")],
  ["srt", "Hola\nmundo", saved("Hola\nmundo")],
  ["srt", "<i>Hola</i>\nmundo", saved("<i>Hola</i>\nmundo")],
  ["srt", "A --> B", saved("A --> B")],
  ["srt", "", saved("")],
  ["srt", "   ", saved("")],
  ["srt", "Hola   ", saved("Hola   ")],
  ["srt", "  Hola", saved("  Hola")],
  ["srt", "Hola\r\nmundo", saved("Hola\nmundo")],
  ["srt", "Hola\n", saved("Hola")],
  ["srt", "\nHola", saved("Hola")],
  ["srt", "Hola\n\nmundo", refused("blank_line")],
  ["srt", "- ¿Quién?\n- Yo.", saved("- ¿Quién?\n- Yo.")],
  ["srt", "Fiesta 🎉", saved("Fiesta 🎉")],
  ["srt", "Uno\nDos\nTres", saved("Uno\nDos\nTres")],
  ["srt", "Hola\tmundo", saved("Hola\tmundo")],
  ["srt", "Precio: 5 -> 6", saved("Precio: 5 -> 6")],
  ["srt", "<b>negrita</b>", saved("<b>negrita</b>")],
  ["srt", "Hola\r", saved("Hola")],
  ["srt", "2", saved("2")],
  ["vtt", "Hola", saved("Hola")],
  ["vtt", "<v Bob>Hola</v>", saved("<v Bob>Hola</v>")],
  ["vtt", "A --> B", refused("vtt_arrow")],
  ["vtt", "Hola\nmundo", saved("Hola\nmundo")],
  ["ass", "Hola", saved("Hola")],
  ["ass", "{\\an8}Hola\\Nmundo", saved("{\\an8}Hola\\Nmundo")],
  ["ass", "Hola\nmundo", saved("Hola\nmundo")],
  ["ass", "A --> B", saved("A --> B")],
  ["ass", "Hola\n\nmundo", saved("Hola\n\nmundo")],
  ["ass", "", saved("")],
];

/** Edits a player would read as more cues, or as less text, than SubSmelt does. */
const PLAYER_RULE: [string, string, Outcome][] = [
  ["srt", "Hola\n00:00:09,000-->00:00:10,000\nmundo", refused("timing_line")],
  ["srt", "Hola\n00:00:09,000 --> 00:00:10,000\nmundo", refused("timing_line")],
  ["srt", "Hola\n  00:00:09.000-->  00:00:10.000", refused("timing_line")],
  ["srt", "Hola\n00:09,000 -->00:10,000", refused("timing_line")],
  ["srt", "Hola\n1:2,3-->4:5,6 X1:1", refused("timing_line")],
  ["srt", "Hola\n00 : 00 : 09 , 000 --> 00:00:10,000", refused("timing_line")],
  ["srt", "00:00:09,000-->00:00:10,000", refused("timing_line")],
  ["srt", "\n00:00:09,000-->00:00:10,000\n", refused("timing_line")],
  ["srt", "Hola\n \nmundo", refused("blank_line")],
  ["srt", "Hola\n\t\nmundo", refused("blank_line")],
  ["srt", "Hola\r\n\r\nmundo", refused("blank_line")],
  ["srt", "Hola\n\n9\n00:00:09,000-->00:00:10,000\nmundo", refused("blank_line")],
  ["srt", "Las 10:30 --> las 11:00", saved("Las 10:30 --> las 11:00")],
  ["srt", "10:30 --> 11:00", saved("10:30 --> 11:00")],
  ["srt", "A -->\n--> B", saved("A -->\n--> B")],
  ["srt", " \nHola\n \t", saved("Hola")],
  ["vtt", "Hola\n00:00:09.000-->00:00:10.000\nmundo", refused("timing_line")],
  ["vtt", "Hola\n00:09.000 --> 00:10.000", refused("timing_line")],
  ["vtt", "Hola\n\nmundo", refused("blank_line")],
  ["vtt", "Hola\n   \nmundo", refused("blank_line")],
  ["vtt", "Hola\n\nNOTE nada", refused("blank_line")],
  ["vtt", "A-->B", refused("vtt_arrow")],
  ["vtt", "Hola\nPrecio: 5 --> 6", refused("vtt_arrow")],
  ["vtt", "10:30 --> 11:00", refused("vtt_arrow")],
  ["vtt", "Precio: 5 -> 6", saved("Precio: 5 -> 6")],
  ["vtt", "  \nHola\n  ", saved("Hola")],
  ["vtt", "   ", saved("")],
  ["vtt", "", saved("")],
  ["ass", "Hola\n00:00:09,000-->00:00:10,000", saved("Hola\n00:00:09,000-->00:00:10,000")],
  ["ass", "Hola\n \nmundo", saved("Hola\n \nmundo")],
  ["ssa", "Hola\n\nmundo", saved("Hola\n\nmundo")],
  ["ssa", "A --> B", saved("A --> B")],
];

const TABLE = [...ORDINARY, ...PLAYER_RULE];
const label = (ext: string, text: string) => `${ext} ${JSON.stringify(text)}`;

test("the edit guard saves or refuses each edit by what players read, with the reason", () => {
  for (const [ext, text, outcome] of TABLE) {
    const check = cueTextForEdit(text, ext);
    assert.deepEqual("text" in check ? saved(check.text) : refused(check.refusal), outcome, label(ext, text));
  }
});

test("the review guard keeps a suggestion only when the edit guard saves it as it is", () => {
  for (const [ext, text, outcome] of TABLE) {
    const expected = "saved" in outcome && outcome.saved === text && !text.includes("\t");
    assert.equal(isSafeReplacement(text, text, ext), expected, label(ext, text));
  }
});

const subtitleCueTexts = (content: string, ext: string) =>
  cuesOf(parseSubtitle(content, ext)).map((cue) => String(cue.data?.text ?? ""));

test("every edit the guard saves reads as the same cues and texts to a strict player as to SubSmelt", () => {
  for (const [ext, text] of TABLE) {
    const check = cueTextForEdit(text, ext);
    if (!("text" in check)) continue;
    const written = applyCueEdits(FILES[ext], ext, [{ index: 2, text: check.text }]).output;
    const ours = subtitleCueTexts(written, ext);
    assert.equal(ours.length, 3, label(ext, text));
    assert.deepEqual(playerCueTexts(written, ext), ours, label(ext, text));
  }
});

let seed = 0x5eed1234;
const rand = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
const chance = (p: number) => rand() < p;

const CUE_TEXTS = [
  "Hello",
  "42",
  "2024\nyes",
  "- Who?\n- Me.",
  "<i>Hi</i>",
  "a, b, c",
  "Fiesta 🎉",
  "مرحبا بك",
  "♪ la la ♪",
  "Line one\nLine two\nLine three",
  "Dr. Who: 1963",
  "7\n8",
];
const ASS_TEXTS = ["Hello", "a, b, c", "{\\i1}x{\\i0}", "a\\Nb", "{\\an8}top", "42", ",,,", "x --> y"];
const EDIT_TOKENS = [
  "a",
  "Hola",
  "42",
  "7",
  " ",
  "\t",
  "\n",
  "\n",
  "\r\n",
  "\r",
  "\n\n",
  "\n \n",
  "-->",
  "->",
  "A --> B",
  "00:00:01,000 --> 00:00:02,000",
  "00:00:01.000-->00:00:02.000",
  "1:2.3 --> 4:5.6",
  "00:09.000 -->00:10.000",
  "NOTE",
  "STYLE",
  "WEBVTT",
  "{",
  "}",
  "{\\an8}",
  "\\N",
  ",",
  "<i>",
  "</i>",
  "🎉",
  "\u0085",
  "\ufeff",
  "\v",
  "[Events]",
  "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,x",
];

const clock = (ms: number, sep: string) =>
  `${[3_600_000, 60_000, 1000].map((unit, i) => String(Math.floor(ms / unit) % (i ? 60 : 100)).padStart(2, "0")).join(":")}${sep}${String(ms % 1000).padStart(3, "0")}`;
const assClock = (ms: number) => clock(ms, ".").slice(1, -1);

function timings(n: number): [number, number][] {
  let t = Math.floor(rand() * 5000);
  return Array.from({ length: n }, () => {
    const start = t + Math.floor(rand() * 2000);
    t = start + 500 + Math.floor(rand() * 3000);
    return [start, t];
  });
}

function finish(lines: string[]): string {
  let doc = lines.join("\n");
  if (chance(0.5)) doc += "\n";
  if (chance(0.3)) doc = doc.replace(/\n/g, "\r\n");
  return chance(0.3) ? `\ufeff${doc}` : doc;
}

const REAL_FILES: Record<string, () => string> = {
  srt: () =>
    finish(
      timings(1 + Math.floor(rand() * 6)).flatMap(([start, end], i) => [
        ...(i > 0 ? [""] : []),
        ...(chance(0.9) ? [String(i + 1)] : []),
        `${clock(start, ",")} --> ${clock(end, ",")}`,
        ...pick(CUE_TEXTS).split("\n"),
      ]),
    ),
  vtt: () =>
    finish([
      pick(["WEBVTT", "WEBVTT - Title", "WEBVTT\nKind: captions"]),
      ...(chance(0.3) ? ["", "STYLE", "::cue { color: red }"] : []),
      ...timings(1 + Math.floor(rand() * 6)).flatMap(([start, end], i) => [
        "",
        ...(chance(0.2) ? ["NOTE a note", ""] : []),
        ...(chance(0.4) ? [pick([String(i + 1), "intro", "c-3"])] : []),
        `${clock(start, ".")} --> ${clock(end, ".")}${pick(["", " align:start position:10%", " line:0"])}`,
        ...pick(CUE_TEXTS).split("\n"),
      ]),
    ]),
  ass: () =>
    finish([
      "[Script Info]",
      "ScriptType: v4.00+",
      "",
      "[V4+ Styles]",
      "Format: Name, Fontname",
      "Style: Default,Arial",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      ...timings(1 + Math.floor(rand() * 6)).map(
        ([start, end]) => `Dialogue: 0,${assClock(start)},${assClock(end)},Default,,0,0,0,,${pick(ASS_TEXTS)}`,
      ),
    ]),
};

const trimmed = (text: string) => text.trim();
const timesOf = (content: string, ext: string) =>
  cuesOf(parseSubtitle(content, ext)).map((cue) => [cue.data?.start, cue.data?.end]);

for (const ext of ["srt", "vtt", "ass"]) {
  test(`a random edit the guard saves into a ${ext.toUpperCase()} file keeps its cues and timings, and a strict player reads the same cues and texts as SubSmelt`, () => {
    let accepted = 0;
    for (let run = 0; run < 1500; run++) {
      const real = REAL_FILES[ext]();
      const canonical = applyCueEdits(real, ext, []).output;
      const before = subtitleCueTexts(canonical, ext);
      const index = 1 + Math.floor(rand() * before.length);
      const text = Array.from({ length: 1 + Math.floor(rand() * 8) }, () => pick(EDIT_TOKENS)).join(
        chance(0.5) ? "" : " ",
      );
      const check = cueTextForEdit(text, ext);
      if (!("text" in check)) continue;
      accepted++;
      const written = applyCueEdits(real, ext, [{ index, text: check.text }]).output;
      const context = `${label(ext, text)} at ${index} in ${JSON.stringify(real)}`;
      const expected = before.map((cue, i) =>
        i === index - 1 ? (ext === "ass" ? check.text.replace(/\n/g, "\\N") : check.text) : cue,
      );
      const ours = subtitleCueTexts(written, ext).map(trimmed);
      assert.deepEqual(timesOf(written, ext), timesOf(canonical, ext), context);
      assert.deepEqual(ours, expected.map(trimmed), context);
      assert.deepEqual(playerCueTexts(written, ext).map(trimmed), ours, context);
    }
    assert.ok(accepted > 300, `${accepted} edits saved`);
  });
}
