import { memo } from "react";
import { useTranslation } from "../../i18n";
import { Icon } from "../../ui/Icon";
import { MiniBtn, RowActionsMenu, StatusBadge, type StatusDescriptor } from "../../ui/primitives";
import type { TFunction } from "../../i18n";
import { GRID_ROW, PROGRESS_CELL, TARGET_CELL, TD, TIME_CELL } from "../dashboard/JobsTableDesktop";
import { fileRowStatus, type FileRow } from "./file-rows";
import { formatSince, sourceLanguageName, useFolderSettings } from "../folders/folder-model";

/** What the person can do with a file row; Transcribe is absent while transcription is off. */
export interface FileRowActions {
  onOpen: (row: FileRow) => void;
  onTranscribe?: (row: FileRow) => void;
  onTranslate: (row: FileRow) => void;
  /** Opens the file's panel with its "Translate to…" form, to pick any language. */
  onTranslateTo: (row: FileRow) => void;
}

function rowStatus(row: FileRow, t: TFunction): StatusDescriptor {
  const status = fileRowStatus(row);
  if (status === "manual") return { glyph: { icon: "pending" }, label: t("library.row.manual"), tone: "neutral" };
  return status === "needsTranscription"
    ? { glyph: { icon: "video" }, label: t("library.row.noSubtitles"), tone: "warn" }
    : { glyph: { icon: "new" }, label: t("library.row.notQueued"), tone: "neutral" };
}

function RowDetail({ row }: { row: FileRow }) {
  const { t, i18n } = useTranslation();
  const folders = useFolderSettings();
  const { intake, leftAlone } = row.item.file;
  const parts: string[] = [];
  if (intake?.file || intake?.track) {
    const source = intake.file
      ? t("library.row.sourceFile", { file: intake.file })
      : t("library.row.sourceTrack", { track: intake.track });
    parts.push(
      intake.fallbackLanguage
        ? t("library.row.sourceFallback", { source, language: sourceLanguageName(intake.language, i18n.language) })
        : source,
    );
  }
  const since = leftAlone?.reason === "before_new_only" ? folders.own(leftAlone.folder)?.newOnlySince : null;
  if (since) parts.push(t("library.row.beforeNewOnly", { date: formatSince(since, i18n.language) }));
  if (parts.length === 0) return null;
  return <span className="block truncate text-xs text-muted">{parts.join(" · ")}</span>;
}

function RowAction({ row, actions }: { row: FileRow; actions: FileRowActions }) {
  const { t } = useTranslation();
  if (row.kind === "unqueued") {
    return (
      <div className="flex items-center gap-2">
        <MiniBtn onClick={() => actions.onTranslate(row)}>{t("scan.translateFile.submit")}</MiniBtn>
        <RowActionsMenu
          items={[{ label: t("library.panel.translateTo"), onClick: () => actions.onTranslateTo(row) }]}
        />
      </div>
    );
  }
  const { onTranscribe } = actions;
  return onTranscribe ? (
    <MiniBtn tone="warning" onClick={() => onTranscribe(row)}>
      {t("scan.transcription.transcribe")}
    </MiniBtn>
  ) : null;
}

/** The file name, as the button that opens the file's panel. */
function FileName({ row, onOpen }: { row: FileRow; onOpen: (row: FileRow) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(row)}
      title={row.path}
      className="flex w-full min-w-0 items-center gap-2 text-left hover:underline"
    >
      <Icon name={row.kind === "untranscribed" ? "video" : "subtitle"} className="shrink-0 text-faint" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-text">{row.name}</span>
        <RowDetail row={row} />
      </span>
    </button>
  );
}

/** A file row on the jobs table's grid: no job yet, so no progress or time. */
export const FileRowDesktop = memo(function FileRowDesktop({
  row,
  actions,
}: {
  row: FileRow;
  actions: FileRowActions;
}) {
  const { t } = useTranslation();
  return (
    <div role="row" className={`${GRID_ROW} items-stretch hover:bg-surface-raised`}>
      <div className={TD} role="cell" />
      <div className={`${TD} flex min-w-0 items-center`} role="cell">
        <FileName row={row} onOpen={actions.onOpen} />
      </div>
      <div className={`${TD} ${TARGET_CELL} text-xs text-faint`} role="cell">
        {row.kind === "unqueued" ? `${row.task.targetLang} · ${row.task.langCode}` : ""}
      </div>
      <div className={TD} role="cell">
        <StatusBadge status={rowStatus(row, t)} />
      </div>
      <div className={`${TD} ${PROGRESS_CELL}`} role="cell" />
      <div className={`${TD} ${TIME_CELL}`} role="cell" />
      <div className={`${TD} flex items-center`} role="cell">
        <RowAction row={row} actions={actions} />
      </div>
    </div>
  );
});

/** The same row as a phone card. */
export const FileCardMobile = memo(function FileCardMobile({
  row,
  actions,
}: {
  row: FileRow;
  actions: FileRowActions;
}) {
  const { t } = useTranslation();
  return (
    // A phone is too narrow for a long file name beside the badge: the name takes the full width, the status and action sit below it.
    <div className="min-w-0 rounded-md border border-border bg-surface p-3">
      <FileName row={row} onOpen={actions.onOpen} />
      {row.kind === "unqueued" && (
        <div className="mt-1 truncate text-xs text-muted">
          {row.task.targetLang} · {row.task.langCode}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <StatusBadge status={rowStatus(row, t)} />
        <RowAction row={row} actions={actions} />
      </div>
    </div>
  );
});
