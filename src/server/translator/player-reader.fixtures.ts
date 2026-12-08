/**
 * Each cue's text as a strict player reads a subtitle file, written apart from
 * SubSmelt's parser so a test can hold the two side by side. A cue ends at a
 * blank or whitespace-only line or at the next timing line, and a block's
 * lines before its timing line (an identifier, or text) are dropped. In SRT a
 * timing line is two clocks around `-->` with or without spaces, as ffmpeg
 * reads it; in WebVTT any line holding `-->` is one, as browsers read it. ASS
 * cues are its `Dialogue:` lines.
 */
const SRT_TIMING = /^\s*(?:\d+:)?\d+:\d+[,.]\d+\s*-->\s*(?:\d+:)?\d+:\d+[,.]\d+/;
const VTT_SKIPPED = /^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/;
const ASS_TEXT_FIELD = 9;

export function playerCueTexts(content: string, ext: string): string[] {
  const text = content.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  if (ext === "ass" || ext === "ssa") {
    return text
      .split("\n")
      .filter((line) => line.startsWith("Dialogue:"))
      .map((line) => line.split(",").slice(ASS_TEXT_FIELD).join(","));
  }
  const isTiming = (line: string) => (ext === "vtt" ? line.includes("-->") : SRT_TIMING.test(line));
  const cues: string[][] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.replace(/^\n+|\n+$/g, "").split("\n");
    if (!lines.join("").trim() || (ext === "vtt" && VTT_SKIPPED.test(lines[0]))) continue;
    let cue: string[] | undefined;
    for (const line of lines) {
      if (isTiming(line)) {
        cue = [];
        cues.push(cue);
      } else cue?.push(line);
    }
  }
  return cues.map((lines) => lines.join("\n"));
}
