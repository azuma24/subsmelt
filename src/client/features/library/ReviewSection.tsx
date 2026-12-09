import { useRef } from "react";
import {
  type ActiveReviewMode,
  countReviewFlags,
  isReviewableOutput,
  type JobReviewFlag,
  parseReviewOutcome,
  type ReviewGap,
  type ReviewSkip,
} from "../../../shared/review";
import { useFinishedJobPreview } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import type { Job } from "../../types";
import { InlineError } from "../../ui/QueryState";
import { TONE } from "./LanguageChip";
import { ReviewNowAction } from "./ReviewNowAction";

const HEADING = "mb-1 text-xs font-semibold uppercase tracking-wide text-faint";
const CHIP = `inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE.warning}`;
const SKELETON = "bg-surface-highlight motion-safe:animate-pulse";

const OUTCOME_KEYS: Record<ActiveReviewMode, { applied: string; open: string }> = {
  flag: { applied: "review.holdsSuggestion", open: "review.offerApply" },
  fix: { applied: "review.correctedCount", open: "review.needsLook" },
};

export function ReviewSection({ job }: { job: Job }) {
  // Review now takes its own button away; focus on it would drop out of the drawer.
  const region = useRef<HTMLElement>(null);
  const keepFocus = () => {
    if (region.current?.contains(document.activeElement)) region.current.focus({ preventScroll: true });
  };
  const body = reviewBody(job, keepFocus);
  if (!body) return null;
  // A body with nothing to show, as while a rerun replaces the review, leaves the section empty and hidden.
  return (
    <section ref={region} tabIndex={-1} className="outline-none empty:hidden">
      {body}
    </section>
  );
}

function ReviewHeading() {
  const { t } = useTranslation();
  return <div className={HEADING}>{t("review.title")}</div>;
}

function reviewBody(job: Job, onQueued: () => void) {
  if (job.requested_review) return <ReviewQueued job={job} />;
  const outcome = parseReviewOutcome(job.review_pass);
  const offered = job.status === "done" && isReviewableOutput(job.output_path);
  if (!outcome) return offered ? <NotReviewed job={job} onQueued={onQueued} /> : null;
  const again = offered && <ReviewNowAction job={job} again onQueued={onQueued} />;
  if (outcome.status === "skipped") return <ReviewSkipped reason={outcome.reason} action={again} />;
  return <ReviewFindings jobId={job.id} mode={outcome.mode} gap={outcome.gap} action={outcome.gap && again} />;
}

function NotReviewed({ job, onQueued }: { job: Job; onQueued: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <ReviewHeading />
      <p className="text-sm text-text">{t("review.now.notReviewed")}</p>
      <ReviewNowAction job={job} again={false} onQueued={onQueued} />
    </>
  );
}

function ReviewQueued({ job }: { job: Job }) {
  const { t } = useTranslation();
  return (
    <>
      <ReviewHeading />
      <p className="text-sm text-text" role="status">
        {t(job.status === "translating" ? "review.now.running" : "review.now.waiting")}
      </p>
    </>
  );
}

function ReviewSkipped({ reason, action }: { reason: ReviewSkip; action: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <>
      <ReviewHeading />
      <p className="text-sm text-muted">{t(`review.skipped.${reason}`)}</p>
      {action}
    </>
  );
}

function ReviewFindings({
  jobId,
  mode,
  gap,
  action,
}: {
  jobId: number;
  mode: ActiveReviewMode;
  gap?: ReviewGap;
  action: React.ReactNode;
}) {
  const { t } = useTranslation();
  const preview = useFinishedJobPreview(jobId);
  const review = preview.data?.review;
  const loading = preview.isPending || (!review && preview.isFetching);
  if (preview.data && !review && !loading) return null;
  return (
    <div aria-busy={loading}>
      <ReviewHeading />
      {loading ? (
        <ReviewSkeleton />
      ) : !review ? (
        <InlineError
          message={t("review.loadFailed")}
          onRetry={() => void preview.refetch()}
          retrying={preview.isFetching}
        />
      ) : review.flags.length === 0 ? (
        <p className="text-sm text-text">{t("review.none")}</p>
      ) : countReviewFlags(review.flags).flagged === 0 ? (
        <p className="text-sm text-text">{t("review.allDismissed", { count: review.flags.length })}</p>
      ) : (
        <ReviewCounts mode={mode} flags={review.flags} />
      )}
      {gap && !loading && (
        <p className="mt-2 text-sm text-muted">{t(`review.gap.${gap.reason}`, { lines: gap.lines, total: gap.of })}</p>
      )}
      {!loading && action}
    </div>
  );
}

function ReviewSkeleton() {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <span className="sr-only">{t("review.checking")}</span>
      <span aria-hidden="true" className="flex gap-1">
        <span className={`h-5 w-28 rounded-full ${SKELETON}`} />
        <span className={`h-5 w-20 rounded-full ${SKELETON}`} />
      </span>
      <span aria-hidden="true" className={`block h-4 w-3/4 rounded-sm ${SKELETON}`} />
    </div>
  );
}

function ReviewCounts({ mode, flags }: { mode: ActiveReviewMode; flags: JobReviewFlag[] }) {
  const { t } = useTranslation();
  const { counts } = countReviewFlags(flags);
  return (
    <div className="space-y-2">
      <ul className="flex flex-wrap gap-1">
        {counts.map(({ issue, count }) => (
          <li key={issue} className={CHIP}>
            {t(`review.count.${issue}`, { count })}
          </li>
        ))}
      </ul>
      <p className="text-sm text-text">{reviewSummary(t, mode, flags)}</p>
    </div>
  );
}

export function reviewSummary(t: TFunction, mode: ActiveReviewMode, flags: readonly JobReviewFlag[]): string {
  const { flagged, applied, open } = countReviewFlags(flags);
  const keys = OUTCOME_KEYS[mode];
  const sentences = [t("review.flaggedCount", { count: flagged })];
  if (applied > 0) sentences.push(t(keys.applied, { count: applied }));
  if (open > 0) sentences.push(t(keys.open, { count: open }));
  return sentences.join(" ");
}
