import type { ReasoningOutput } from "ai";

// ── Secret/snippet helpers ───────────────────────────────────────────────────

export function sanitizeSecrets(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1***")
    .replace(/("api[_-]?key"\s*:\s*")[^"]+("?)/gi, "$1***$2");
}

export function truncate(text: string, max = 600): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

export function toSnippet(value: unknown, max = 600): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return truncate(sanitizeSecrets(value), max);
  try {
    return truncate(sanitizeSecrets(JSON.stringify(value)), max);
  } catch {
    return truncate(String(value), max);
  }
}

// ── JSON / reasoning extraction helpers ──────────────────────────────────────

/** Extract plain text from AI SDK reasoning output (may be string or ReasoningOutput[]). */
export function extractReasoningText(reasoning: string | ReasoningOutput[] | undefined): string {
  if (!reasoning) return "";
  if (typeof reasoning === "string") return reasoning;
  return reasoning.map((r) => ("text" in r ? r.text : "")).join("");
}

export function tryJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function extractJsonFromText(value: string): unknown {
  const direct = tryJsonParse(value);
  if (direct != null) return direct;

  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    const parsedFence = tryJsonParse(fenced[1].trim());
    if (parsedFence != null) return parsedFence;
  }

  const startObj = value.indexOf("{");
  const endObj = value.lastIndexOf("}");
  if (startObj >= 0 && endObj > startObj) {
    const maybeObj = value.slice(startObj, endObj + 1);
    const parsedObj = tryJsonParse(maybeObj);
    if (parsedObj != null) return parsedObj;
  }

  const startArr = value.indexOf("[");
  const endArr = value.lastIndexOf("]");
  if (startArr >= 0 && endArr > startArr) {
    const maybeArr = value.slice(startArr, endArr + 1);
    const parsedArr = tryJsonParse(maybeArr);
    if (parsedArr != null) return parsedArr;
  }

  return null;
}

export function stripMarkdownFences(value: string): string {
  const trimmed = value.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) return fenced[1].trim();
  return trimmed;
}

export function coerceTranslatedArray(parsed: unknown): string[] | null {
  if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const candidates = [obj.translated, obj.result, obj.results, obj.translations];
    for (const value of candidates) {
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        return value as string[];
      }
    }
  }
  return null;
}

function coerceSingleTranslation(parsed: unknown, rawText: string): string | null {
  if (typeof parsed === "string" && parsed.trim()) return parsed.trim();
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const candidates = [obj.result, obj.translated, obj.translation, obj.text];
    for (const value of candidates) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }

  const cleaned = stripMarkdownFences(rawText);
  if (!cleaned) return null;

  const quoted = cleaned.match(/^"([\s\S]*)"$/);
  if (quoted?.[1]) return quoted[1].trim();

  // If cleaned text is very long it's a reasoning trace, not a translation.
  // Return null so the caller falls through to the plain-text generateText fallback.
  if (cleaned.length > 400) return null;

  return cleaned;
}

/**
 * Extract the final translation answer from a reasoning/thinking trace.
 * Reasoning models write long chain-of-thought before settling on a final answer.
 * We look for the last clean quoted string (「...」 or "...") or the last
 * non-meta line (not starting with *, -, Let, Wait, Note, Option, #).
 * Returns null if no clean answer is found, or if the text has no meta lines at
 * all: that is a plain reply, and its quotes and line breaks belong to the
 * translation (caller falls through to text fallback).
 */
function extractFinalAnswerFromReasoning(reasoning: string): string | null {
  if (!reasoning || reasoning.length < 2) return null;

  const lines = reasoning
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // A leading "-" is also the subtitle dialogue dash, so on its own it is no
  // evidence of a trace; it only counts as a meta line once a trace is detected.
  if (!lines.some((line) => isReasoningMetaLine(line) && !line.startsWith("-"))) return null;

  // Try last 「...」 or "..." quoted block
  const quotedMatches = [...reasoning.matchAll(/[「"]([^「」""]{1,300})[」"]/g)];
  if (quotedMatches.length > 0) {
    const last = quotedMatches[quotedMatches.length - 1][1].trim();
    if (last && last.length >= 1 && last.length <= 300) return last;
  }

  // Try last non-meta line that looks like a translation (contains CJK or is short)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (isReasoningMetaLine(line)) continue;
    // Must be reasonably short (subtitle line)
    if (line.length > 300 || line.length < 1) continue;
    return line;
  }

  return null;
}

function isReasoningMetaLine(line: string): boolean {
  return (
    /^[*\-#>]/.test(line) ||
    /^(let'?s|wait\b|note:|option \d|actually|final\b|refin|translat|source|input|context|glossary|target)/i.test(line)
  );
}

const THINK_CLOSE = /<\/think(?:ing)?>/i;
const THINK_OPEN = /<think(?:ing)?>/i;
/** A heading some models put above the translation: "Translation:", "**Final answer:**". */
const ANSWER_HEADING = /^[\s*#]*(?:final\s+)?(?:translation|translated (?:text|line|subtitle)|answer)\s*[::][\s*]*\n/i;

/**
 * The translation in a single-line reply, or null when it holds none. Only a
 * model's own notes are searched for a final answer: text from its reasoning,
 * an unclosed think block, or a reply too long to be a subtitle line. In any
 * other reply a line that opens with "Wait", ">>" or "#" is part of the
 * translation, so the reply is kept whole.
 */
export function singleTranslationFrom(text: string, fromReasoning: boolean): string | null {
  // A closed think block ends the notes; the reply is what follows it.
  const afterThinking = text.split(THINK_CLOSE);
  const reply = afterThinking[afterThinking.length - 1];
  const isNotes = (fromReasoning && afterThinking.length === 1) || THINK_OPEN.test(reply);
  if (isNotes) {
    return extractFinalAnswerFromReasoning(reply) ?? coerceSingleTranslation(extractJsonFromText(reply), reply);
  }
  const line = reply.replace(ANSWER_HEADING, "");
  return coerceSingleTranslation(extractJsonFromText(line), line) ?? extractFinalAnswerFromReasoning(line);
}

/**
 * Extract translations from Gemma-style numbered reasoning output.
 * Gemma writes: 1. "source" -> 翻譯  or  1.  翻譯
 * Returns array in order, or null if pattern not found.
 */
export function extractNumberedTranslations(text: string, expectedCount: number): string[] | null {
  // Match patterns like: 1. "..." -> 翻譯  or  1. 翻譯  or  1.  翻譯
  const lines = text.split("\n");
  const results: Map<number, string> = new Map();

  for (const line of lines) {
    // Pattern: N. "source" -> translation   OR   N. translation
    const arrowMatch = line.match(/^\s*(\d+)\.\s+(?:"[^"]*"\s*->\s*)(.+)$/);
    if (arrowMatch) {
      const idx = parseInt(arrowMatch[1], 10);
      const val = arrowMatch[2].replace(/^\s*["「]|["」]\s*$/g, "").trim();
      if (val) results.set(idx, val);
      continue;
    }
    // Pattern: N. translation (no arrow, no source quoted)
    const simpleMatch = line.match(/^\s*(\d+)\.\s+([^"*-].+)$/);
    if (simpleMatch) {
      const idx = parseInt(simpleMatch[1], 10);
      const val = simpleMatch[2].replace(/^\s*["「]|["」]\s*$/g, "").trim();
      // Skip meta lines
      if (val && !/^(Note:|Wait,|Looking|Actually|However|Correct|Let'?s|Refin|Source:|Target:|Input:)/.test(val)) {
        if (!results.has(idx)) results.set(idx, val);
      }
    }
  }

  if (results.size !== expectedCount) return null;
  const translations: string[] = [];
  for (let index = 1; index <= expectedCount; index++) {
    const translation = results.get(index);
    if (translation === undefined) return null;
    translations.push(translation);
  }
  return translations;
}
