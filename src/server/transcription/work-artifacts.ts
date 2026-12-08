import fs from "node:fs";
import path from "node:path";
import { MEDIA_DIR } from "../scanner.js";
import { assertMediaPathAllowed } from "../transcription-client.js";
import { visibleCueText } from "../translator/cues.js";
import { cuesOf, normalizeTimeToMs, parseSubtitle } from "../translator/convert.js";
import { readSubtitleFileText } from "../translator/encoding.js";
import { clock, groupParagraphs, paragraphStarts } from "../youtube/note.js";

const TIMED_FORMATS = new Set(["srt", "vtt", "ass", "ssa"]);
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;

export function readWorkArtifact(outputPath: string) {
  const file = assertMediaPathAllowed(outputPath, MEDIA_DIR);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > MAX_ARTIFACT_BYTES)
    throw new Error("Transcript is unavailable or exceeds the size limit");
  const ext = path.extname(outputPath).slice(1).toLowerCase();
  if (!TIMED_FORMATS.has(ext) && ext !== "txt") throw new Error("Unsupported transcript format");
  const content = readSubtitleFileText(file);
  return { content, ext };
}

export function transcriptNote(title: string, content: string, ext: string): string {
  const heading = title.replace(/[\r\n]/g, " ");
  if (!TIMED_FORMATS.has(ext)) return `# ${heading}\n\n${content.trim()}\n`;
  const cues = cuesOf(parseSubtitle(content, ext));
  const entries = cues.map(({ data }) => ({
    start: normalizeTimeToMs(data?.start) / 1000,
    end: normalizeTimeToMs(data?.end) / 1000,
    text: visibleCueText(data?.text ?? "", ext),
  }));
  const paragraphs = groupParagraphs(entries, paragraphStarts(entries, []));
  return `# ${heading}\n\n${paragraphs.map(({ start, text }) => `**${clock(start)}** ${text}`).join("\n\n")}\n`;
}
