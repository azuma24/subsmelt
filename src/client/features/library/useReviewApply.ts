import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ReviewFlag } from "../../../shared/review";
import { ApiError, saveJobCues } from "../../api";
import { type TFunction, useTranslation } from "../../i18n";
import type { ApplyState } from "./ReviewFlagNote";

/**
 * Apply for the review's suggestions in the preview: writes one line's
 * suggestion to the output, then reloads the preview, which the job details
 * share, so the line shows as corrected. Each line keeps its own state.
 */
export function useReviewApply(jobId: number, onApplied: (index: number) => void) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [states, setStates] = useState<ReadonlyMap<number, ApplyState>>(new Map());
  const setState = useCallback((index: number, state?: ApplyState) => {
    setStates((prev) => {
      const next = new Map(prev);
      if (state) next.set(index, state);
      else next.delete(index);
      return next;
    });
  }, []);

  const apply = useCallback(
    async (flag: ReviewFlag) => {
      if (flag.suggestion === undefined) return;
      setState(flag.index, { status: "applying" });
      try {
        await saveJobCues(jobId, [{ index: flag.index, text: flag.suggestion }]);
      } catch (error) {
        setState(flag.index, { status: "failed", message: applyErrorMessage(t, error) });
        return;
      }
      onApplied(flag.index);
      // Stays "applying" until the reloaded preview marks the line applied, so Apply never comes back meanwhile.
      await queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
      setState(flag.index);
    },
    [jobId, onApplied, queryClient, setState, t],
  );
  const stateOf = useCallback((index: number) => states.get(index), [states]);
  return { stateOf, apply };
}

/** What a failed Apply says: the owner conflict in its own words, else the server's reason, else a connection hint. */
export function applyErrorMessage(t: TFunction, error: unknown): string {
  if (!(error instanceof ApiError)) return t("review.applyFailed");
  return error.code === "output_in_use" ? t("review.ownerConflict") : error.message;
}
