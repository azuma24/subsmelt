import { useId, useRef, type RefObject } from "react";
import { type CleanupChanges, type CleanupLine, isRestorable } from "../../../shared/transcript-cleanup";
import { useIsMobile, useTranscriptCleanupQuery } from "../../hooks";
import { useTranslation } from "../../i18n";
import { fullTime } from "../../lib";
import { IconButton } from "../../ui/Button";
import { ModalShell } from "../../ui/ModalShell";
import { InlineError } from "../../ui/QueryState";
import { CleanupChangeList } from "./CleanupChangeList";
import { CleanupRestoreBar } from "./CleanupRestore";

const SKELETON = "bg-surface-highlight motion-safe:animate-pulse";
const NOTE = "px-4 py-6 text-sm text-muted md:px-6";

interface CleanupChangesDialogProps {
  jobId: number;
  srtPath: string;
  onClose: () => void;
}

export function CleanupChangesDialog({ jobId, srtPath, onClose }: CleanupChangesDialogProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const titleId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const query = useTranscriptCleanupQuery(jobId);
  const changes = query.data;
  const fileName = srtPath.split("/").pop() || srtPath;
  return (
    <ModalShell
      labelledBy={titleId}
      onClose={onClose}
      overlayClassName="fixed inset-0 z-[60] flex items-center justify-center bg-scrim p-0 md:p-4"
      panelClassName={`flex w-full flex-col overflow-hidden bg-surface outline-hidden ${isMobile ? "h-full" : "max-h-[85vh] max-w-3xl rounded-md border border-border shadow-2"}`}
    >
      <div className="flex items-start justify-between gap-3 border-b border-border py-2 pl-4 pr-2 md:pl-6">
        <div className="min-w-0 py-1">
          <h3 id={titleId} className="text-base font-semibold text-text">
            {t("cleanupChanges.title")}
          </h3>
          <p className="truncate font-mono text-xs text-faint" title={srtPath}>
            {fileName}
          </p>
        </div>
        <IconButton icon="close" label={t("common.close")} onClick={onClose} />
      </div>
      <div
        ref={scroller}
        role="region"
        aria-labelledby={titleId}
        aria-busy={query.isPending}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the list holds no control, so the keyboard scrolls it from here.
        tabIndex={0}
        className="relative min-h-0 flex-1 overflow-y-auto"
      >
        {query.isPending ? (
          <ChangesSkeleton />
        ) : !changes ? (
          <div className="px-4 py-4 md:px-6">
            <InlineError
              message={t("cleanupChanges.loadFailed")}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          </div>
        ) : (
          <ChangesBody changes={changes} scroller={scroller} />
        )}
      </div>
      {changes?.status === "cleaned" && changes.lines.length > 0 && (
        <CleanupRestoreBar
          jobId={jobId}
          revision={changes.revision}
          lines={changes.lines}
          // Restore can go away once the list is read again; focus on it would drop out of the dialog.
          onListChanged={() => scroller.current?.focus({ preventScroll: true })}
        />
      )}
    </ModalShell>
  );
}

function ChangesBody({ changes, scroller }: { changes: CleanupChanges; scroller: RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation();
  if (changes.status === "restored") {
    return <p className={NOTE}>{t("cleanupChanges.status.restored", { date: fullTime(changes.restoredAt) })}</p>;
  }
  if (changes.status !== "cleaned") return <p className={NOTE}>{t(`cleanupChanges.status.${changes.status}`)}</p>;
  if (changes.lines.length === 0) return <p className={NOTE}>{t("cleanupChanges.none")}</p>;
  return (
    <>
      <ChangesSummary lines={changes.lines} cleanedAt={changes.cleanedAt} />
      <CleanupChangeList lines={changes.lines} scroller={scroller} />
    </>
  );
}

function ChangesSummary({ lines, cleanedAt }: { lines: readonly CleanupLine[]; cleanedAt: string }) {
  const { t } = useTranslation();
  const changedSince = lines.filter((line) => !isRestorable(line)).length;
  return (
    <div className="space-y-1 border-b border-border px-4 py-3 md:px-6">
      <p className="text-sm text-text">
        {t("cleanupChanges.summary", { count: lines.length, date: fullTime(cleanedAt) })}
      </p>
      {changedSince > 0 && (
        <p className="text-xs text-muted">{t("cleanupChanges.changedSinceNote", { count: changedSince })}</p>
      )}
    </div>
  );
}

function ChangesSkeleton() {
  const { t } = useTranslation();
  return (
    <div>
      <span className="sr-only">{t("cleanupChanges.loading")}</span>
      <div aria-hidden="true" className="border-b border-border px-4 py-3 md:px-6">
        <span className={`block h-4 w-48 rounded-sm ${SKELETON}`} />
      </div>
      {[0, 1, 2].map((row) => (
        <div
          key={row}
          aria-hidden="true"
          className="grid gap-x-4 gap-y-2 border-b border-border-subtle px-4 py-3 md:grid-cols-[8rem_minmax(0,1fr)] md:px-6"
        >
          <span className={`block h-4 w-16 rounded-sm ${SKELETON}`} />
          <span className="space-y-2">
            <span className={`block h-4 w-4/5 rounded-sm ${SKELETON}`} />
            <span className={`block h-4 w-3/5 rounded-sm ${SKELETON}`} />
          </span>
        </div>
      ))}
    </div>
  );
}
