import { useTranslation, type TFunction } from "../../i18n";
import type { Job } from "../../types";
import { Icon } from "../../ui/Icon";
import { EmptyHint } from "../../ui/primitives";
import { PageWindowedList } from "../../ui/PageWindowedList";
import type { UseManualTranscriptionResult } from "./useManualTranscription";
import { formatSince, sourceLanguageName, useFolderSettings, type FolderSettingsView } from "../folders/folder-model";
import type { FileRow } from "./file-rows";
import type { FileSelection } from "./useFileSelection";
import { FlagBadge } from "./FlagBadge";
import { LanguageChip, type ChipTone, TONE } from "./LanguageChip";
import { intakeIssue, skippedWithoutVideo, type LibraryItem } from "./library-model";
import { RowAction } from "./RowAction";
import { REVIEW_STATE_KEY } from "./task-status";
import type { ReviewState } from "../../../shared/jobs";

// A first guess at a row's height in px: a name over its folder; each row is measured once shown.
const ROW_ESTIMATE = 57;
const SKELETON_ROWS = 6;

type Transcription = Pick<UseManualTranscriptionResult, "transcriptionProgressByPath" | "handleTranscribe">;
type Picking = Pick<FileSelection, "isPicked" | "toggle">;

interface FileListProps {
  rows: FileRow[];
  jobsById: Map<number, Job>;
  transcription: Transcription;
  /** Speech to text is set up: a video with no subtitle can be transcribed from its row. */
  transcriptionEnabled: boolean;
  /** The row whose panel is open. */
  openKey: string | null;
  onOpen: (key: string) => void;
  /** Opens a finished translation's preview. */
  onPreview: (jobId: number) => void;
  emptyText: string;
  /** What to do about an empty list, under its text. */
  emptySubtext?: string;
  /** Job statuses failed to load: rows show no language states, open nothing and cannot be picked. */
  statusesUnavailable?: boolean;
  /** Each row's checkbox; absent while job statuses are unavailable. */
  selection?: Picking;
}

/** One row per Library file: its name, where it is, and a chip per language and for its transcription. */
export function FileList({
  rows,
  jobsById,
  transcription,
  transcriptionEnabled,
  openKey,
  onOpen,
  onPreview,
  emptyText,
  emptySubtext,
  statusesUnavailable = false,
  selection,
}: FileListProps) {
  if (rows.length === 0) {
    return (
      <div className="p-4">
        <EmptyHint text={emptyText} subtext={emptySubtext} />
      </div>
    );
  }
  return (
    <PageWindowedList
      as="ul"
      items={rows}
      itemKey={(row) => row.item.key}
      estimateSize={ROW_ESTIMATE}
      renderItem={(row) => (
        <FileRowItem
          row={row}
          jobsById={jobsById}
          transcription={transcription}
          transcriptionEnabled={transcriptionEnabled}
          open={row.item.key === openKey}
          onOpen={onOpen}
          onPreview={onPreview}
          disabled={statusesUnavailable}
          selection={statusesUnavailable ? undefined : selection}
        />
      )}
    />
  );
}

/** Placeholder rows in the real row layout while the files or their statuses load. */
export function FileListSkeleton() {
  return (
    <div aria-hidden="true">
      {Array.from({ length: SKELETON_ROWS }, (_, i) => (
        <div key={i} className="flex min-h-touch items-center gap-3 border-b border-border-subtle px-4 py-3">
          <div className="h-4 w-4 shrink-0 rounded-sm bg-surface-highlight" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="h-3 w-2/3 rounded-sm bg-surface-highlight" />
            <div className="h-3 w-1/3 rounded-sm bg-surface-raised" />
          </div>
          <div className="h-5 w-12 rounded-full bg-surface-raised" />
        </div>
      ))}
    </div>
  );
}

function FileRowItem({
  row,
  jobsById,
  transcription,
  transcriptionEnabled,
  open,
  onOpen,
  onPreview,
  disabled,
  selection,
}: {
  row: FileRow;
  jobsById: Map<number, Job>;
  transcription: Transcription;
  transcriptionEnabled: boolean;
  open: boolean;
  onOpen: (key: string) => void;
  onPreview: (jobId: number) => void;
  disabled: boolean;
  selection: Picking | undefined;
}) {
  const { t } = useTranslation();
  const { item, languages, state } = row;
  const folders = useFolderSettings();
  const transcribing = disabled ? null : transcriptionChip(item, transcription, t);
  const picked = selection?.isPicked(item.key) ?? false;
  const tint = open ? "bg-accent-soft" : picked ? "bg-surface-raised" : disabled ? "" : "hover:bg-surface-raised";
  return (
    // Too narrow for the row's action beside its name, the action takes a line of its own below.
    <div
      className={`flex flex-wrap items-stretch border-b border-border-subtle transition-colors duration-fast ${tint}`}
    >
      {selection && (
        <label className="flex w-12 shrink-0 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            checked={picked}
            onChange={() => selection.toggle(item.key)}
            aria-label={t("library.selection.select", { name: item.name })}
            className="h-4 w-4 accent-accent"
          />
        </label>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onOpen(item.key)}
        aria-current={open ? "true" : undefined}
        title={item.key}
        className={`flex min-h-touch min-w-0 flex-1 basis-48 flex-wrap items-center gap-x-3 gap-y-1 py-2 pr-4 text-left disabled:cursor-default ${selection ? "" : "pl-4"}`}
      >
        <span className="flex min-w-0 flex-1 basis-48 items-center gap-3">
          <Icon name={item.kind === "video" ? "video" : "subtitle"} className="shrink-0 text-faint" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-text">{item.name}</span>
            <RowDetail item={item} folders={folders} />
          </span>
        </span>
        {!disabled && (
          <span className="ml-auto flex flex-wrap items-center justify-end gap-1">
            {state === null && (
              <span className="text-xs text-muted">
                {t(skippedWithoutVideo(item, folders) ? "library.row.skippedWithoutVideo" : "library.row.noLanguage")}
              </span>
            )}
            {transcribing && <TextChip tone={transcribing.tone}>{transcribing.label}</TextChip>}
            {(state === null || (state === "needsTranscription" && !transcriptionEnabled)) && (
              <Icon name="chevron-right" className="shrink-0 text-muted" />
            )}
            {languages.map(({ task, status, flags }) => (
              <span key={task.taskId} className="inline-flex items-center">
                <LanguageChip task={task} status={status} progress={progressOf(task.jobId, jobsById)} />
                {flags && <FlagBadge flags={flags} />}
              </span>
            ))}
            {reviewOf(languages, jobsById).map((state) => (
              <TextChip key={state} tone="accent">
                {t(REVIEW_STATE_KEY[state])}
              </TextChip>
            ))}
          </span>
        )}
      </button>
      {!disabled && (
        <div className="ml-auto flex items-center pr-2 empty:hidden">
          <RowAction
            row={row}
            transcription={transcription}
            transcriptionEnabled={transcriptionEnabled}
            onPreview={onPreview}
          />
        </div>
      )}
    </div>
  );
}

/** The reviews asked for by hand on the file's finished languages: running first, each state once. */
function reviewOf(languages: FileRow["languages"], jobsById: Map<number, Job>): ReviewState[] {
  const states = languages.map(({ task }) => (task.jobId === null ? null : jobsById.get(task.jobId)?.review_state));
  return (["running", "queued"] as const).filter((state) => states.includes(state));
}

function progressOf(jobId: number | null, jobsById: Map<number, Job>): number | undefined {
  const job = jobId === null ? undefined : jobsById.get(jobId);
  if (job?.status !== "translating" || job.total_cues === 0 || job.reviewing_since !== null) return undefined;
  return Math.round((job.completed_cues / job.total_cues) * 100);
}

function TextChip({ tone, children }: { tone: ChipTone; children: string }) {
  return (
    <span className={`inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE[tone]}`}>
      {children}
    </span>
  );
}

/** Where the file is, and why the folder picked the subtitle it reads or left it alone. */
function RowDetail({ item, folders }: { item: LibraryItem; folders: FolderSettingsView }) {
  const { t, i18n } = useTranslation();
  const { intake, leftAlone } = item.file;
  const where =
    item.folder === ""
      ? t("library.folder.root")
      : item.folder.startsWith("/")
        ? t("dashboard.folderExternal")
        : item.folder;
  const parts = [where];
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
  return <span className="block truncate text-xs text-muted">{parts.join(" · ")}</span>;
}

/**
 * A video's transcription as one chip: running, queued or failed, else
 * "No subtitles" while it has none. Nothing once it has one.
 */
function transcriptionChip(
  item: LibraryItem,
  { transcriptionProgressByPath }: Transcription,
  t: TFunction,
): { label: string; tone: ChipTone } | null {
  const path = item.file.videoPath;
  if (item.kind !== "video" || !path) return null;
  const untranscribed = item.file.subtitles.length === 0;
  const progress = transcriptionProgressByPath[path];
  if (progress?.stage === "transcribing")
    return {
      label:
        typeof progress.pct === "number"
          ? t("library.row.transcribingPct", { pct: Math.round(progress.pct) })
          : t("library.row.transcribing"),
      tone: "accent",
    };
  if (progress?.stage === "preflighting") return { label: t("library.row.transcribeWaiting"), tone: "accent" };
  if (progress?.stage === "failed" && untranscribed)
    return { label: t("library.row.transcribeFailed"), tone: "danger" };
  if (untranscribed) {
    const issue = intakeIssue(item.file);
    return {
      label: issue ? t(`dashboard.scanConfirm.intake.${issue}`) : t("library.row.noSubtitles"),
      tone: item.file.leftAlone ? "muted" : "warning",
    };
  }
  return null;
}
