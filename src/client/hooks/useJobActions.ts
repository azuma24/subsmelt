import { useTranslation } from "../i18n";
import * as api from "../api";
import { useMutationWithInvalidation } from "./mutations";
import { useToast } from "../ui/Toast";
import { useConfirm } from "../ui/ConfirmModal";

/**
 * What can be done to one job from the file panel. Each action wraps its API
 * call with the app's toasts, and removing a job asks first.
 */
export interface JobActions {
  retranslate: (id: number) => void;
  cancel: (id: number) => void;
  /** Cancels a review asked for by hand, waiting or running; the job stays done. */
  cancelReview: (id: number) => void;
  runNext: (id: number) => void;
  moveBack: (id: number) => void;
  /** Resolves when the flow settles, whether the person confirmed or not. */
  remove: (id: number) => Promise<void>;
  /** True while the matching request is in flight, so its button cannot fire twice. */
  isCancelling: boolean;
  isCancellingReview: boolean;
  isMovingNext: boolean;
  isMovingBack: boolean;
}

export function useJobActions(): JobActions {
  const { t } = useTranslation();
  const { addToast } = useToast();
  const { confirm } = useConfirm();
  const showError = (key: string) => addToast(t(key), "error");
  const onError = () => showError("dashboard.toast.actionFailed");

  const forceMutation = useMutationWithInvalidation((id: number) => api.forceJob(id));
  const cancelMutation = useMutationWithInvalidation((id: number) => api.cancelJob(id));
  const runNextMutation = useMutationWithInvalidation((id: number) => api.runJobsNext([id]));
  const moveBackMutation = useMutationWithInvalidation((id: number) => api.moveJobBack(id));
  const deleteMutation = useMutationWithInvalidation((id: number) => api.deleteJobApi(id));
  const cancelReviewMutation = useMutationWithInvalidation((id: number) => api.cancelJobReview(id));

  return {
    retranslate: (id) =>
      forceMutation.mutate(id, { onSuccess: () => addToast(t("dashboard.toast.retranslating"), "info"), onError }),
    cancel: (id) =>
      cancelMutation.mutate(id, { onSuccess: () => addToast(t("dashboard.toast.jobCancelled"), "info"), onError }),
    cancelReview: (id) =>
      cancelReviewMutation.mutate(id, { onSuccess: () => addToast(t("review.now.cancelled"), "info"), onError }),
    runNext: (id) => runNextMutation.mutate(id, { onError }),
    moveBack: (id) => moveBackMutation.mutate(id, { onError }),
    remove: async (id) => {
      const ok = await confirm({
        title: t("dashboard.confirm.deleteJobTitle"),
        message: t("dashboard.confirm.deleteJobMessage"),
        confirmLabel: t("dashboard.confirm.deleteJobConfirm"),
        danger: true,
      });
      if (!ok) return;
      try {
        await deleteMutation.mutateAsync(id);
        addToast(t("dashboard.toast.jobDeleted"), "info");
      } catch {
        showError("dashboard.toast.deleteFailed");
      }
    },
    isCancelling: cancelMutation.isPending,
    isCancellingReview: cancelReviewMutation.isPending,
    isMovingNext: runNextMutation.isPending,
    isMovingBack: moveBackMutation.isPending,
  };
}
