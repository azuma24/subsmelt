import { type TFunction, useTranslation } from "../../i18n";
import { Icon } from "../../ui/Icon";
import type { FlagCounts } from "./flag-counts";

/** What the badge counts, in words: "3 review flags, 12 quality flags". */
export function flagCountsLabel(t: TFunction, { review, quality }: FlagCounts): string {
  const reviewFlags = t("library.flags.review", { count: review });
  const qualityFlags = t("library.flags.quality", { count: quality });
  if (review > 0 && quality > 0) return t("library.flags.both", { review: reviewFlags, quality: qualityFlags });
  return review > 0 ? reviewFlags : qualityFlags;
}

/**
 * A finished translation's flags beside its language chip: one number, and
 * what it counts in its name and on hover. It sits in the row's button, so a
 * click opens what the row opens.
 */
export function FlagBadge({ flags }: { flags: FlagCounts }) {
  const { t } = useTranslation();
  const label = flagCountsLabel(t, flags);
  return (
    <span title={label} className="inline-flex h-5 items-center gap-1 px-1 font-mono text-xs tabular-nums text-muted">
      <Icon name="flag" className="text-warning" />
      <span aria-hidden="true">{flags.review + flags.quality}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}
