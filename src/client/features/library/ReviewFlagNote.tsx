import { useLayoutEffect, useRef } from "react";
import { isOpenReviewFlag, type JobReviewFlag } from "../../../shared/review";
import { useTranslation } from "../../i18n";
import { ActionButton } from "../../ui/primitives";
import { InlineError } from "../../ui/QueryState";
import { TONE } from "./LanguageChip";

export type FlagActionState =
  | { status: "applying" | "dismissing" | "restoring" }
  | { status: "failed"; message: string };

const CHIP = "mr-2 inline-flex min-h-5 items-center rounded-full border px-2";

interface ReviewFlagNoteProps {
  descriptionId: string;
  flag: JobReviewFlag;
  /** The line's text in the file now; Apply replaces an unsaved edit, as the server checks only the file. */
  current: string;
  state?: FlagActionState;
  onApply: (flag: JobReviewFlag) => void;
  onDismiss: (flag: JobReviewFlag, dismissed: boolean) => void;
}

export function ReviewFlagNote(props: ReviewFlagNoteProps) {
  const { flag, state } = props;
  const focus = useKeptFocus(flag);
  return (
    <div
      ref={focus.box}
      tabIndex={-1}
      className={`mt-1 border-l-2 pl-2 ${flag.dismissed ? "border-border" : flag.applied ? "border-success-line" : "border-warning-line"}`}
    >
      {flag.dismissed ? (
        <DismissedFlag {...props} undo={focus.button} />
      ) : (
        <FlagNote {...props} dismiss={focus.button} />
      )}
      {state?.status === "failed" && (
        <div className="mt-1">
          <InlineError message={state.message} />
        </div>
      )}
    </div>
  );
}

type ButtonRef = React.RefObject<HTMLButtonElement | null>;

function FlagNote({
  descriptionId,
  flag,
  current,
  state,
  onApply,
  onDismiss,
  dismiss,
}: ReviewFlagNoteProps & { dismiss: ButtonRef }) {
  const { t } = useTranslation();
  const suggested = !flag.applied && flag.suggestion !== undefined;
  const changed = current.trim() !== flag.translation.trim();
  const applying = state?.status === "applying";
  return (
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
      {isOpenReviewFlag(flag) && (
        <span className="flex gap-1">
          {suggested && !changed && (
            <ActionButton variant="ghost" size="sm" busy={applying} onClick={() => onApply(flag)}>
              {t(applying ? "review.applying" : "review.apply")}
              <span className="sr-only"> {t("review.applyLine", { index: flag.index })}</span>
            </ActionButton>
          )}
          <ActionButton
            ref={dismiss}
            variant="quiet"
            size="sm"
            busy={state?.status === "dismissing"}
            onClick={() => onDismiss(flag, true)}
          >
            {t("review.dismiss")}
            <span className="sr-only"> {t("review.dismissLine", { index: flag.index })}</span>
          </ActionButton>
        </span>
      )}
    </div>
  );
}

function DismissedFlag({ flag, state, onDismiss, undo }: ReviewFlagNoteProps & { undo: ButtonRef }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <p className="min-w-0 flex-1 basis-64 leading-5 text-muted">
        <span className={`${CHIP} ${TONE.muted}`}>{t(`review.issue.${flag.issue}`)}</span>
        {t("review.dismissed")}
      </p>
      <ActionButton
        ref={undo}
        variant="quiet"
        size="sm"
        busy={state?.status === "restoring"}
        onClick={() => onDismiss(flag, false)}
      >
        {t("review.undo")}
        <span className="sr-only"> {t("review.undoLine", { index: flag.index })}</span>
      </ActionButton>
    </div>
  );
}

// Apply, Dismiss and Undo each take their own button away, and focus on it would drop out of the preview:
// it goes to the button that takes the step back, or to the note once a suggestion is written.
function useKeptFocus(flag: JobReviewFlag) {
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const shown = `${flag.applied}:${flag.dismissed}`;
  const wasShown = useRef(shown);
  useLayoutEffect(() => {
    if (shown !== wasShown.current && document.activeElement === document.body)
      (button.current ?? box.current)?.focus({ preventScroll: true });
    wasShown.current = shown;
  }, [shown]);
  return { box, button };
}
