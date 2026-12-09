import { useRef, useState } from "react";
import { APPLY_SKIPS, type ApplyAllResult, type ApplySkip } from "../../../shared/review";
import { type TFunction, useTranslation } from "../../i18n";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { useToast } from "../../ui/Toast";
import { applyErrorMessage } from "./useReviewActions";

/** Apply all needs at least this many suggestions on offer; one has its own Apply. */
const APPLY_ALL_MIN = 2;

/** Writes every suggestion the preview offers, after a confirm, and says what it applied and skipped. */
export function ApplyAllSuggestions({
  offered,
  file,
  applyAll,
}: {
  /** Suggestions on offer: open, and their line unchanged since the review. */
  offered: number;
  file: string;
  applyAll: () => Promise<ApplyAllResult>;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const [busy, setBusy] = useState(false);
  // The button goes away once fewer than two suggestions are left; focus on it would drop out of the preview.
  const region = useRef<HTMLDivElement>(null);
  const run = async () => {
    const confirmed = await confirm({
      title: t("review.applyAll.confirmTitle", { count: offered }),
      message: t("review.applyAll.confirmMessage", { file }),
      confirmLabel: t("review.applyAll.confirm"),
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const result = await applyAll();
      const skipped = result.skipped.length > 0;
      addToast(appliedMessage(t, result), skipped ? "info" : "success", { persistent: skipped });
    } catch (error) {
      addToast(applyErrorMessage(t, error), "error");
    } finally {
      setBusy(false);
      if (document.activeElement === document.body) region.current?.focus({ preventScroll: true });
    }
  };
  return (
    <div ref={region} tabIndex={-1} className="ml-auto outline-none">
      {offered >= APPLY_ALL_MIN && (
        <ActionButton variant="ghost" size="sm" busy={busy} onClick={() => void run()}>
          {busy ? t("review.applying") : t("review.applyAll.button", { count: offered })}
        </ActionButton>
      )}
    </div>
  );
}

/** "Applied 3 suggestions." and, when some were skipped, how many for each reason. */
export function appliedMessage(t: TFunction, result: ApplyAllResult): string {
  const byReason = (reason: ApplySkip) => result.skipped.filter((skip) => skip.reason === reason).length;
  const sentences = [
    result.applied.length > 0
      ? t("review.applyAll.applied", { count: result.applied.length })
      : t("review.applyAll.noneApplied"),
  ];
  for (const reason of APPLY_SKIPS) {
    const count = byReason(reason);
    if (count > 0) sentences.push(t(`review.applyAll.skipped.${reason}`, { count }));
  }
  return sentences.join(" ");
}
