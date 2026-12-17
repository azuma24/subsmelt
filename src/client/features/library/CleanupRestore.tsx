import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type CleanupLine, isRestorable } from "../../../shared/transcript-cleanup";
import { ApiError, restoreTranscriptCleanup } from "../../api";
import { type TFunction, useTranslation } from "../../i18n";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { useToast } from "../../ui/Toast";

const REFUSALS = new Set(["transcript_in_use", "cleanup_changed", "nothing_to_restore"]);

/** What Restore does, said before it runs: which lines go back, which stay, and what happens to translations. */
export function restoreConfirmMessage(t: TFunction, restore: number, kept: number): string {
  return [
    t("cleanupChanges.confirmLines", { count: restore }),
    kept > 0 ? t("cleanupChanges.confirmKept", { count: kept }) : null,
    t("cleanupChanges.confirmTranslations"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function restoreError(t: TFunction, error: Error): string {
  if (error instanceof ApiError && error.code && REFUSALS.has(error.code))
    return t(`cleanupChanges.error.${error.code}`);
  return t("cleanupChanges.error.failed", { message: error.message });
}

// Refusals after which the list on screen is out of date and is read again.
const STALE = new Set(["cleanup_changed", "nothing_to_restore"]);

function useCleanupRestore({ jobId, revision, lines, onListChanged }: CleanupRestoreBarProps) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const restorable = lines.filter(isRestorable).map((line) => line.index);
  const kept = lines.length - restorable.length;
  // Every job on this transcript reads the same record, and the preview shows the source text.
  const reload = () => {
    onListChanged();
    void queryClient.invalidateQueries({ queryKey: ["transcript-cleanup"] });
    void queryClient.invalidateQueries({ queryKey: ["job-preview"] });
  };
  const mutation = useMutation({
    mutationFn: () => restoreTranscriptCleanup(jobId, { revision, lines: restorable }),
    onSuccess: (result) => {
      addToast(t("cleanupChanges.restored", { count: result.restored }), "success");
      reload();
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code && STALE.has(error.code)) reload();
    },
  });
  const run = async () => {
    const confirmed = await confirm({
      title: t("cleanupChanges.confirmTitle"),
      message: restoreConfirmMessage(t, restorable.length, kept),
      confirmLabel: t("cleanupChanges.confirm"),
      danger: true,
    });
    if (confirmed) mutation.mutate();
  };
  return { run, restorable: restorable.length, busy: mutation.isPending, error: mutation.error };
}

interface CleanupRestoreBarProps {
  jobId: number;
  /** The `revision` of the list `lines` came from. */
  revision: string;
  lines: readonly CleanupLine[];
  /** Called before the list is read again, which can take this bar away. */
  onListChanged: () => void;
}

export function CleanupRestoreBar(props: CleanupRestoreBarProps) {
  const { t } = useTranslation();
  const restore = useCleanupRestore(props);
  return (
    <div className="space-y-2 border-t border-border px-4 py-3 md:px-6">
      {restore.error && <InlineError message={restoreError(t, restore.error)} />}
      {restore.restorable === 0 ? (
        <p className="text-sm text-muted">{t("cleanupChanges.nothingToRestore")}</p>
      ) : (
        <div className="flex justify-end">
          <ActionButton variant="danger" busy={restore.busy} onClick={() => void restore.run()}>
            {t(restore.busy ? "cleanupChanges.restoring" : "cleanupChanges.restore")}
          </ActionButton>
        </div>
      )}
    </div>
  );
}
