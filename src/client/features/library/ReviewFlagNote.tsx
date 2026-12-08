import { useLayoutEffect, useRef } from "react";
import type { ReviewFlag } from "../../../shared/review";
import { useTranslation } from "../../i18n";
import { ActionButton } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { TONE } from "./LanguageChip";

export type ApplyState = { status: "applying" } | { status: "failed"; message: string };

const CHIP = "mr-2 inline-flex min-h-5 items-center rounded-full border px-2";

export function ReviewFlagNote({
  descriptionId,
  flag,
  current,
  state,
  onApply,
}: {
  descriptionId: string;
  flag: ReviewFlag;
  /** The line's text in the file now; Apply replaces an unsaved edit, as the server checks only the file. */
  current: string;
  state?: ApplyState;
  onApply: (flag: ReviewFlag) => void;
}) {
  const { t } = useTranslation();
  const box = useKeptFocus(flag.applied);
  const suggested = !flag.applied && flag.suggestion !== undefined;
  const changed = current.trim() !== flag.translation.trim();
  const offer = suggested && !changed;
  const applying = state?.status === "applying";
  return (
    <div
      ref={box}
      tabIndex={-1}
      className={`mt-1 border-l-2 pl-2 ${flag.applied ? "border-success-line" : "border-warning-line"}`}
    >
      <div className="flex flex-wrap items-end gap-x-2 gap-y-1">
        <div id={descriptionId} className="min-w-0 flex-1 basis-64 space-y-1">
          <p className="leading-5">
            <span className={`${CHIP} ${flag.applied ? TONE.muted : TONE.warning}`}>
              {t(`review.issue.${flag.issue}`)}
            </span>
            <span className="text-muted">{flag.note}</span>
          </p>
          {flag.applied && (
            <p className="text-muted">
              <span className="font-medium text-success">{t("review.correctedLabel")}</span>{" "}
              <span className="text-faint">{t("review.before")}</span>{" "}
              <del className="whitespace-pre-line">{flag.translation}</del>
            </p>
          )}
          {suggested && (
            <p className="whitespace-pre-line text-text">
              <span className="text-faint">{t("review.suggestion")}</span> {flag.suggestion}
            </p>
          )}
        </div>
        {suggested && changed && state?.status !== "failed" && <p className="text-muted">{t("review.lineChanged")}</p>}
        {offer && (
          <ActionButton variant="ghost" size="sm" busy={applying} onClick={() => onApply(flag)}>
            {t(applying ? "review.applying" : "review.apply")}
            <span className="sr-only"> {t("review.applyLine", { index: flag.index })}</span>
          </ActionButton>
        )}
      </div>
      {state?.status === "failed" && (
        <div className="mt-1">
          <InlineError message={state.message} />
        </div>
      )}
    </div>
  );
}

// Apply goes away once the line holds its suggestion, and focus on it would drop out of the preview.
function useKeptFocus(applied: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const wasApplied = useRef(applied);
  useLayoutEffect(() => {
    if (applied && !wasApplied.current && document.activeElement === document.body)
      box.current?.focus({ preventScroll: true });
    wasApplied.current = applied;
  }, [applied]);
  return box;
}
