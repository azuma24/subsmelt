import path from "node:path";
import type { QualityFlag, QualityKind, QualityKindCount, QualityReport } from "../../shared/quality.js";
import { taskTargetLanguage } from "../language-codes.js";
import { assessCues, fixCues, type TimedCue } from "./quality.js";
import { parseSrtVtt, stringifySubtitle, type SubtitleFormat, type SubtitleNode } from "./srt-vtt.js";

/**
 * The formats the checks cover. ASS and SSA events are layered and placed to
 * overlap on purpose, and their renderer wraps lines itself.
 */
const FORMAT_BY_EXT = new Map<string, SubtitleFormat>([
  ["srt", "SRT"],
  ["vtt", "WebVTT"],
]);

export function qualityFormat(filePath: string): SubtitleFormat | undefined {
  return FORMAT_BY_EXT.get(path.extname(filePath).slice(1).toLowerCase());
}

const UNDETERMINED_LANGUAGE = "und";

export function jobQualityLanguage(task: { target_lang: string; lang_code: string } | undefined): string {
  return task ? taskTargetLanguage(task) : UNDETERMINED_LANGUAGE;
}

const timedCues = (nodes: SubtitleNode[]): TimedCue[] =>
  nodes.flatMap((node) =>
    node.type === "cue" ? [{ start: node.data.start, end: node.data.end, text: node.data.text }] : [],
  );

export function assessDocument(
  content: string,
  format: SubtitleFormat,
  language: string,
): { flags: QualityFlag[]; counts: QualityKindCount[] } {
  return assessCues(timedCues(parseSrtVtt(content, format)), language);
}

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

/** A finished output's report for the preview, and each source row's flags. */
export function previewQuality(
  outputPath: string,
  content: string,
  language: string,
  sourceRowOfCue: number[] | undefined,
): { quality: QualityReport; flagsByRow?: Map<number, QualityFlag[]> } {
  const format = qualityFormat(outputPath);
  if (!format) return { quality: { status: "unsupported_format" } };
  const { flags, counts } = assessDocument(content, format, language);
  const flagsByRow = new Map<number, QualityFlag[]>();
  for (const flag of flags) {
    const row = sourceRowOfCue ? sourceRowOfCue[flag.index - 1] : flag.index - 1;
    flagsByRow.set(row, [...(flagsByRow.get(row) ?? []), flag]);
  }
  return { quality: { status: "checked", counts }, flagsByRow };
}
