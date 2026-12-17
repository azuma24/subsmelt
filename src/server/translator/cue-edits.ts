import path from "node:path";
import { parseAss, stringifyAss } from "./ass.js";
import { parseSrtVtt, stringifySubtitle } from "./srt-vtt.js";
import { isBlankCueText, preservesCueTimings } from "./cues.js";
import {
  assField,
  buildAssDocumentFromCues,
  cuesOf,
  isAssDocument,
  normalizeTimeToMs,
  parseSubtitle,
  withDialogueText,
  type ParsedSubtitle,
  type SubtitleCue,
} from "./convert.js";
import { assertNotHeld } from "../folder-move-lock.js";
import { mkdirShared, writeFileAtomically } from "../shared-files.js";
import { assertMediaPathAllowed } from "../transcription/request.js";

/** A single manual edit from the preview UI. `index` is the 1-based cue index
 * exposed by the preview rows; `text` is the new translated text for that cue. */
export interface CueEdit {
  index: number;
  text: string;
}

/** A small file of each kind, whose middle cue `cueTextForEdit` writes a text into and reads back. */
const PROBES: Record<string, string> = {
  srt: "1\n00:00:01,000 --> 00:00:02,000\na\n\n2\n00:00:03,000 --> 00:00:04,000\nb\n\n3\n00:00:05,000 --> 00:00:06,000\nc\n",
  vtt: "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\na\n\n2\n00:00:03.000 --> 00:00:04.000\nb\n\n3\n00:00:05.000 --> 00:00:06.000\nc\n",
  ass: "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,a\nDialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,b\nDialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,c\n",
};
const PROBE_CUE = 2;

/**
 * Why an edit is not written. The first three are what standard players make
 * of an SRT or VTT cue: a blank line ends it, a timing line starts a new one,
 * and WebVTT text may not hold `-->`. `breaks_cue`: SubSmelt itself would not
 * read the file back as the same cues.
 */
export type CueEditRefusal = "blank_line" | "timing_line" | "vtt_arrow" | "breaks_cue";
export type CueEditCheck = { text: string } | { refusal: CueEditRefusal };

/**
 * A timing line as lenient players such as ffmpeg read one: two clocks around
 * `-->`, with or without spaces between any of their parts, `,` or `.` before
 * the milliseconds, and hours left out. Only the edit guard uses it; the
 * parser keeps its stricter `TIMING_RE`.
 */
const LENIENT_CLOCK = String.raw`(?:\d+\s*:\s*)?\d+\s*:\s*\d+\s*[,.]\s*\d+`;
const LENIENT_TIMING_LINE = new RegExp(String.raw`^\s*${LENIENT_CLOCK}\s*-->\s*${LENIENT_CLOCK}`);

/**
 * A cue's new text as an edit writes it into an `ext` file, or why it is not
 * written. Windows and old Mac line ends become plain ones, and blank lines at
 * either end are dropped, so a text cleared to nothing is an empty cue.
 */
export function cueTextForEdit(text: string, ext: string): CueEditCheck {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && !lines[0].trim()) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
  const edited = lines.join("\n");
  const refusal = playerRefusal(lines, ext) ?? (readsBackAs(edited, ext) ? null : "breaks_cue");
  return refusal ? { refusal } : { text: edited };
}

/** A model answer for a visible source must still be one visible cue in the destination format. */
export function translatedCueText(text: string, ext: string): string | null {
  const checked = cueTextForEdit(text, ext);
  if ("refusal" in checked || isBlankCueText(checked.text, ext)) return null;
  if (ext === "ass" || ext === "ssa") {
    // One ASS event occupies a single physical line, even for multiline dialogue.
    if (checked.text.split(/\n|\\[Nn]/).some((line) => LENIENT_TIMING_LINE.test(line))) return null;
    return checked.text.replace(/\n/g, "\\N");
  }
  return checked.text;
}

function playerRefusal(lines: readonly string[], ext: string): CueEditRefusal | null {
  if (ext !== "srt" && ext !== "vtt") return null;
  if (lines.some((line) => !line.trim())) return "blank_line";
  if (lines.some((line) => LENIENT_TIMING_LINE.test(line))) return "timing_line";
  return ext === "vtt" && lines.some((line) => line.includes("-->")) ? "vtt_arrow" : null;
}

/**
 * Whether a cue written with `text` reads back as that text, with the cues
 * around it as they were: the text goes into a small file of the same kind,
 * which is parsed again. Where a cue ends depends only on its own text, so the
 * small file answers for any file. ASS keeps no spaces at a line's ends.
 */
function readsBackAs(text: string, ext: string): boolean {
  const format = ext === "ssa" ? "ass" : ext;
  const probe = PROBES[format];
  if (probe === undefined) return false;
  const before = cuesOf(parseSubtitle(probe, format));
  const after = cuesOf(parseSubtitle(applyCueEdits(probe, format, [{ index: PROBE_CUE, text }]).output, format));
  const written = format === "ass" ? text.replace(/\n/g, "\\N") : text;
  return (
    after.length === before.length &&
    after.every((cue, i) => {
      const was = before[i].data;
      const expected = i === PROBE_CUE - 1 ? written : String(was?.text ?? "");
      return (
        cue.data?.start === was?.start &&
        cue.data?.end === was?.end &&
        String(cue.data?.text ?? "").trim() === expected.trim()
      );
    })
  );
}

/**
 * Apply manual translated-text edits to an ALREADY-TRANSLATED subtitle document
 * and re-stringify it in the same format. Unlike saveTranslated (which reads
 * `translatedText`), the output file's cue `text` already IS the translated
 * text, so edits rewrite the cue text in place by position.
 *
 * `content` is the parsed output-file text (its current contents); `ext` is the
 * output extension (srt/vtt/ass/ssa). `edits` carry 1-based cue indices matching
 * the preview rows. Out-of-range / non-finite indices are skipped and counted.
 *
 * For srt/vtt the Nth cue (`type === "cue"`) is rewritten. For ass/ssa the full
 * document (Script Info, Styles) is preserved and only the Nth Dialogue's Text
 * is changed, mirroring saveTranslated's ASS branch.
 *
 * Returns the new document string plus the number of cues actually updated.
 */
export function applyCueEdits(content: string, ext: string, edits: CueEdit[]): { output: string; updated: number } {
  const normalizedExt = ext.toLowerCase().replace(/^\./, "");

  // Build a position→text map (0-based) from the 1-based edit indices, skipping
  // anything non-finite. Range validation happens against the actual cue count
  // below so callers can report how many edits were applied.
  const editByPosition = new Map<number, string>();
  for (const edit of edits) {
    if (!edit || typeof edit.index !== "number" || !Number.isFinite(edit.index)) continue;
    if (typeof edit.text !== "string") continue;
    const pos = Math.trunc(edit.index) - 1;
    if (pos < 0) continue;
    editByPosition.set(pos, edit.text);
  }

  let updated = 0;

  if (["srt", "vtt"].includes(normalizedExt)) {
    const format = normalizedExt === "vtt" ? "WebVTT" : "SRT";
    const parsed = parseSrtVtt(content, format);
    let cuePosition = 0;
    const rebuilt = parsed.map((node) => {
      if (node.type !== "cue") return node;
      const pos = cuePosition++;
      if (editByPosition.has(pos)) {
        updated++;
        return {
          ...node,
          data: {
            ...node.data,
            start: normalizeTimeToMs(node?.data?.start),
            end: normalizeTimeToMs(node?.data?.end),
            text: editByPosition.get(pos) ?? node?.data?.text ?? "",
          },
        };
      }
      return {
        ...node,
        data: {
          ...node.data,
          start: normalizeTimeToMs(node?.data?.start),
          end: normalizeTimeToMs(node?.data?.end),
          text: node?.data?.text ?? "",
        },
      };
    });
    return { output: stringifySubtitle(rebuilt, format), updated };
  }

  if (["ass", "ssa"].includes(normalizedExt)) {
    const parsedAss = parseAss(content);
    let dialogueIndex = 0;
    const rebuilt = parsedAss.map((section) => {
      if (section.section !== "Events" || !Array.isArray(section.body)) return section;
      return {
        ...section,
        body: section.body.map((line) => {
          if (line.key !== "Dialogue") return line;
          const pos = dialogueIndex++;
          if (editByPosition.has(pos)) {
            updated++;
            const newText = String(editByPosition.get(pos) ?? "").replace(/\r?\n/g, "\\N");
            return withDialogueText(line, newText);
          }
          return line;
        }),
      };
    });
    return { output: stringifyAss(rebuilt), updated };
  }

  throw new Error(`Unsupported extension: ${normalizedExt}`);
}

/** Write a finished, partial, or edited subtitle with shared-file permissions. */
export function writeSubtitleFile(outputPath: string, content: string, mediaDir?: string): void {
  assertNotHeld(outputPath);
  const parent = path.dirname(outputPath);
  const destination = mediaDir ? assertMediaPathAllowed(parent, mediaDir) : parent;
  mkdirShared(destination);
  writeFileAtomically(path.join(destination, path.basename(outputPath)), content, true);
}

export function saveTranslated(
  outputPath: string,
  parsedSubtitle: ParsedSubtitle | null | undefined,
  outputExtension: string,
  cues: SubtitleCue[],
  verifyAgainstSourceExt?: string,
) {
  let newSubtitle: string;
  const ext = outputExtension.toLowerCase();

  if (["srt", "vtt"].includes(ext)) {
    const format = ext === "vtt" ? "WebVTT" : "SRT";
    newSubtitle = stringifySubtitle(
      cues.map((x: SubtitleCue) => ({
        type: "cue",
        data: {
          ...x.data,
          start: normalizeTimeToMs(x?.data?.start),
          end: normalizeTimeToMs(x?.data?.end),
          text: x?.data?.translatedText || x?.data?.text || "",
        },
      })),
      format,
    );
  } else if (["ass", "ssa"].includes(ext)) {
    if (parsedSubtitle && isAssDocument(parsedSubtitle) && Array.isArray(parsedSubtitle.full)) {
      let dialogueIndex = 0;
      newSubtitle = stringifyAss(
        parsedSubtitle.full.map((section) => {
          if (section.section !== "Events" || !Array.isArray(section.body)) return section;
          return {
            ...section,
            body: section.body.map((line) => {
              if (line.key !== "Dialogue") return line;
              const cue = cues[dialogueIndex++];
              const translatedText = cue?.data?.translatedText || cue?.data?.text || assField(line.value, "Text");
              return withDialogueText(line, translatedText);
            }),
          };
        }),
      );
    } else {
      newSubtitle = stringifyAss(buildAssDocumentFromCues(cues));
    }
  } else {
    throw new Error(`Unsupported extension: ${ext}`);
  }

  // Check the complete serialized document once, after corrections and review, before publication.
  if (verifyAgainstSourceExt) {
    const written = cuesOf(parseSubtitle(newSubtitle, ext));
    if (!preservesCueTimings({ cues, ext: verifyAgainstSourceExt }, { cues: written, ext })) {
      throw new Error("The translation changed the number or timing of subtitle cues. The file was not saved.");
    }
  }
  // Atomic write + best-effort world-writable chmod (shared with manual edits).
  writeSubtitleFile(outputPath, newSubtitle);
}
