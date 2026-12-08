import { createHash } from "node:crypto";
import { type CompiledCorrection, correctCueText } from "../../shared/corrections.js";
import {
  type ActiveReviewMode,
  isReviewIssue,
  REVIEW_ISSUES,
  type ReviewFlag,
  type ReviewIssue,
} from "../../shared/review.js";
import { type GlossaryEntry, scanForGlossaryTerms } from "./context.js";
import type { JsonAsk, JsonRequest } from "./json-ask.js";
import { extractJsonFromText } from "./text-coercion.js";
import { keepsLineStructure } from "./transcript-cleanup.js";

export const REVIEW_BATCH_CUES = 40;
export const REVIEW_CONTEXT_CUES = 2;
export const REVIEW_RETRIES = 2;
// As in the transcript cleanup: a server that answers the same request the same
// way gets a different request, and so may give a usable reply.
const REVIEW_RETRY_TEMPERATURE_STEP = 0.2;
export const REVIEW_NOTE_MAX_CHARS = 300;
export const REVIEW_SUGGESTION_MAX_CHARS = 500;
export const REVIEW_NOTES_MAX_CHARS = 4000;
export const REVIEW_MAX_GLOSSARY_TERMS = 50;
export const REVIEW_REQUEST: JsonRequest = {
  system: "You check subtitle translations for meaning errors. You answer with JSON only.",
  maxOutputTokens: 4000,
};

const ISSUE_GUIDE: Record<ReviewIssue, string> = {
  meaning:
    "the translation says something the source does not, including a wrong speaker, gender or tense where the source makes it clear",
  omission: "the translation leaves out meaning the source has",
  addition: "the translation adds meaning the source does not have",
  name_or_number: "a name, number, date or unit differs from the source",
  untranslated: "the line is left in the wrong language",
  other: "any other error that changes what the line means",
};

/** One cue as the review reads it: "" where the cue has no text. */
export interface ReviewLine {
  source: string;
  translation: string;
  /** Every connection declined the line, so it holds its source text. */
  keptSource: boolean;
}

export interface ReviewContext {
  /** Undefined when the source language is detected. */
  sourceLang?: string;
  targetLang: string;
  /** The job's notes: its instructions, the series glossary and the analysis. */
  notes: string;
  glossary: GlossaryEntry[];
}

/** How far a review got: the batches finished, counted by position, and the flags they gave. */
export interface ReviewProgress {
  done: number;
  flags: ReviewFlag[];
}

export interface ReviewProposal {
  flags: ReviewFlag[];
  /** Reply entries dropped: malformed, outside the batch, or on a line already flagged. */
  rejected: number;
}

export const isReviewable = (line: ReviewLine): boolean => Boolean(line.source.trim() && line.translation.trim());

/**
 * Asks about each batch of lines from where `progress` stopped and reports each
 * finished batch to `onBatch`. All or nothing: null when a batch gets no usable
 * answer, since a review that read only part of the file would pass the rest
 * as checked.
 */
export async function proposeReview(
  lines: readonly ReviewLine[],
  context: ReviewContext,
  ask: JsonAsk,
  progress: ReviewProgress,
  onBatch: (progress: ReviewProgress) => void,
): Promise<ReviewProposal | null> {
  const flags = [...progress.flags];
  let rejected = 0;
  for (let batch = progress.done; batch * REVIEW_BATCH_CUES < lines.length; batch++) {
    const start = batch * REVIEW_BATCH_CUES;
    const end = Math.min(start + REVIEW_BATCH_CUES, lines.length);
    if (lines.slice(start, end).some(isReviewable)) {
      const accepted = await askBatch(buildReviewPrompt(lines, start, end, context), lines, start, end, ask);
      if (!accepted) return null;
      flags.push(...accepted.flags);
      rejected += accepted.rejected;
    }
    onBatch({ done: batch + 1, flags: [...flags] });
  }
  return { flags, rejected };
}

/** Asks again only when a reply came but was unusable; a batch no connection answered ends the review. */
async function askBatch(
  prompt: string,
  lines: readonly ReviewLine[],
  start: number,
  end: number,
  ask: JsonAsk,
): Promise<ReviewProposal | null> {
  for (let attempt = 0; attempt <= REVIEW_RETRIES; attempt++) {
    const reply = await ask(prompt, attempt * REVIEW_RETRY_TEMPERATURE_STEP);
    if (reply === null) return null;
    const accepted = acceptFlags(reply, lines, start, end);
    if (accepted) return accepted;
  }
  return null;
}

export function buildReviewPrompt(
  lines: readonly ReviewLine[],
  start: number,
  end: number,
  context: ReviewContext,
): string {
  const reviewed = [];
  for (let i = start; i < end; i++) {
    if (isReviewable(lines[i]))
      reviewed.push({ index: i + 1, source: lines[i].source, translation: lines[i].translation });
  }
  const pair = ({ source, translation }: ReviewLine) => ({ source, translation });
  const payload = {
    before: lines.slice(Math.max(0, start - REVIEW_CONTEXT_CUES), start).map(pair),
    lines: reviewed,
    after: lines.slice(end, end + REVIEW_CONTEXT_CUES).map(pair),
  };
  const notes = cutNotes(context.notes);
  const terms = scanForGlossaryTerms(reviewed.map((line) => line.source).join("\n"), context.glossary).slice(
    0,
    REVIEW_MAX_GLOSSARY_TERMS,
  );
  const target = context.targetLang;
  return [
    `These subtitle lines were translated ${context.sourceLang ? `from ${context.sourceLang} ` : ""}into ${target}. Check each translation against its source and flag only errors of meaning.`,
    notes && `Notes on this file:\n${notes}`,
    terms.length > 0 &&
      `Agreed translations of names and terms:\n${terms.map((entry) => `- ${entry.term} -> ${entry.translation}`).join("\n")}`,
    `Give each flagged line one of these issues:\n${REVIEW_ISSUES.map((issue) => `- "${issue}": ${ISSUE_GUIDE[issue]}.`).join("\n")}`,
    "Do not flag style, wording, word order or punctuation that keeps the meaning.",
    '"before" and "after" are there to read only. Check only "lines".',
    'Answer with JSON only. List only the lines with an error, in this form: {"flags": [{"index": 12, "issue": "meaning", "note": "...", "suggestion": "..."}]}. Answer {"flags": []} when nothing is wrong.',
    `"note" says what is wrong in one short sentence in ${target}. "suggestion" is the whole corrected translation of the line, with its line breaks kept.`,
    JSON.stringify(payload, null, 1),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The notes up to REVIEW_NOTES_MAX_CHARS, cut at the last line end within the cap when there is one. */
function cutNotes(notes: string): string {
  const text = notes.trim();
  if (text.length <= REVIEW_NOTES_MAX_CHARS) return text;
  const lineEnd = text.lastIndexOf("\n", REVIEW_NOTES_MAX_CHARS);
  return text.slice(0, lineEnd > 0 ? lineEnd : REVIEW_NOTES_MAX_CHARS).trimEnd();
}

/** The reply's flags for the batch; null when the reply is not a flag list. */
function acceptFlags(reply: string, lines: readonly ReviewLine[], start: number, end: number): ReviewProposal | null {
  const list = flagList(extractJsonFromText(reply));
  if (!list) return null;
  const flags = new Map<number, ReviewFlag>();
  let rejected = 0;
  for (const entry of list) {
    const flag = readFlag(entry, lines, start, end);
    if (!flag || flags.has(flag.index)) rejected++;
    else flags.set(flag.index, flag);
  }
  return { flags: [...flags.values()].sort((a, b) => a.index - b.index), rejected };
}

function flagList(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  const flags = parsed && typeof parsed === "object" ? (parsed as { flags?: unknown }).flags : undefined;
  return Array.isArray(flags) ? flags : null;
}

/** A flag on a reviewable line of the batch. A line that kept its source text can only be untranslated. */
function readFlag(entry: unknown, lines: readonly ReviewLine[], start: number, end: number): ReviewFlag | null {
  if (!entry || typeof entry !== "object") return null;
  const { index, issue, note, suggestion } = entry as Record<string, unknown>;
  if (typeof index !== "number" || !Number.isInteger(index) || index - 1 < start || index - 1 >= end) return null;
  const line = lines[index - 1];
  if (!isReviewable(line) || !isReviewIssue(issue) || typeof note !== "string" || !note.trim()) return null;
  if (line.keptSource && issue !== "untranslated") return null;
  const text = readSuggestion(suggestion);
  return {
    index,
    issue,
    note: Array.from(note.trim()).slice(0, REVIEW_NOTE_MAX_CHARS).join(""),
    ...(text !== undefined && { suggestion: text }),
    translation: line.translation,
    applied: false,
  };
}

/** A blank or over-long suggestion is dropped; the flag stays. */
function readSuggestion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/\r\n?/g, "\n");
  return text.trim() && text.length <= REVIEW_SUGGESTION_MAX_CHARS ? text : undefined;
}

/** What a suggestion must pass before fix mode writes it. */
export interface SuggestionGuard {
  /** The plain output correction rules, which a suggestion goes through as every translated line does. */
  outputRules: readonly CompiledCorrection[];
  /** Whether a text reads as its source left untranslated. */
  isUntranslated(source: string, text: string): boolean;
}

/**
 * Each flag with its suggestion run through the output rules and, in fix mode,
 * applied when the corrected suggestion may replace the line: it changes the
 * line, keeps its line breaks and markup, and is not the source left
 * untranslated.
 */
export function settleSuggestions(
  flags: readonly ReviewFlag[],
  lines: readonly ReviewLine[],
  mode: ActiveReviewMode,
  guard: SuggestionGuard,
): ReviewFlag[] {
  return flags.map((flag) => {
    if (flag.suggestion === undefined) return flag;
    const suggestion = correctCueText(flag.suggestion, guard.outputRules).text;
    const applied = mode === "fix" && mayReplace(lines[flag.index - 1], suggestion, guard);
    return { ...flag, suggestion, applied };
  });
}

function mayReplace(line: ReviewLine, suggestion: string, guard: SuggestionGuard): boolean {
  return (
    suggestion.trim() !== line.translation.trim() &&
    keepsLineStructure(line.translation, suggestion) &&
    markup(suggestion) === markup(line.translation) &&
    !guard.isUntranslated(line.source, suggestion)
  );
}

/** SRT and HTML tags and ASS override blocks, in order. */
const MARKUP = /<[^>]*>|\{[^}]*\}/g;
const markup = (text: string) => JSON.stringify(text.match(MARKUP) ?? []);

/**
 * Names one review of one text: its mode and every line it reads. Saved batches
 * count only under the same key, so a review never keeps flags for other lines.
 */
export function reviewKey(mode: ActiveReviewMode, lines: readonly ReviewLine[]): string {
  const hash = createHash("sha256").update(`${mode}\u0000${REVIEW_BATCH_CUES}`);
  lines.forEach((line, i) => {
    if (isReviewable(line)) hash.update(JSON.stringify([i + 1, line.source, line.translation, line.keptSource]));
  });
  return hash.digest("hex");
}
