import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ActiveReviewMode, reviewModeOf, reviewNowMode } from "../../../shared/review";
import { ApiError, reviewJobNow } from "../../api";
import { useLoadState, useSettingsQuery } from "../../hooks";
import { type TFunction, useTranslation } from "../../i18n";
import type { Job } from "../../types";
import { useConfirm } from "../../ui/ConfirmModal";
import { ActionButton } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { useToast } from "../../ui/Toast";

/**
 * Runs the review alone on a finished translation, after a confirm that says
 * what it costs. `again` when an earlier review exists, which the new one replaces.
 * The confirm names a mode, and that mode is the one asked for: Fix rewrites
 * the file, so nothing is offered until the settings that hold the mode have loaded.
 */
export function ReviewNowAction({ job, again }: { job: Job; again: boolean }) {
  const { t } = useTranslation();
  const { confirm } = useConfirm();
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const settings = useSettingsQuery();
  const settingsState = useLoadState(settings);
  const file = job.output_path.split("/").pop() || job.output_path;
  const mutation = useMutation({
    mutationFn: (mode: ActiveReviewMode) => reviewJobNow(job.id, mode),
    onSuccess: () => {
      addToast(t("review.now.queued", { file }), "success");
      void queryClient.invalidateQueries({ queryKey: ["jobs"] });
      void queryClient.invalidateQueries({ queryKey: ["queue-status"] });
    },
  });
  const label = t(again ? "review.now.again" : "review.now.button");
  const run = async (mode: ActiveReviewMode) => {
    const message = [t(`review.now.confirm.${mode}`, { file }), t("review.now.cost")];
    if (again) message.push(t("review.now.replaces"));
    const confirmed = await confirm({
      title: t("review.now.confirmTitle"),
      message: message.join(" "),
      confirmLabel: label,
    });
    if (confirmed) mutation.mutate(mode);
  };
  if (settingsState.kind === "failed") {
    return (
      <div className="mt-2">
        <InlineError
          message={t("review.now.modeFailed")}
          onRetry={() => void settings.refetch()}
          retrying={settings.isFetching}
        />
      </div>
    );
  }
  const setting = settingsState.kind === "ready" ? reviewModeOf(settings.data?.review_pass) : undefined;
  const mode = setting && reviewNowMode(setting);
  return (
    <div className="mt-2 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 basis-48 text-xs text-muted">
          {mode
            ? t(setting === "off" ? "review.now.offNote" : `review.now.modeNote.${mode}`)
            : t("review.now.modeLoading")}
        </p>
        <ActionButton
          variant="ghost"
          size="sm"
          disabled={!mode}
          busy={mutation.isPending}
          onClick={() => mode && void run(mode)}
        >
          {mutation.isPending ? t("review.now.queuing") : label}
        </ActionButton>
      </div>
      {mutation.error && <InlineError message={reviewNowError(t, mutation.error)} />}
    </div>
  );
}

const REFUSALS: Record<string, string> = {
  output_missing: "review.now.outputMissing",
  no_connection: "review.now.noConnection",
  output_in_use: "review.ownerConflict",
};

function reviewNowError(t: TFunction, error: Error): string {
  if (!(error instanceof ApiError)) return t("review.now.failed");
  const key = error.code === undefined ? undefined : REFUSALS[error.code];
  return key ? t(key) : error.message;
}
