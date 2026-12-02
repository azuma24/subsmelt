import { useId, useState } from "react";
import { SETTINGS } from "../../../../shared/settings";
import { useTranslation } from "../../../i18n";

const { min, max } = SETTINGS.scan_hold_limit;

function validLimit(value: string): boolean {
  const n = Number(value);
  return /^\d+$/.test(value) && n >= min && n <= max;
}

export function ScanHoldLimitField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [invalidText, setInvalidText] = useState<string | null>(null);
  const invalid = invalidText !== null;

  const change = (next: string) => {
    if (validLimit(next)) {
      setInvalidText(null);
      onChange(next);
    } else {
      setInvalidText(next);
    }
  };

  return (
    <div className="rounded-sm border border-border bg-surface-raised px-3 py-3">
      <label htmlFor={id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-text">
        <span>{t("settings.sources.scanHoldBefore")}</span>
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          value={invalidText ?? value}
          onChange={(e) => change(e.target.value)}
          aria-invalid={invalid}
          aria-describedby={`${id}-help`}
          className={`min-h-touch w-24 rounded-sm border bg-surface px-3 text-sm text-text transition-colors focus:border-accent ${invalid ? "border-danger-line" : "border-border"}`}
        />
        <span>{t("settings.sources.scanHoldAfter")}</span>
      </label>
      <p id={`${id}-help`} className={`mt-2 text-xs ${invalid ? "text-danger" : "text-muted"}`}>
        {invalid
          ? t("settings.sources.scanHoldInvalid", { max: max.toLocaleString(i18n.language) })
          : t("settings.sources.scanHoldHint")}
      </p>
    </div>
  );
}
