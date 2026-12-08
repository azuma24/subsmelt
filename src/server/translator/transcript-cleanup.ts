import type { ResolvedConnection } from "../connections.js";
import type { TokenUsage } from "./ai-client.js";
import { isAbort } from "./chunk-translator.js";
import type { ConnectionHealth } from "./connection-health.js";
import { askConnection } from "./correction-check.js";
import type { CueEdit } from "./cue-edits.js";
import { extractJsonFromText } from "./text-coercion.js";
import { throwWhenEveryConnectionIsDown } from "./translation-job.js";

/**
 * Transcript cleanup: before a Whisper transcript is translated, the LLM reads
 * it in batches, with a few cues on each side for context, and names the cues
 * whose text it would fix (misheard words, names, homophones, punctuation).
 * Only a small change to one cue's text is taken, with the cue's line count
 * kept; a bigger change, a cue outside the batch, or a reply that is not an
 * edit list keeps that batch as Whisper wrote it. Cue count and timings never
 * move, because an edit is text only.
 */

export const CLEANUP_BATCH_CUES = 50;
export const CLEANUP_CONTEXT_CUES = 3;
/** Share of a cue's characters an edit may change, so the model cannot rewrite or translate a line. */
export const MAX_EDIT_SHARE = 0.4;
/** Characters any edit may change however short its cue, so "yeah" can become "Yeah." */
export const MIN_EDIT_ALLOWANCE = 4;
/** Spelling hints sent at most. */
export const MAX_HINT_TERMS = 100;
const CLEANUP_MAX_OUTPUT_TOKENS = 4000;
const CLEANUP_SYSTEM_PROMPT = "You correct speech-recognition errors in subtitles. You answer with JSON only.";

export interface CleanupOptions {
  /** The transcript's language, when the task names one. */
  language?: string;
  /** Names and terms spelled as they should be. */
  hints: readonly string[];
}

export interface CleanupProposal {
  edits: CueEdit[];
  /** Edits a reply asked for that a cleanup may not make. */
  rejected: number;
  /** Batches whose request failed or whose reply was not an edit list. */
  failedBatches: number;
}

/** Sends one prompt; resolves null when no connection could answer it, and throws to end the pass. */
export type CleanupAsk = (prompt: string) => Promise<string | null>;

export async function proposeCleanup(
  texts: readonly string[],
  options: CleanupOptions,
  ask: CleanupAsk,
): Promise<CleanupProposal> {
  const proposal: CleanupProposal = { edits: [], rejected: 0, failedBatches: 0 };
  for (let start = 0; start < texts.length; start += CLEANUP_BATCH_CUES) {
    const end = Math.min(start + CLEANUP_BATCH_CUES, texts.length);
    if (!texts.slice(start, end).some((text) => text.trim())) continue;
    const reply = await ask(buildCleanupPrompt(texts, start, end, options));
    const accepted = reply === null ? null : acceptEdits(reply, texts, start, end);
    if (!accepted) {
      proposal.failedBatches++;
      continue;
    }
    proposal.edits.push(...accepted.edits);
    proposal.rejected += accepted.rejected;
  }
  return proposal;
}

/** The prompt for cues `start` to `end - 1`. */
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

/** The edits of `reply` a cleanup may make to cues `start` to `end - 1`; null when the reply is not an edit list. */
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
      if (isSmallFix(texts[position], edit.text)) edits.set(edit.index, edit.text);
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

/** A fix a cleanup may make: the same line count, no empty or timing line, and a change small for the line's length. */
export function isSmallFix(original: string, edited: string): boolean {
  if (!original.trim()) return false;
  const lines = edited.split("\n");
  if (lines.length !== original.split("\n").length) return false;
  if (lines.some((line) => !line.trim() || line.includes("-->"))) return false;
  const allowance = Math.max(MIN_EDIT_ALLOWANCE, Math.ceil(original.length * MAX_EDIT_SHARE));
  return Math.abs(edited.length - original.length) <= allowance && editDistance(original, edited) <= allowance;
}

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

/** The job's connections as the cleanup uses them; see createCleanupAsk. */
export interface CleanupLlm {
  readonly connections: ResolvedConnection[];
  readonly health: ConnectionHealth;
  readonly signal: AbortSignal;
  readonly requestTimeoutMs?: number;
  /** `order` with connections busy with a transcription moved to the back. */
  idleFirst(order: ResolvedConnection[]): ResolvedConnection[];
  onUsage(conn: ResolvedConnection, usage: TokenUsage): void;
  onConnectionError(conn: ResolvedConnection, error: unknown): void;
}

/**
 * Asks each batch of the first connection that answers, in order. A batch no
 * connection answers resolves null and stays as transcribed, unless every
 * connection is down: the job then waits for one, as translation does.
 */
export function createCleanupAsk(llm: CleanupLlm): CleanupAsk {
  let failure: unknown;
  return async (prompt) => {
    for (const conn of llm.idleFirst(llm.health.live(llm.connections))) {
      if (llm.health.isUnavailable(conn.id)) continue;
      try {
        const ask = askConnection(conn, {
          abortSignal: llm.signal,
          requestTimeoutMs: llm.requestTimeoutMs,
          onUsage: (usage) => llm.onUsage(conn, usage),
          system: CLEANUP_SYSTEM_PROMPT,
          maxOutputTokens: CLEANUP_MAX_OUTPUT_TOKENS,
        });
        const reply = await llm.health.withConnection(conn, () => ask(prompt), llm.signal);
        llm.health.noteSuccess(conn);
        return reply;
      } catch (error) {
        if (isAbort(error)) throw error;
        llm.health.noteFailure(conn, error);
        llm.onConnectionError(conn, error);
        failure = error;
      }
    }
    if (failure) throwWhenEveryConnectionIsDown(llm, failure);
    return null;
  };
}
