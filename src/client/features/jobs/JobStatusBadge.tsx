import { useTranslation } from "../../i18n";
import type { TFunction } from "../../i18n";
import { STATUS_ICON, STATUS_LABEL_KEY } from "../../app/constants";
import type { Job } from "../../types";
import type { QueuePlace } from "../../../shared/queue-order";
import { StatusBadge, type StatusDescriptor, type StatusFlag, type StatusTone } from "../../ui/primitives";

// `skipped` gets its own tone: it means the file was never translated, so it
// must not look as inert as a merely queued `pending` job.
const JOB_TONE: Record<string, StatusTone> = {
  done: "ok",
  translating: "run",
  error: "bad",
  skipped: "warn",
};

function statusLabelKey(job: Pick<Job, "status"> & Partial<Pick<Job, "batch_id">>, place?: QueuePlace) {
  if (place === "paused") return "library.batch.pausedTag";
  if (job.status === "pending" && job.batch_id) return "library.batch.waitingTag";
  return STATUS_LABEL_KEY[job.status];
}

export function jobStatusDescriptor(
  job: Pick<Job, "status" | "force" | "priority"> & Partial<Pick<Job, "batch_id">>,
  t: TFunction,
  place?: QueuePlace,
): StatusDescriptor {
  const key = statusLabelKey(job, place);
  const label = key ? t(key) : job.status;
  const icon = STATUS_ICON[job.status];
  const flags: StatusFlag[] = [];
  if (job.force) flags.push({ icon: "forced", label: t("app.forceEnabled") });
  return {
    glyph: icon ? { icon } : "",
    label,
    tone: JOB_TONE[job.status] ?? "neutral",
    flags,
  };
}

/** A waiting job moved to the front with Run next. */
export const isRunNext = (job: Pick<Job, "status" | "priority">) => job.status === "pending" && job.priority > 0;

/** The job's status, with its place in line and a Next tag while it waits in the queue. */
export function JobStatusBadge({ job, place }: { job: Job; place?: QueuePlace }) {
  const { t } = useTranslation();
  return (
    <>
      {typeof place === "number" && (
        <span className="font-mono text-xs tabular-nums text-muted" title={t("dashboard.queue.position", { n: place })}>
          <span aria-hidden="true">{`#${place}`}</span>
          <span className="sr-only">{t("dashboard.queue.position", { n: place })}</span>
        </span>
      )}
      <StatusBadge status={jobStatusDescriptor(job, t, place)} />
      {isRunNext(job) && (
        <span className="rounded-full border border-accent-line bg-accent-soft px-2 text-xs font-medium leading-6 text-accent">
          {t("dashboard.queue.next")}
        </span>
      )}
    </>
  );
}
