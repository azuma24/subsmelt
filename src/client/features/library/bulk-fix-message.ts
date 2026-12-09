import { type BulkQualityFixResult, QUALITY_FIX_REFUSALS } from "../../../shared/quality";
import type { TFunction } from "../../i18n";

/** What a Fix quality run did: the lines and files it fixed, the files it found clean, then why it skipped any. */
export function bulkFixMessage(t: TFunction, result: BulkQualityFixResult): string {
  const { fixed, files, unchanged, skipped } = result;
  const lead =
    fixed > 0
      ? [
          t("qualityChecks.bulk.fixed", {
            lines: t("qualityChecks.bulk.lines", { count: fixed }),
            files: t("qualityChecks.bulk.files", { count: files }),
          }),
          ...(unchanged > 0 ? [t("qualityChecks.bulk.unchanged", { count: unchanged })] : []),
        ]
      : unchanged > 0
        ? [t("qualityChecks.bulk.nothingFixed")]
        : [];
  const reasons = QUALITY_FIX_REFUSALS.flatMap((reason) => {
    const count = skipped.filter((skip) => skip.reason === reason).length;
    return count > 0 ? [t(`qualityChecks.bulk.skipped.${reason}`, { count })] : [];
  });
  return [...lead, ...reasons].join(" ");
}
