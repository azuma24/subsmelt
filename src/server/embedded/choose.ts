import type { EmbeddedSubtitleTrack } from "../../shared/embedded-subtitles.js";
import { bestFallbackSource } from "../fallback-source.js";
import { type PreferredChinese, resolvedLanguage } from "../language-codes.js";
import { languageKey } from "../youtube/subtitle-routes.js";
import { holdsDialogue } from "./identify.js";

/** A track with this share of the longest track's lines, or less, is not the whole film. */
const PARTIAL_SHARE = 0.4;

/** A text track with the whole dialogue: the only kind chosen without being asked for. */
export const isDialogueText = (track: EmbeddedSubtitleTrack): boolean => track.format !== null && holdsDialogue(track);

/**
 * The best of several tracks in one language: complete before partial, plain
 * before SDH, the default track, then the most lines. Forced, signs,
 * commentary and image tracks are never returned.
 */
export function bestTrack(tracks: readonly EmbeddedSubtitleTrack[]): EmbeddedSubtitleTrack | undefined {
  const candidates = tracks.filter(isDialogueText);
  const longest = Math.max(0, ...candidates.map((track) => track.cues ?? 0));
  const rank = (track: EmbeddedSubtitleTrack) => [
    track.cues !== null && track.cues <= longest * PARTIAL_SHARE && track.cues < longest ? 1 : 0,
    track.kind === "sdh" ? 1 : 0,
    track.isDefault ? 0 : 1,
    -(track.cues ?? 0),
    track.index,
  ];
  return candidates
    .map((track) => ({ track, rank: rank(track) }))
    .sort((a, b) => a.rank.map((value, i) => value - b.rank[i]).find((difference) => difference !== 0) ?? 0)[0]?.track;
}

/** The best track already in a language. Chinese of an unknown script is in neither script's language. */
export function trackInLanguage(
  tracks: readonly EmbeddedSubtitleTrack[],
  language: string,
): EmbeddedSubtitleTrack | undefined {
  return bestTrack(
    tracks.filter(
      ({ resolvedLanguage: own }) => own === language || (language === "zh" && own?.startsWith("zh-") === true),
    ),
  );
}

/** Where a language stands in the person's list; past its end when it is not listed. */
export function languagePreference(language: string | null, listed: readonly string[]): number {
  const at = language === null ? -1 : listed.indexOf(language);
  return at === -1 ? listed.length : at;
}

interface Wanted {
  /** Languages translation should end up with and nothing beside the video has yet. */
  targets: readonly string[];
  /** Further languages to extract. */
  languages: readonly string[];
  /** Also pick a source to translate from, when a target is left without a track of its own. */
  source: boolean;
  /** The languages to translate from first. */
  preference: readonly string[];
  preferred: PreferredChinese;
}

export interface ChosenTracks {
  /** Targets the video already holds, each with its track. */
  targets: { language: string; track: EmbeddedSubtitleTrack }[];
  source: EmbeddedSubtitleTrack | null;
  /** Every track to extract, once each. */
  tracks: EmbeddedSubtitleTrack[];
}

export function chooseTracks(tracks: readonly EmbeddedSubtitleTrack[], wanted: Wanted): ChosenTracks {
  const targets = wanted.targets.flatMap((language) => {
    const track = trackInLanguage(tracks, language);
    return track ? [{ language, track }] : [];
  });
  const left = wanted.targets.filter((language) => !targets.some((target) => target.language === language));
  const source = wanted.source && left.length > 0 ? sourceTrack(tracks, left, wanted) : null;
  const listed = wanted.languages.flatMap((language) => trackInLanguage(tracks, language) ?? []);
  return {
    targets,
    source,
    tracks: [...new Set([...targets.map(({ track }) => track), ...(source ? [source] : []), ...listed])],
  };
}

function sourceTrack(
  tracks: readonly EmbeddedSubtitleTrack[],
  targets: readonly string[],
  { preference, preferred }: Wanted,
): EmbeddedSubtitleTrack | null {
  const languages = new Set(tracks.filter(isDialogueText).map((track) => track.resolvedLanguage));
  const candidates = [...languages].flatMap((language) => {
    const track = bestTrack(tracks.filter((entry) => entry.resolvedLanguage === language));
    return track
      ? [{ ...fallbackFacts(track, preferred), preference: languagePreference(language, preference), track }]
      : [];
  });
  return bestFallbackSource(candidates, targets)?.track ?? null;
}

/** A track as the choice between sources sees it. */
export function fallbackFacts(track: EmbeddedSubtitleTrack, preferred: PreferredChinese) {
  return {
    origin: "embedded" as const,
    // Chinese of an unknown script may already be the target, so it counts as the preferred one here.
    resolvedLanguage: track.resolvedLanguage ? resolvedLanguage(track.resolvedLanguage, preferred) : null,
    forced: !holdsDialogue(track),
    hearingImpaired: track.kind === "sdh",
    bitmap: track.isBitmap,
    cues: track.cues,
  };
}

/** The setting's codes as language keys. */
export const languageKeys = (codes: readonly string[]): string[] => [...new Set(codes.map(languageKey))];
