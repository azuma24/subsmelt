import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  canProbeEmbeddedSubtitles,
  type EmbeddedSubtitleProbe,
  type EmbeddedSubtitleTrack,
} from "../shared/embedded-subtitles.js";
import type { ResolvedSource } from "../shared/folder-settings.js";
import type { SubtitleIntakeDecision, SubtitleIntakeRule } from "../shared/subtitle-intake.js";
import {
  checkDestination,
  embeddedVideoIdentity,
  EmbeddedSubtitleError,
  VIDEO_SETTLE_MS,
} from "./embedded-subtitles.js";
import { bestTrack, fallbackFacts, isDialogueText, languagePreference } from "./embedded/choose.js";
import { holdsDialogue } from "./embedded/identify.js";
import { saveTracks } from "./embedded/save.js";
import { probeTracks } from "./embedded/tracks.js";
import { errorMessage, ScanOutdatedError } from "./errors.js";
import { bestFallbackSource, type FallbackCandidate } from "./fallback-source.js";
import { resolvedLanguage } from "./language-codes.js";
import { logger } from "./logger.js";
import { isPartialFlag, stripLangSuffix } from "./output-names.js";
import { readSettings } from "./settings-schema.js";
import { noSpeechVideos } from "./transcription-history.js";
import { hasValidSubtitleText, readSubtitleText, cueCountIfValid } from "./subtitle-text.js";
import { languageKey, preferredChineseKey, type PreferredChinese } from "./youtube/subtitle-routes.js";
import { SUBTITLE_EXTENSIONS } from "./media-paths.js";

const NO_TRACKS: EmbeddedSubtitleProbe = { revision: "", tracks: [] };

export function intakeCompanionStem(subtitle: string): string {
  return stripLangSuffix(path.parse(subtitle).name.replace(/\.(?:forced|signs|songs|commentary)$/i, ""));
}

function isIntakeCompanion(video: string, subtitle: string): boolean {
  const stem = path.parse(video).name;
  return path.parse(subtitle).name === stem || intakeCompanionStem(subtitle) === stem;
}

function subtitleTraits(video: string, subtitle: string) {
  const videoStem = path.parse(video).name;
  const subtitleStem = path.parse(subtitle).name;
  if (!subtitleStem.startsWith(`${videoStem}.`)) return { language: "", forced: false, hearingImpaired: false };
  const parts = subtitleStem.slice(videoStem.length + 1).split(".");
  const forced = parts.some(isPartialFlag);
  const language = stripLangSuffix(subtitleStem) === videoStem ? parts[0] : "";
  const flags = language ? parts.slice(1) : parts;
  return { language, forced, hearingImpaired: flags.some((part) => /^(sdh|hi|cc)$/i.test(part)) };
}

type IntakeCandidate =
  | (FallbackCandidate & { origin: "sidecar"; file: string })
  | (FallbackCandidate & { origin: "embedded"; track: EmbeddedSubtitleTrack });

async function sidecarCues(file: string): Promise<number> {
  try {
    return cueCountIfValid(await readSubtitleText(file), path.extname(file).slice(1).toLowerCase());
  } catch {
    return 0;
  }
}

async function fallbackCandidates(
  { video, untranslatedSources, preferredChinese, preference, signal }: SubtitleIntakeOptions,
  tracks: EmbeddedSubtitleTrack[],
  otherLanguage: (label: string) => boolean,
  matchesTrack: (track: EmbeddedSubtitleTrack) => boolean,
): Promise<IntakeCandidate[]> {
  const languageOf = (label: string | null) => (label ? resolvedLanguage(label, preferredChinese) : null);
  const candidates: IntakeCandidate[] = [];
  for (const file of untranslatedSources) {
    const { language, forced, hearingImpaired } = subtitleTraits(video, file);
    if (!otherLanguage(language)) continue;
    const cues = await sidecarCues(file);
    signal?.throwIfAborted();
    if (cues > 0) {
      candidates.push({
        origin: "sidecar",
        file,
        resolvedLanguage: languageOf(language),
        forced,
        hearingImpaired,
        bitmap: false,
        cues,
        preference: languagePreference(language ? languageKey(language) : null, preference),
      });
    }
  }
  const others = tracks.filter((track) => isDialogueText(track) && !matchesTrack(track));
  for (const language of new Set(others.map((track) => track.resolvedLanguage))) {
    const track = bestTrack(others.filter((entry) => entry.resolvedLanguage === language));
    if (!track) continue;
    candidates.push({
      ...fallbackFacts(track, preferredChinese),
      preference: languagePreference(language, preference),
      track,
    });
  }
  return candidates;
}

interface SubtitleIntakeOptions {
  video: string;
  sources: string[];
  untranslatedSources: string[];
  allSidecars: string[];
  targetLanguages: string[];
  rule: SubtitleIntakeRule;
  preferredChinese: PreferredChinese;
  /** The languages the person lists in Settings, as keys: an earlier one is translated from first. */
  preference: readonly string[];
  run: boolean;
  transcriptionAvailable: boolean;
  signal?: AbortSignal;
  skipEmbeddedTracks?: boolean;
  onProbe?: (probe: EmbeddedSubtitleProbe) => void;
  onTrack?: (track: EmbeddedSubtitleTrack) => void;
}

interface BatchSourceOptions {
  video: string;
  sources: string[];
  untranslatedSources: string[];
  allSidecars: string[];
  targetLanguage: string;
  source: ResolvedSource;
  embedded: boolean;
  preferredChinese: PreferredChinese;
  preference: readonly string[];
  signal?: AbortSignal;
}

export interface BatchSource {
  decision: SubtitleIntakeDecision;
  tracks: EmbeddedSubtitleTrack[];
  track?: EmbeddedSubtitleTrack;
}

/** The source a folder translation reads for one video; it extracts nothing and never transcribes. */
export async function decideBatchSource({
  targetLanguage,
  source,
  embedded,
  ...options
}: BatchSourceOptions): Promise<BatchSource> {
  let tracks: EmbeddedSubtitleTrack[] = [];
  let track: EmbeddedSubtitleTrack | undefined;
  const decision = await decideSubtitleIntake({
    ...options,
    skipEmbeddedTracks: !embedded,
    targetLanguages: [targetLanguage],
    rule: { ...source, fallback: "off" },
    run: false,
    transcriptionAvailable: false,
    onProbe: (probe) => {
      tracks = probe.tracks;
    },
    onTrack: (picked) => {
      track = picked;
    },
  });
  return { decision, tracks, track };
}

export async function decideSubtitleIntake(options: SubtitleIntakeOptions): Promise<SubtitleIntakeDecision> {
  const { video, sources, allSidecars, rule, preferredChinese, signal } = options;
  signal?.throwIfAborted();
  const language = rule.kind === "language" ? languageKey(rule.language) : "";
  const otherLanguages = rule.kind === "any" || rule.otherLanguages;
  const decision = (
    action: SubtitleIntakeDecision["action"],
    extra: Omit<SubtitleIntakeDecision, "action" | "language"> = {},
  ): SubtitleIntakeDecision => ({ action, language, ...extra });
  const matches = (label: string) => {
    if (rule.kind === "any") return false;
    const key = languageKey(label);
    return (
      key === language ||
      (language === "zh" && key.startsWith("zh-")) ||
      (key === "zh" && language === preferredChineseKey(preferredChinese))
    );
  };
  // Unlike a file named "chi", a Chinese track whose script nobody could tell is not taken for the preferred one.
  const matchesTrack = ({ resolvedLanguage: own }: EmbeddedSubtitleTrack) =>
    rule.kind === "language" && own !== null && (own === language || (language === "zh" && own.startsWith("zh-")));
  const importTrack = async (
    probe: EmbeddedSubtitleProbe,
    selected: EmbeddedSubtitleTrack,
    fallbackLanguage?: string,
  ) => {
    if (!selected.format) return decision("unsupported");
    options.onTrack?.(selected);
    const track = probe.tracks.indexOf(selected) + 1;
    const used = fallbackLanguage ? { fallbackLanguage } : {};
    try {
      if (!options.run) {
        checkDestination(video, selected, selected.format);
        return decision("embedded", { track, revision: probe.revision, ...used });
      }
      const srtCopy = readSettings().embedded_srt_copy;
      // The track's own format comes first; an SRT copy that could not be written does not undo it.
      const [saved] = await saveTracks(video, probe.revision, [selected], { strict: true, srtCopy, signal });
      if (saved.result === "exists") return decision("invalid_sidecar");
      if (saved.result === "failed")
        throw new EmbeddedSubtitleError(422, saved.error ?? "The subtitle track could not be extracted.");
      return decision("imported", { track, file: saved.file, ...used });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof EmbeddedSubtitleError && error.status === 409) return decision("invalid_sidecar");
      if (options.run)
        logger.warn("scan", `Could not import subtitle for ${path.basename(video)}: ${errorMessage(error)}`);
      return decision("import_failed", { track });
    }
  };

  const otherLanguageSource = async (probe: EmbeddedSubtitleProbe): Promise<SubtitleIntakeDecision | null> => {
    if (!otherLanguages) return null;
    const candidates = await fallbackCandidates(options, probe.tracks, (label) => !matches(label), matchesTrack);
    const pick = bestFallbackSource(candidates, options.targetLanguages);
    if (!pick) return null;
    const fallbackLanguage = pick.resolvedLanguage ?? "und";
    return pick.origin === "sidecar"
      ? decision("sidecar", { file: path.basename(pick.file), fallbackLanguage })
      : importTrack(probe, pick.track, fallbackLanguage);
  };

  let invalidSidecar = false;
  for (const subtitle of [...sources].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    const traits = subtitleTraits(video, subtitle);
    if (traits.forced || !matches(traits.language)) continue;
    try {
      if (hasValidSubtitleText(await readSubtitleText(subtitle), path.extname(subtitle).slice(1).toLowerCase())) {
        return decision("sidecar", { file: path.basename(subtitle) });
      }
    } catch {
      // Missing, oversized, unsupported, unreadable or non-UTF-8 sidecar.
    }
    signal?.throwIfAborted();
    invalidSidecar = true;
  }

  if (options.skipEmbeddedTracks || !canProbeEmbeddedSubtitles(video)) {
    const fallback = invalidSidecar ? null : await otherLanguageSource(NO_TRACKS);
    return fallback ?? decision("unsupported");
  }
  if (rule.kind === "any") {
    const sidecarOutranksEveryTrack = await otherLanguageSource(NO_TRACKS);
    if (sidecarOutranksEveryTrack) return sidecarOutranksEveryTrack;
  }
  let probe: EmbeddedSubtitleProbe;
  try {
    const identity = await embeddedVideoIdentity(video);
    signal?.throwIfAborted();
    if (Date.now() - identity.changedAt < VIDEO_SETTLE_MS) return decision("settling");
    probe = await probeTracks(video, { identify: true, requireClean: true, signal });
  } catch (error) {
    signal?.throwIfAborted();
    return decision(error instanceof EmbeddedSubtitleError && error.status === 412 ? "settling" : "probe_failed");
  }
  signal?.throwIfAborted();
  options.onProbe?.(probe);
  const full = probe.tracks.filter(holdsDialogue);
  const matching = full.filter(matchesTrack);
  const chosen = bestTrack(matching);
  if (chosen) return importTrack(probe, chosen);
  const unusable = matching.some((track) => track.isBitmap) ? "bitmap" : "unsupported";
  if (matching.length > 0 && !otherLanguages) return decision(unusable);
  const hasUnlabelledTrack = full.some(
    ({ resolvedLanguage: own }) => own === null || (own === "zh" && language.startsWith("zh-")),
  );
  if (hasUnlabelledTrack && !otherLanguages) return decision("ambiguous");

  if (invalidSidecar) return decision("invalid_sidecar");
  const otherLanguage = await otherLanguageSource(probe);
  if (otherLanguage) return otherLanguage;
  if (matching.length > 0) return decision(unusable);
  if (hasUnlabelledTrack) return decision("ambiguous");
  const sidecars = allSidecars.map((subtitle) => subtitleTraits(video, subtitle));
  if (full.length || sidecars.some(({ forced, language }) => !forced && language && !matches(language))) {
    return decision("language_mismatch");
  }
  if (sidecars.some(({ forced }) => !forced)) return decision("ambiguous");
  if (probe.tracks.length || sidecars.length) return decision("forced_only");
  if (rule.fallback === "off") return decision("absent");
  if (!options.transcriptionAvailable) return decision("asr_unavailable");
  if (noSpeechVideos.has(video)) return decision("no_speech");
  return decision(rule.fallback, { revision: probe.revision });
}

/** Recheck before enqueue and again before ASR: a new sibling invalidates confirmed absence. */
export async function assertSubtitleIntakeStillMissing(file: string, revision: string): Promise<void> {
  const { revision: current } = await embeddedVideoIdentity(file);
  if (current !== revision) throw new ScanOutdatedError("The video changed after subtitle intake.");
  const dir = path.dirname(file);
  const entries = await readdir(dir, { withFileTypes: true });
  const formats = new Set([...SUBTITLE_EXTENSIONS, ".sub", ".idx", ".sup"]);
  if (
    entries.some((entry) => {
      const ext = path.extname(entry.name).toLowerCase();
      return !entry.isDirectory() && formats.has(ext) && isIntakeCompanion(file, entry.name);
    })
  ) {
    throw new ScanOutdatedError("A subtitle appeared after subtitle intake.");
  }
}
