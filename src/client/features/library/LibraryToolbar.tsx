import { useEffect, useRef } from "react";
import { useTranslation } from "../../i18n";
import { Icon } from "../../ui/Icon";
import { RowActionsMenu, type RowActionsMenuItem } from "../../ui/RowActionsMenu";
import { FILE_SORTS, type FileSort, STATUS_FILTERS, type StatusFilter } from "./dashboard-params";
import type { LanguageOption, StateCounts } from "./file-rows";
import { useSelectedChipInView } from "./useSelectedChipInView";

const SORT_LABEL: Record<FileSort, string> = {
  "name-asc": "library.sort.nameAsc",
  "name-desc": "library.sort.nameDesc",
  "date-desc": "library.sort.dateDesc",
  "date-asc": "library.sort.dateAsc",
};

// The count's colour says what kind of attention the state asks for.
const COUNT_TONE: Record<StatusFilter, string> = {
  attention: "text-warning",
  error: "text-danger",
  queue: "text-accent",
  needsTranscription: "text-warning",
  notQueued: "text-muted",
  manual: "text-muted",
  done: "text-success",
  needsLook: "text-warning",
  all: "text-muted",
};

interface LibraryToolbarProps {
  query: string;
  onQueryChange: (query: string) => void;
  sort: FileSort;
  onSortChange: (sort: FileSort) => void;
  status: StatusFilter;
  onStatusChange: (status: StatusFilter) => void;
  /** Files per state in the folder, language and search shown; null while job statuses are unavailable. */
  counts: StateCounts | null;
  /** The language code the files are shown by, or "" for every language. */
  language: string;
  /** The folder's languages to show files by. */
  languages: LanguageOption[];
  onLanguageChange: (language: string) => void;
  /** Phones: the folder shown, on a button in front of the search that opens the folders. */
  folderName?: string;
  onOpenFolders: () => void;
  bulkActions: RowActionsMenuItem[];
}

/**
 * Above the list: search, sort and work on many files, then one chip per
 * state with the number of files in it. A state with no files has no chip,
 * unless it is the one chosen.
 */
export function LibraryToolbar({
  query,
  onQueryChange,
  sort,
  onSortChange,
  status,
  onStatusChange,
  counts,
  language,
  languages,
  onLanguageChange,
  folderName,
  onOpenFolders,
  bulkActions,
}: LibraryToolbarProps) {
  const { t } = useTranslation();
  const searchRef = useRef<HTMLInputElement>(null);
  const chips = STATUS_FILTERS.filter((key) => key === "all" || key === status || (counts?.[key] ?? 0) > 0);
  const chipRowRef = useSelectedChipInView(status, chips.join(" "));

  // "/" focuses the search box from anywhere on the page but a field or a dialog.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea, select, [contenteditable]") || document.querySelector('[aria-modal="true"]'))
        return;
      event.preventDefault();
      searchRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="@container border-b border-border bg-canvas">
      <div className="flex items-center gap-2 px-4 pt-3">
        {folderName !== undefined && (
          <button
            type="button"
            onClick={onOpenFolders}
            aria-haspopup="dialog"
            aria-label={`${t("library.folders.title")}: ${folderName}`}
            className="inline-flex min-h-touch max-w-32 shrink-0 items-center gap-1 rounded-sm border border-border bg-surface px-2 text-sm text-text transition-colors duration-fast hover:bg-surface-raised"
          >
            <Icon name="folder" className="shrink-0 text-muted" />
            <span className="truncate">{folderName}</span>
          </button>
        )}
        <label className="flex min-h-touch min-w-0 flex-1 items-center gap-2 rounded-sm border border-border bg-surface-raised px-3 focus-within:border-accent">
          <Icon name="search" className="text-muted" />
          <span className="sr-only">{t("library.searchLabel")}</span>
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={t("library.search")}
            className="min-w-0 flex-1 bg-transparent text-sm text-text outline-hidden placeholder:text-muted"
          />
          <kbd className="hidden rounded-sm border border-border px-1 font-mono text-xs text-muted sm:inline">/</kbd>
        </label>
        {/* In a narrow list only the icon shows; the native picker still names every order. */}
        <div className="relative flex shrink-0 items-center">
          <label htmlFor="library-file-sort" className="sr-only">
            {t("library.sort.label")}
          </label>
          <Icon name="sort" className="pointer-events-none absolute left-3 text-muted" />
          <select
            id="library-file-sort"
            value={sort}
            onChange={(event) => onSortChange(event.target.value as FileSort)}
            className="min-h-touch w-11 appearance-none rounded-sm border border-border bg-surface pl-8 text-sm text-transparent transition-colors duration-fast hover:bg-surface-raised focus:border-accent @lg:w-auto @lg:pr-3 @lg:text-text [&>option]:text-text"
          >
            {FILE_SORTS.map((value) => (
              <option key={value} value={value}>
                {t(SORT_LABEL[value])}
              </option>
            ))}
          </select>
        </div>
        {bulkActions.length > 0 && <RowActionsMenu items={bulkActions} label={t("library.moreActions")} />}
      </div>
      {counts ? (
        <div ref={chipRowRef} data-scroll-strip className="flex gap-2 overflow-x-auto px-4 py-2 @lg:py-3">
          <LanguageFilter language={language} languages={languages} onChange={onLanguageChange} />
          {/* Compact lists use the native picker so every state is reachable without a sideways swipe. */}
          <select
            aria-label={t("library.filter.label")}
            value={status}
            onChange={(event) => onStatusChange(event.target.value as StatusFilter)}
            className="min-h-touch min-w-0 flex-1 rounded-sm border border-border bg-surface px-2 text-sm text-text @lg:hidden"
          >
            {chips.map((key) => (
              <option key={key} value={key}>
                {t(`library.state.${key}`)} ({counts[key]})
              </option>
            ))}
          </select>
          <div role="group" aria-label={t("library.filter.label")} className="hidden gap-2 @lg:flex">
            {chips.map((key) => {
              const selected = key === status;
              const count = counts[key];
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onStatusChange(key)}
                  className={`inline-flex min-h-touch shrink-0 items-center gap-2 rounded-full border px-4 text-sm transition-colors duration-fast ${selected ? "border-text bg-text text-surface" : "border-border bg-surface text-text hover:bg-surface-raised"}`}
                >
                  {t(`library.state.${key}`)}
                  <span
                    className={`font-mono text-xs tabular-nums ${selected ? "text-surface" : count === 0 ? "text-muted" : COUNT_TONE[key]}`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="pb-3" />
      )}
    </div>
  );
}

/**
 * Shows the files by one target language, ahead of the status chips it
 * narrows. Hidden while the folder has a single language and none is chosen:
 * there is nothing to narrow then.
 */
function LanguageFilter({
  language,
  languages,
  onChange,
}: {
  language: string;
  languages: LanguageOption[];
  onChange: (language: string) => void;
}) {
  const { t } = useTranslation();
  if (languages.length < 2 && language === "") return null;
  // A link can name a language this folder does not have; it stays listed so it can be cleared.
  const options =
    languages.some(({ code }) => code === language) || language === ""
      ? languages
      : [...languages, { code: language, name: language }];
  return (
    <div className="flex max-w-[44%] shrink-0 items-center gap-2 @lg:max-w-none">
      <div className="relative flex min-w-0 items-center">
        <label htmlFor="library-language" className="sr-only">
          {t("library.language.label")}
        </label>
        <select
          id="library-language"
          value={language}
          onChange={(event) => onChange(event.target.value)}
          className={`min-h-touch min-w-0 appearance-none rounded-sm border pl-2 pr-7 text-sm transition-colors duration-fast @lg:rounded-full @lg:pl-4 @lg:pr-9 ${language ? "border-accent-line bg-accent-soft font-medium text-accent" : "border-border bg-surface text-text hover:bg-surface-raised"} [&>option]:bg-surface [&>option]:text-text`}
        >
          <option value="">{t("library.language.all")}</option>
          {options.map(({ code, name }) => (
            <option key={code} value={code}>
              {name === code ? code : `${name} (${code})`}
            </option>
          ))}
        </select>
        <Icon
          name="chevron-down"
          className={`pointer-events-none absolute right-3 ${language ? "text-accent" : "text-muted"}`}
        />
      </div>
      <span aria-hidden="true" className="hidden h-6 w-px bg-border @lg:block" />
    </div>
  );
}
