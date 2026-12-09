import { REVIEW_MODES, type ReviewMode, reviewModeOf } from "./review.js";
import { SUBTITLE_LANGUAGE_TAG } from "./subtitle-intake.js";

export const AUTOMATION_MODES = ["inherit", "new_only", "manual"] as const;
export type AutomationMode = (typeof AUTOMATION_MODES)[number];

export const NO_SUBTITLE_CHOICES = ["inherit", "ask", "transcribe", "transcribe_and_translate"] as const;
export type NoSubtitleChoice = (typeof NO_SUBTITLE_CHOICES)[number];
export type NoSubtitleBehavior = Exclude<NoSubtitleChoice, "inherit">;

export const TRI_STATES = ["inherit", "on", "off"] as const;
export type TriState = (typeof TRI_STATES)[number];

export const REVIEW_CHOICES = ["inherit", ...REVIEW_MODES] as const;
export type ReviewChoice = (typeof REVIEW_CHOICES)[number];

export type SourceSubtitle =
  | { kind: "inherit" }
  | { kind: "any" }
  | { kind: "language"; language: string; otherLanguages: boolean };

export interface FolderSettingsInput {
  path: string;
  automation: AutomationMode;
  source: SourceSubtitle;
  noSubtitle: NoSubtitleChoice;
  extraTaskIds: number[];
  withoutVideo: TriState;
  transcriptCleanup: TriState;
  qualityChecks: TriState;
  reviewPass: ReviewChoice;
}

export interface FolderSettings extends FolderSettingsInput {
  newOnlySince: string | null;
}

export interface FolderSettingsEntry extends FolderSettings {
  baselineVideos: number;
}

/** The translation extras in force in one folder: what a job there runs with and what its details show. */
export interface QualityOptions {
  transcriptCleanup: boolean;
  qualityChecks: boolean;
  reviewPass: ReviewMode;
}

export interface FolderDefaults extends QualityOptions {
  noSubtitle: NoSubtitleBehavior;
  withoutVideo: boolean;
}

export type Origin = { from: "global" } | { from: "folder"; path: string };

export interface Sourced<T> {
  value: T;
  origin: Origin;
}

export type ResolvedAutomation =
  | { mode: "follow" }
  | { mode: "manual" }
  | { mode: "new_only"; since: string; baselineFolder: string };

export type ResolvedSource = Exclude<SourceSubtitle, { kind: "inherit" }>;

export interface ResolvedFolderSettings {
  automation: Sourced<ResolvedAutomation>;
  source: Sourced<ResolvedSource>;
  noSubtitle: Sourced<NoSubtitleBehavior>;
  withoutVideo: Sourced<boolean>;
  transcriptCleanup: Sourced<boolean>;
  qualityChecks: Sourced<boolean>;
  reviewPass: Sourced<ReviewMode>;
  extraTasks: { taskId: number; folder: string }[];
}

export type FolderSettingsMap = ReadonlyMap<string, FolderSettings>;

export function folderChain(folder: string): string[] {
  const chain: string[] = [];
  for (
    let current = folder;
    current !== "";
    current = current.includes("/") ? current.slice(0, current.lastIndexOf("/")) : ""
  ) {
    chain.push(current);
  }
  chain.push("");
  return chain;
}

function globalNoSubtitle(setting: unknown): NoSubtitleBehavior {
  if (setting === "auto_transcribe") return "transcribe";
  if (setting === "auto_transcribe_and_translate") return "transcribe_and_translate";
  return "ask";
}

/** What a folder that sets nothing of its own follows: the global settings, as stored strings. */
export function folderDefaultsFrom(settings: Readonly<Record<string, unknown>> | undefined): FolderDefaults {
  return {
    noSubtitle: globalNoSubtitle(settings?.transcription_missing_subtitle_behavior),
    withoutVideo: settings?.translate_without_video === "on",
    transcriptCleanup: settings?.transcript_cleanup === "1",
    qualityChecks: settings?.quality_checks === "1",
    reviewPass: reviewModeOf(settings?.review_pass),
  };
}

function nearest<T>(
  chain: string[],
  records: FolderSettingsMap,
  pick: (record: FolderSettings) => T | null,
): { value: T; path: string } | null {
  for (const path of chain) {
    const record = records.get(path);
    const value = record ? pick(record) : null;
    if (value !== null) return { value, path };
  }
  return null;
}

function sourced<T>(found: { value: T; path: string } | null, fallback: T): Sourced<T> {
  return found
    ? { value: found.value, origin: { from: "folder", path: found.path } }
    : { value: fallback, origin: { from: "global" } };
}

export function resolveFolderSettings(
  folder: string,
  records: FolderSettingsMap,
  defaults: FolderDefaults,
): ResolvedFolderSettings {
  const chain = folderChain(folder);
  const automation = nearest<ResolvedAutomation>(chain, records, (record) => {
    if (record.automation === "manual") return { mode: "manual" };
    if (record.automation === "new_only")
      return { mode: "new_only", since: record.newOnlySince ?? "", baselineFolder: record.path };
    return null;
  });
  const source = nearest<ResolvedSource>(chain, records, (record) =>
    record.source.kind === "inherit" ? null : record.source,
  );
  const noSubtitle = nearest<NoSubtitleBehavior>(chain, records, (record) =>
    record.noSubtitle === "inherit" ? null : record.noSubtitle,
  );
  const onOff = (key: "withoutVideo" | "transcriptCleanup" | "qualityChecks") =>
    nearest<boolean>(chain, records, (record) => (record[key] === "inherit" ? null : record[key] === "on"));
  const reviewPass = nearest<ReviewMode>(chain, records, (record) =>
    record.reviewPass === "inherit" ? null : record.reviewPass,
  );
  const extraTasks: ResolvedFolderSettings["extraTasks"] = [];
  for (const path of chain) {
    for (const taskId of records.get(path)?.extraTaskIds ?? []) {
      if (!extraTasks.some((entry) => entry.taskId === taskId)) extraTasks.push({ taskId, folder: path });
    }
  }
  return {
    automation: sourced(automation, { mode: "follow" }),
    source: sourced(source, { kind: "any" }),
    noSubtitle: sourced(noSubtitle, defaults.noSubtitle),
    withoutVideo: sourced(onOff("withoutVideo"), defaults.withoutVideo),
    transcriptCleanup: sourced(onOff("transcriptCleanup"), defaults.transcriptCleanup),
    qualityChecks: sourced(onOff("qualityChecks"), defaults.qualityChecks),
    reviewPass: sourced(reviewPass, defaults.reviewPass),
    extraTasks,
  };
}

export function qualityOptionsOf(resolved: ResolvedFolderSettings): QualityOptions {
  return {
    transcriptCleanup: resolved.transcriptCleanup.value,
    qualityChecks: resolved.qualityChecks.value,
    reviewPass: resolved.reviewPass.value,
  };
}

const OVERRIDABLE = ["automation", "noSubtitle", "transcriptCleanup", "qualityChecks", "reviewPass"] as const;
type Overridable = (typeof OVERRIDABLE)[number];

/** For each global setting a folder can override, the folders that do, in the order given. */
export function overridingFolders(records: Iterable<FolderSettings>): Record<Overridable, string[]> {
  const all = [...records];
  return Object.fromEntries(
    OVERRIDABLE.map((key) => [key, all.filter((record) => record[key] !== "inherit").map((record) => record.path)]),
  ) as Record<Overridable, string[]>;
}

export function inheritsEverything(settings: FolderSettingsInput): boolean {
  return (
    settings.automation === "inherit" &&
    settings.source.kind === "inherit" &&
    settings.noSubtitle === "inherit" &&
    settings.extraTaskIds.length === 0 &&
    settings.withoutVideo === "inherit" &&
    settings.transcriptCleanup === "inherit" &&
    settings.qualityChecks === "inherit" &&
    settings.reviewPass === "inherit"
  );
}

export function emptyFolderSettings(path: string): FolderSettingsInput {
  return {
    path,
    automation: "inherit",
    source: { kind: "inherit" },
    noSubtitle: "inherit",
    extraTaskIds: [],
    withoutVideo: "inherit",
    transcriptCleanup: "inherit",
    qualityChecks: "inherit",
    reviewPass: "inherit",
  };
}

export function parseFolderPath(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.includes("\\") || raw.includes("\0") || raw.startsWith("/")) return null;
  if (raw === "") return "";
  return raw.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? raw : null;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return values.includes(value as T);
}

function parseSource(raw: unknown): SourceSubtitle | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  if (source.kind === "inherit" || source.kind === "any") return { kind: source.kind };
  if (
    source.kind === "language" &&
    typeof source.language === "string" &&
    !/^(auto|und)$/i.test(source.language) &&
    SUBTITLE_LANGUAGE_TAG.test(source.language) &&
    typeof source.otherLanguages === "boolean"
  ) {
    return { kind: "language", language: source.language, otherLanguages: source.otherLanguages };
  }
  return null;
}

export function parseFolderSettingsInput(
  raw: unknown,
): { ok: true; value: FolderSettingsInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "Folder settings must be an object." };
  const body = raw as Record<string, unknown>;
  const path = parseFolderPath(body.path);
  if (path === null) return { ok: false, error: "The folder must be a path inside the media folder." };
  const source = parseSource(body.source);
  if (!source) return { ok: false, error: "The source subtitle needs a language code, or inherit or any." };
  if (!isOneOf(AUTOMATION_MODES, body.automation)) return { ok: false, error: "Unknown automation mode." };
  if (!isOneOf(NO_SUBTITLE_CHOICES, body.noSubtitle)) return { ok: false, error: "Unknown no-subtitle choice." };
  if (!isOneOf(TRI_STATES, body.withoutVideo))
    return { ok: false, error: "Unknown choice for subtitles without a video." };
  if (!Array.isArray(body.extraTaskIds) || !body.extraTaskIds.every((id) => Number.isInteger(id))) {
    return { ok: false, error: "Extra languages must be task ids." };
  }
  // Settings saved before a folder could set these leave them out, and inherit them.
  const { transcriptCleanup = "inherit", qualityChecks = "inherit", reviewPass = "inherit" } = body;
  if (!isOneOf(TRI_STATES, transcriptCleanup) || !isOneOf(TRI_STATES, qualityChecks))
    return { ok: false, error: "Transcript clean-up and quality checks are inherit, on or off." };
  if (!isOneOf(REVIEW_CHOICES, reviewPass)) return { ok: false, error: "Unknown translation review mode." };
  return {
    ok: true,
    value: {
      path,
      automation: body.automation,
      source,
      noSubtitle: body.noSubtitle,
      extraTaskIds: [...new Set(body.extraTaskIds as number[])],
      withoutVideo: body.withoutVideo,
      transcriptCleanup,
      qualityChecks,
      reviewPass,
    },
  };
}
