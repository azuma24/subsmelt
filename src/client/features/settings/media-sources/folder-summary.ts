import type { FolderSettingsInput } from "../../../../shared/folder-settings";
import type { TFunction } from "../../../i18n";
import type { Task } from "../../../types";
import { noSubtitleLabel, QUALITY_OPTIONS, qualityChoiceLabel, sourceLabel } from "../../folders/folder-model";

const NAMED_FOLDERS = 3;

export interface SummaryTag {
  label: string;
  emphasis: boolean;
}

export function ownFolderTags(
  record: FolderSettingsInput,
  tasks: Task[],
  t: TFunction,
  locale: string,
  { automation = true }: { automation?: boolean } = {},
): SummaryTag[] {
  const tags: SummaryTag[] = [];
  if (automation && record.automation === "new_only")
    tags.push({ label: t("folderSettings.automation.newOnly"), emphasis: true });
  if (automation && record.automation === "manual")
    tags.push({ label: t("folderSettings.automation.manual"), emphasis: true });
  if (record.source.kind !== "inherit") {
    const value = sourceLabel(record.source, t, locale);
    tags.push({ label: t("folderSettings.tag.source", { value }), emphasis: false });
  }
  if (record.noSubtitle !== "inherit") {
    const value = noSubtitleLabel(record.noSubtitle, t);
    tags.push({ label: t("folderSettings.tag.noSubtitle", { value }), emphasis: false });
  }
  const extra = tasks.filter((task) => record.extraTaskIds.includes(task.id)).map((task) => task.target_lang);
  if (extra.length > 0) {
    tags.push({ label: t("settings.sources.tags.alsoInto", { languages: extra.join(", ") }), emphasis: false });
  }
  if (record.withoutVideo !== "inherit") {
    const value = t(`folderSettings.withoutVideo.${record.withoutVideo}`);
    tags.push({ label: t("settings.sources.tags.withoutVideo", { value }), emphasis: false });
  }
  for (const option of QUALITY_OPTIONS) {
    const choice = record[option.key];
    if (choice === "inherit") continue;
    tags.push({ label: t(option.tag, { value: qualityChoiceLabel(option.key, choice, t) }), emphasis: false });
  }
  return tags;
}

export function folderName(path: string, t: TFunction): string {
  return path || t("folderSettings.wholeLibrary");
}

export function folderList(paths: string[], t: TFunction, locale: string): string {
  const names = paths.map((path) => folderName(path, t));
  const shown =
    names.length > NAMED_FOLDERS
      ? [...names.slice(0, NAMED_FOLDERS), t("settings.sources.moreFolders", { count: names.length - NAMED_FOLDERS })]
      : names;
  return new Intl.ListFormat(locale, { type: "conjunction" }).format(shown);
}
