import { useTranslation } from "../../i18n";
import { useLoadState, useTranscriptionHistoryQuery } from "../../hooks";
import { LoadRegion } from "../../ui/QueryState";
import { TranscriptionHistoryPanel } from "./TranscriptionHistoryPanel";
import type { UseManualTranscriptionResult } from "./useManualTranscription";

/** As many as the Transcribe page lists, so the two share one cached history. */
const HISTORY_LIMIT = 20;
const SKELETON_CARDS = 3;
const SECONDARY =
  "inline-flex min-h-touch items-center justify-center rounded-sm border border-border bg-surface px-3 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised";

interface TranscriptionsViewProps {
  /** Speech to text is set up; until the settings load the history waits. */
  enabled: boolean;
  transcription: Pick<
    UseManualTranscriptionResult,
    "transcribingPath" | "isRetryPending" | "isTranscribePending" | "handleRetryTranscription"
  >;
  /** Shows the Files view on the videos that still have no subtitle. */
  onShowVideos: () => void;
}

/** The Library's Transcriptions tab: the recent transcription runs, each file's latest with its Retry. */
export function TranscriptionsView({ enabled, transcription, onShowVideos }: TranscriptionsViewProps) {
  const { t } = useTranslation();
  const history = useTranscriptionHistoryQuery(enabled, HISTORY_LIMIT);
  const load = useLoadState(history);
  const attempts = history.data?.attempts ?? [];
  return (
    <LoadRegion
      state={load}
      label={t("transcriptionHistory.title")}
      skeleton={<HistorySkeleton />}
      loadFailed={(message) => t("transcriptionHistory.loadFailed", { message })}
      refreshFailed={(message) => t("transcriptionHistory.refreshFailed", { message })}
      onRetry={() => history.refetch()}
      errorClassName="px-4 pt-4"
    >
      {attempts.length === 0 ? (
        <div className="p-4">
          <div className="rounded-md border border-dashed border-border bg-surface-raised px-4 py-12 text-center">
            <p className="text-sm font-medium text-text">{t("transcriptionHistory.empty")}</p>
            <p className="mx-auto mt-2 max-w-prose text-sm text-muted">{t("library.transcriptions.emptyBody")}</p>
            <button type="button" onClick={onShowVideos} className={`${SECONDARY} mt-4`}>
              {t("library.transcriptions.showVideos")}
            </button>
          </div>
        </div>
      ) : (
        <TranscriptionHistoryPanel
          attempts={attempts}
          transcribingPath={transcription.transcribingPath}
          isRetryPending={transcription.isRetryPending}
          isTranscribePending={transcription.isTranscribePending}
          onRetry={transcription.handleRetryTranscription}
        />
      )}
    </LoadRegion>
  );
}

/** Placeholder cards in the history's own layout while it loads. */
function HistorySkeleton() {
  return (
    <div aria-hidden="true" className="space-y-3 p-4">
      <div className="space-y-2">
        <div className="h-4 w-40 rounded-sm bg-surface-highlight" />
        <div className="h-3 w-56 rounded-sm bg-surface-raised" />
      </div>
      {Array.from({ length: SKELETON_CARDS }, (_, i) => (
        <div key={i} className="space-y-2 rounded-sm border border-border bg-surface-raised p-3">
          <div className="h-4 w-2/3 rounded-sm bg-surface-highlight" />
          <div className="h-3 w-1/3 rounded-sm bg-surface-highlight" />
        </div>
      ))}
    </div>
  );
}
