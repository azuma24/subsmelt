import { useTranslation } from "../../i18n";
import { Icon } from "../../ui/Icon";
import { EmptyHint } from "../../ui/primitives";
import type { FileEntry } from "./file-entries";
import { LanguageChip } from "./LanguageChip";
import { PageWindowedList } from "../../ui/PageWindowedList";

// A first guess at a row's height in px: a two-line name and folder; each row is measured once shown.
const FILE_ROW_ESTIMATE = 57;

interface FileListProps {
  entries: FileEntry[];
  /** What an empty list says instead of "No jobs match these filters". */
  emptyText?: string;
  rootLabel: string;
  onOpen: (key: string) => void;
  disabled?: boolean;
  pendingReviewsByPath?: ReadonlyMap<string, string>;
}

/** One row per Library file: its name, folder and a chip per target language. */
export function FileList({ entries, emptyText, rootLabel, onOpen, disabled, pendingReviewsByPath }: FileListProps) {
  const { t } = useTranslation();
  if (entries.length === 0) {
    return (
      <div className="p-4">
        <EmptyHint text={emptyText ?? t("dashboard.noJobsMatchFilter")} />
      </div>
    );
  }
  return (
    <PageWindowedList
      as="ul"
      items={entries}
      itemKey={(entry) => entry.item.key}
      estimateSize={FILE_ROW_ESTIMATE}
      renderItem={(entry) => (
        <FileSummary
          entry={entry}
          rootLabel={rootLabel}
          onOpen={onOpen}
          disabled={disabled}
          needsReview={entry.item.kind === "video" && pendingReviewsByPath?.has(entry.item.key)}
          className="border-b border-border-subtle"
        />
      )}
    />
  );
}

/** A file's name, folder and language chips, as one button that opens its panel. */
export function FileSummary({
  entry: { item, chips },
  rootLabel,
  onOpen,
  className = "",
  disabled = false,
  needsReview = false,
}: {
  entry: FileEntry;
  rootLabel: string;
  onOpen: (key: string) => void;
  className?: string;
  disabled?: boolean;
  needsReview?: boolean;
}) {
  const { t } = useTranslation();
  const bare = item.kind === "video" && item.file.subtitles.length === 0;
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onOpen(item.key)}
      title={item.key}
      className={`flex min-h-touch w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-left hover:bg-surface-raised ${className}`}
    >
      <Icon name={item.kind === "video" ? "video" : "subtitle"} className="shrink-0 text-faint" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-text">{item.name}</span>
        <span className="block truncate text-xs text-muted">{item.folder || rootLabel}</span>
      </span>
      <span className="flex flex-wrap items-center gap-1">
        {needsReview && <span className="text-xs font-medium text-warning">{t("processing.pendingReview")}</span>}
        {bare && !needsReview && <span className="text-xs text-warning">{t("library.row.noSubtitles")}</span>}
        {!bare && chips.map(({ task, status }) => <LanguageChip key={task.taskId} task={task} status={status} />)}
      </span>
    </button>
  );
}
