import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { useSettingsQuery } from "../../hooks";
import { Icon } from "../../ui/Icon";
import { parseCorrectionRuleSets } from "../../../shared/corrections";
import { listsForFolder } from "../corrections/model";
import { folderTrail, type FolderStats } from "./folder-scope";
import { folderTags, useFolderSettings } from "../folders/folder-model";
import { TranslateFolderButton } from "./TranslateFolderDialog";

/**
 * Above the list while one folder is shown: where it is (a breadcrumb back up
 * to the whole library), what is in it, and the correction lists that apply.
 * The toolbar's bulk actions already act on the folder's rows.
 */
export function FolderHeader({
  folder,
  stats,
  onSelect,
  onOpenTree,
  onOpenSettings,
}: {
  folder: string;
  /** This folder's totals, subfolders included, from the Library's own rows. */
  stats: FolderStats;
  onSelect: (folder: string) => void;
  /** Phones: opens the folder tree, which has no sidebar there. */
  onOpenTree?: () => void;
  onOpenSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const folders = useFolderSettings();
  const tags = folders.isLoading
    ? []
    : folderTags(folders.resolve(folder), folders.defaults, folders.tasks, t, i18n.language);
  const settings = useSettingsQuery().data as Record<string, unknown> | undefined;
  const lists = useMemo(
    () =>
      listsForFolder(parseCorrectionRuleSets(String(settings?.correction_rule_sets ?? "[]")), folder).filter(
        (row) => row.list.enabled && (row.direct || row.inheritedFrom !== null),
      ),
    [settings, folder],
  );
  const trail = folderTrail(folder);

  return (
    <div className="shrink-0 space-y-1 border-b border-border px-4 py-2">
      <div className="flex flex-wrap items-center gap-1 text-sm">
        {onOpenTree && (
          <button
            type="button"
            onClick={onOpenTree}
            className="mr-1 inline-flex min-h-touch items-center gap-1 rounded-sm border border-border px-2 text-xs text-muted hover:text-text"
          >
            <Icon name="folder" size={16} />
            {t("library.folders.title")}
          </button>
        )}
        <nav aria-label={t("library.folders.breadcrumb")} className="flex min-w-0 flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={() => onSelect("")}
            className="inline-flex min-h-touch items-center text-muted hover:text-text hover:underline"
          >
            {t("library.folders.all")}
          </button>
          {trail.map((path, i) => (
            <span key={path} className="flex min-w-0 items-center gap-1">
              <Icon name="chevron-right" size={16} className="text-faint" />
              {i === trail.length - 1 ? (
                <span aria-current="page" className="truncate font-medium text-text">
                  {path.split("/").pop()}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onSelect(path)}
                  className="inline-flex min-h-touch min-w-0 items-center text-muted hover:text-text hover:underline"
                >
                  <span className="truncate">{path.split("/").pop()}</span>
                </button>
              )}
            </span>
          ))}
        </nav>
      </div>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
        <span>{t("library.folders.files", { count: stats.files })}</span>
        {stats.done > 0 && <span className="text-success">{t("library.folders.done", { count: stats.done })}</span>}
        {stats.waiting > 0 && <span>{t("library.folders.pending", { count: stats.waiting })}</span>}
        {stats.errors > 0 && (
          <span className="text-danger">{t("library.folders.errors", { count: stats.errors })}</span>
        )}
      </p>
      <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center">
        <ul aria-label={t("folderSettings.title")} className="flex min-w-0 flex-1 flex-wrap gap-2">
          {tags.map((tag) => {
            const look = `rounded-full px-3 py-1 text-xs font-medium ${tag.emphasis ? "bg-accent-soft text-accent" : "bg-surface-raised text-muted"}`;
            return (
              <li key={tag.key} className="flex">
                {tag.key === "automation" ? (
                  // What runs on its own is the tag people act on, so it opens the settings that change it.
                  <button type="button" onClick={onOpenSettings} className={`${look} hover:underline`}>
                    {tag.label}
                  </button>
                ) : (
                  <span className={look}>{tag.label}</span>
                )}
              </li>
            );
          })}
        </ul>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <TranslateFolderButton folder={folder} onOpenSettings={onOpenSettings} />
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex min-h-touch items-center gap-2 rounded-sm px-3 text-sm font-medium text-accent hover:bg-surface-highlight"
          >
            <Icon name="settings" size={16} />
            {t("folderSettings.button")}
          </button>
        </div>
      </div>
      <p className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <span>{t("library.corrections.title")}:</span>
        {lists.length === 0 ? (
          <span className="text-faint">{t("library.folders.noCorrections")}</span>
        ) : (
          lists.map(({ list, inheritedFrom }) => (
            <span key={list.id} className="rounded-full border border-border px-2 py-0.5">
              {list.name || t("settings.corrections.untitled")}
              {inheritedFrom !== null &&
                ` · ${t("library.corrections.from", {
                  folder: inheritedFrom === "" ? t("settings.corrections.wholeLibrary") : inheritedFrom,
                })}`}
            </span>
          ))
        )}
        <Link
          to="/settings?section=corrections"
          className="inline-flex min-h-touch items-center px-2 text-accent hover:underline"
        >
          {t("library.corrections.edit")}
        </Link>
      </p>
    </div>
  );
}
