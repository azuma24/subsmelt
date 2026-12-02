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
  allowsSubtitleFormat,
  checkDestination,
  embeddedVideoIdentity,
  EmbeddedSubtitleError,
  extractTrack,
  probeVideo,
  VIDEO_SETTLE_MS,
} from "./embedded-subtitles.js";
import { getSetting } from "./config.js";
import { errorMessage } from "./errors.js";
import { bestFallbackSource, type FallbackCandidate } from "./fallback-source.js";
import { resolvedLanguage } from "./language-codes.js";
import { logger } from "./logger.js";
import { stripLangSuffix } from "./output-names.js";
import { noSpeechVideos } from "./transcription-history.js";
import { hasValidSubtitleText, readSubtitleText, cueCountIfValid } from "./subtitle-text.js";
import { languageKey, preferredChineseKey, type PreferredChinese } from "./youtube/subtitle-routes.js";

const MAX_CACHE_ENTRIES = 2_048;
const NO_TRACKS: EmbeddedSubtitleProbe = { revision: "", tracks: [] };
const MAX_PROBES = 3;
const probeCache = new Map<string, EmbeddedSubtitleProbe>();
const pendingProbes = new Map<string, Promise<EmbeddedSubtitleProbe>>();
const waitingProbes: (() => void)[] = [];
let runningProbes = 0;

function rememberProbe(file: string, probe: EmbeddedSubtitleProbe): void {
  probeCache.delete(file);
  probeCache.set(file, probe);
  if (probeCache.size > MAX_CACHE_ENTRIES) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
}

function cachedProbe(
  file: string,
  revision: string,
  cachedAtStart: ReadonlyMap<string, EmbeddedSubtitleProbe>,
): Promise<EmbeddedSubtitleProbe> {
  const cached = probeCache.get(file) ?? cachedAtStart.get(file);
  if (cached?.revision === revision) {
    rememberProbe(file, cached);
    return Promise.resolve(cached);
  }
  const key = `${file}\0${revision}`;
  const pending = pendingProbes.get(key);
  if (pending) return pending;

  const probe = (async () => {
    if (runningProbes === MAX_PROBES) await new Promise<void>((resolve) => waitingProbes.push(resolve));
    else runningProbes++;
    try {
      const result = await probeVideo(file, { requireClean: true });
      if (result.revision !== revision) throw new EmbeddedSubtitleError(412, "The video changed.");
      rememberProbe(file, result);
      return result;
    } finally {
      pendingProbes.delete(key);
      const next = waitingProbes.shift();
      if (next) next();
      else runningProbes--;
    }
  })();
  pendingProbes.set(key, probe);
  return probe;
}

export function intakeCompanionStem(subtitle: string): string {
  return stripLangSuffix(path.parse(subtitle).name.replace(/\.(?:forced|signs|songs)$/i, ""));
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
  const forced = parts.some((part) => /^(forced|signs|songs)$/i.test(part));
  const language = stripLangSuffix(subtitleStem) === videoStem ? parts[0] : "";
  const flags = language ? parts.slice(1) : parts;
  return { language, forced, hearingImpaired: flags.some((part) => /^(sdh|hi|cc)$/i.test(part)) };
}

function titleIsForced(title: string | null): boolean {
  return /\bforced\b|^\s*(?:signs(?:\s*(?:&|and)\s*songs)?|songs\s*(?:&|and)\s*signs|foreign parts)(?:\s+only)?\s*$/i.test(
    title ?? "",
  );
}

function trackIsForced(track: EmbeddedSubtitleTrack): boolean {
  return track.isForced || titleIsForced(track.title);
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
  { video, untranslatedSources, preferredChinese, signal }: SubtitleIntakeOptions,
  tracks: EmbeddedSubtitleTrack[],
  otherLanguage: (label: string) => boolean,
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
      });
    }
  }
  for (const track of tracks) {
    if (!otherLanguage(track.language ?? "")) continue;
    if (!track.isBitmap && !(track.format && allowsSubtitleFormat(track.format))) continue;
    candidates.push({
      origin: "embedded",
      track,
      resolvedLanguage: languageOf(track.language),
      forced: trackIsForced(track),
      hearingImpaired: track.isHearingImpaired || /\b(?:sdh|cc|hearing impaired)\b/i.test(track.title ?? ""),
      bitmap: track.isBitmap,
      cues: track.cues,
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
  run: boolean;
  transcriptionAvailable: boolean;
  signal?: AbortSignal;
  skipEmbeddedTracks?: boolean;
  onProbe?: (probe: EmbeddedSubtitleProbe) => void;
  onTrack?: (track: EmbeddedSubtitleTrack) => void;
}

export function createSubtitleIntakeDecider() {
  // A walk larger than the LRU could otherwise evict every unchanged probe
  // before reaching its video. Keep a bounded snapshot for this walk.
  const cachedAtStart = new Map(probeCache);
  return (options: SubtitleIntakeOptions) => decideSubtitleIntake(options, cachedAtStart);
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
  signal?: AbortSignal;
}

export interface BatchSource {
  decision: SubtitleIntakeDecision;
  tracks: EmbeddedSubtitleTrack[];
  track?: EmbeddedSubtitleTrack;
}

export function createBatchSourceDecider() {
  const cachedAtStart = new Map(probeCache);
  return async ({ targetLanguage, source, embedded, ...options }: BatchSourceOptions): Promise<BatchSource> => {
    let tracks: EmbeddedSubtitleTrack[] = [];
    let track: EmbeddedSubtitleTrack | undefined;
    const decision = await decideSubtitleIntake(
      {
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
      },
      cachedAtStart,
    );
    return { decision, tracks, track };
  };
}

async function decideSubtitleIntake(
  options: SubtitleIntakeOptions,
  cachedAtStart: ReadonlyMap<string, EmbeddedSubtitleProbe>,
): Promise<SubtitleIntakeDecision> {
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
  const importTrack = async (
    probe: EmbeddedSubtitleProbe,
    selected: EmbeddedSubtitleTrack,
    fallbackLanguage?: string,
  ) => {
    if (selected.isBitmap) return decision("bitmap");
    if (!selected.format || !allowsSubtitleFormat(selected.format)) return decision("unsupported");
    options.onTrack?.(selected);
    const track = probe.tracks.indexOf(selected) + 1;
    const used = fallbackLanguage ? { fallbackLanguage } : {};
    try {
      if (!options.run) {
        checkDestination(video, selected, selected.format);
        return decision("embedded", { track, revision: probe.revision, ...used });
      }
      const result = await extractTrack(video, probe.revision, selected, { validateTiming: true, signal });
      return decision("imported", { track, file: result.file, ...used });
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
    const candidates = await fallbackCandidates(options, probe.tracks, (label) => !matches(label));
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
    probe = await cachedProbe(video, identity.revision, cachedAtStart);
  } catch (error) {
    signal?.throwIfAborted();
    return decision(error instanceof EmbeddedSubtitleError && error.status === 412 ? "settling" : "probe_failed");
  }
  signal?.throwIfAborted();
  options.onProbe?.(probe);
  const full = probe.tracks.filter((track) => !trackIsForced(track));
  const matching = full.filter((track) => track.language && matches(track.language));
  const hasUnlabelledTrack = full.some((track) => !track.language);
  if (matching.length > 1 || (hasUnlabelledTrack && !otherLanguages)) return decision("ambiguous");
  if (matching[0]) return importTrack(probe, matching[0]);

  if (invalidSidecar) return decision("invalid_sidecar");
  const otherLanguage = await otherLanguageSource(probe);
  if (otherLanguage) return otherLanguage;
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
export async function assertSubtitleIntakeStillMissing(
  file: string,
  revision: string,
  subtitleExtensions = getSetting("subtitle_extensions"),
): Promise<void> {
  const { revision: current } = await embeddedVideoIdentity(file);
  if (current !== revision) throw new Error("The video changed after subtitle intake.");
  const dir = path.dirname(file);
  const entries = await readdir(dir, { withFileTypes: true });
  const fixedFormats = new Set(["srt", "ass", "ssa", "vtt", "sub", "idx", "sup"]);
  const extensions = new Set(
    subtitleExtensions
      .split(",")
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean),
  );
  if (
    entries.some((entry) => {
      const ext = path.extname(entry.name).toLowerCase();
      return (
        !entry.isDirectory() &&
        (fixedFormats.has(ext.slice(1)) || extensions.has(ext)) &&
        isIntakeCompanion(file, entry.name)
      );
    })
  ) {
    throw new Error("A subtitle appeared after subtitle intake.");
  }
}
