import { useMemo } from "react";
import {
  folderDefaultsFrom,
  resolveFolderSettings,
  type FolderDefaults,
  type FolderSettingsEntry,
  type NoSubtitleBehavior,
  type QualityOptions,
  type ResolvedFolderSettings,
  type ResolvedSource,
} from "../../../shared/folder-settings";
import { REVIEW_MODES, type ReviewMode } from "../../../shared/review";
import { useFolderSettingsQuery, useSettingsQuery, useTasksQuery } from "../../hooks";
import type { TFunction } from "../../i18n";
import { languageName } from "../../lib/language-name";
import type { Task } from "../../types";
import { getTranslationPresetByLangCode } from "../tasks/translation-defaults";

export interface FolderSettingsView {
  entries: FolderSettingsEntry[];
  defaults: FolderDefaults;
  tasks: Task[];
  resolve: (folder: string) => ResolvedFolderSettings;
  own: (folder: string) => FolderSettingsEntry | undefined;
  isLoading: boolean;
  error: unknown;
}

export function useFolderSettings(): FolderSettingsView {
  const query = useFolderSettingsQuery();
  const settings = useSettingsQuery().data as Record<string, unknown> | undefined;
  const tasks = useTasksQuery().data;
  return useMemo(() => {
    const entries = query.data?.folders ?? [];
    const records = new Map(entries.map((entry) => [entry.path, entry]));
    const defaults = folderDefaultsFrom(settings);
    return {
      entries,
      defaults,
      tasks: tasks ?? [],
      resolve: (folder: string) => resolveFolderSettings(folder, records, defaults),
      own: (folder: string) => records.get(folder),
      isLoading: query.isLoading,
      error: query.error,
    };
  }, [query.data, query.isLoading, query.error, settings, tasks]);
}

export function sourceLanguageName(code: string, locale: string): string {
  const name = languageName(code, locale);
  return name === code ? (getTranslationPresetByLangCode(code)?.label ?? code) : name;
}

export function sourceLabel(source: ResolvedSource, t: TFunction, locale: string): string {
  if (source.kind === "any") return t("folderSettings.source.any");
  const language = sourceLanguageName(source.language, locale);
  return source.otherLanguages ? t("folderSettings.source.thenAny", { language }) : language;
}

export function noSubtitleLabel(choice: NoSubtitleBehavior, t: TFunction): string {
  return t(`folderSettings.noSubtitle.${choice}`);
}

type QualityKey = keyof QualityOptions;
type QualityChoice = "on" | "off" | ReviewMode;

/** The translation extras a folder can set, in the order the drawer and the folder summaries show them. */
export const QUALITY_OPTIONS: readonly {
  key: QualityKey;
  label: string;
  tag: string;
  choices: readonly QualityChoice[];
}[] = [
  {
    key: "transcriptCleanup",
    label: "settings.translationEngine.transcriptCleanup",
    tag: "settings.sources.tags.transcriptCleanup",
    choices: ["on", "off"],
  },
  {
    key: "qualityChecks",
    label: "settings.translationEngine.qualityChecks",
    tag: "settings.sources.tags.qualityChecks",
    choices: ["on", "off"],
  },
  {
    key: "reviewPass",
    label: "settings.translationEngine.reviewPass",
    tag: "settings.sources.tags.reviewPass",
    choices: REVIEW_MODES,
  },
];

/** The choice an option's value stands for: on or off, or the review's mode. */
export const qualityChoiceOf = (value: boolean | ReviewMode): QualityChoice =>
  typeof value === "boolean" ? (value ? "on" : "off") : value;

export function qualityChoiceLabel(key: QualityKey, choice: QualityChoice, t: TFunction): string {
  return key === "reviewPass"
    ? t(`settings.translationEngine.reviewPassModes.${choice}`)
    : t(`folderSettings.quality.${choice}`);
}

export function targetLanguages(resolved: ResolvedFolderSettings, tasks: Task[]): string[] {
  const extra = new Set(resolved.extraTasks.map((entry) => entry.taskId));
  return tasks.filter((task) => task.enabled || extra.has(task.id)).map((task) => task.target_lang);
}

export interface FolderTag {
  key: "automation" | "source" | "noSubtitle" | "into";
  label: string;
  emphasis: boolean;
}

export function formatSince(since: string, locale: string): string {
  const date = new Date(since);
  return Number.isNaN(date.getTime()) ? since : date.toLocaleDateString(locale, { day: "numeric", month: "short" });
}

/** What happens to new subtitles in a folder, said as what it does rather than where the rule comes from. */
export function automationLabel(resolved: ResolvedFolderSettings, t: TFunction, locale: string): string {
  const automation = resolved.automation.value;
  if (automation.mode === "manual") return t("folderSettings.automation.manualShort");
  if (automation.mode === "new_only")
    return t("folderSettings.automation.newOnlySince", { date: formatSince(automation.since, locale) });
  return t("folderSettings.automation.followOn");
}

/** True when new subtitles in the folder are translated without anyone starting them. */
export function translatesOnItsOwn(resolved: ResolvedFolderSettings): boolean {
  return resolved.automation.value.mode !== "manual";
}

export function automationTag(resolved: ResolvedFolderSettings, t: TFunction, locale: string): FolderTag {
  return {
    key: "automation",
    label: t("folderSettings.tag.automation", { value: automationLabel(resolved, t, locale) }),
    emphasis: translatesOnItsOwn(resolved),
  };
}

export function folderTags(resolved: ResolvedFolderSettings, tasks: Task[], t: TFunction, locale: string): FolderTag[] {
  const into = targetLanguages(resolved, tasks);
  return [
    automationTag(resolved, t, locale),
    {
      key: "source",
      label: t("folderSettings.tag.source", { value: sourceLabel(resolved.source.value, t, locale) }),
      emphasis: false,
    },
    {
      key: "noSubtitle",
      label: t("folderSettings.tag.noSubtitle", { value: noSubtitleLabel(resolved.noSubtitle.value, t) }),
      emphasis: false,
    },
    {
      key: "into",
      label: t("folderSettings.tag.into", {
        value: into.length > 0 ? into.join(", ") : t("folderSettings.tag.noLanguage"),
      }),
      emphasis: false,
    },
  ];
}
