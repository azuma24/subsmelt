import type { QualityFlag, QualityKind } from "../../../shared/quality";
import { useTranslation } from "../../i18n";
import { TONE } from "./LanguageChip";

const MS_PER_SECOND = 1000;

// Seconds get two decimals so a 30 ms overlap does not read as 0 s.
const DISPLAY: Record<QualityKind, { divisor: number; digits: number }> = {
  cps: { divisor: 1, digits: 1 },
  overlap: { divisor: MS_PER_SECOND, digits: 2 },
  long_line: { divisor: 1, digits: 0 },
  short: { divisor: MS_PER_SECOND, digits: 2 },
};

export function QualityFlagChips({ id, flags }: { id: string; flags?: QualityFlag[] }) {
  const { t, i18n } = useTranslation();
  if (!flags?.length) return null;
  return (
    <ul id={id} aria-label={t("qualityChecks.flagsLabel")} className="mt-1 flex flex-wrap gap-1">
      {flags.map((flag, position) => {
        const { divisor, digits } = DISPLAY[flag.kind];
        const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: digits });
        return (
          <li
            key={`${flag.kind}-${position}`}
            className={`inline-flex min-h-5 items-center rounded-full border px-2 text-xs ${TONE.warning}`}
          >
            {t(`qualityChecks.flag.${flag.kind}`, {
              value: number.format(flag.value / divisor),
              limit: number.format(flag.limit / divisor),
            })}
          </li>
        );
      })}
    </ul>
  );
}
