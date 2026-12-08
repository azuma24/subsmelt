import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ReviewFlag } from "../../../shared/review";
import { ApiError, applyReviewFlag } from "../../api";
import { type TFunction, useTranslation } from "../../i18n";
import type { ApplyState } from "./ReviewFlagNote";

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
        await applyReviewFlag(jobId, flag.index);
      } catch (error) {
        setState(flag.index, { status: "failed", message: applyErrorMessage(t, error) });
        if (error instanceof ApiError && error.code === "review_line_changed")
          await queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
        return;
      }
      onApplied(flag.index);
      await queryClient.invalidateQueries({ queryKey: ["job-preview", jobId] });
      setState(flag.index);
    },
    [jobId, onApplied, queryClient, setState, t],
  );
  const stateOf = useCallback((index: number) => states.get(index), [states]);
  return { stateOf, apply };
}

export function applyErrorMessage(t: TFunction, error: unknown): string {
  if (!(error instanceof ApiError)) return t("review.applyFailed");
  if (error.code === "output_in_use") return t("review.ownerConflict");
  return error.code === "review_line_changed" ? t("review.lineChanged") : error.message;
}
