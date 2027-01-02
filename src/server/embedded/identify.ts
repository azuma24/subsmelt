import { franc } from "franc-min";
import type { EmbeddedSubtitleTrack, TrackKind } from "../../shared/embedded-subtitles.js";
import { chineseScript } from "../chinese-script.js";
import { isKnownLanguage, languageKey } from "../youtube/subtitle-routes.js";

const COMMENTARY =
  /\bcomment(?:ary|aries|s)\b|\bkommentar\b|\bcommentaires?\b|\bcomentarios?\b|コメンタリー|オーディオコメ|评论|評論|解說|解说|코멘터리/i;
const FORCED = /\bforced\b|\bforeign parts\b|强制|強制/i;
const SIGNS = /\bsigns?\b|\bsongs?\b|\blyrics\b|\bkaraoke\b|歌詞|歌词|看板/i;
const WHOLE = /\bfull\b|\bdialog(?:ue)?s?\b|\bcomplete\b/i;
const HEARING_IMPAIRED = /\b(?:sdh|cc|hoh)\b|\bhearing[ -]impaired\b|\bclosed captions?\b/i;

/** Lines per minute below which a track cannot be a film's dialogue, and how long a film must be to judge. */
const MIN_LINES_PER_MINUTE = 0.5;
const MIN_JUDGED_SECONDS = 20 * 60;

export interface KindEvidence {
  title: string | null;
  forced: boolean;
  hearingImpaired: boolean;
  commentary: boolean;
  lyrics: boolean;
  cues: number | null;
  durationSeconds: number | null;
}

export function trackKind(evidence: KindEvidence): TrackKind {
  const title = evidence.title ?? "";
  if (evidence.commentary || COMMENTARY.test(title)) return "commentary";
  if (evidence.forced || FORCED.test(title)) return "forced";
  if (evidence.lyrics || (SIGNS.test(title) && !WHOLE.test(title))) return "signs";
  const { cues, durationSeconds } = evidence;
  const tooFewLines =
    cues !== null &&
    durationSeconds !== null &&
    durationSeconds >= MIN_JUDGED_SECONDS &&
    cues / (durationSeconds / 60) < MIN_LINES_PER_MINUTE;
  if (tooFewLines) return "signs";
  return evidence.hearingImpaired || HEARING_IMPAIRED.test(title) ? "sdh" : "full";
}

/** Whether the track carries the film's whole dialogue, as a translation source or a finished subtitle must. */
export const holdsDialogue = (track: Pick<EmbeddedSubtitleTrack, "kind">): boolean =>
  track.kind === "full" || track.kind === "sdh";

const TRADITIONAL = /繁|正體|正体|\btraditional\b|\bcht\b|\bzh[-_ ]?(?:hant|tw|hk)\b|\bbig5\b|臺灣|台灣|台湾|香港/i;
const SIMPLIFIED = /简|簡|\bsimplified\b|\bchs\b|\bzh[-_ ]?(?:hans|cn|sg)\b|大陆|大陸/i;

/** The Chinese script a title names, or null when it names none or both ("简繁"). */
function titledScript(title: string): "zh-Hant" | "zh-Hans" | null {
  const traditional = TRADITIONAL.test(title);
  if (traditional === SIMPLIFIED.test(title)) return null;
  return traditional ? "zh-Hant" : "zh-Hans";
}

// Short words in a title are more often a flag or a word than a language: "HI", "it", "no".
const MIN_TITLE_WORD = 3;

/** The one language a title names by its name or three-letter code, or null. */
function titledLanguage(title: string): string | null {
  const isWord = (word: string) => word.length >= MIN_TITLE_WORD || /[^\x20-\x7e]/.test(word);
  const whole = languageKey(title);
  if (isWord(title) && isKnownLanguage(whole)) return whole;
  const named = new Set(
    title
      .split(/[\s()[\]{}|/,;:._+&-]+/)
      .filter(isWord)
      .map(languageKey)
      .filter(isKnownLanguage),
  );
  return named.size === 1 ? [...named][0] : null;
}

/**
 * The language a track's tag and title give, as a key of the language table.
 * Matroska means English when a track has no tag at all, so an English tag
 * yields to a title that names another language. Null when nothing says, and
 * "zh" when it is Chinese of an unnamed script: that is never taken for
 * Traditional by itself.
 */
export function namedLanguage(tag: string | null, title: string | null): string | null {
  const tagged = tag ? languageKey(tag) : null;
  const named = title ? titledLanguage(title) : null;
  const script = title ? titledScript(title) : null;
  const language = (tagged === null || tagged === "en") && named ? named : tagged;
  if (
    script &&
    (language === "zh" ||
      ((language === null || language === "en") && /[中繁简簡]|chinese|ch[st]\b/i.test(title ?? "")))
  )
    return script;
  return language;
}

/** Whether only the text can still say what language the track is in. */
export const needsText = (track: EmbeddedSubtitleTrack): boolean =>
  track.format !== null && (track.resolvedLanguage === null || track.resolvedLanguage === "zh");

// franc tells close languages apart only with some text to go on.
const MIN_GUESS_CHARACTERS = 200;

/** The language of a track's text, or what was known before when the text does not settle it. */
export function languageOfText(text: string, known: string | null): string | null {
  if (known === "zh") return languageKey(chineseScript(text));
  if (known !== null || text.length < MIN_GUESS_CHARACTERS) return known;
  const guess = franc(text, { minLength: MIN_GUESS_CHARACTERS });
  if (guess === "cmn") return languageKey(chineseScript(text));
  const key = languageKey(guess);
  return isKnownLanguage(key) ? key : null;
}
