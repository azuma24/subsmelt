import { lineWidth, textWidth, visibleText, type ScriptLimits } from "./quality-profile.js";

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
export function rewrapLongLines(text: string, limits: ScriptLimits, widest?: number): string {
  if (widest !== undefined && widest <= limits.lineWidth) return text;
  const lines = text.split("\n");
  // Each speaker's line starts a line of its own, so a cue with two speakers has no line to spare.
  if (limits.maxLines < 2 || speakers(lines) > 1) return text;
  if (widest === undefined && lines.every((line) => lineWidth(line, limits) <= limits.lineWidth)) return text;
  const joined = joinLines(lines, limits.cjk);
  return twoLineSplit(joined, limits) ?? text;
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

interface Split {
  start: number;
  end: number;
  top: number;
  imbalance: number;
  punctuated: boolean;
}

function preferred(candidate: Split, best: Split): boolean {
  if (candidate.punctuated !== best.punctuated) return candidate.punctuated;
  if (candidate.imbalance !== best.imbalance) return candidate.imbalance < best.imbalance;
  return candidate.top < best.top;
}

function twoLineSplit(text: string, limits: ScriptLimits): string | null {
  // Plain text widths are additive. A break can remove only one separator,
  // so reject an impossible cue before invoking the CJK word segmenter.
  const plain = !/[<{&]/.test(text);
  const total = plain ? textWidth(text, limits) : 0;
  const excess = total - 2 * limits.lineWidth;
  if (excess > 0 && !text.match(/\s+/gu)?.some((gap) => textWidth(gap, limits) >= excess)) return null;

  const units = breakUnits(text, limits);
  let best: Split | undefined;
  let cursor = 0;
  let prefix = 0;
  for (let i = 0; i < units.length - 1; i++) {
    const unit = units[i];
    const start = cursor + unit.text.length;
    const end = start + unit.separator.length;
    cursor = end;
    // Markup and character references can hide spaces at a line edge. Measure
    // those halves with the full subtitle decoder, preserving its trim rules.
    const top = plain ? prefix + textWidth(unit.text, limits) : lineWidth(text.slice(0, start), limits);
    if (plain) prefix = top + textWidth(unit.separator, limits);
    if (top > limits.lineWidth) continue;
    const bottom = plain ? total - prefix : lineWidth(text.slice(end), limits);
    if (bottom > limits.lineWidth) continue;
    const punctuated = BREAK_AFTER.test(plain ? unit.text : lastChar(text.slice(0, start)));
    const split = { start, end, top, imbalance: Math.abs(top - bottom), punctuated };
    if (!best || preferred(split, best)) best = split;
  }
  return best ? `${text.slice(0, best.start)}\n${text.slice(best.end)}` : null;
}
