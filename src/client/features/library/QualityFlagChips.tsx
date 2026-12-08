import { QUALITY_UNIT, type QualityFlag, type QualityKind } from "../../../shared/quality";
import { useTranslation } from "../../i18n";
import { TONE } from "./LanguageChip";

const MS_PER_SECOND = 1000;

const DIVISOR: Record<(typeof QUALITY_UNIT)[QualityKind], number> = {
  characters_per_second: 1,
  characters: 1,
  ms: MS_PER_SECOND,
};
const DIGITS: Record<QualityKind, number> = { cps: 1, overlap: 2, long_line: 0, short: 2 };

export function QualityFlagChips({ id, flags }: { id: string; flags?: QualityFlag[] }) {
  const { t, i18n } = useTranslation();
  if (!flags?.length) return null;
  return (
    <ul id={id} aria-label={t("qualityChecks.flagsLabel")} className="mt-1 flex flex-wrap gap-1">
      {flags.map((flag, position) => {
        const divisor = DIVISOR[QUALITY_UNIT[flag.kind]];
        const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: DIGITS[flag.kind] });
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
