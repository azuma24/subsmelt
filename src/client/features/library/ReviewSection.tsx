import { useLayoutEffect, useRef } from "react";
import {
  type ActiveReviewMode,
  countReviewFlags,
  isReviewableOutput,
  type JobReviewFlag,
  parseReviewOutcome,
  type ReviewGap,
  type ReviewRefusal,
} from "../../../shared/review";
import type { ReviewState } from "../../../shared/jobs";
import { useJobActions } from "../../hooks/useJobActions";
import { ActionButton } from "../../ui/primitives";
import { REVIEW_STATE_KEY } from "./task-status";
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
  const region = useKeptFocus(`${job.review_state}:${job.review_pass}`);
  const body = reviewBody(job);
  if (!body) return null;
  // A body with nothing to show, as while a rerun replaces the review, leaves the section empty and hidden.
  return (
    <section ref={region} tabIndex={-1} className="outline-none empty:hidden">
      {body}
    </section>
  );
}

// Review now and Cancel review each take their own button away when the review moves on, and focus
// on it would drop out of the drawer: it goes to the section instead.
function useKeptFocus(shown: string) {
  const region = useRef<HTMLElement>(null);
  const wasShown = useRef(shown);
  // Read while rendering: the button that held focus is still in the document then, and gone once committed.
  const held = useRef(false);
  held.current = region.current?.contains(document.activeElement) ?? false;
  useLayoutEffect(() => {
    if (shown !== wasShown.current && held.current && document.activeElement === document.body)
      region.current?.focus({ preventScroll: true });
    wasShown.current = shown;
  }, [shown]);
  return region;
}

function ReviewHeading() {
  const { t } = useTranslation();
  return <div className={HEADING}>{t("review.title")}</div>;
}

// A review that waits or runs sits on top of what the last one found: the file is a finished translation throughout.
function reviewBody(job: Job) {
  const outcome = parseReviewOutcome(job.review_pass);
  const active = job.review_state && <ReviewInProgress job={job} state={job.review_state} />;
  const offered = !active && job.status === "done" && isReviewableOutput(job.output_path);
  if (!outcome) {
    if (active) return <Unreviewed>{active}</Unreviewed>;
    return offered ? <NotReviewed job={job} /> : null;
  }
  const again = offered && <ReviewNowAction job={job} again />;
  if (outcome.status === "skipped") return <ReviewSkipped reason={outcome.reason} action={active || again} />;
  const { mode, gap, retry } = outcome;
  return (
    <ReviewFindings jobId={job.id} mode={mode} gap={gap} retry={retry} action={active || ((gap || retry) && again)} />
  );
}

function Unreviewed({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ReviewHeading />
      {children}
    </>
  );
}

function NotReviewed({ job }: { job: Job }) {
  const { t } = useTranslation();
  return (
    <>
      <ReviewHeading />
      <p className="text-sm text-text">{t("review.now.notReviewed")}</p>
      <ReviewNowAction job={job} again={false} />
    </>
  );
}

/** The review asked for by hand, while it waits or runs, with the way to call it off. */
function ReviewInProgress({ job, state }: { job: Job; state: ReviewState }) {
  const { t } = useTranslation();
  const actions = useJobActions();
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <p role="status" className="min-w-0 flex-1 basis-48 text-sm text-text">
        <span className={`mr-2 inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE.accent}`}>
          {t(REVIEW_STATE_KEY[state])}
        </span>
        {t(state === "running" ? "review.now.running" : "review.now.waiting")}
      </p>
      <ActionButton
        variant="ghost"
        size="sm"
        busy={actions.isCancellingReview}
        onClick={() => actions.cancelReview(job.id)}
      >
        {t("review.now.cancel")}
      </ActionButton>
    </div>
  );
}

function ReviewSkipped({ reason, action }: { reason: ReviewRefusal; action: React.ReactNode }) {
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
  retry,
  action,
}: {
  jobId: number;
  mode: ActiveReviewMode;
  gap?: ReviewGap;
  retry?: ReviewRefusal;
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
      {retry && !loading && (
        <p className="mt-2 text-sm text-muted">{`${t(`review.skipped.${retry}`)} ${t("review.retryKept")}`}</p>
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
