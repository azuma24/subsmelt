import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { JobReviewFlag } from "../../../shared/review";
import { ApiError, applyAllReviewFlags, applyReviewFlag, setReviewFlagDismissed } from "../../api";
import { type TFunction, useTranslation } from "../../i18n";
import type { JobPreview } from "../../types";
import type { FlagActionState } from "./ReviewFlagNote";

/** Apply, Dismiss and its Undo for the flags of one job's preview, each with its own state by line. */
export function useReviewActions(jobId: number, onApplied: (indexes: readonly number[]) => void) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [states, setStates] = useState<ReadonlyMap<number, FlagActionState>>(new Map());
  // Lines dismissed while this preview is open keep an Undo in place of their note until it closes.
  const [dismissedNow, setDismissedNow] = useState<ReadonlySet<number>>(new Set());
  const setState = useCallback((index: number, state?: FlagActionState) => {
    setStates((prev) => {
      const next = new Map(prev);
      if (state) next.set(index, state);
      else next.delete(index);
      return next;
    });
  }, []);

  const apply = useCallback(
    async (flag: JobReviewFlag) => {
      if (flag.suggestion === undefined) return;
      setState(flag.index, { status: "applying" });
      try {
        await applyReviewFlag(jobId, flag.index);
      } catch (error) {
        setState(flag.index, { status: "failed", message: applyErrorMessage(t, error) });
        if (error instanceof ApiError && error.code === "review_line_changed")
          await queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
        return;
      }
      onApplied([flag.index]);
      await queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
      setState(flag.index);
    },
    [jobId, onApplied, queryClient, setState, t],
  );

  const setDismissed = useCallback(
    async (flag: JobReviewFlag, dismissed: boolean) => {
      setState(flag.index, { status: dismissed ? "dismissing" : "restoring" });
      try {
        await setReviewFlagDismissed(jobId, flag.index, dismissed);
      } catch (error) {
        const message = error instanceof ApiError ? error.message : t("review.dismissFailed");
        setState(flag.index, { status: "failed", message });
        return;
      }
      setDismissedNow((prev) => new Set(prev).add(flag.index));
      queryClient.setQueryData<JobPreview>(["job-preview", jobId], (old) =>
        old?.review
          ? {
              ...old,
              review: {
                ...old.review,
                flags: old.review.flags.map((each) => (each.index === flag.index ? { ...each, dismissed } : each)),
              },
            }
          : old,
      );
      setState(flag.index);
      void queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
    },
    [jobId, queryClient, setState, t],
  );

  const applyAll = useCallback(async () => {
    const result = await applyAllReviewFlags(jobId);
    onApplied(result.applied);
    await queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
    return result;
  }, [jobId, onApplied, queryClient]);

  const stateOf = useCallback((index: number) => states.get(index), [states]);
  return { stateOf, apply, setDismissed, applyAll, dismissedNow };
}

export function applyErrorMessage(t: TFunction, error: unknown): string {
  if (!(error instanceof ApiError)) return t("review.applyFailed");
  if (error.code === "output_in_use") return t("review.ownerConflict");
  return error.code === "review_line_changed" ? t("review.lineChanged") : error.message;
}
