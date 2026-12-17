import { lineWidth, visibleText, type ScriptLimits } from "./quality-profile.js";

interface Unit {
  text: string;
  separator: string;
}

const DIALOGUE_DASH = /^[-–]/;
const BARE_DASH = /^[-–]$/;
const BREAK_AFTER = /[,.;:!?，．；：！？、。]$/;
const CJK_CHAR = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}　-〿ー＀-￯]$/u;
// Japanese line-breaking rules (kinsoku): marks that may not begin a line, and brackets that may not end one.
const NO_LINE_START = /^[、。，．・：；？！ー」』）】〉》ぁぃぅぇぉっゃゅょァィゥェォッャュョ…]$/;
const NO_LINE_END = /^[「『（【〈《]$/;
const WHITESPACE = /^\s+$/;
const TOKEN = /<[^>\n]*>|\{[^}\n]*\}|\s+|[\s\S]/gu;

/**
 * Breaks a cue with a line too wide into at most `maxLines` lines. A cue that
 * fits in no such split keeps its text exactly, and stays flagged.
 */
export function rewrapLongLines(text: string, limits: ScriptLimits): string {
  const fits = (line: string) => lineWidth(line, limits) <= limits.lineWidth;
  const lines = text.split("\n");
  // Each speaker's line starts a line of its own, so a cue with two speakers has no line to spare.
  if (lines.every(fits) || speakers(lines) > 1) return text;
  const split = twoLineSplit(breakUnits(joinLines(lines, limits.cjk), limits), limits);
  return split && split.length <= limits.maxLines ? split.join("\n") : text;
}

const speakers = (lines: string[]) =>
  1 + lines.slice(1).filter((line) => DIALOGUE_DASH.test(visibleText(line).trimStart())).length;

const lastChar = (text: string) => [...visibleText(text).trimEnd()].at(-1) ?? "";
const firstChar = (text: string) => [...visibleText(text).trimStart()][0] ?? "";

function joinLines(lines: string[], cjk: boolean): string {
  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .reduce((joined, line) => {
      const glue = cjk && CJK_CHAR.test(lastChar(joined)) && CJK_CHAR.test(firstChar(line)) ? "" : " ";
      return joined + glue + line;
    });
}

const cjkBreak = (before: string, after: string) =>
  CJK_CHAR.test(before) && CJK_CHAR.test(after) && !NO_LINE_END.test(before) && !NO_LINE_START.test(after);

const wordStarts = (text: string, words: Intl.Segmenter | null) =>
  words ? new Set(Array.from(words.segment(text), (segment) => segment.index)) : null;

function breakUnits(text: string, limits: ScriptLimits): Unit[] {
  const starts = limits.cjk ? wordStarts(text, limits.words) : null;
  const units: Unit[] = [];
  let current = "";
  let previous = "";
  let offset = 0;
  for (const token of text.match(TOKEN) ?? []) {
    const space = WHITESPACE.test(token);
    const between = limits.cjk && cjkBreak(previous, token) && (starts?.has(offset) ?? true);
    if (space || between) {
      units.push({ text: current, separator: space ? token : "" });
      current = space ? "" : token;
    } else {
      current += token;
    }
    previous = token;
    offset += token.length;
  }
  units.push({ text: current, separator: "" });
  return keepTogether(units);
}

function keepTogether(units: Unit[]): Unit[] {
  const kept: Unit[] = [];
  for (const unit of units) {
    const last = kept.at(-1);
    const left = last ? visibleText(last.text).trim() : "";
    const right = visibleText(unit.text).trim();
    const markupOnly = !left || !right;
    const dashWithItsWord = BARE_DASH.test(left);
    const dashWouldOpenLine = DIALOGUE_DASH.test(right);
    if (last && (markupOnly || dashWithItsWord || dashWouldOpenLine))
      kept[kept.length - 1] = { text: last.text + last.separator + unit.text, separator: unit.separator };
    else kept.push(unit);
  }
  return kept;
}

const joinUnits = (units: Unit[]) =>
  units.map((unit, i) => unit.text + (i < units.length - 1 ? unit.separator : "")).join("");

function twoLineSplit(units: Unit[], limits: ScriptLimits): string[] | null {
  const splits = [];
  for (let at = 1; at < units.length; at++) {
    const lines = [joinUnits(units.slice(0, at)), joinUnits(units.slice(at))];
    const [top, bottom] = lines.map((line) => lineWidth(line, limits));
    if (top > limits.lineWidth || bottom > limits.lineWidth) continue;
    splits.push({ lines, top, imbalance: Math.abs(top - bottom), punctuated: BREAK_AFTER.test(lastChar(lines[0])) });
  }
  const punctuated = splits.filter((split) => split.punctuated);
  const pool = punctuated.length > 0 ? punctuated : splits;
  return pool.sort((a, b) => a.imbalance - b.imbalance || a.top - b.top)[0]?.lines ?? null;
}
