import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { getErrorMessage } from "../../lib";
import { useMutationWithInvalidation } from "../../hooks";
import type { Job, SubtitleEntry, TaskStatus } from "../../types";
import { useJobActions } from "../../hooks/useJobActions";
import { useToast } from "../../ui/Toast";
import { Icon } from "../../ui/Icon";
import { RowActionsMenu } from "../../ui/RowActionsMenu";
import { LiveTranscript } from "../whisper/LiveTranscript";
import { TranslateFileForm } from "./TranslateFileForm";
import {
  isManualTranscriptionBusy,
  type ManualTranscriptionProgress,
  type TranscribePostAction,
} from "./transcription-progress";
import type { QueuePlace } from "../../../shared/queue-order";
import { languageState } from "./library-model";
import { getTaskStatus, languageStatusDisplay, REVIEW_STATE_KEY, stageText, stageTone } from "./task-status";
import { LanguageChip } from "./LanguageChip";
import { TranscribeAgainAction, type TranscribeAgainActionProps } from "./TranscribeAgainDialog";

const SECONDARY =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm border border-border bg-surface px-3 text-sm font-medium text-text transition-colors duration-fast hover:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-45";
// Scan in the page header is the screen's one filled button; panel actions stay outlined.
const EMPHASIS =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm border border-accent-line bg-accent-soft px-3 text-sm font-medium text-accent transition-colors duration-fast hover:border-accent disabled:cursor-not-allowed disabled:opacity-45";
const DANGER =
  "inline-flex min-h-touch items-center justify-center gap-2 rounded-sm border border-danger-line bg-surface px-3 text-sm font-medium text-danger transition-colors duration-fast hover:bg-danger-soft disabled:cursor-not-allowed disabled:opacity-45";
const HEADING = "text-xs font-semibold uppercase tracking-wide text-muted";

export interface FailedTask {
  task: TaskStatus;
  job: Job;
}

/** The one place a failure is retried; language rows only point here. */
export function ErrorBlock({ failed, busy, onRetry }: { failed: FailedTask[]; busy: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <section role="alert" className="space-y-3 rounded-md border border-danger-line bg-danger-soft p-4">
      <h3 className="text-sm font-semibold text-danger">{t("library.panel.failed", { count: failed.length })}</h3>
      <ul className="space-y-1">
        {failed.map(({ task, job }) => (
          <li key={job.id} className="text-sm text-text">
            <span className="font-mono text-xs text-danger">{task.langCode}</span>{" "}
            <span className="[overflow-wrap:anywhere]">{job.error || t("dashboard.status.error")}</span>
          </li>
        ))}
      </ul>
      <button type="button" onClick={onRetry} disabled={busy} className={DANGER}>
        <Icon name="retry" />
        {failed.length === 1 ? t("library.panel.retry") : t("library.panel.retryAll", { count: failed.length })}
      </button>
    </section>
  );
}

interface TranscribeBlockProps {
  enabled: boolean;
  progress: ManualTranscriptionProgress | undefined;
  onTranscribe: (postAction: TranscribePostAction) => void;
  onCancel: () => void;
}

export function TranscribeBlock({ enabled, progress, onTranscribe, onCancel }: TranscribeBlockProps) {
  const { t } = useTranslation();
  const busy = isManualTranscriptionBusy(progress);
  if (!enabled) {
    return (
      <section className="space-y-2 rounded-md border border-border bg-surface-raised p-4">
        <h3 className="text-sm font-semibold text-text">{t("library.panel.noSubtitlesTitle")}</h3>
        <p className="text-sm text-muted">{t("library.panel.sttOff")}</p>
        <Link
          to="/settings?section=stt"
          className="inline-flex min-h-touch items-center text-sm font-medium text-accent underline"
        >
          {t("library.panel.openSttSettings")}
        </Link>
      </section>
    );
  }
  return (
    <section className="space-y-3 rounded-md border border-border bg-surface-raised p-4">
      <h3 className="text-sm font-semibold text-text">{t("library.panel.noSubtitlesTitle")}</h3>
      <p className="text-sm text-muted">{t("library.panel.noSubtitlesBody")}</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => onTranscribe("transcribe_and_translate")}
          className={EMPHASIS}
        >
          {busy && progress?.postAction === "transcribe_and_translate"
            ? t("scan.transcription.working")
            : t("scan.transcription.transcribeTranslate")}
        </button>
        <button type="button" disabled={busy} onClick={() => onTranscribe("transcribe_only")} className={SECONDARY}>
          {busy && progress?.postAction === "transcribe_only"
            ? t("scan.transcription.working")
            : t("scan.transcription.transcribe")}
        </button>
        {progress?.stage === "transcribing" && (
          <button type="button" onClick={onCancel} className={DANGER}>
            {t("scan.transcription.cancel")}
          </button>
        )}
      </div>
      {progress && (
        <p role="status" className={`text-sm ${stageTone(progress.stage)}`}>
          {stageText(progress, t)}
        </p>
      )}
      {progress?.stage === "transcribing" && typeof progress.pct === "number" && (
        <div className="h-2 overflow-hidden rounded-full bg-surface" aria-hidden="true">
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-base"
            style={{ width: `${Math.max(0, Math.min(100, progress.pct))}%` }}
          />
        </div>
      )}
      {progress?.stage === "transcribing" && progress.liveSegment && <LiveTranscript segment={progress.liveSegment} />}
    </section>
  );
}

interface SubtitleLanguagesProps {
  subtitle: SubtitleEntry;
  jobsById: Map<number, Job>;
  /** Each waiting job's place in line, as the queue will run them. */
  queue?: ReadonlyMap<number, QueuePlace>;
  showName: boolean;
  /** The folder skips subtitles without a video, which is why this one has no languages. */
  skippedWithoutVideo?: boolean;
  onOpenFolderSettings?: () => void;
  onPreview: (jobId: number) => void;
  again?: TranscribeAgainActionProps;
}

interface LanguageActionsProps {
  srtPath: string;
  task: TaskStatus;
  status: string;
  job: Job | undefined;
  onPreview: (jobId: number) => void;
}

/** What can be done with one language of a subtitle: one button for the usual next step, the rest in a menu. */
function LanguageActions({ srtPath, task, status, job, onPreview }: LanguageActionsProps) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const navigate = useNavigate();
  const actions = useJobActions();
  const translateMutation = useMutationWithInvalidation(api.translateFile);
  const state = languageState(status);

  if (!job) {
    if (state !== "missing") return null;
    const translate = async () => {
      try {
        const result = await translateMutation.mutateAsync({ srtPath, taskId: task.taskId });
        addToast(
          t(result.created ? "scan.translateFile.queued" : "scan.translateFile.alreadyQueued", {
            lang: task.targetLang,
          }),
          result.created ? "success" : "info",
        );
      } catch (e) {
        addToast(getErrorMessage(e), "error");
      }
    };
    return (
      <button
        type="button"
        onClick={() => void translate()}
        disabled={translateMutation.isPending}
        className={SECONDARY}
      >
        {t("scan.translateFile.submit")}
      </button>
    );
  }

  const details = { label: t("library.panel.jobDetails"), onClick: () => navigate(`/jobs/${job.id}`) };
  const primary = (() => {
    if (state === "done" && status !== "skipped")
      return { label: t("library.panel.preview"), onClick: () => onPreview(job.id), busy: false };
    if (state === "translating")
      return { label: t("library.panel.cancel"), onClick: () => actions.cancel(job.id), busy: actions.isCancelling };
    if (state === "queued" && job.priority > 0)
      return {
        label: t("dashboard.action.moveBack"),
        onClick: () => actions.moveBack(job.id),
        busy: actions.isMovingBack,
      };
    if (state === "queued")
      return {
        label: t("dashboard.action.runNext"),
        onClick: () => actions.runNext(job.id),
        busy: actions.isMovingNext,
      };
    return null;
  })();
  const more =
    state === "done"
      ? [
          status === "skipped"
            ? { label: t("dashboard.action.translateAnyway"), onClick: () => actions.retranslate(job.id) }
            : { label: t("dashboard.action.retranslate"), onClick: () => actions.retranslate(job.id) },
          details,
          ...(job.review_state
            ? [{ label: t("review.now.cancel"), onClick: () => actions.cancelReview(job.id), danger: true }]
            : []),
        ]
      : state === "queued"
        ? [
            details,
            { label: t("library.panel.removeFromQueue"), onClick: () => void actions.remove(job.id), danger: true },
          ]
        : state === "error"
          ? [{ label: t("dashboard.action.logs"), onClick: () => navigate(`/settings/logs?job=${job.id}`) }, details]
          : state === "translating"
            ? [{ label: t("library.panel.preview"), onClick: () => onPreview(job.id) }, details]
            : [details];
  return (
    <span className="flex items-center gap-2">
      {primary && (
        <button type="button" onClick={primary.onClick} disabled={primary.busy} className={SECONDARY}>
          {primary.label}
        </button>
      )}
      <RowActionsMenu items={more} />
    </span>
  );
}

export function SubtitleLanguages({
  subtitle,
  jobsById,
  queue,
  showName,
  skippedWithoutVideo = false,
  onOpenFolderSettings,
  onPreview,
  again,
}: SubtitleLanguagesProps) {
  const { t } = useTranslation();
  const [translating, setTranslating] = useState(false);
  return (
    <section className="space-y-2">
      <h3 className={HEADING}>{t("library.panel.languages")}</h3>
      {showName && (
        <p className="text-xs text-muted [overflow-wrap:anywhere]">
          <span className="font-mono">{subtitle.srtName}</span>
          {subtitle.extracted && ` · ${t("library.embedded.origin")}`}
        </p>
      )}
      {subtitle.tasks.length === 0 && skippedWithoutVideo ? (
        <p className="text-sm text-muted">
          {t("library.panel.skippedWithoutVideo")}{" "}
          <button type="button" onClick={onOpenFolderSettings} className="font-medium text-accent underline">
            {t("library.panel.openFolderSettings")}
          </button>
        </p>
      ) : subtitle.tasks.length === 0 ? (
        <p className="text-sm text-muted">
          {t("library.panel.noLanguages")}{" "}
          <Link to="/settings/languages" className="font-medium text-accent underline">
            {t("library.panel.openLanguageSettings")}
          </Link>
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {[...subtitle.tasks]
            .sort((a, b) => a.taskId - b.taskId)
            .map((task) => {
              const status = getTaskStatus(task, jobsById);
              const state = languageState(status);
              const job = task.jobId === null ? undefined : jobsById.get(task.jobId);
              const progress =
                state !== "translating" || !job || job.total_cues === 0
                  ? ""
                  : job.reviewing_since !== null
                    ? ` · ${t("dashboard.reviewing")}`
                    : ` ${job.completed_cues}/${job.total_cues}`;
              const place = job ? queue?.get(job.id) : undefined;
              const statusText =
                typeof place === "number"
                  ? t("dashboard.queue.position", { n: place })
                  : place === "paused"
                    ? t("library.batch.pausedTag")
                    : `${t(languageStatusDisplay(task, status).labelKey ?? status)}${progress}`;
              const review = job?.review_state ? t(REVIEW_STATE_KEY[job.review_state]) : null;
              return (
                <li key={task.taskId} className="flex min-h-touch flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                  <LanguageChip task={task} status={status} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm text-text">{task.targetLang}</span>
                    <span className={`block text-xs ${state === "error" ? "text-danger" : "text-muted"}`}>
                      {state === "error" ? t("library.panel.seeError") : statusText}
                    </span>
                    {review && (
                      <span role="status" className="block text-xs text-accent">
                        {review}
                      </span>
                    )}
                  </span>
                  <LanguageActions
                    srtPath={subtitle.srtPath}
                    task={task}
                    status={status}
                    job={job}
                    onPreview={onPreview}
                  />
                </li>
              );
            })}
        </ul>
      )}
      {translating ? (
        <TranslateFileForm
          srtPath={subtitle.srtPath}
          existingTasks={subtitle.tasks}
          onQueued={() => setTranslating(false)}
          onCancel={() => setTranslating(false)}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setTranslating(true)} className={SECONDARY}>
            {t("library.panel.translateTo")}
          </button>
          {again && <TranscribeAgainAction {...again} />}
        </div>
      )}
    </section>
  );
}
