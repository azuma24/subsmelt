import { createHash } from "node:crypto";
import type { CompiledCorrection } from "../../shared/corrections.js";
import { correctTexts } from "../correction-matcher.js";
import {
  type ActiveReviewMode,
  isReviewIssue,
  REVIEW_ISSUES,
  type ReviewFlag,
  type ReviewGap,
  type ReviewIssue,
  type ReviewSkip,
  type UnreadLines,
} from "../../shared/review.js";
import { estimateTokens } from "./benchmark-request.js";
import { isAbort } from "./chunk-translator.js";
import { ContextOverflowError } from "./context-overflow.js";
import { type GlossaryEntry, scanForGlossaryTerms } from "./context.js";
import { cueTextForEdit } from "./cue-edits.js";
import { isBlankCueText } from "./cues.js";
import type { JsonAsk, JsonRequest } from "./json-ask.js";
import { extractJsonFromText } from "./text-coercion.js";
import { lineBreaks } from "./transcript-cleanup.js";

/** The most lines one request reviews; fewer when the model's context window is small. */
export const REVIEW_BATCH_CUES = 40;
const REVIEW_CONTEXT_CUES = 2;
/** A neighbour sent to read only is cut to this, so one overlong cue cannot crowd out the batches beside it. */
const REVIEW_CONTEXT_MAX_CHARS = 200;
export const REVIEW_RETRIES = 2;
const REVIEW_RETRY_TEMPERATURE_STEP = 0.2;
/**
 * The time a review may take: this much a line, so a slow local model can
 * check a long file, between a floor and a ceiling that bounds how long a hung
 * server holds the file. The floor is one request timeout and a margin, since
 * a single request may take the whole timeout; the ceiling is never below it.
 */
export const REVIEW_TIME_PER_LINE_MS = 2_000;
export const REVIEW_TIME_MARGIN_MS = 60_000;
export const REVIEW_TIME_MAX_MS = 20 * 60_000;
/** Parts in a row without a usable answer that end the review: a model that never answers costs this many. */
export const REVIEW_FAILED_PARTS_LIMIT = 3;
export const REVIEW_NOTE_MAX_CHARS = 300;
export const REVIEW_SUGGESTION_MAX_CHARS = 500;
export const REVIEW_MAX_GLOSSARY_TERMS = 50;
/** Room for the reply: a sparse flag list, and a thinking model's reasoning before it. */
const REVIEW_MAX_OUTPUT_TOKENS = 4000;
/** The share of a known window the reply may take, so a 4k window keeps 3k for the request. */
const REVIEW_OUTPUT_SHARE = 0.25;
/** The share of the request the file's notes may fill, and their cap when the window is unknown. */
const REVIEW_NOTES_SHARE = 0.3;
const REVIEW_NOTES_MAX_TOKENS = 1500;
/** The estimate counts four Latin characters a token; a tokenizer may count more. */
const REVIEW_ESTIMATE_MARGIN = 0.9;
export const REVIEW_REQUEST: JsonRequest = {
  system: "You check subtitle translations for meaning errors. You answer with JSON only.",
  maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
};

const ISSUE_GUIDE: Record<ReviewIssue, string> = {
  meaning:
    "the translation says something the source does not, including a wrong speaker, gender or tense where the source makes it clear",
  omission: "the translation leaves out meaning the source has",
  addition: "the translation adds meaning the source does not have",
  name_or_number:
    "a name, number, date or unit means a different person, place, thing or amount than the source's. The same name written in another script or in its usual form, such as katakana for kanji or a standard Chinese rendering, is not an error",
  untranslated: "the line is left in the wrong language",
  other: "any other error that changes what the line means",
};

export interface ReviewLine {
  source: string;
  translation: string;
  keptSource: boolean;
}

export interface ReviewContext {
  sourceLang?: string;
  targetLang: string;
  notes: string;
  glossary: GlossaryEntry[];
  /** The translation prompt the user wrote, when they wrote one, so the review knows the style asked for. */
  instructions?: string;
  /** The smallest context window among the job's connections, in tokens, when a probe found one. */
  contextTokens?: number | null;
}

export interface ReviewProgress {
  /** Cues the review has gone past, whether it could check them or not. */
  done: number;
  flags: ReviewFlag[];
  /** Lines it went past without a usable answer, and why the last of them got none. */
  missed?: { lines: number; reason: ReviewSkip };
  /** Where those lines are. */
  unread?: UnreadLines;
}

export interface ReviewProposal {
  flags: ReviewFlag[];
  rejected: number;
  gap?: ReviewGap;
  /** Where the gap's lines are. */
  unread: UnreadLines;
}

/** What one request may hold: its prompt, the file's notes inside it, and the reply. */
interface ReviewBudget {
  promptTokens: number | null;
  notesTokens: number;
  outputTokens: number;
}

function reviewBudget(contextTokens: number | null | undefined): ReviewBudget {
  if (!contextTokens) {
    return { promptTokens: null, notesTokens: REVIEW_NOTES_MAX_TOKENS, outputTokens: REVIEW_MAX_OUTPUT_TOKENS };
  }
  const outputTokens = Math.min(REVIEW_MAX_OUTPUT_TOKENS, Math.floor(contextTokens * REVIEW_OUTPUT_SHARE));
  const promptTokens = Math.floor((contextTokens - outputTokens) * REVIEW_ESTIMATE_MARGIN);
  const notesTokens = Math.min(REVIEW_NOTES_MAX_TOKENS, Math.floor(promptTokens * REVIEW_NOTES_SHARE));
  return { promptTokens, notesTokens, outputTokens };
}

type BatchAnswer =
  | { kind: "answered"; flags: ReviewFlag[]; rejected: number }
  | { kind: "unanswered"; reason: ReviewSkip }
  | { kind: "overflow"; contextTokens: number | null };

const isReviewable = (line: ReviewLine): boolean => Boolean(line.source.trim() && line.translation.trim());
const countReviewable = (lines: readonly ReviewLine[], start: number, end: number) =>
  lines.slice(start, end).filter(isReviewable).length;

export function reviewTimeLimitMs(lines: number, requestTimeoutMs: number): number {
  const floor = requestTimeoutMs + REVIEW_TIME_MARGIN_MS;
  return Math.min(Math.max(REVIEW_TIME_MAX_MS, floor), Math.max(floor, lines * REVIEW_TIME_PER_LINE_MS));
}

/**
 * Reviews the lines from `progress.done` on, a batch at a time, each sized to
 * the model's window. A batch without a usable answer is left out and the
 * review goes on; one the server finds too long is sent again with fewer
 * lines, and a single line that still does not fit is left out, after which
 * batches go back to the size they had before that line. The review ends
 * early when no connection can be reached, when `deadline` aborts (the request
 * in flight with it), or after REVIEW_FAILED_PARTS_LIMIT batches in a row left out.
 */
export async function proposeReview(
  lines: readonly ReviewLine[],
  context: ReviewContext,
  ask: JsonAsk,
  progress: ReviewProgress,
  onBatch: (progress: ReviewProgress) => void,
  deadline?: AbortSignal,
): Promise<ReviewProposal> {
  const flags = [...progress.flags];
  let { missed } = progress;
  const unread = [...(progress.unread ?? [])];
  let rejected = 0;
  let budget = reviewBudget(context.contextTokens);
  let cap = REVIEW_BATCH_CUES;
  /** The size batches had before an overflow made them smaller, until the batch that overflowed is behind. */
  let narrowed: { cap: number; until: number } | null = null;
  let failedInARow = 0;
  const leaveOut = (start: number, end: number, reason: ReviewSkip) => {
    const count = countReviewable(lines, start, end);
    if (count === 0) return;
    missed = { lines: (missed?.lines ?? 0) + count, reason };
    unread.push([start, end]);
  };
  for (let start = progress.done; start < lines.length; ) {
    if (deadline?.aborted) {
      leaveOut(start, lines.length, "out_of_time");
      break;
    }
    const end = batchEnd(lines, start, Math.min(start + cap, lines.length), context, budget);
    let answer = await reviewBatch(lines, start, end, context, budget, ask, deadline);
    if (answer?.kind === "overflow") {
      const named = answer.contextTokens ? reviewBudget(answer.contextTokens) : null;
      if (named && (budget.promptTokens === null || (named.promptTokens ?? 0) < budget.promptTokens)) {
        budget = named;
        continue;
      }
      if (end - start > 1) {
        narrowed ??= { cap, until: end };
        cap = Math.ceil((end - start) / 2);
        continue;
      }
      answer = { kind: "unanswered", reason: "too_long" };
      // One line was too long, not the batches before it.
      if (narrowed) cap = narrowed.cap;
      narrowed = null;
    }
    if (answer?.kind === "answered") {
      flags.push(...answer.flags);
      rejected += answer.rejected;
      failedInARow = 0;
    } else if (answer) {
      leaveOut(start, end, answer.reason);
      const final = answer.reason === "unreachable" || answer.reason === "out_of_time";
      if (final || ++failedInARow >= REVIEW_FAILED_PARTS_LIMIT) {
        leaveOut(end, lines.length, answer.reason);
        break;
      }
    }
    start = end;
    if (narrowed && start >= narrowed.until) narrowed = null;
    onBatch({ done: end, flags: [...flags], ...(missed && { missed, unread: [...unread] }) });
  }
  const of = countReviewable(lines, 0, lines.length);
  return { flags, rejected, ...(missed && { gap: { ...missed, of } }), unread };
}

/** The end of the batch from `start`: at most `limit`, and short enough to fit the budget, one line at least. */
function batchEnd(
  lines: readonly ReviewLine[],
  start: number,
  limit: number,
  context: ReviewContext,
  budget: ReviewBudget,
): number {
  let end = limit;
  if (budget.promptTokens === null) return end;
  const tokens = (to: number) =>
    estimateTokens(REVIEW_REQUEST.system) + estimateTokens(buildReviewPrompt(lines, start, to, context, budget));
  while (end - start > 1 && tokens(end) > budget.promptTokens) end--;
  return end;
}

/** Asks for one batch's flags; undefined when the batch has no line to review. */
async function reviewBatch(
  lines: readonly ReviewLine[],
  start: number,
  end: number,
  context: ReviewContext,
  budget: ReviewBudget,
  ask: JsonAsk,
  deadline: AbortSignal | undefined,
): Promise<BatchAnswer | undefined> {
  if (countReviewable(lines, start, end) === 0) return undefined;
  const prompt = buildReviewPrompt(lines, start, end, context, budget);
  for (let attempt = 0; attempt <= REVIEW_RETRIES; attempt++) {
    let reply: string | null;
    try {
      reply = await ask(prompt, attempt * REVIEW_RETRY_TEMPERATURE_STEP, budget.outputTokens);
    } catch (error) {
      if (deadline?.aborted) return { kind: "unanswered", reason: "out_of_time" };
      if (error instanceof ContextOverflowError) return { kind: "overflow", contextTokens: error.contextTokens };
      if (isAbort(error)) throw error;
      return { kind: "unanswered", reason: "unreachable" };
    }
    if (reply === null) return { kind: "unanswered", reason: "no_answer" };
    const accepted = acceptFlags(reply, lines, start, end);
    if (accepted) return { kind: "answered", ...accepted };
  }
  return { kind: "unanswered", reason: "no_answer" };
}

export function buildReviewPrompt(
  lines: readonly ReviewLine[],
  start: number,
  end: number,
  context: ReviewContext,
  budget: Pick<ReviewBudget, "notesTokens"> = reviewBudget(context.contextTokens),
): string {
  const reviewed = [];
  for (let i = start; i < end; i++) {
    if (isReviewable(lines[i]))
      reviewed.push({ index: i + 1, source: lines[i].source, translation: lines[i].translation });
  }
  const cut = (text: string) => Array.from(text).slice(0, REVIEW_CONTEXT_MAX_CHARS).join("");
  const pair = ({ source, translation }: ReviewLine) => ({ source: cut(source), translation: cut(translation) });
  const payload = {
    before: lines.slice(Math.max(0, start - REVIEW_CONTEXT_CUES), start).map(pair),
    lines: reviewed,
    after: lines.slice(end, end + REVIEW_CONTEXT_CUES).map(pair),
  };
  const notes = cutNotes(context.notes, budget.notesTokens);
  const terms = scanForGlossaryTerms(reviewed.map((line) => line.source).join("\n"), context.glossary).slice(
    0,
    REVIEW_MAX_GLOSSARY_TERMS,
  );
  const target = context.targetLang;
  return [
    `These subtitle lines were translated ${context.sourceLang ? `from ${context.sourceLang} ` : ""}into ${target}. Check each translation against its source and flag only errors of meaning.`,
    context.instructions && `The translator was told:\n${context.instructions}`,
    notes && `Notes on this file:\n${notes}`,
    terms.length > 0 &&
      `Agreed translations of names and terms:\n${terms.map((entry) => `- ${entry.term} -> ${entry.translation}`).join("\n")}`,
    `Give each flagged line one of these issues:\n${REVIEW_ISSUES.map((issue) => `- "${issue}": ${ISSUE_GUIDE[issue]}.`).join("\n")}`,
    "Do not flag style, wording, word order or punctuation that keeps the meaning. A line condensed for reading, with fillers, repetitions or honorifics dropped, is not an omission. A subject or object the source leaves implied and the translation names is not an addition. Words moved to the next or previous line, when a sentence runs over two lines, are neither. When unsure, do not flag.",
    '"before" and "after" are there to read only. Check only "lines".',
    'Answer with JSON only. List only the lines with an error, in this form: {"flags": [{"index": 12, "issue": "meaning", "note": "...", "suggestion": "..."}]}. Answer {"flags": []} when nothing is wrong.',
    `"note" says what is wrong in one short sentence in ${target}. "suggestion" is the whole corrected translation of the line. Keep its line breaks and tags such as <i>, {\\an8} and \\N exactly as they are.`,
    JSON.stringify(payload, null, 1),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** A glossary entry of the analysis or the series glossary, and the headings over them. */
const GLOSSARY_LINE = /^\s*-.*\bterm\s*:|^\s*(\[Series Glossary\]|#+.*Glossary)\s*$/i;
/** An analysis entry for a person, whose description says who they are, so the review can check 他 and 她. */
const CHARACTER_LINE = /\bcategory\s*:\s*person\b/i;

/**
 * The notes cut to `maxTokens`: glossary entries go first, since each request
 * carries the terms its lines use, so the summary and the characters stay;
 * then whole lines from the end.
 */
function cutNotes(notes: string, maxTokens: number): string {
  const text = notes.trim();
  if (estimateTokens(text) <= maxTokens) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    if (GLOSSARY_LINE.test(line) && !CHARACTER_LINE.test(line)) continue;
    used += estimateTokens(line) + 1;
    if (used > maxTokens) break;
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function acceptFlags(
  reply: string,
  lines: readonly ReviewLine[],
  start: number,
  end: number,
): Pick<ReviewProposal, "flags" | "rejected"> | null {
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

function readSuggestion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw.replace(/\r\n?/g, "\n");
  return text.trim() && text.length <= REVIEW_SUGGESTION_MAX_CHARS ? text : undefined;
}

export interface SuggestionGuard {
  /** The output file's extension, which decides what a cue may hold. */
  ext: string;
  outputRules: readonly CompiledCorrection[];
  isUntranslated(source: string, text: string): boolean;
}

/**
 * Each flag's suggestion after the output rules, kept only when it may replace
 * its line: fix mode then writes it, and flag mode offers it to Apply. Any other
 * suggestion is dropped and its flag keeps the note alone.
 */
export function settleSuggestions(
  flags: readonly ReviewFlag[],
  lines: readonly ReviewLine[],
  mode: ActiveReviewMode,
  guard: SuggestionGuard,
): ReviewFlag[] {
  return flags.map((flag) => {
    if (flag.suggestion === undefined) return flag;
    const { suggestion: _, ...note } = flag;
    const line = lines[flag.index - 1];
    const [suggestion] = correctTexts([flag.suggestion], guard.outputRules).texts;
    const usable =
      suggestion.trim() !== line.translation.trim() &&
      !isBlankCueText(suggestion, guard.ext) &&
      isSafeReplacement(line.translation, suggestion, guard.ext) &&
      !guard.isUntranslated(line.source, suggestion);
    return usable ? { ...note, suggestion, applied: mode === "fix" } : note;
  });
}

/**
 * Whether `text` may stand in for the cue text `original` in an `ext` file: the
 * same line breaks (ASS `\N` included), written as the cue editor would save
 * it, the same tags in the same order, and shown as written.
 */
export function isSafeReplacement(original: string, text: string, ext: string): boolean {
  const edit = cueTextForEdit(text, ext);
  return (
    lineBreaks(text) === lineBreaks(original) &&
    "text" in edit &&
    edit.text === text &&
    markup(text) === markup(original) &&
    showsAsWritten(text, ext)
  );
}

/** SRT and HTML tags and ASS override blocks, in order. */
const MARKUP = /<[^>]*>|\{[^}]*\}/g;
const markup = (text: string) => JSON.stringify(text.match(MARKUP) ?? []);
/**
 * Characters that change how a line shows and do not show themselves: controls,
 * bidi embeddings and overrides, annotation marks, tag characters and a lone
 * surrogate. Marks and joiners that right-to-left text needs are not among them,
 * nor the tag characters of an emoji tag sequence (see EMOJI_TAG_SEQUENCE).
 */
const GARBLING =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what a suggestion must not hold
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2028\u2029\ufeff\ufff9-\ufffb\ud800-\udfff\u{e0000}-\u{e007f}]/u;

/** A black flag, tag characters and a cancel tag: the flags of England, Scotland and Wales. */
const EMOJI_TAG_SEQUENCE = /\u{1f3f4}[\u{e0020}-\u{e007e}]+\u{e007f}/gu;

/** No garbling character, every bidi isolate closed in order, and in ASS no brace outside an override block. */
function showsAsWritten(text: string, ext: string): boolean {
  if (GARBLING.test(text.replace(EMOJI_TAG_SEQUENCE, "\u{1f3f4}"))) return false;
  let isolates = 0;
  for (const char of text) {
    if (char >= "\u2066" && char <= "\u2068") isolates++;
    else if (char === "\u2069" && --isolates < 0) return false;
  }
  return isolates === 0 && !(["ass", "ssa"].includes(ext) && /[{}]/.test(text.replace(MARKUP, "")));
}

export function reviewKey(mode: ActiveReviewMode, lines: readonly ReviewLine[]): string {
  const hash = createHash("sha256").update(mode);
  lines.forEach((line, i) => {
    if (isReviewable(line)) hash.update(JSON.stringify([i + 1, line.source, line.translation, line.keptSource]));
  });
  return hash.digest("hex");
}
