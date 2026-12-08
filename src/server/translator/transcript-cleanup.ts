import type { CueEdit } from "./cue-edits.js";
import type { JsonAsk, JsonRequest } from "./json-ask.js";
import { extractJsonFromText } from "./text-coercion.js";

export const CLEANUP_BATCH_CUES = 50;
export const CLEANUP_CONTEXT_CUES = 3;
export const CLEANUP_RETRIES = 2;
// Each retry asks at a higher temperature, so a server that answers the same
// request the same way does not repeat a reply that was not an edit list.
const CLEANUP_RETRY_TEMPERATURE_STEP = 0.2;
// An edit may change this share of a cue's characters, rounded down, so the model
// cannot rewrite or translate a line, and at least MIN_EDIT_ALLOWANCE, so "teh" can
// become "the". A Chinese, Japanese or Korean character is a word or a syllable, so
// the floor there is MIN_EDIT_ALLOWANCE_CJK. An edit always changes fewer characters
// than the line has, so a short line is never replaced whole, and case is free.
export const MAX_EDIT_SHARE = 0.4;
export const MIN_EDIT_ALLOWANCE = 2;
export const MIN_EDIT_ALLOWANCE_CJK = 1;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// A newline in SRT and WebVTT; \N (hard) and \n (soft) in ASS.
const LINE_BREAK = /\n|\\[Nn]/g;
export const MAX_HINT_TERMS = 100;
export const CLEANUP_REQUEST: JsonRequest = {
  system: "You correct speech-recognition errors in subtitles. You answer with JSON only.",
  maxOutputTokens: 4000,
};

export interface CleanupOptions {
  language?: string;
  hints: readonly string[];
}

export interface CleanupProposal {
  edits: CueEdit[];
  rejected: number;
}

export async function proposeCleanup(
  texts: readonly string[],
  options: CleanupOptions,
  ask: JsonAsk,
): Promise<CleanupProposal | null> {
  const proposal: CleanupProposal = { edits: [], rejected: 0 };
  for (let start = 0; start < texts.length; start += CLEANUP_BATCH_CUES) {
    const end = Math.min(start + CLEANUP_BATCH_CUES, texts.length);
    if (!texts.slice(start, end).some((text) => text.trim())) continue;
    const prompt = buildCleanupPrompt(texts, start, end, options);
    let accepted: CleanupProposal | null = null;
    for (let attempt = 0; !accepted && attempt <= CLEANUP_RETRIES; attempt++) {
      const reply = await ask(prompt, attempt * CLEANUP_RETRY_TEMPERATURE_STEP);
      if (reply === null) return null;
      accepted = acceptEdits(reply, texts, start, end);
    }
    if (!accepted) return null;
    proposal.edits.push(...accepted.edits);
    proposal.rejected += accepted.rejected;
  }
  return proposal;
}

export function buildCleanupPrompt(
  texts: readonly string[],
  start: number,
  end: number,
  { language, hints }: CleanupOptions,
): string {
  const lines: CueEdit[] = [];
  for (let i = start; i < end; i++) if (texts[i].trim()) lines.push({ index: i + 1, text: texts[i] });
  const payload = {
    before: texts.slice(Math.max(0, start - CLEANUP_CONTEXT_CUES), start),
    lines,
    after: texts.slice(end, end + CLEANUP_CONTEXT_CUES),
  };
  const terms = hints.slice(0, MAX_HINT_TERMS);
  return [
    `These subtitle lines were transcribed by speech recognition${language ? ` from ${language}` : ""}. Fix only clear recognition mistakes: misheard words, misspelled names and terms, wrong homophones, and missing or wrong punctuation and capitals.`,
    "Keep each line in its language and its wording. Never translate, rephrase, shorten, merge or split a line, and keep the line breaks inside it.",
    terms.length ? `Names and terms spelled correctly: ${terms.join(", ")}.` : "",
    '"before" and "after" are there to read only. Change only "lines".',
    'Answer with JSON only. List only the lines you changed, each with its whole corrected text, in this form: {"edits": [{"index": 12, "text": "..."}]}. Answer {"edits": []} when nothing needs a fix.',
    JSON.stringify(payload, null, 1),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function acceptEdits(
  reply: string,
  texts: readonly string[],
  start: number,
  end: number,
): { edits: CueEdit[]; rejected: number } | null {
  const list = editList(extractJsonFromText(reply));
  if (!list) return null;
  const edits = new Map<number, string>();
  let rejected = 0;
  for (const entry of list) {
    const edit = readEdit(entry);
    const position = edit ? edit.index - 1 : -1;
    if (!edit || position < start || position >= end || edits.has(edit.index)) {
      rejected++;
    } else if (edit.text.trim() !== texts[position].trim()) {
      if (isAllowedFix(texts[position], edit.text)) edits.set(edit.index, edit.text);
      else rejected++;
    }
  }
  return { edits: [...edits].map(([index, text]) => ({ index, text })), rejected };
}

function editList(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  const edits = parsed && typeof parsed === "object" ? (parsed as { edits?: unknown }).edits : undefined;
  return Array.isArray(edits) ? edits : null;
}

function readEdit(entry: unknown): CueEdit | null {
  if (!entry || typeof entry !== "object") return null;
  const { index, text } = entry as { index?: unknown; text?: unknown };
  if (typeof index !== "number" || !Number.isInteger(index) || typeof text !== "string") return null;
  return { index, text: text.replace(/\r\n?/g, "\n") };
}

/** The same line breaks in the same order, no empty line between them, and no timing line. */
export function keepsLineStructure(original: string, edited: string): boolean {
  return (
    lineBreaks(edited) === lineBreaks(original) &&
    !edited.split(LINE_BREAK).some((line) => !line.trim() || line.includes("-->"))
  );
}

export function isAllowedFix(original: string, edited: string): boolean {
  if (!original.trim() || !keepsLineStructure(original, edited)) return false;
  const allowance = editAllowance(original);
  return (
    Math.abs(edited.length - original.length) <= allowance &&
    editDistance(original.toLowerCase(), edited.toLowerCase()) <= allowance
  );
}

function editAllowance(line: string): number {
  const floor = CJK.test(line) ? MIN_EDIT_ALLOWANCE_CJK : MIN_EDIT_ALLOWANCE;
  return Math.min(line.length - 1, Math.max(floor, Math.floor(line.length * MAX_EDIT_SHARE)));
}

/** The line's breaks in order, so an edit can neither merge, split nor swap the kind of a line. */
const lineBreaks = (text: string) => (text.match(LINE_BREAK) ?? []).join("");

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}
