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

export function rewrapLongLines(text: string, limits: ScriptLimits): string {
  const fits = (line: string) => lineWidth(line, limits) <= limits.lineWidth;
  return dialogueBlocks(text.split("\n"))
    .flatMap((block) => {
      if (block.every(fits)) return block;
      const units = breakUnits(joinLines(block, limits.cjk), limits.cjk);
      const lines = twoLineSplit(units, limits) ?? fillGreedily(units, limits);
      return lines.every(fits) ? lines : block;
    })
    .join("\n");
}

function dialogueBlocks(lines: string[]): string[][] {
  const blocks: string[][] = [];
  for (const line of lines) {
    if (blocks.length === 0 || DIALOGUE_DASH.test(visibleText(line).trimStart())) blocks.push([line]);
    else blocks[blocks.length - 1].push(line);
  }
  return blocks;
}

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

function breakUnits(text: string, cjk: boolean): Unit[] {
  const units: Unit[] = [];
  let current = "";
  let previous = "";
  for (const token of text.match(TOKEN) ?? []) {
    const space = WHITESPACE.test(token);
    if (space || (cjk && cjkBreak(previous, token))) {
      units.push({ text: current, separator: space ? token : "" });
      current = space ? "" : token;
    } else {
      current += token;
    }
    previous = token;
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

function fillGreedily(units: Unit[], limits: ScriptLimits): string[] {
  const lines: string[] = [];
  let line = units[0].text;
  for (let i = 1; i < units.length; i++) {
    const longer = line + units[i - 1].separator + units[i].text;
    if (lineWidth(longer, limits) <= limits.lineWidth) {
      line = longer;
    } else {
      lines.push(line);
      line = units[i].text;
    }
  }
  lines.push(line);
  return lines;
}
