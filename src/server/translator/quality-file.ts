/** Quality checks and fixes on a whole SRT or WebVTT document. */
import path from "node:path";
import type { QualityFlag, QualityKind } from "../../shared/quality.js";
import { taskTargetLanguage } from "../language-codes.js";
import { readSubtitleFileText } from "./encoding.js";
import { checkCues, fixCues, type TimedCue } from "./quality.js";
import { parseSrtVtt, stringifySubtitle, type SubtitleFormat, type SubtitleNode } from "./srt-vtt.js";

/**
 * The formats the checks cover. ASS and SSA events are layered and placed to
 * overlap on purpose, and their renderer wraps lines itself, so every rule
 * would misfire there.
 */
const FORMAT_BY_EXT = new Map<string, SubtitleFormat>([
  ["srt", "SRT"],
  ["vtt", "WebVTT"],
]);

export function qualityFormat(filePath: string): SubtitleFormat | undefined {
  return FORMAT_BY_EXT.get(path.extname(filePath).slice(1).toLowerCase());
}

/** The language key a job's output is checked in; a job whose task is gone is checked as Latin text. */
export function jobQualityLanguage(task: { target_lang: string; lang_code: string } | undefined): string {
  return task ? taskTargetLanguage(task) : "";
}

const timedCues = (nodes: SubtitleNode[]): TimedCue[] =>
  nodes.flatMap((node) =>
    node.type === "cue" ? [{ start: node.data.start, end: node.data.end, text: node.data.text }] : [],
  );

/** Flags by cue position in the document, 1-based. */
export function checkDocument(content: string, format: SubtitleFormat, language: string): QualityFlag[] {
  return checkCues(timedCues(parseSrtVtt(content, format)), language);
}

/** The document with the selected kinds fixed, and how many cues changed. The WEBVTT header and cue settings stay. */
export function fixDocument(
  content: string,
  format: SubtitleFormat,
  kinds: readonly QualityKind[],
  language: string,
): { output: string; fixed: number } {
  const nodes = parseSrtVtt(content, format);
  const cues = timedCues(nodes);
  const fixedCues = fixCues(cues, kinds, language);
  let position = 0;
  const rebuilt = nodes.map((node) =>
    node.type === "cue" ? { ...node, data: { ...node.data, ...fixedCues[position++] } } : node,
  );
  const fixed = fixedCues.filter((cue, i) => cue.end !== cues[i].end || cue.text !== cues[i].text).length;
  return { output: stringifySubtitle(rebuilt, format), fixed };
}

/** How many flags a subtitle file holds; null for a format the checks do not cover. */
export function countFileFlags(filePath: string, language: string): number | null {
  const format = qualityFormat(filePath);
  return format ? checkDocument(readSubtitleFileText(filePath), format, language).length : null;
}
