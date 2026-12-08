import { useId } from "react";
import { SETTINGS } from "../../../../shared/settings";
import { useTranslation } from "../../../i18n";
import { useCommittedInput } from "../committed-input";

const { min, max } = SETTINGS.scan_hold_limit;

function validLimit(value: string): boolean {
  const n = Number(value);
  return /^\d+$/.test(value) && n >= min && n <= max;
}

export function ScanHoldLimitField({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const input = useCommittedInput(value, onCommit);
  const invalid = !validLimit(input.value);

  return (
    <div className="px-4 py-3">
      <label htmlFor={id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-text">
        <span>{t("settings.sources.scanHoldBefore")}</span>
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          {...input}
          onChange={(e) => input.onChange(e.target.value)}
          aria-invalid={invalid}
          aria-describedby={`${id}-help`}
          className={`min-h-touch w-24 rounded-sm border bg-surface px-3 text-sm text-text transition-colors focus:border-accent ${invalid ? "border-danger-line" : "border-border"}`}
        />
        <span>{t("settings.sources.scanHoldAfter")}</span>
      </label>
      <p id={`${id}-help`} className={`mt-2 text-xs ${invalid ? "text-danger" : "text-muted"}`}>
        {invalid
          ? t("settings.sources.scanHoldInvalid", { max: max.toLocaleString(i18n.language) })
          : t("settings.sources.defaults.holdHint")}
      </p>
    </div>
  );
}
