import {
  type ActiveReviewMode,
  countReviewFlags,
  parseReviewOutcome,
  type ReviewFlag,
  type ReviewSkip,
} from "../../../shared/review";
import { useFinishedJobPreview } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import type { Job } from "../../types";
import { InlineError } from "../../ui/QueryState";
import { TONE } from "./LanguageChip";

const HEADING = "mb-1 text-xs font-semibold uppercase tracking-wide text-faint";
const CHIP = `inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE.warning}`;
const SKELETON = "bg-surface-highlight motion-safe:animate-pulse";

/** The summary's words for the flagged lines that hold their suggestion, and for the rest. */
const OUTCOME_KEYS: Record<ActiveReviewMode, { applied: string; open: string }> = {
  flag: { applied: "review.holdsSuggestion", open: "review.offerApply" },
  fix: { applied: "review.correctedCount", open: "review.needsLook" },
};

/** What the job's last run reviewed, for the job details: nothing when the review did not run. */
export function ReviewSection({ job }: { job: Job }) {
  const outcome = parseReviewOutcome(job.review_pass);
  if (!outcome) return null;
  return outcome.status === "skipped" ? (
    <ReviewSkipped reason={outcome.reason} />
  ) : (
    <ReviewFindings jobId={job.id} mode={outcome.mode} />
  );
}

function ReviewSkipped({ reason }: { reason: ReviewSkip }) {
  const { t } = useTranslation();
  return (
    <section>
      <div className={HEADING}>{t("review.title")}</div>
      <p className="text-sm text-muted">{t(`review.skipped.${reason}`)}</p>
    </section>
  );
}

function ReviewFindings({ jobId, mode }: { jobId: number; mode: ActiveReviewMode }) {
  const { t } = useTranslation();
  const preview = useFinishedJobPreview(jobId);
  const review = preview.data?.review;
  const loading = preview.isPending || (!review && preview.isFetching);
  if (preview.data && !review && !loading) return null;
  return (
    <section aria-busy={loading}>
      <div className={HEADING}>{t("review.title")}</div>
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
      ) : (
        <ReviewCounts mode={mode} flags={review.flags} />
      )}
    </section>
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

function ReviewCounts({ mode, flags }: { mode: ActiveReviewMode; flags: ReviewFlag[] }) {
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

/** How many lines the review flagged, then how many hold their suggestion and what the rest need, in the mode's words. */
export function reviewSummary(t: TFunction, mode: ActiveReviewMode, flags: readonly ReviewFlag[]): string {
  const { applied } = countReviewFlags(flags);
  const open = flags.length - applied;
  const keys = OUTCOME_KEYS[mode];
  const sentences = [t("review.flaggedCount", { count: flags.length })];
  if (applied > 0) sentences.push(t(keys.applied, { count: applied }));
  if (open > 0) sentences.push(t(keys.open, { count: open }));
  return sentences.join(" ");
}
