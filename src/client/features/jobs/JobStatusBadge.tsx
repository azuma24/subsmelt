import { useTranslation } from "../../i18n";
import type { TFunction } from "../../i18n";
import { STATUS_ICON, STATUS_LABEL_KEY } from "../../app/constants";
import type { Job } from "../../types";
import { StatusBadge, type StatusDescriptor, type StatusFlag, type StatusTone } from "../../ui/primitives";

// `skipped` gets its own tone: it means the file was never translated, so it
// must not look as inert as a merely queued `pending` job.
const JOB_TONE: Record<string, StatusTone> = {
  done: "ok",
  translating: "run",
  error: "bad",
  skipped: "warn",
};

export function jobStatusDescriptor(
  job: Pick<Job, "status" | "force" | "priority"> & Partial<Pick<Job, "batch_id">>,
  t: TFunction,
): StatusDescriptor {
  const key = job.status === "pending" && job.batch_id ? "library.batch.waitingTag" : STATUS_LABEL_KEY[job.status];
  const label = key ? t(key) : job.status;
  const icon = STATUS_ICON[job.status];
  const flags: StatusFlag[] = [];
  if (job.force) flags.push({ icon: "forced", label: t("app.forceEnabled") });
  if (job.priority > 0) flags.push({ icon: "pinned", label: t("app.pinned") });
  return {
    glyph: icon ? { icon } : "",
    label,
    tone: JOB_TONE[job.status] ?? "neutral",
    flags,
  };
}

export function JobStatusBadge({ job }: { job: Job }) {
  const { t } = useTranslation();
  return <StatusBadge status={jobStatusDescriptor(job, t)} />;
}
