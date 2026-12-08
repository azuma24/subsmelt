import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { ActiveReviewMode } from "../../shared/review.js";
import { cuesOf, parseSubtitle } from "./convert.js";
import { applyCueEdits, saveTranslated } from "./cue-edits.js";
import { proposeReview, type ReviewLine, settleSuggestions } from "./review-pass.js";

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

function subtitleFile(lines: ReviewLine[], ass: boolean): string {
  const clock = (ms: number) =>
    `00:00:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
  if (!ass) {
    return lines
      .map((l, i) => `${i + 1}\n${clock(i * 600)} --> ${clock(i * 600 + 500)}\n${l.translation}\n`)
      .join("\n");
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

function assertWrittenSafely(lines: ReviewLine[], texts: Map<number, string>, ass: boolean) {
  const ext = ass ? "ass" : "srt";
  const content = subtitleFile(lines, ass);
  const expected = shape(content, ext).map((cue, i) => ({ ...cue, text: texts.get(i + 1) ?? cue.text }));
  const edited = applyCueEdits(
    content,
    ext,
    [...texts].map(([index, text]) => ({ index, text })),
  ).output;
  assert.deepEqual(shape(edited, ext), expected, "Apply keeps every cue, timing and text");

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

for (const ass of [false, true]) {
  test(`every suggestion the review keeps, in flag or fix mode, writes into ${ass ? "an ASS" : "an SRT"} file without changing a cue's structure`, async () => {
    const guard = {
      ext: ass ? "ass" : "srt",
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
          assert.ok(!s.split(LINE_BREAK).some((p) => !p.trim()), `blank line in ${JSON.stringify(s)}`);
          assert.ok(!FORBIDDEN.test(s), `control character in ${JSON.stringify(s)}`);
          assert.notEqual(s.trim(), line.translation.trim());
          kept.set(flag.index, s);
        }
        assertWrittenSafely(lines, kept, ass);
      }
    }
  });
}
