import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "../../i18n";
import { useSettingsQuery } from "../../hooks";
import { Icon } from "../../ui/Icon";
import { parseCorrectionRuleSets } from "../../../shared/corrections";
import { listsForFolder } from "../corrections/model";
import { folderTrail, type FolderStats } from "./folder-scope";
import { folderTags, useFolderSettings } from "../folders/folder-model";
import { ExtractSubtitlesDialog } from "./ExtractSubtitlesDialog";
import { TranslateFolderButton } from "./TranslateFolderDialog";

/**
 * The folder shown: where it is (a breadcrumb back up to the whole library),
 * how many files and videos it holds, what runs in it on its own, and the
 * correction lists that apply. The status chips count its files by state.
 */
export function FolderHeader({
  folder,
  scanned,
  stats,
  onSelect,
  onOpenSettings,
}: {
  folder: string;
  /** False when the folder's Scanned switch is off: nothing in it runs, so no automation or Translate folder is offered. */
  scanned: boolean;
  /** This folder's totals, subfolders included, from the Library's own rows; undefined until the files are known. */
  stats: FolderStats | undefined;
  onSelect: (folder: string) => void;
  onOpenSettings: () => void;
}) {
  const { t, i18n } = useTranslation();
  const folders = useFolderSettings();
  const tags = folders.isLoading ? [] : folderTags(folders.resolve(folder), folders.tasks, t, i18n.language);
  const settings = useSettingsQuery().data as Record<string, unknown> | undefined;
  const lists = useMemo(
    () =>
      listsForFolder(parseCorrectionRuleSets(String(settings?.correction_rule_sets ?? "[]")), folder).filter(
        (row) => row.list.enabled && (row.direct || row.inheritedFrom !== null),
      ),
    [settings, folder],
  );
  const trail = folderTrail(folder);
  const [extracting, setExtracting] = useState(false);

  return (
    <div className="@container shrink-0 space-y-1 border-b border-border px-4 py-2">
      <div className="flex flex-wrap items-center gap-1 text-sm">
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
      {stats && (
        <p className="text-xs text-muted">
          {t("library.folders.files", { count: stats.files })} · {t("library.folders.videos", { count: stats.videos })}
        </p>
      )}
      {/* The settings take the header's width, with the buttons under them, until both fit on one line. */}
      <div className="flex flex-col items-start gap-2 @3xl:flex-row @3xl:items-center">
        {!scanned && (
          <p className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-surface-raised px-3 py-1 font-medium text-muted">
              {t("library.folders.notScanned")}
            </span>
            <Link
              to="/settings?section=sources"
              className="inline-flex min-h-touch items-center text-accent hover:underline"
            >
              {t("library.folders.turnOnScanning")}
            </Link>
          </p>
        )}
        {scanned && (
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
        )}
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {scanned && <TranslateFolderButton folder={folder} onOpenSettings={onOpenSettings} />}
          <button
            type="button"
            onClick={() => setExtracting(true)}
            className="inline-flex min-h-touch items-center gap-2 rounded-sm border border-border bg-surface px-4 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised"
          >
            <Icon name="video" size={16} />
            {t("library.extract.open")}
          </button>
          {extracting && <ExtractSubtitlesDialog target={{ folder }} onClose={() => setExtracting(false)} />}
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
