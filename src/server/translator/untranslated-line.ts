import { languageKey } from "../youtube/subtitle-routes.js";
import { UNTRANSLATED_RETRY } from "./fallback-policy.js";

/** Scripts a letter is sorted into, as ISO 15924 codes, which Unicode script properties accept. */
const SCRIPTS = [
  "Latn",
  "Cyrl",
  "Grek",
  "Armn",
  "Geor",
  "Hebr",
  "Arab",
  "Thaa",
  "Syrc",
  "Deva",
  "Beng",
  "Guru",
  "Gujr",
  "Orya",
  "Taml",
  "Telu",
  "Knda",
  "Mlym",
  "Sinh",
  "Thai",
  "Laoo",
  "Khmr",
  "Mymr",
  "Tibt",
  "Ethi",
  "Mong",
  "Tfng",
  "Hang",
  "Hira",
  "Kana",
  "Bopo",
  "Hani",
] as const;
type Script = (typeof SCRIPTS)[number];

const SCRIPT_PATTERNS = SCRIPTS.map((script) => [script, new RegExp(`\\p{Script=${script}}`, "u")] as const);

/** ISO 15924 codes that name a writing system of several Unicode scripts. */
const SCRIPT_MIXES: Record<string, Script[]> = {
  Hant: ["Hani", "Bopo"],
  Hans: ["Hani"],
  Jpan: ["Hani", "Hira", "Kana"],
  Kore: ["Hang", "Hani"],
};

const LETTER = /\p{L}/u;
const MUSIC = /[♩♪♫♬🎵🎶]/u;
/** Links, and the markup of a subtitle: SRT and HTML tags, ASS override blocks and line breaks. */
const NOT_SPOKEN = /\b(?:https?:\/\/|www\.)\S+|\S+@\S+\.\S+|<[^>]*>|\{[^}]*\}|\\[Nnh]/giu;

/** A target named as written in Latin letters: "Serbian (Latin)", "Hindi (Romanized)", "Japanese (romaji)", sr-Latn. */
const LATIN_TARGET = /\b(?:latin|latn|romani[sz](?:ed|ation)|r[oō]maji|pinyin)\b/iu;

/** The scripts a language is written in, from CLDR's likely script for it; null when it is not a known language. */
function scriptsOf(language: string): ReadonlySet<Script> | null {
  if (LATIN_TARGET.test(language)) return new Set(["Latn"]);
  let script: string | undefined;
  try {
    script = new Intl.Locale(languageKey(language)).maximize().script;
  } catch {
    return null;
  }
  if (!script) return null;
  const scripts = SCRIPT_MIXES[script] ?? SCRIPTS.filter((known) => known === script);
  return scripts.length > 0 ? new Set(scripts) : null;
}

/** Each letter's script; a letter of a script not in SCRIPTS, or shared by several (Common), is left out. */
function letterScripts(text: string): Script[] {
  const scripts: Script[] = [];
  for (const char of text) {
    if (!LETTER.test(char)) continue;
    const script = SCRIPT_PATTERNS.find(([, pattern]) => pattern.test(char))?.[0];
    if (script) scripts.push(script);
  }
  return scripts;
}

const share = (scripts: Script[], within: ReadonlySet<Script>) =>
  scripts.length === 0 ? 0 : scripts.filter((script) => within.has(script)).length / scripts.length;

/** The line as compared for equality: case, punctuation, symbols and spacing set aside. */
const comparable = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** The space-separated words of a line that hold a letter. */
const wordsOf = (text: string) => text.split(/\s+/).filter((word) => LETTER.test(word));

/**
 * Every word starts with a capital, or has one after a lowercase start, as a
 * name, a title, a product ("iPhone", "macOS") or a shouted sound tag does.
 */
const onlyNames = (text: string) => {
  const words = wordsOf(text);
  return words.length > 0 && words.every((word) => /^[^\p{L}]*(?:[\p{Lu}\p{Lt}]|\p{Ll}+\p{Lu})/u.test(word));
};

/** Programs a transcript's command line starts with, written as typed. */
const COMMANDS = new Set(
  "npm npx pnpm yarn pip pip3 python python3 node git docker kubectl sudo apt apt-get brew cargo curl wget ls mkdir rm ssh uv bun deno conda ollama".split(
    " ",
  ),
);
/** A word of code: a call, an assignment or statement end, a dotted name such as console.log, or a command-line flag. */
const CODE_WORD = /\p{L}\(|[=;{}`]|\p{Ll}\.\p{Ll}{2,}|^--?\p{Ll}[\p{Ll}\d-]*$/u;

/**
 * More than UNTRANSLATED_RETRY.codeShare of the line's words are code, a
 * program, or the word after the program a command line starts with, as in
 * "npm install react". A sentence that only mentions one is still prose.
 */
const isCode = (text: string) => {
  const words = text.trim().split(/\s+/);
  const command = COMMANDS.has(words[0]);
  const code = words.filter((word, i) => CODE_WORD.test(word) || COMMANDS.has(word) || (command && i === 1));
  return code.length / words.length > UNTRANSLATED_RETRY.codeShare;
};

/** A line's terms: runs of Latin letters and digits, and runs of other letters, apart. */
const termsOf = (text: string) =>
  text.match(/[\p{Script=Latn}\p{N}]+|[^\s\p{P}\p{S}\p{Script=Latn}\p{N}]+/gu)?.map(comparable) ?? [];

/**
 * The terms of `translation` it does not copy from `source`. A term copies a
 * source term also in the singular, as Chinese writes "plugins" as "plugin".
 */
const newTerms = (translation: string, source: string) => {
  const copied = new Set(termsOf(source).flatMap((term) => [term, term.replace(/e?s$/, ""), term.replace(/s$/, "")]));
  return termsOf(translation)
    .filter((term) => !copied.has(term))
    .join(" ");
};

/** How the answer to one line reads, for a job into one language. */
interface LineReading {
  untranslated: boolean;
  /**
   * The share of the letters the answer adds that are still in the source's
   * script, from 0 to 1. An answer equal to the source is 1; where scripts do
   * not tell the languages apart, any other answer is 0.
   */
  sourceShare: number;
  /** Whether a letter the answer adds is in the target's script. */
  addsTarget: boolean;
}

const UNJUDGED: LineReading = { untranslated: false, sourceShare: 0, addsTarget: false };

/**
 * For a job into `language`: whether `translation` is `source` sent back
 * untranslated. When the source is written in a script the target language
 * does not use, it is when the terms the translation adds are still mostly in
 * that script, or when it equals the source. When the source shares the
 * target's script, it is only when it equals the source, once case,
 * punctuation and spacing are set aside, and has
 * UNTRANSLATED_RETRY.minWordsWhenSameScript words: a short line, or one in
 * Chinese, can be the same in both. Scripts come from Unicode script
 * properties, not a list of languages. A line too short to judge, a name, a
 * number, music, a link and code never count, and neither does an answer of
 * names only, as a product the transcript wrote in lowercase. In a file whose
 * letters are mostly in scripts the target does not use (`fileSources`), a
 * line in the target's script is already in the target language.
 */
function lineReader(
  language: string,
  fileSources: readonly string[],
): (source: string, translation: string) => LineReading {
  const target = scriptsOf(language);
  const foreignShare = (scripts: Script[]) =>
    target ? share(scripts, new Set(scripts.filter((script) => !target.has(script)))) : 0;
  const fileIsForeign =
    foreignShare(letterScripts(fileSources.join(" ").replace(NOT_SPOKEN, " "))) > UNTRANSLATED_RETRY.foreignFileShare;
  return (source, translation) => {
    if (!translation.trim() || MUSIC.test(source)) return UNJUDGED;
    const text = source.replace(NOT_SPOKEN, " ");
    const spoken = translation.replace(NOT_SPOKEN, " ");
    const sourceScripts = letterScripts(text);
    if (sourceScripts.length < UNTRANSLATED_RETRY.minLetters) return UNJUDGED;
    if (onlyNames(text) || onlyNames(spoken) || isCode(text)) return UNJUDGED;
    const foreign = new Set(sourceScripts.filter((script) => !target?.has(script)));
    const sourceIsForeign = foreignShare(sourceScripts) >= UNTRANSLATED_RETRY.sourceScriptShare;
    if (fileIsForeign && !sourceIsForeign) return UNJUDGED;
    if (comparable(source) === comparable(translation)) {
      const untranslated = sourceIsForeign || wordsOf(text).length >= UNTRANSLATED_RETRY.minWordsWhenSameScript;
      return { untranslated, sourceShare: 1, addsTarget: false };
    }
    const added = letterScripts(newTerms(spoken, text));
    const addsTarget = added.some((script) => target?.has(script));
    if (!sourceIsForeign) return { untranslated: false, sourceShare: 0, addsTarget };
    const sourceShare = share(added, foreign);
    return { untranslated: sourceShare >= UNTRANSLATED_RETRY.sourceScriptShare, sourceShare, addsTarget };
  };
}

export function untranslatedLineCheck(
  language: string,
  fileSources: readonly string[] = [],
): (source: string, translation: string) => boolean {
  const read = lineReader(language, fileSources);
  return (source, translation) => read(source, translation).untranslated;
}

/** A file's untranslated lines: which lines of a chunk's answer count, and the retry rounds the file has left. */
export interface UntranslatedLines {
  /** Offsets of the lines of `translations` that came back untranslated; a line with no answer is not one. */
  find(sources: readonly string[], translations: readonly (string | null)[]): number[];
  /**
   * Offsets of the untranslated lines whose answer adds no letter in the
   * target's script, unlike a translation that keeps names, commands and
   * terms as written.
   */
  echoes(sources: readonly string[], translations: readonly (string | null)[]): number[];
  /** Whether a retry's answer translates more of `source` than the first answer, by UNTRANSLATED_RETRY.retryMargin. */
  improves(source: string, first: string, retry: string | undefined): boolean;
  /** Spends one retry round of the file's budget; false once it is spent. */
  takeRound(): boolean;
  /** Spends one round of the budget for lines an earlier run saved untranslated; false once it is spent. */
  takeResumeRound(): boolean;
}

const roundBudget = (rounds: number) => () => {
  if (rounds === 0) return false;
  rounds -= 1;
  return true;
};

export function untranslatedLines(language: string, fileSources: readonly string[] = []): UntranslatedLines {
  const read = lineReader(language, fileSources);
  const offsetsWhere = (
    sources: readonly string[],
    translations: readonly (string | null)[],
    counts: (reading: LineReading) => boolean,
  ) =>
    translations.flatMap((text, offset) =>
      typeof text === "string" && counts(read(sources[offset] ?? "", text)) ? [offset] : [],
    );
  return {
    find: (sources, translations) => offsetsWhere(sources, translations, (reading) => reading.untranslated),
    echoes: (sources, translations) =>
      offsetsWhere(sources, translations, (reading) => reading.untranslated && !reading.addsTarget),
    improves: (source, first, retry) =>
      !!retry?.trim() &&
      read(source, retry).sourceShare <= read(source, first).sourceShare - UNTRANSLATED_RETRY.retryMargin,
    takeRound: roundBudget(UNTRANSLATED_RETRY.roundsPerFile),
    takeResumeRound: roundBudget(UNTRANSLATED_RETRY.roundsPerResume),
  };
}
