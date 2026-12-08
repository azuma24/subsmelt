import { useId } from "react";
import { REVIEW_MODES, type ReviewMode } from "../../../../shared/review";
import { useTranslation } from "../../../i18n";

const modeOf = (value: unknown): ReviewMode => REVIEW_MODES.find((mode) => mode === value) ?? "off";

/** Translation review: off, flag or flag and fix, saved the moment one is chosen. */
export function ReviewPassField({
  settings,
  updateAndSave,
}: {
  settings: Record<string, unknown>;
  updateAndSave: (key: string, value: unknown) => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const hintId = useId();
  const current = modeOf(settings.review_pass);
  return (
    <div className="rounded-sm border border-border bg-surface-raised px-3 py-3">
      <p id={titleId} className="text-sm font-medium text-text">
        {t("settings.translationEngine.reviewPass")}
      </p>
      <p id={hintId} className="mt-1 text-xs text-muted">
        {t("settings.translationEngine.reviewPassHint")}
      </p>
      <div
        role="radiogroup"
        aria-labelledby={titleId}
        aria-describedby={hintId}
        className="mt-3 grid gap-2 sm:grid-cols-3"
      >
        {REVIEW_MODES.map((mode) => (
          <label
            key={mode}
            className={`flex min-h-touch cursor-pointer items-center gap-2 rounded-sm border px-3 py-2 text-sm leading-5 transition-colors ${mode === current ? "border-accent bg-accent-soft font-medium text-text" : "border-border bg-surface text-muted hover:text-text"}`}
          >
            <input
              type="radio"
              name={titleId}
              value={mode}
              checked={mode === current}
              onChange={() => updateAndSave("review_pass", mode)}
              className="size-4 shrink-0 accent-accent"
            />
            {t(`settings.translationEngine.reviewPassModes.${mode}`)}
          </label>
        ))}
      </div>
    </div>
  );
}
