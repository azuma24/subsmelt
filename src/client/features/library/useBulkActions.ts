import { useTranslation } from "../../i18n";
import * as api from "../../api";
import { useMutationWithInvalidation } from "../../hooks";
import type { Job } from "../../types";
import { useConfirm } from "../../ui/ConfirmModal";
import type { RowActionsMenuItem } from "../../ui/RowActionsMenu";
import { useToast } from "../../ui/Toast";
import { fixableJobIds, rowJobs, type FileRow } from "./file-rows";
import { useBulkQualityFix } from "./useBulkQualityFix";

const FINISHED = new Set(["done", "error", "skipped"]);

/** The jobs on these rows' languages with one of `statuses`, as the live job list has them. */
function jobIds(rows: readonly FileRow[], jobsById: Map<number, Job>, statuses: ReadonlySet<string>): number[] {
  const ids = new Set<number>();
  for (const row of rows) {
    for (const job of rowJobs(row, jobsById)) if (statuses.has(job.status)) ids.add(job.id);
  }
  return [...ids];
}

interface BulkActionsInput {
  /** The rows the list shows. */
  shown: readonly FileRow[];
  /** Every row in the chosen folder, whatever the search or status. */
  inFolder: readonly FileRow[];
  jobsById: Map<number, Job>;
  /** What `inFolder` covers, for Clear finished to name: the folder ("" for the whole library) and the language chosen. */
  scope: { folder: string; language: string | null };
}

/**
 * Work on many files at once: retry the failed translations shown, translate
 * the finished ones shown again, fix the quality of the folder's finished
 * translations (subfolders included, as Clear finished), or clear the
 * folder's finished jobs. Only actions with something to act on are offered.
 */
export function useBulkActions({ shown, inFolder, jobsById, scope }: BulkActionsInput) {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const retry = useMutationWithInvalidation((ids: number[]) => api.retryJobsApi(ids));
  const force = useMutationWithInvalidation((ids: number[]) => api.forceJobsApi(ids));
  const clear = useMutationWithInvalidation((ids: number[]) => api.clearJobs(ids));

  const qualityFix = useBulkQualityFix();
  const failed = jobIds(shown, jobsById, new Set(["error"]));
  const retranslatable = jobIds(shown, jobsById, new Set(["done"]));
  const finished = jobIds(inFolder, jobsById, FINISHED);
  const fixable = fixableJobIds(inFolder, jobsById);
  const reportFailure = (e: unknown) =>
    addToast(e instanceof Error ? e.message : t("dashboard.toast.actionFailed"), "error");

  const retryFailed = async () => {
    try {
      const result = await retry.mutateAsync(failed);
      addToast(t("dashboard.toast.retrySelectedStarted", { count: result.updated }), "info");
    } catch (e) {
      reportFailure(e);
    }
  };
  const retranslate = async () => {
    const ok = await confirm({
      title: t("dashboard.confirm.retranslateVisibleTitle"),
      message: t("dashboard.confirm.retranslateVisibleMessage", { count: retranslatable.length }),
      confirmLabel: t("dashboard.confirm.retranslateVisibleConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      const result = await force.mutateAsync(retranslatable);
      addToast(t("dashboard.toast.forceSelectedStarted", { count: result.updated }), "info");
    } catch (e) {
      reportFailure(e);
    }
  };
  const clearFinished = async () => {
    const ok = await confirm({
      title:
        scope.folder === ""
          ? t("library.bulk.clearTitleLibrary")
          : t("library.bulk.clearTitleFolder", { folder: scope.folder }),
      message: [
        t("dashboard.confirm.clearMessage", { count: finished.length }),
        scope.language && t("library.bulk.clearLanguage", { language: scope.language }),
      ]
        .filter(Boolean)
        .join(" "),
      confirmLabel: t("dashboard.confirm.clearConfirm"),
      danger: true,
    });
    if (!ok) return;
    try {
      await clear.mutateAsync(finished);
      addToast(t("dashboard.toast.jobsCleared"), "info");
    } catch (e) {
      reportFailure(e);
    }
  };

  const menu: RowActionsMenuItem[] = [
    ...(failed.length > 0
      ? [
          {
            label: t("dashboard.retryVisibleErrors", { count: failed.length }),
            onClick: () => void retryFailed(),
            disabled: retry.isPending,
          },
        ]
      : []),
    ...(retranslatable.length > 0
      ? [
          {
            label: t("dashboard.retranslateVisible", { count: retranslatable.length }),
            onClick: () => void retranslate(),
            disabled: force.isPending,
          },
        ]
      : []),
    ...(fixable.length > 0
      ? [
          {
            label: t(scope.folder === "" ? "library.bulk.fixQualityLibrary" : "library.bulk.fixQualityFolder", {
              count: fixable.length,
            }),
            onClick: () => void qualityFix.run(fixable),
            disabled: qualityFix.isPending,
          },
        ]
      : []),
    ...(finished.length > 0
      ? [
          {
            label: t("dashboard.clearAll"),
            onClick: () => void clearFinished(),
            danger: true,
            disabled: clear.isPending,
          },
        ]
      : []),
  ];
  return { menu, failed: failed.length, retryFailed, retrying: retry.isPending };
}
