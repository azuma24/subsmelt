import { useMutation, useQueryClient } from "@tanstack/react-query";
import { fixJobsQuality } from "../../api";
import { useTranslation } from "../../i18n";
import { useConfirm } from "../../ui/ConfirmModal";
import { useToast } from "../../ui/Toast";
import { bulkFixMessage } from "./bulk-fix-message";

/**
 * Fix quality on many finished translations: one confirm that names how many
 * files, one request the server works through file by file, then one toast
 * with what it fixed and why it skipped any. Resolves true once it ran.
 */
export function useBulkQualityFix() {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const mutation = useMutation({ mutationFn: fixJobsQuality });

  const run = async (ids: number[]): Promise<boolean> => {
    const ok = await confirm({
      title: t("qualityChecks.bulk.confirmTitle", { count: ids.length }),
      message: t("qualityChecks.bulk.confirmMessage"),
      confirmLabel: t("qualityChecks.fix"),
    });
    if (!ok) return false;
    try {
      const result = await mutation.mutateAsync(ids);
      const clean = result.skipped.length === 0;
      addToast(bulkFixMessage(t, result), clean ? "success" : "info", { persistent: !clean });
      return true;
    } catch {
      addToast(t("qualityChecks.bulk.failed"), "error");
      return false;
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["job-preview"] });
    }
  };
  return { run, isPending: mutation.isPending };
}
