import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation, type TFunction } from "../../i18n";
import * as api from "../../api";
import { useMutationWithInvalidation } from "../../hooks";
import type { Job } from "../../types";
import type { TranslationBatch } from "../../../shared/translation-batches";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { elapsedSince, estimateJobEta, estimateQueueEta, formatEta, recentDurationsSeconds } from "../dashboard/eta";
import { byStartTime } from "../../../shared/queue-order";
import { dashboardHref } from "./dashboard-params";
import { AutomationStatus, useScansOnItsOwn } from "./AutomationStatus";

const RECENT_DURATION_SAMPLE = 20;
const ETA_TICK_MS = 5_000;
// The band stays on screen above every view, so it names at most this many
// translating jobs and links the rest to the Queue.
const MAX_ACTIVE_LINES = 4;

interface QueueBandProps {
  jobs: Job[];
  batches: TranslationBatch[];
  queueRunning: boolean;
  waitingForGpu: boolean;
  onRunAll: () => void;
  onStop: () => void;
  busy: boolean;
}

/** The live queue above every view: what is translating, what waits, what runs on its own, and Run all or Stop. */
export function QueueBand({ jobs, batches, queueRunning, waitingForGpu, onRunAll, onStop, busy }: QueueBandProps) {
  const { t } = useTranslation();
  const running = new Set(batches.filter((batch) => batch.state === "running").map((batch) => batch.id));
  const waiting = jobs.filter((job) => job.status === "pending");
  const unbatchedPending = waiting.filter((job) => job.batch_id === null);
  const runnable = waiting.filter((job) => job.batch_id === null || running.has(job.batch_id));
  const activeJobs = jobs.filter((job) => job.status === "translating").sort(byStartTime);
  const hiddenActive = activeJobs.length - MAX_ACTIVE_LINES;
  const canStop = queueRunning || waitingForGpu;
  const scansOnItsOwn = useScansOnItsOwn();
  if (!canStop && !scansOnItsOwn && waiting.length === 0 && activeJobs.length === 0 && batches.length === 0)
    return null;

  const stateLabel = t(queueRunning ? "app.queueRunning" : waitingForGpu ? "youtube.status.gpuWait" : "app.queueIdle");
  const stateDot = queueRunning ? "bg-success animate-pulse" : waitingForGpu ? "bg-warning" : "bg-faint";
  const queueEtaMs = estimateQueueEta(
    unbatchedPending.length,
    recentDurationsSeconds(
      jobs.filter((job) => job.status === "done"),
      RECENT_DURATION_SAMPLE,
    ),
  );

  return (
    <section aria-label={stateLabel} className="shrink-0 border-b border-border bg-surface-raised px-4">
      <div className="flex min-h-touch flex-wrap items-center gap-x-3 gap-y-1">
        <span aria-hidden="true" title={stateLabel} className={`h-2 w-2 shrink-0 rounded-full ${stateDot}`} />
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
          <span aria-live="polite" className="text-sm font-medium text-text">
            {stateLabel}
          </span>
          <AutomationStatus />
        </div>
        {hiddenActive > 0 && (
          <Link
            to={dashboardHref({ status: "queue" })}
            className="inline-flex min-h-touch shrink-0 items-center text-xs font-medium text-accent hover:underline"
          >
            {t("dashboard.moreTranslating", { count: hiddenActive })}
          </Link>
        )}
        {unbatchedPending.length > 0 && (
          <span
            className="shrink-0 text-xs text-muted"
            title={queueEtaMs === null ? undefined : t("dashboard.queueEta", { time: formatEta(queueEtaMs) })}
          >
            {t("dashboard.moreInQueue", { count: unbatchedPending.length })}
          </span>
        )}
        <div className="ml-auto">
          {canStop ? (
            <ActionButton variant="danger" size="sm" onClick={onStop} busy={busy}>
              {t("dashboard.stop")}
            </ActionButton>
          ) : (
            <ActionButton variant="success" size="sm" onClick={onRunAll} busy={busy} disabled={runnable.length === 0}>
              {t("dashboard.runAll")}
            </ActionButton>
          )}
        </div>
      </div>
      {activeJobs.length > 0 && <ActiveJobLines jobs={activeJobs.slice(0, MAX_ACTIVE_LINES)} />}
      {batches.map((batch) => (
        <BatchLine key={batch.id} batch={batch} />
      ))}
    </section>
  );
}

export function batchCancelMessage(batch: TranslationBatch, t: TFunction, format: (n: number) => string): string {
  const waiting = batch.total - batch.settled - batch.translating;
  return [
    waiting > 0 && t("library.batch.cancelWaiting", { count: waiting, n: format(waiting) }),
    batch.translating > 0 &&
      t("library.batch.cancelTranslating", { count: batch.translating, n: format(batch.translating) }),
    t("library.batch.cancelFinished"),
  ]
    .filter(Boolean)
    .join(" ");
}

function BatchLine({ batch }: { batch: TranslationBatch }) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirm();
  const progressId = useId();
  const change = useMutationWithInvalidation(api.changeBatch);
  const format = (n: number) => n.toLocaleString(i18n.language);
  const folder = batch.folder === "" ? t("library.folders.all") : batch.folder.split("/").pop();
  const paused = batch.state === "paused";

  const cancel = async () => {
    const ok = await confirm({
      title: t("library.batch.cancelTitle", { folder, lang: batch.targetLang }),
      message: batchCancelMessage(batch, t, format),
      confirmLabel: t("library.batch.cancel"),
      cancelLabel: t("library.batch.keep"),
      danger: true,
    });
    if (ok) change.mutate({ id: batch.id, action: "cancel" });
  };

  return (
    <div className="flex min-h-touch flex-wrap items-center gap-x-3 gap-y-1 border-t border-border py-1">
      <span className="shrink-0 rounded-full border border-accent-line bg-accent-soft px-2 text-xs font-medium text-accent">
        {t("library.batch.tag")}
      </span>
      <span className="min-w-0 truncate text-sm font-medium text-text">
        {folder} → {batch.targetLang}
      </span>
      <progress id={progressId} max={Math.max(batch.total, 1)} value={batch.settled} className="meter w-24 shrink-0" />
      <label htmlFor={progressId} className="shrink-0 font-mono text-xs text-muted">
        {t("library.batch.progress", { done: format(batch.settled), total: format(batch.total) })}
        {batch.failed > 0 && ` · ${t("library.batch.failed", { count: batch.failed, n: format(batch.failed) })}`}
      </label>
      <span className="min-w-0 flex-1 basis-48 text-xs text-muted">
        {paused ? t("library.batch.paused") : t("library.batch.lowPriority")}
      </span>
      <div className="ml-auto flex gap-2">
        <ActionButton
          variant="ghost"
          size="sm"
          busy={change.isPending}
          onClick={() => change.mutate({ id: batch.id, action: paused ? "resume" : "pause" })}
        >
          {t(paused ? "library.batch.resume" : "library.batch.pause")}
        </ActionButton>
        <ActionButton variant="danger" size="sm" busy={change.isPending} onClick={() => void cancel()}>
          {t("library.batch.cancel")}
        </ActionButton>
      </div>
    </div>
  );
}

/** One row per translating job, with the connection, bar and figures in aligned columns. */
function ActiveJobLines({ jobs }: { jobs: Job[] }) {
  const { t } = useTranslation();
  // Progress arrives over SSE, but elapsed time advances on its own; tick so the
  // estimates keep falling between cue updates instead of looking frozen.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ETA_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <ul aria-label={t("app.currentlyTranslating")} className="flex flex-col gap-1 pb-2">
      {jobs.map((job) => (
        <ActiveJobLine key={job.id} job={job} now={now} />
      ))}
    </ul>
  );
}

function ActiveJobLine({ job, now }: { job: Job; now: number }) {
  const { t } = useTranslation();
  const nameId = useId();
  // A file's cue count arrives before the analysis pass, so total_cues alone can't say it is running.
  const analysing = job.total_cues === 0 || (job.analyzing_since !== null && job.completed_cues === 0);
  const pct = analysing ? 0 : Math.round((job.completed_cues / job.total_cues) * 100);
  const elapsedMs = elapsedSince(job.started_at, now);
  const eta =
    elapsedMs === null ? null : estimateJobEta({ completed: job.completed_cues, total: job.total_cues, elapsedMs });
  const connection = job.connection;

  // Phones have no room for the connection column, so the name's tooltip carries it there.
  return (
    <li className="flex min-h-7 min-w-0 items-center gap-3">
      <span
        id={nameId}
        className="min-w-0 flex-1 truncate text-sm text-text"
        title={[job.srt_path, connection?.label].filter(Boolean).join(" · ")}
      >
        {job.srt_path.split("/").pop()} → {job.lang_code}
      </span>
      <span
        className="hidden w-24 shrink-0 truncate text-xs text-muted sm:block"
        title={
          connection ? [connection.label, connection.model, connection.host].filter(Boolean).join(" — ") : undefined
        }
      >
        {connection?.label}
      </span>
      <progress
        max={100}
        value={analysing ? undefined : pct}
        aria-labelledby={nameId}
        className="meter w-16 shrink-0 sm:w-40"
      />
      <span
        className="shrink-0 whitespace-nowrap font-mono text-xs text-muted tabular-nums sm:w-32 sm:whitespace-normal"
        title={eta ? t("dashboard.cuesPerMinute", { rate: Math.round(eta.cuesPerMinute) }) : undefined}
      >
        {analysing ? t("dashboard.analysing") : `${pct}%`}
        {eta && (
          <span className="hidden sm:inline">{` · ${t("dashboard.etaLeft", { time: formatEta(eta.remainingMs) })}`}</span>
        )}
      </span>
    </li>
  );
}
