import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  compileCorrectionsFor,
  parseCorrectionRuleSets,
  totalCorrections,
  type CompiledCorrection,
  type CorrectionCounts,
} from "../shared/corrections.js";
import { withCorrectionLimit, withoutSlowRules } from "./correction-limit.js";
import { correctCueText } from "./correction-matcher.js";
import { getSetting, setSetting } from "./config.js";
import { MEDIA_DIR } from "./scanner.js";
import { cuesOf, normalizeTimeToMs, parseSubtitle, type SubtitleCue } from "./translator/convert.js";
import type { CueEdit } from "./translator/cue-edits.js";
import { errorMessage } from "./errors.js";
import { folderMoveHolding, heldMessage } from "./folder-move-lock.js";
import { carryTranscriptMark, contentSha, markTranscript, type TranscriptMark } from "./transcript-marks.js";

/**
 * Rewrites subtitle FILES (correction rules, transcript cleanup) without
 * disturbing anything but cue text: cue numbers, timings, styles, blank lines,
 * line endings, the BOM and every byte of unchanged text stay as they were. The file is edited
 * line by line rather than parsed and re-serialised, because re-serialising
 * normalises whitespace and timestamps, and a source file rewritten that way
 * would look changed to every tool that reads it.
 */

const TIMING_RE = /^\s*(?:\d+:)?\d{1,2}:\d{1,2}[,.]\d{1,3}\s+-->\s+(?:\d+:)?\d{1,2}:\d{1,2}[,.]\d{1,3}/;
const VTT_SKIPPED_BLOCK_RE = /^(NOTE|STYLE|REGION)(\s|$)/;

/** Lines with their terminators, so joining them gives back the exact input. */
function splitLines(content: string): string[] {
  const lines = content.split(/(?<=\n)/);
  return lines.length && lines[lines.length - 1] === "" ? lines.slice(0, -1) : lines;
}

function bodyOf(line: string): { body: string; eol: string } {
  const eol = line.endsWith("\r\n") ? "\r\n" : line.endsWith("\n") ? "\n" : "";
  return { body: line.slice(0, line.length - eol.length), eol };
}

type CueLineMap = (text: string, cue: number, line: number) => string;

/** SRT and WebVTT: a line is cue text when it follows a timing line, up to the next cue's id or timing. */
function mapSrtVtt(content: string, map: CueLineMap): string {
  const lines = splitLines(content);
  let inCue = false;
  let skipping = false;
  let previousBlank = true;
  let cue = -1;
  let lineInCue = 0;
  for (let i = 0; i < lines.length; i++) {
    const { body, eol } = bodyOf(lines[i]);
    const blank = body.trim() === "";
    if (blank) {
      skipping = false;
      previousBlank = true;
      continue;
    }
    if (TIMING_RE.test(body)) {
      inCue = true;
      skipping = false;
      previousBlank = false;
      cue++;
      lineInCue = 0;
      continue;
    }
    const nextIsTiming = i + 1 < lines.length && TIMING_RE.test(bodyOf(lines[i + 1]).body);
    if (previousBlank && VTT_SKIPPED_BLOCK_RE.test(body.replace(/^﻿/, ""))) skipping = true;
    previousBlank = false;
    // A cue id (SRT number, VTT identifier) sits right above its timing line.
    if (!inCue || skipping || nextIsTiming) continue;
    const mapped = map(body, cue, lineInCue++);
    if (mapped !== body) lines[i] = mapped + eol;
  }
  return lines.join("");
}

/** ASS/SSA: only the Text field of Dialogue lines in [Events]. */
function mapAss(content: string, map: CueLineMap): string {
  const lines = splitLines(content);
  let inEvents = false;
  let textField = 9;
  let cue = -1;
  for (let i = 0; i < lines.length; i++) {
    const { body, eol } = bodyOf(lines[i]);
    const trimmed = body.trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inEvents = trimmed.toLowerCase() === "[events]";
      continue;
    }
    if (!inEvents) continue;
    const format = /^Format\s*:(.*)$/i.exec(trimmed);
    if (format) {
      const fields = format[1].split(",").map((f) => f.trim().toLowerCase());
      const index = fields.indexOf("text");
      textField = index >= 0 ? index : fields.length - 1;
      continue;
    }
    const dialogue = /^(\s*Dialogue\s*:\s*)/i.exec(body);
    if (!dialogue) continue;
    cue++;
    // Text is everything after the textField-th comma; it may hold commas itself.
    let cut = dialogue[1].length;
    for (let n = 0; n < textField; n++) {
      const comma = body.indexOf(",", cut);
      if (comma < 0) {
        cut = -1;
        break;
      }
      cut = comma + 1;
    }
    if (cut < 0) continue;
    const text = body.slice(cut);
    const mapped = map(text, cue, 0);
    if (mapped !== text) lines[i] = body.slice(0, cut) + mapped + eol;
  }
  return lines.join("");
}

function mapCueLines(content: string, format: string, map: CueLineMap): string {
  if (format === "srt" || format === "vtt") return mapSrtVtt(content, map);
  if (format === "ass" || format === "ssa") return mapAss(content, map);
  throw new Error(`Unsupported subtitle format: ${format}`);
}

const formatOf = (ext: string) => ext.toLowerCase().replace(/^\./, "");

export interface ContentCorrection {
  content: string;
  counts: CorrectionCounts;
  total: number;
}

/**
 * Correct a subtitle document's cue text. Throws when the result fails
 * validation: the corrected file must parse to the same cues with the same
 * timings, each cue's text must be exactly what the rules make of the
 * original's, and a second pass must change nothing. Throws
 * SlowCorrectionError when a regular expression takes too long.
 */
export function correctSubtitleContent(
  content: string,
  ext: string,
  rules: readonly CompiledCorrection[],
): ContentCorrection {
  const format = formatOf(ext);
  if (!rules.length) return { content, counts: {}, total: 0 };
  return withCorrectionLimit(rules, () => correctedContent(content, format, rules));
}

function correctedContent(content: string, format: string, rules: readonly CompiledCorrection[]): ContentCorrection {
  const counts: CorrectionCounts = {};
  const output = mapCueLines(content, format, (text) => correctCueText(text, rules, counts).text);
  const total = totalCorrections(counts);
  if (total === 0) return { content, counts: {}, total: 0 };
  const corrected = assertSameCues(content, output, format, (text) => correctCueText(text, rules).text);
  for (const cue of corrected) {
    const again = correctCueText(String(cue.data?.text ?? ""), rules);
    if (totalCorrections(again.counts) > 0)
      throw new Error("The correction rules are not stable: a second pass changes the text again");
  }
  return { content: output, counts, total };
}

/**
 * Replaces the text of the cues `edits` names (1-based, as the preview numbers
 * them) and keeps every other byte. An edit keeps its cue's line count. Throws
 * unless the result parses to the same cues and timings with exactly the
 * edited texts.
 */
export function editCueTexts(content: string, ext: string, edits: readonly CueEdit[]): string {
  const format = formatOf(ext);
  const byCue = new Map(edits.map((edit) => [edit.index - 1, edit.text]));
  const output = mapCueLines(content, format, (text, cue, line) => byCue.get(cue)?.split("\n")[line] ?? text);
  assertSameCues(content, output, format, (text, cue) => byCue.get(cue) ?? text);
  return output;
}

function assertSameCues(
  before: string,
  after: string,
  format: string,
  expected: (text: string, cue: number) => string,
): SubtitleCue[] {
  const original = cuesOf(parseSubtitle(before, format));
  const rewritten = cuesOf(parseSubtitle(after, format));
  if (original.length === 0) throw new Error("No subtitle cues found");
  if (original.length !== rewritten.length) {
    throw new Error(`The rewrite changed the cue count (${original.length} → ${rewritten.length})`);
  }
  for (let i = 0; i < original.length; i++) {
    const a = original[i].data ?? {};
    const b = rewritten[i].data ?? {};
    if (
      normalizeTimeToMs(a.start) !== normalizeTimeToMs(b.start) ||
      normalizeTimeToMs(a.end) !== normalizeTimeToMs(b.end)
    ) {
      throw new Error(`The rewrite changed the timing of cue ${i + 1}`);
    }
    if (String(b.text ?? "") !== expected(String(a.text ?? ""), i))
      throw new Error(`The rewrite left cue ${i + 1} different from what was expected`);
  }
  return rewritten;
}

export interface FileCorrectionResult {
  /** Replacements written, by rule id. */
  counts: CorrectionCounts;
  total: number;
  /** Set when the file could not be corrected; the file is then left untouched. */
  error?: string;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Where the first rewrite of `filePath` keeps the file as it was: under
 * DATA_DIR at its path in the media folder, so no scan or media server sees it.
 */
export function correctionOriginalPath(filePath: string): string {
  const relative = mediaRelativePath(filePath);
  const key = relative ?? path.join("_outside", path.resolve(filePath).replace(/^([A-Za-z]:)?[\\/]+/, ""));
  return path.join(correctionOriginalsRoot(), key);
}

export function correctionOriginalsRoot(): string {
  return path.join(process.env.DATA_DIR || "./data", "corrections-originals");
}

/** Saves the original once. A later rewrite finds it and leaves it. */
function keepOriginal(filePath: string, bytes: Buffer, stat: fs.Stats): void {
  const original = correctionOriginalPath(filePath);
  if (fs.existsSync(original)) return;
  fs.mkdirSync(path.dirname(original), { recursive: true });
  const tmp = `${original}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.utimesSync(tmp, stat.atime, stat.mtime);
    // A link creates the name only if it is free, and only with every byte written.
    fs.linkSync(tmp, original);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Correct a subtitle file in place with `rules`, as rewriteSubtitleFile writes,
 * leaving out a rule that takes too long. Never throws.
 */
export function correctSubtitleFile(linkPath: string, rules: readonly CompiledCorrection[]): FileCorrectionResult {
  if (!rules.length) return { counts: {}, total: 0 };
  let correction: ContentCorrection = { content: "", counts: {}, total: 0 };
  const result = rewriteSubtitleFile(linkPath, (content, ext) => {
    correction = withoutSlowRules(rules, (usable) => correctSubtitleContent(content, ext, usable));
    return correction.content;
  });
  if (result.error) return { counts: {}, total: 0, error: result.error };
  return { counts: correction.counts, total: correction.total };
}

export interface FileRewrite {
  /** Set when the file could not be rewritten; the file is then left untouched. */
  error?: string;
}

/**
 * Rewrite a subtitle file in place with `rewrite`, which gets the file's text
 * and extension and returns the new text (the same text to change nothing) or
 * throws to refuse. Atomic (temp file, then rename), keeps the original
 * modification time — the scanner orders mutual translations
 * (`Movie.eng.srt` ↔ `Movie.chi.srt`) by it, so a newer source would swap
 * roles with its own translation — and never re-encodes: a file that is not
 * UTF-8 is reported and left as it is. The rewrite also keeps the file's
 * permissions and (as far as the process may) its owner, goes through a
 * symlink to its target rather than replacing the link, and gives the new bytes
 * the transcript mark `mark`, or else the old bytes' mark. The first rewrite
 * keeps the file as it was at `correctionOriginalPath`. Never throws.
 */
export function rewriteSubtitleFile(
  linkPath: string,
  rewrite: (content: string, ext: string) => string,
  mark?: TranscriptMark,
): FileRewrite {
  const hold = folderMoveHolding(linkPath);
  if (hold) return { error: heldMessage(hold) };
  try {
    // Renaming over a symlink would replace the link and leave its target as it was.
    const filePath = fs.realpathSync(linkPath);
    const bytes = fs.readFileSync(filePath);
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return { error: "the file is not UTF-8, so it was not rewritten" };
    }
    const output = rewrite(content, path.extname(filePath));
    if (output === content) return {};
    // ignoreBOM kept the BOM in `content`; written back as UTF-8 it is the same three bytes.
    const out = Buffer.from(output, "utf8");
    if (bytes.subarray(0, 3).equals(UTF8_BOM) && !out.subarray(0, 3).equals(UTF8_BOM)) {
      throw new Error("the byte-order mark was lost");
    }
    // Before the rename, so the new bytes are never on disk with the wrong mark,
    // and a failed mark write leaves the file untouched, as `error` promises.
    if (mark) markTranscript(contentSha(out), mark);
    else carryTranscriptMark(contentSha(bytes), contentSha(out));
    replaceKeepingAttributes(linkPath, filePath, bytes, out);
    return {};
  } catch (error) {
    return { error: errorMessage(error) || String(error) };
  }
}

function replaceKeepingAttributes(linkPath: string, filePath: string, bytes: Buffer, out: Buffer): void {
  const stat = fs.statSync(filePath);
  keepOriginal(linkPath, bytes, stat);
  // Beside the file, so the rename stays on one filesystem.
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.corrections.tmp`;
  try {
    fs.writeFileSync(tmp, out);
    // writeFileSync's mode is masked by the umask (a shared 0666 transcript came
    // back 0644), so set it explicitly; the owner is kept where the process may
    // (as root in the container), so a user's own file does not turn root's.
    fs.chmodSync(tmp, stat.mode & 0o7777);
    try {
      fs.chownSync(tmp, stat.uid, stat.gid);
    } catch {
      // Not permitted for an unprivileged process: the file keeps its new owner.
    }
    fs.utimesSync(tmp, stat.atime, stat.mtime);
    fs.renameSync(tmp, filePath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

/** A file's path relative to MEDIA_DIR (posix), or null when it lies outside. */
export function mediaRelativePath(filePath: string, mediaDir = MEDIA_DIR): string | null {
  const relative = path.relative(path.resolve(mediaDir), path.resolve(filePath));
  // ".." itself or a path through it; a folder merely named "..foo" is inside.
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

/** The configured rules for one file and stage; none for a file outside the media folder. */
export function correctionsForFile(
  filePath: string,
  stage: "source" | "output",
  langCodes: readonly string[] = [],
  raw: string = getSetting("correction_rule_sets") || "[]",
): CompiledCorrection[] {
  const relative = mediaRelativePath(filePath);
  if (relative === null) return [];
  return compileCorrectionsFor(parseCorrectionRuleSets(raw), relative, stage, langCodes);
}

export function retargetCorrectionFolders(from: string, to: string, keepFrom: boolean): void {
  const raw = getSetting("correction_rule_sets") || "[]";
  const under = (folder: string, parent: string) => folder === parent || folder.startsWith(`${parent}/`);
  // A folder already at the new place stays: when the new folder lies inside the old one, a second run would move it again.
  const moved = (folder: string) =>
    under(folder, from) && !(under(to, from) && under(folder, to)) ? to + folder.slice(from.length) : null;
  const sets = parseCorrectionRuleSets(raw).map((set) => {
    const paths = set.paths.flatMap((folder) => {
      const target = moved(folder);
      if (target === null) return [folder];
      return keepFrom ? [folder, target] : [target];
    });
    return { ...set, paths: [...new Set(paths)] };
  });
  const next = JSON.stringify(sets);
  if (next !== JSON.stringify(parseCorrectionRuleSets(raw))) setSetting("correction_rule_sets", next);
}
